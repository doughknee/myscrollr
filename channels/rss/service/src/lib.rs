use std::{
    collections::HashMap,
    fs,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use bytes::BytesMut;
use reqwest::Client;
use tokio::sync::Mutex;
use crate::log::{error, info, warn};
use crate::database::{
    PgPool, get_tracked_feeds, get_quarantined_feeds, seed_tracked_feeds,
    batch_upsert_rss_items, cleanup_old_articles,
    batch_record_feed_successes, batch_record_feed_failures,
    FeedConfig, TrackedFeed, ParsedArticle,
};
pub use crate::types::RssHealth;

pub mod log;
pub mod database;
pub mod init;
pub mod types;
pub mod feed_http;

/// Upper bound on a single feed HTTP body. Anything larger is almost certainly
/// either a misconfigured source streaming logs, a CDN serving us an error
/// page as HTML, or an outright denial-of-service attempt. We cap streaming
/// rather than reject late to avoid buffering hundreds of MB into memory.
const MAX_FEED_BODY_BYTES: usize = 8 * 1024 * 1024; // 8 MiB

/// Fallback cooldown when a feed answers HTTP 429 without a `Retry-After` header.
const DEFAULT_429_COOLDOWN: Duration = Duration::from_secs(15 * 60);
/// Upper bound on a single `Retry-After` deferral so a misbehaving server cannot
/// silence a feed indefinitely.
const MAX_RETRY_AFTER: Duration = Duration::from_secs(6 * 60 * 60);

/// Per-feed HTTP 429 backoff table (`feed_url` -> earliest next poll instant).
#[derive(Default)]
struct RetryAfterTracker(HashMap<String, Instant>);

impl RetryAfterTracker {
    fn is_deferred(&self, url: &str, now: Instant) -> bool {
        self.0.get(url).is_some_and(|until| now < *until)
    }

    fn record_rate_limit(
        &mut self,
        url: &str,
        retry_after: Option<Duration>,
        now: Instant,
    ) -> Duration {
        let wait = retry_after
            .filter(|d| !d.is_zero())
            .unwrap_or(DEFAULT_429_COOLDOWN)
            .min(MAX_RETRY_AFTER);
        self.0.insert(url.to_string(), now + wait);
        wait
    }

    fn clear(&mut self, url: &str) {
        self.0.remove(url);
    }

    fn prune_expired(&mut self, now: Instant) {
        self.0.retain(|_, until| now < *until);
    }
}

static RETRY_AFTER: LazyLock<std::sync::Mutex<RetryAfterTracker>> = LazyLock::new(Default::default);

pub async fn start_rss_service(pool: Arc<PgPool>, health_state: Arc<Mutex<RssHealth>>, client: &Client, cycle: u64) {
    info!("Starting RSS service (cycle {})...", cycle);

    // Seed default feeds from config on first cycle (ON CONFLICT updates
    // category and name so renames propagate; user customizations are unaffected)
    if cycle == 0 {
        match fs::read_to_string("./configs/feeds.json") {
            Ok(file_contents) => match serde_json::from_str::<Vec<FeedConfig>>(&file_contents) {
                Ok(config) => {
                    info!("Upserting {} default feeds from configs/feeds.json...", config.len());
                    if let Err(e) = seed_tracked_feeds(pool.clone(), config).await {
                        error!("Failed to seed default feeds: {}", e);
                    }
                }
                Err(e) => error!("Failed to parse configs/feeds.json: {}", e),
            },
            Err(e) => warn!("configs/feeds.json not found: {}", e),
        }
    }

    let mut feeds = get_tracked_feeds(pool.clone()).await;
    let (prev_ok, prev_failed) = {
        let h = health_state.lock().await;
        (h.feeds_polled, h.cycle_failures)
    };
    if mostly_failed(prev_ok, prev_failed) {
        info!("Last cycle failed for {} of {} feeds; assuming our own outage and polling every feed this cycle", prev_failed, prev_ok + prev_failed);
    } else {
        feeds.retain(|f| !in_backoff(f.consecutive_failures, cycle));
    }

    // Respect per-feed HTTP 429 Retry-After windows even when `mostly_failed`
    // bypasses general failure backoff.
    let now = Instant::now();
    if let Ok(mut tracker) = RETRY_AFTER.lock() {
        tracker.prune_expired(now);
        feeds.retain(|f| !tracker.is_deferred(&f.url, now));
    }

    // On cycle 0 (startup) and every 288 cycles (~24 hours) afterwards, retry
    // quarantined feeds to see if they've recovered. Retrying at cycle 0 is
    // important because a pod restart shouldn't strand feeds that would
    // otherwise wait another full day before being touched again.
    if cycle == 0 || cycle.is_multiple_of(288) {
        let quarantined = get_quarantined_feeds(pool.clone()).await;
        if !quarantined.is_empty() {
            info!("Retrying {} quarantined feeds...", quarantined.len());
            feeds.extend(quarantined);
        }
    }

    if feeds.is_empty() {
        error!("No feeds to track. RSS service idling.");
        return;
    }

    // Reset per-cycle counters
    health_state.lock().await.reset_cycle();

    info!("Polling {} RSS feeds concurrently...", feeds.len());

    // Limit concurrency to avoid overwhelming the network/DB connection pool
    let semaphore = Arc::new(tokio::sync::Semaphore::new(20));
    let mut join_set = tokio::task::JoinSet::new();

    for feed in feeds {
        let client = client.clone();
        let pool = pool.clone();
        let sem = semaphore.clone();
        let feed_name = feed.name.clone();
        let feed_url = feed.url.clone();

        join_set.spawn(async move {
            let _permit = sem.acquire().await.expect("semaphore closed");
            let result = poll_feed(&client, &pool, &feed).await;
            (feed_name, feed_url, feed.consecutive_failures, result)
        });
    }

    // Collect results, then batch-update the DB in two queries instead of 97
    let mut success_urls: Vec<String> = Vec::new();
    let mut failure_urls: Vec<String> = Vec::new();
    let mut failure_errors: Vec<String> = Vec::new();

    while let Some(join_result) = join_set.join_next().await {
        match join_result {
            Ok((feed_name, feed_url, prev_failures, Ok(count))) => {
                if let Ok(mut tracker) = RETRY_AFTER.lock() {
                    tracker.clear(&feed_url);
                }
                success_urls.push(feed_url.clone());
                if prev_failures >= 3 {
                    info!("Feed {} ({}) recovered after {} consecutive failures", feed_name, feed_http::redact_feed_url(&feed_url), prev_failures);
                }
                health_state.lock().await.record_success(count as u64);
            }
            Ok((feed_name, feed_url, prev_failures, Err(e))) => {
                let log_url = feed_http::redact_feed_url(&feed_url);
                if let Some(rl) = e.rate_limited()
                    && let Ok(mut tracker) = RETRY_AFTER.lock()
                {
                    let wait = tracker.record_rate_limit(&feed_url, rl.retry_after, Instant::now());
                    warn!(
                        "Feed {} ({}) rate-limited (HTTP 429); backing off for {}s",
                        feed_name,
                        log_url,
                        wait.as_secs()
                    );
                }
                if e.counts_against_feed() {
                    failure_urls.push(feed_url.clone());
                    failure_errors.push(format!("{}", e));
                    let new_failures = prev_failures + 1;
                    if new_failures == 3 {
                        warn!("Feed {} ({}) hidden from catalog after 3 consecutive failures", feed_name, log_url);
                    } else if new_failures == 288 {
                        warn!("Feed {} ({}) quarantined after 288 consecutive failures (24h)", feed_name, log_url);
                    }
                }
                // A store failure is ours: logged and in health, but neither a
                // failure nor a success for the feed. It still counts toward
                // `mostly_failed`, because a database that rejects most writes
                // is exactly the own-outage case that guard exists for.
                error!("Error polling feed {} ({}): {}", feed_name, log_url, e);
                health_state.lock().await.record_error(format!("{}: {}", feed_name, e));
            }
            Err(panic_err) => {
                error!("PANIC in feed poll task: {}", panic_err);
                health_state.lock().await.record_error(format!("PANIC: {}", panic_err));
            }
        }
    }

    // Batch-update feed statuses (2 queries instead of ~97 sequential ones).
    // When most feeds failed in the same cycle, assume a pod egress/DNS outage
    // and skip incrementing `consecutive_failures` so a brief 15-minute outage
    // cannot hide the entire curated catalog (RES-M19).
    batch_record_feed_successes(&pool, &success_urls).await;
    if should_record_feed_failures(success_urls.len(), failure_urls.len()) {
        batch_record_feed_failures(&pool, &failure_urls, &failure_errors).await;
    } else if !failure_urls.is_empty() {
        warn!(
            "Skipping consecutive_failures updates for {} failed feeds ({} succeeded): majority failed, assuming pod egress outage",
            failure_urls.len(),
            success_urls.len()
        );
    }

    // Cleanup old articles (older than 7 days)
    match cleanup_old_articles(&pool).await {
        Ok(deleted) if deleted > 0 => {
            info!("Cleaned up {} old RSS articles", deleted);
        }
        Ok(_) => {} // Nothing to clean
        Err(e) => {
            warn!("Failed to cleanup old articles: {}", e);
        }
    }

    let health = health_state.lock().await;
    info!(
        "RSS poll cycle complete: {} feeds polled, {} items ingested, {} errors",
        health.feeds_polled, health.items_ingested, health.error_count
    );
}

/// True when most of the previous cycle failed (more than half, from at least
/// 5 feeds): that points at our own network, not at the feeds, so backoff is
/// skipped for one cycle and everything recovers as fast as it did before.
fn mostly_failed(ok: u64, failed: u64) -> bool {
    let total = ok + failed;
    total >= 5 && failed * 2 > total
}

/// Whether this cycle's per-feed failures should increment `consecutive_failures`.
/// Returns `false` when the majority of feeds failed (pod egress/DNS outage).
fn should_record_feed_failures(success_count: usize, failure_count: usize) -> bool {
    failure_count > 0 && !mostly_failed(success_count as u64, failure_count as u64)
}

/// Longest gap between attempts on a failing feed: 12 cycles of 5 minutes = 1 hour.
const MAX_BACKOFF_CYCLES: u64 = 12;

/// A feed with `failures` consecutive failures is polled only on cycles that are
/// a multiple of min(2^failures, 12), so a success (which resets the counter)
/// puts it back on every cycle. Cycle 0 always polls everything. The cap
/// divides 288, so quarantined feeds still get their daily retry.
fn in_backoff(failures: i32, cycle: u64) -> bool {
    if failures <= 0 {
        return false;
    }
    let gap = 1u64
        .checked_shl(failures as u32)
        .map_or(MAX_BACKOFF_CYCLES, |g| g.min(MAX_BACKOFF_CYCLES));
    !cycle.is_multiple_of(gap)
}

/// Why a poll failed. Only `Feed` is the feed's fault and counts against it
/// (hidden from the catalog at 3, auto-removed by the core janitor at 100).
/// `Store` is our own database refusing the write: it is logged and shown in
/// health, but the feed's failure counter is left alone.
#[derive(Debug)]
enum PollError {
    Feed(anyhow::Error),
    Store(anyhow::Error),
}

impl PollError {
    fn counts_against_feed(&self) -> bool {
        matches!(self, PollError::Feed(_))
    }

    fn rate_limited(&self) -> Option<&feed_http::RateLimitedError> {
        match self {
            PollError::Feed(e) => e.downcast_ref::<feed_http::RateLimitedError>(),
            PollError::Store(_) => None,
        }
    }
}

impl std::fmt::Display for PollError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PollError::Feed(e) => write!(f, "{e}"),
            PollError::Store(e) => write!(f, "failed to store feed items: {e}"),
        }
    }
}

