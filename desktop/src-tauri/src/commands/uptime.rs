//! Validated Uptime Kuma status-page fetcher (`SEC-1.1` / `SEC-6.1` / `M-P1-11`).
//!
//! Moving Uptime Kuma requests into a dedicated Rust command allows narrowing
//! `@tauri-apps/plugin-http`'s `http:default` capability and WebView CSP away
//! from arbitrary `https://*/*` and production `http://localhost:*/*` while
//! keeping self-hosted HTTPS status pages working without CORS issues.

use std::time::Duration;
use url::{Host, Url};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REDIRECTS: usize = 3;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
const MAX_SLUG_LEN: usize = 128;

fn is_allowed_kuma_origin(url: &Url, allow_local_http: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "https" => url.host_str().is_some_and(|h| !h.is_empty()),
        "http" if allow_local_http => match url.host() {
            Some(Host::Domain(d)) => d == "localhost",
            Some(Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
            _ => false,
        },
        _ => false,
    }
}

/// Validate the Uptime Kuma base URL and status-page slug.
///
/// - Release builds require `https://` only (no `http://`, no userinfo, no
///   query/fragment, no subpath, no control/whitespace characters).
/// - Debug builds also permit `http://localhost[:port]` and
///   `http://127.0.0.1[:port]` for local testing.
/// - `slug` must match `^[A-Za-z0-9_-]{1,128}$`.
pub(crate) fn validate_kuma_target(
    base_url: &str,
    slug: &str,
    allow_local_http: bool,
) -> Result<(String, String), String> {
    if base_url.is_empty() || base_url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Invalid Uptime Kuma URL".into());
    }
    if slug.is_empty()
        || slug.len() > MAX_SLUG_LEN
        || !slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("Invalid Uptime Kuma status page slug".into());
    }

    let parsed = Url::parse(base_url).map_err(|_| "Invalid Uptime Kuma URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Uptime Kuma URL must not contain credentials".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Uptime Kuma base URL must not contain query or fragment".into());
    }
    if !matches!(parsed.path(), "" | "/") {
        return Err("Uptime Kuma base URL must not contain a path".into());
    }
    if !is_allowed_kuma_origin(&parsed, allow_local_http) {
        return Err("Uptime Kuma status pages must use https://".into());
    }

    Ok((parsed.origin().ascii_serialization(), slug.to_string()))
}

fn build_client(allow_local_http: bool) -> Result<reqwest::Client, String> {
    let redirect = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("too many redirects");
        }
        if !is_allowed_kuma_origin(attempt.url(), allow_local_http) {
            return attempt.error("redirect to disallowed scheme or origin");
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .redirect(redirect)
        .build()
        .map_err(|e| format!("http client: {e}"))
}

async fn fetch_json_bounded(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> Result<serde_json::Value, String> {
    let mut resp = client
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Uptime Kuma request failed: {e}"))?;

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let reason = resp.status().canonical_reason().unwrap_or("");
        return Err(format!("Uptime Kuma returned {code}: {reason}"));
    }

    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err("Uptime Kuma response exceeded size limit".into());
        }
    }

    let mut body = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Uptime Kuma read failed: {e}"))?
    {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err("Uptime Kuma response exceeded size limit".into());
        }
        body.extend_from_slice(&chunk);
    }

    serde_json::from_slice(&body).map_err(|e| format!("Invalid Uptime Kuma JSON: {e}"))
}

/// Fetch both Uptime Kuma public status-page endpoints in parallel without
/// sending any Scrollr credentials.
#[tauri::command]
pub async fn fetch_uptime_kuma(
    base_url: String,
    slug: String,
) -> Result<serde_json::Value, String> {
    let allow_local_http = cfg!(debug_assertions);
    let (origin, clean_slug) = validate_kuma_target(&base_url, &slug, allow_local_http)?;
    let client = build_client(allow_local_http)?;

    let page_url = format!("{origin}/api/status-page/{clean_slug}");
    let heartbeat_url = format!("{origin}/api/status-page/heartbeat/{clean_slug}");

    let (page, heartbeat) = tokio::try_join!(
        fetch_json_bounded(&client, &page_url, MAX_RESPONSE_BYTES),
        fetch_json_bounded(&client, &heartbeat_url, MAX_RESPONSE_BYTES),
    )?;

    Ok(serde_json::json!({
        "page": page,
        "heartbeat": heartbeat,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn validates_kuma_url_and_slug_strictly() {
        assert_eq!(
            validate_kuma_target("https://status.example.com", "my-page_1", false).unwrap(),
            ("https://status.example.com".into(), "my-page_1".into())
        );
        assert_eq!(
            validate_kuma_target("https://status.example.com:8443/", "prod", false).unwrap(),
            ("https://status.example.com:8443".into(), "prod".into())
        );

        // Release mode rejects all http://
        assert!(validate_kuma_target("http://status.example.com", "prod", false).is_err());
        assert!(validate_kuma_target("http://localhost:3001", "prod", false).is_err());
        assert!(validate_kuma_target("http://127.0.0.1:3001", "prod", false).is_err());

        // Debug mode allows localhost/127.0.0.1 http:// but still rejects remote http://
        assert!(validate_kuma_target("http://localhost:3001", "prod", true).is_ok());
        assert!(validate_kuma_target("http://127.0.0.1:3001", "prod", true).is_ok());
        assert!(validate_kuma_target("http://status.example.com", "prod", true).is_err());

        // Userinfo, path, query, fragment, control chars rejected
        for bad_base in [
            "https://user:pass@status.example.com",
            "https://status.example.com@evil.com",
            "https://status.example.com/status",
            "https://status.example.com?x=1",
            "https://status.example.com#frag",
            "https://status.example.com\n",
            "file:///etc/passwd",
            "",
        ] {
            assert!(
                validate_kuma_target(bad_base, "ok", false).is_err(),
                "expected rejection for base {bad_base:?}"
            );
        }

        // Malicious slugs rejected
        let too_long = "a".repeat(MAX_SLUG_LEN + 1);
        for bad_slug in [
            "",
            "../admin",
            "a/b",
            "a?x=1",
            "a#frag",
            "a b",
            "a%2fb",
            "..",
            too_long.as_str(),
        ] {
            assert!(
                validate_kuma_target("https://status.example.com", bad_slug, false).is_err(),
                "expected rejection for slug {bad_slug:?}"
            );
        }
    }

    #[test]
    fn rejects_oversized_kuma_response_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf);
            let big = "a".repeat(2048);
            let body = format!(r#"{{"pad":"{big}"}}"#);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        tauri::async_runtime::block_on(async {
            let client = build_client(true).unwrap();
            let url = format!("http://{addr}/api/status-page/test");
            let err = fetch_json_bounded(&client, &url, 512).await.unwrap_err();
            assert!(err.contains("size limit"), "unexpected err: {err}");
        });
        srv.join().unwrap();
    }
}
