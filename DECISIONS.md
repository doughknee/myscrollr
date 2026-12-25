# Decisions

Non-obvious calls, newest first. Date, decision, why.

## 2026-12-24 — Analytics refresh status (SCROLLR-355)

- The refresh status sits under the sticky Analytics command bar, in room the page always reserves, instead of in the report heading. The heading version swapped the verdict pill for a wider "Saved results · Retry" button; at 360 px that button wrapped onto its own row and pushed the whole Revenue report down 35 px (CLS 0.23). Out of flow under the bar, it cannot move anything, the verdict stays on screen, and it is still visible when the reader has scrolled into the charts. (D10)
- The room is 36 px at every width (4, the 28 px status, 4). The report's gap is a variable, `--analytics-gap`, so the bar can make up the difference at each breakpoint. Cost: 8 to 18 px more space under the bar, always.
- The status is anchored at its left edge and grows to the right. Anchored right, its own origin moved each time the text changed, and Chromium counts that as layout shift even though nothing else moved.
- Sizes are fixed. A long failure reason is cut with an ellipsis and never wraps. Below 640 px the reason is hidden and only read aloud; the sentence that says the figures are saved, and Retry, always show.
- Cancel and Retry are two buttons, not one that changes its label. One button slid sideways as the sentence beside it changed, which Chromium counts as a shift. Focus is moved by hand instead: onto Retry when a slow refresh fails under a focused Cancel, onto the report heading when the action goes away (or the sticky Refresh, below).
- A cancel only acts on the one load it was offered for, and it drops that time window's cached copy. Each load has its own number; a Cancel kept from an earlier load (a retry since, or a switch to another window and back) does nothing. Before, a canceled refresh could be served from cache as current when its window was reopened inside the minute.
- The status never shows the hook's internal "Loading canceled" text. Beside a real failure a stopped report reads "Return visits: canceled"; when a cancel stopped some of a view's reports but not all, the stopped ones are named. Below 640 px those names follow the same rule as a failure reason: read aloud, not drawn.
- When the report heading is scrolled above the window or under the sticky bar, focus goes to the bar's Refresh button instead. That button stays focusable while it loads (`aria-disabled`, clicks ignored) because Chromium drops focus to the page when a focused button becomes `disabled`. It is an opt-in on the shared `RefreshButton`; Overview, System and the signup diagnostics keep the plain `disabled` button.
- Keeping saved figures after a failed refresh stays opt-in and only Analytics opts in. Every page staff act on (Admins, Settings, System, Overview) still clears its data when a refresh fails or is canceled, and tests on the hook and on the Admins and System pages hold that. A snapshot is given up the moment its time window or filter changes, and a failed refresh is not brought back when that window is reopened.

## 2026-12-24 — Legal reader contrast (SCROLLR-509)

- Text on `/legal` uses two inks only: `text-base-content` at /70 or stronger, and `text-primary-ink` for accents (section headings, badges, document codes, links). The raw brand green is 1.92:1 on the light panel and `text-base-content/60` is 4.48:1, so neither can carry text. These match what `components/terminal.tsx` and the footer already use.
- Callout copy is neutral ink in both themes. The warning or info colour stays on the icon, the border and the tint. Amber text is 1.8:1 on its own light tint, and a neutral rule holds in every theme family without a per-theme exception.
- Links in the reader footer are underlined. Colour alone no longer separates them from the sentence around them now that both are dark.
- "READ →" on an unread ledger row is no longer dimmed to 80%. The ink at 80% is 3.75:1 on white; "READING" against "READ →" already tells the rows apart.
- `components/legal/readerContrast.test.ts` does the WCAG arithmetic from the route's classes and the stylesheet's tokens, so a later tint change fails CI without a browser. axe in a real browser stays the acceptance check.

## 2026-12-24 — Shortcut hints (SCROLLR-486)

- The frontend reads the platform from one place, `desktop/src/lib/platform.ts`. The window chrome (`IS_MACOS`, `IS_WINDOWS`) and the client User-Agent used to sniff it separately; they now call the same helper, so a shortcut hint cannot disagree with the chrome about which OS it is on.
- A shortcut is written with one modifier: `Ctrl F` on Windows and Linux, `⌘F` on macOS. The Shortcuts page follows the same rule instead of listing `⌘/Ctrl`. The key handlers still accept both modifiers on every platform.
- The helper matches `mac` in any case. Chromium reports the platform as `macOS`, which the old capital-M test read as Linux. Only web mode in Chrome on a Mac was affected; the Mac app reports `MacIntel`.