async fn poll_feed(client: &Client, pool: &Arc<PgPool>, feed: &TrackedFeed) -> Result<usize, PollError> {
    let articles = fetch_articles(client, feed).await.map_err(PollError::Feed)?;
    if articles.is_empty() {
        return Ok(0);
    }
    let count = articles.len();
    batch_upsert_rss_items(pool, articles)
        .await
        .map_err(PollError::Store)?;
    Ok(count)
}

/// Keep only HTTP(S) article links with a non-empty host and no control chars
/// at ingest time (SEC-3.2); drop/blank `javascript:`, `file://`, `smb://`,
/// `data:`, and custom protocol schemes before storing them in Postgres.
fn sanitize_article_link(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return String::new();
    }
    match reqwest::Url::parse(trimmed) {
        Ok(url) if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() => {
            trimmed.to_string()
        }
        _ => String::new(),
    }
}

async fn fetch_articles(client: &Client, feed: &TrackedFeed) -> anyhow::Result<Vec<ParsedArticle>> {
    // Stream the body into a bounded buffer so a hostile or misbehaving feed
    // can't OOM the pod. `.error_for_status()?` also surfaces 4xx/5xx as
    // errors up front so we don't try to parse an HTML error page as RSS.
    let mut response = feed_http::get(client, &feed.url).await?;
    let mut buf = BytesMut::with_capacity(64 * 1024);
    while let Some(chunk) = response.chunk().await.map_err(reqwest::Error::without_url)? {
        if buf.len() + chunk.len() > MAX_FEED_BODY_BYTES {
            anyhow::bail!(
                "feed body exceeded {}MiB cap",
                MAX_FEED_BODY_BYTES / 1024 / 1024
            );
        }
        buf.extend_from_slice(&chunk);
    }
    let bytes = buf.freeze();

    parse_feed_articles(&bytes[..], feed)
}

fn parse_feed_articles(bytes: &[u8], feed: &TrackedFeed) -> anyhow::Result<Vec<ParsedArticle>> {
    let parsed = feed_rs::parser::parse(bytes)?;

    // Hoist source_name derivation outside the entry loop (avoids cloning per entry)
    let source_name = parsed.title
        .as_ref()
        .map(|t| t.content.clone())
        .unwrap_or_else(|| feed.name.clone());

    let cutoff = chrono::Utc::now() - chrono::Duration::days(7);
    let mut articles = Vec::with_capacity(parsed.entries.len());

    for entry in parsed.entries {
        let guid = entry.id.clone();
        if guid.is_empty() {
            continue;
        }

        let title = entry.title
            .map(|t| t.content)
            .unwrap_or_default();

        if title.is_empty() {
            continue;
        }

        let link = entry.links
            .first()
            .map(|l| sanitize_article_link(&l.href))
            .unwrap_or_default();

        let description = entry.summary
            .map(|s| s.content)
            .or_else(|| entry.content.and_then(|c| c.body))
            .unwrap_or_default();

        // Truncate description to 500 characters (char-based to avoid
        // panicking on multi-byte UTF-8 sequences like smart quotes)
        let description = if description.chars().count() > 500 {
            let mut truncated: String = description.chars().take(500).collect();
            truncated.push_str("...");
            truncated
        } else {
            description
        };

        let description = strip_html_tags(&description);

        let published_at = entry.published
            .or(entry.updated)
            .map(|dt| dt.with_timezone(&chrono::Utc));

        // Skip articles older than the cleanup threshold (7 days) so we never
        // re-insert rows that cleanup already deleted — avoids a CDC
        // INSERT→DELETE storm every poll cycle.
        if let Some(pub_date) = &published_at
            && *pub_date < cutoff
        {
            continue;
        }

        articles.push(ParsedArticle {
            feed_url: feed.url.clone(),
            guid,
            title,
            link,
            description,
            source_name: source_name.clone(),
            published_at,
        });
    }

    Ok(articles)
}