## 2026-12-24 — Staff console design (SCROLLR-356)

- The console's look lives in class names in `admin.css`, not in utility strings on each page. That file is imported unlayered, so it outranks Tailwind utilities; a new page gets the shared look by using `PageHeader`, `.admin-command-bar`, `.admin-surface` and `.admin-table` rather than restating it.
- Every faded grey text utility (`text-base-content/30` to `/65`) inside the console resolves to one muted ink. The lighter greys failed AA on small text in both themes (142 failures before, mostly in Support); size and weight carry the hierarchy instead. The Analytics report keeps its own tokens and is pixel-identical apart from the shared top bar.
- Text greens, ambers and reds use text-safe inks defined once per theme (`--staff-link`, `--staff-good`, `--staff-warn`, `--staff-bad`); fills keep the brand hues. The brand green is too light to read as text on a white surface.
- Tables become one card per row below 768px instead of scrolling sideways; between 768px and 1023px the users table tightens its padding so it fits without a horizontal scroll.
- The Settings switch uses the darker series green when on and a mid grey when off, not the brand mint and the surface grey. A white thumb on mint is 1.9:1; the track now clears 3:1 against both its thumb and the card in either state and theme.
- Left alone on purpose: Support keeps two `h1`s on an open conversation (page title and person), and all bars on Desktop API turn red when any build is erroring. Both are existing markup and metric behaviour, outside a presentation-only change.

## 2026-12-16 — Commercial Studio

- Studio embeds refresh visible Continuous ticker chips in place (`RotationMemo.refreshInPlace`) while keeping slot membership frozen. The normal cache keeps visible scores frozen until their chip leaves the viewport; the studio needs score edits to reach the existing flash animation immediately without reshuffling visible slots. Other hosts keep the standard frozen cache and the same ticker code (E04).
- The editable bar export uses a 64 px strip with 50 px chips for both preview modes. It keeps overflow chips in the SVG beyond the initial crop so editors can pan the strip without rebuilding artwork. The saved preset retains the live preview mode.
- Weather inputs use Fahrenheit. The dashboard adapter converts them to Celsius once because the desktop formatter handles display units.
- "Fit" stage width is a studio UI flag, not part of the preset. It is saved per browser and sent to the pop-out beside the state, so a shared preset always carries a real pixel width.
- A weather city can carry an optional short `alert`. The bar already shows it in place of the high/low range, so the studio only passes it through. Old presets without it still load.
- A shared link opens as a preview. It replaces the producer's saved studio only after their first edit, and the link is cleared from the address bar at that point.
- Picking a built-in preset keeps the stage framing (backdrop, width, scale). A producer who has set up a capture should not lose it by trying another story. An imported preset file or a shared link is a whole saved studio, so it restores the framing too; Undo brings the old one back.
- One "3s delay" switch in the cue bar covers every score cue, instead of one per game.
- The toolbar shows preset pills only from 1536 px up and a menu below that. Five pills plus five actions overflow at 1440.
- The cue bar has Pages/Continuous instead of Pause/Resume. The embed has no pause message, and a fake one would not freeze the real bar.
- PNG exports embed the two fonts in the SVG before drawing. A canvas cannot see the page's fonts, so numbers would fall back to a system face.
- `/studio` is left out of the site's fixed demo bar, which would sit over the stage and end up in captures.

## 2026-12-15 — Error reporting (SCROLLR-511)

- Clear Fiber's copied request before handlers run and name sampled transactions from the matched route. The SDK otherwise has the original URL and body even when the handler returns a generic error. Recover panics inside the SDK middleware so one report keeps the stack and omits the panic value.
- Group HTTP failures by method, route pattern and status. A client that never receives a response uses status 0. Report trial expiry failures once per pass so a Logto outage affecting hundreds of accounts produces one alert per worker pass.
- Check the module IDs in every emitted embed chunk. The shared ticker can pull in the SDK through a hook even when the embed entry point never imports it.

## 2026-12-14 — Finance price feeds and the Grow 55 budget

- Prepare a move from Twelve Data Pro 610 ($99/month) to Grow 55 REST ($29/month) plus the keyless Coinbase Exchange ticker ($0 feed access). At those prices the potential saving is $70/month or $840/year. **Before rollout**, confirm external display rights and actual plan entitlements in SCROLLR-508. [Twelve Data](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage) limits standard individual plans to internal use. [Coinbase](https://www.coinbase.com/legal/market_data) requires written consent for external display.
- Keep `ws` as the default. Kubernetes selects `rest`. Coinbase owns a pair only after writing a fresh tick. Unsupported, disconnected or quiet pairs return to REST around the clock. Coinbase change uses the rolling 24-hour open.
- A single FIFO limiter charges each symbol and all background requests against the same rolling 45 credits per minute, leaving 10 unused on Grow. Run one replica with Recreate and wait a minute before REST sends on restart so two budgets cannot overlap. Core can serve stored prices during the gap.
- From 13:00 to 21:15 UTC on weekdays, schedule up to 15 symbols per 20 seconds. With 120 stocks, five priority slots refresh 20 public stocks in 80 seconds and ten other slots refresh 100 in 200 seconds. Warmups and fallback pairs share capacity. Substitute same-cost quotes for five minutes each half hour to refresh session baselines, range and volume. Outside this window skip stocks and count intentional idle ticks for readiness. This trades tick-by-tick stock updates for snapshots.

## 2026-12-14 — v1.9.0 conversion unlock

- **Trial columns live on `user_preferences`, not `stripe_customers`.** A cardless trial has no Stripe customer, and `stripe_customers.stripe_customer_id` is NOT NULL. Keeping the trial out of that table also leaves `hadSubscription` and the `SELECT * FROM stripe_customers` reader in support analytics untouched. A third column, `trial_expired_at`, records each ended trial once its access is removed, so the expiry pass handles it exactly once.
- **Desktop checkout sells the same two prices as the website: `STRIPE_PRICE_MONTHLY` and `STRIPE_PRICE_ANNUAL` (one source of truth since #602).** It resolves them through `purchasablePlan`, so a retired price can never be sold from the app. If they are unset (a dev stack without Stripe), it answers 503 and the app opens the website instead.
- **Desktop checkout never adds a Stripe trial.** The cardless trial is now the trial, and someone who clicks "Upgrade now" has chosen to pay.
- **A used cardless trial reports `had_prior_sub: true`.** Checkout already refuses the 7-day Stripe trial after it (`hadPriorSubscription`), so the subscription answer says the same and `/uplink` never promises a trial it will not give. On the website a cardless trial is not a Stripe subscriber: Account shows the trial with a Subscribe CTA and no Manage/Cancel buttons (they would hit a subscription that does not exist), and `/uplink` sells them Uplink.
- **Trial expiry removes only the Ultimate role, and only when nothing paid covers it.** Every live paid plan grants Ultimate (`tierForPlan`), so any purchase, lifetime, or Stripe trial keeps it. Over-cap widgets are disabled newest-first by the existing `PruneWidgetsForTier`. Widgets are never deleted.
- **One billing lock per account, one connection per lock holder.** Subscribe-confirm, trial start, trial expiry and every Stripe webhook take the same `billing:<sub>` advisory lock, so a trial expiring mid-purchase cannot remove the role the purchase grants. Everything under the lock, widget pruning included (`PruneWidgetsForTierWith`), runs on the connection holding it: with `DB_MAX_CONNS=3`, three lock holders each waiting for a second pooled connection would hang the pod. A failed prune leaves the trial unexpired so the next pass retries.
- **Confirm refuses a vanished trial (409) instead of charging.** The card form sends `expect_trial`; if it showed "$0.00 due today" but the account no longer has a trial, nothing is created and the customer reopens checkout to see the real price.
- **Desktop checkout returns to `FRONTEND_URL`, never the request Origin.** The Windows webview's Origin is `http://tauri.localhost`.
- **Free tier, multiple monitors: picking a second screen moves the bar instead of adding one.** A Free bar can still sit on any screen. Showing it on more than one screen, or switching a display to Fill, needs Unlimited. Anything already saved is never switched off. A Free account with several screens already on can turn them off but not add another. Known ceiling: someone who sets up extra screens or Fill during the trial keeps them after it ends, because the app has no record of when a setting was saved.

## 2026-12-14 · Finance subscriptions

Keep the searchable symbol catalog separate from the live quote set.
Use the first 50 entries of each enabled watchlist in saved order, plus
the 20 stocks and 20 crypto pairs that fill short watchlists on the website
and desktop. This keeps every popular quote live and bounds demand from oversized lists
while preserving the user's order and saved data. A refresh failure keeps
the last working set. At startup, the enabled catalog is the fallback
until the first successful demand query. (E04, E34)

The finance service checks for watchlist changes every five minutes.
A new symbol can take up to five minutes to start streaming if no other
watchlist or public feed already tracks it. This avoids adding a separate
Redis notification path for watchlist changes. (E04, E12)