/// Basic HTML tag stripper — removes angle-bracketed tags.
fn strip_html_tags(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut in_tag = false;

    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => result.push(ch),
            _ => {}
        }
    }

    // Collapse multiple whitespace and trim
    let collapsed: String = result.split_whitespace().collect::<Vec<&str>>().join(" ");
    collapsed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_failure_does_not_count_against_the_feed() {
        assert!(PollError::Feed(anyhow::anyhow!("HTTP 404")).counts_against_feed());
        assert!(!PollError::Store(anyhow::anyhow!("db down")).counts_against_feed());
        assert_eq!(
            PollError::Store(anyhow::anyhow!("x")).to_string(),
            "failed to store feed items: x"
        );
    }

    #[test]
    fn test_mostly_failed_detects_own_outage() {
        assert!(!mostly_failed(0, 0)); // nothing polled yet
        assert!(!mostly_failed(96, 1)); // healthy cycle, one bad feed
        assert!(!mostly_failed(1, 1)); // too few to judge
        assert!(!mostly_failed(5, 5)); // exactly half
        assert!(mostly_failed(0, 97)); // everything failing
    }

    #[test]
    fn test_in_backoff_grows_caps_and_resets() {
        assert!(!in_backoff(0, 7)); // healthy feed: every cycle
        assert!(!in_backoff(3, 0)); // startup polls everything
        assert!(in_backoff(1, 1) && !in_backoff(1, 2));
        assert!(in_backoff(3, 4) && !in_backoff(3, 8));
        // capped at 12 cycles (1 hour), including absurd counts
        assert!(in_backoff(200, 11) && !in_backoff(200, 12) && !in_backoff(200, 288));
        assert!(!in_backoff(i32::MAX, 24));
    }

    #[test]
    fn test_strip_html_tags_simple() {
        assert_eq!(strip_html_tags("<p>Hello World</p>"), "Hello World");
        assert_eq!(strip_html_tags("<b>Bold</b> and <i>italic</i>"), "Bold and italic");
    }

    #[test]
    fn test_strip_html_tags_nested() {
        let input = "<div><p><strong>Nested</strong> text</p></div>";
        assert_eq!(strip_html_tags(input), "Nested text");
    }

    #[test]
    fn test_strip_html_tags_whitespace_collapsed() {
        let input = "Hello    World\n\nMore   Text";
        assert_eq!(strip_html_tags(input), "Hello World More Text");
    }

    #[test]
    fn test_strip_html_tags_leading_trailing_whitespace() {
        let input = "   <p>  Text  </p>   ";
        assert_eq!(strip_html_tags(input), "Text");
    }

    #[test]
    fn test_strip_html_tags_no_tags() {
        assert_eq!(strip_html_tags("Plain text"), "Plain text");
    }

    #[test]
    fn test_strip_html_tags_empty() {
        assert_eq!(strip_html_tags(""), "");
        assert_eq!(strip_html_tags("<><><>"), "");
    }

    #[test]
    fn test_strip_html_tags_unclosed_tag() {
        // Unclosed tag at end: "<p>Hello" → "Hello"
        assert_eq!(strip_html_tags("<p>Hello"), "Hello");
        // Unclosed tag at start: "Hello</p>" → "Hello"
        assert_eq!(strip_html_tags("Hello</p>"), "Hello");
    }

    #[test]
    fn test_strip_html_tags_entity_like() {
        // &lt; and &gt; are NOT HTML entities here — they remain as chars
        assert_eq!(strip_html_tags("a &lt; b"), "a &lt; b");
        assert_eq!(strip_html_tags("a &gt; b"), "a &gt; b");
        assert_eq!(strip_html_tags("a &amp; b"), "a &amp; b");
    }

    #[test]
    fn test_strip_html_tags_multiline() {
        let input = "<html>\n<body>\n<p>Line1\nLine2</p>\n</body>\n</html>";
        assert_eq!(strip_html_tags(input), "Line1 Line2");
    }

    #[test]
    fn test_strip_html_tags_with_attributes() {
        let input = r#"<a href="https://example.com" title="Link">Click</a>"#;
        assert_eq!(strip_html_tags(input), "Click");
    }

    #[test]
    fn test_strip_html_tags_script_style() {
        let input = "<script>alert('xss')</script>Safe text";
        assert_eq!(strip_html_tags(input), "alert('xss')Safe text");
        let input2 = "<style>body{color:red}</style>Visible";
        assert_eq!(strip_html_tags(input2), "body{color:red}Visible");
    }

    #[test]
    fn test_strip_html_tags_unicode() {
        assert_eq!(strip_html_tags("<p>こんにちは</p>"), "こんにちは");
        assert_eq!(strip_html_tags("<span>日本語</span>"), "日本語");
    }

    #[test]
    fn sanitize_article_link_allows_only_http_and_https() {
        assert_eq!(
            sanitize_article_link("https://example.com/news/1"),
            "https://example.com/news/1"
        );
        assert_eq!(
            sanitize_article_link("  http://example.com/article  "),
            "http://example.com/article"
        );
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "smb://internal/share/doc",
            "data:text/html,<script>alert(1)</script>",
            "ftp://example.com/file",
            "mailto:user@example.com",
            "https://example.com/\nnewline",
            "/relative/path",
            "",
        ] {
            assert_eq!(sanitize_article_link(bad), "", "expected blank link for {bad:?}");
        }
    }

    #[test]
    fn parse_feed_articles_drops_non_http_article_links() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0">
          <channel>
            <title>Test Feed</title>
            <item>
              <guid>1</guid>
              <title>Safe Link</title>
              <link>https://example.com/story-1</link>
            </item>
            <item>
              <guid>2</guid>
              <title>Bad JS Link</title>
              <link>javascript:alert(1)</link>
            </item>
            <item>
              <guid>3</guid>
              <title>Bad File Link</title>
              <link>file:///etc/passwd</link>
            </item>
          </channel>
        </rss>"#;
        let feed = TrackedFeed {
            url: "https://example.com/rss.xml".into(),
            name: "Test".into(),
            category: "News".into(),
            is_default: true,
            is_enabled: true,
            consecutive_failures: 0,
        };
        let articles = parse_feed_articles(xml.as_bytes(), &feed).unwrap();
        assert_eq!(articles.len(), 3);
        assert_eq!(articles[0].link, "https://example.com/story-1");
        assert_eq!(articles[1].link, "");
        assert_eq!(articles[2].link, "");
    }

    #[test]
    fn should_record_feed_failures_skips_when_mostly_failed() {
        assert!(!should_record_feed_failures(10, 0)); // nothing failed
        assert!(should_record_feed_failures(96, 1));   // single bad feed
        assert!(should_record_feed_failures(5, 5));    // exactly half, not majority
        assert!(!should_record_feed_failures(0, 97));  // total pod egress loss
        assert!(!should_record_feed_failures(3, 10));  // >50% failed (13 >= 5)
    }

    #[test]
    fn retry_after_tracker_defers_caps_clears_and_prunes() {
        let t0 = Instant::now();
        let mut tracker = RetryAfterTracker::default();
        let url = "https://example.com/rss";

        assert!(!tracker.is_deferred(url, t0));
        let wait = tracker.record_rate_limit(url, Some(Duration::from_secs(120)), t0);
        assert_eq!(wait, Duration::from_secs(120));
        assert!(tracker.is_deferred(url, t0 + Duration::from_secs(119)));
        assert!(!tracker.is_deferred(url, t0 + Duration::from_secs(120)));

        // Missing Retry-After uses DEFAULT_429_COOLDOWN.
        let wait = tracker.record_rate_limit(url, None, t0);
        assert_eq!(wait, DEFAULT_429_COOLDOWN);

        // Absurdly large Retry-After is capped at MAX_RETRY_AFTER.
        let wait = tracker.record_rate_limit(url, Some(Duration::from_secs(999_999)), t0);
        assert_eq!(wait, MAX_RETRY_AFTER);

        tracker.clear(url);
        assert!(!tracker.is_deferred(url, t0));

        tracker.record_rate_limit(url, Some(Duration::from_secs(10)), t0);
        tracker.prune_expired(t0 + Duration::from_secs(11));
        assert!(tracker.0.is_empty());
    }
}
