# Decisions

Non-obvious calls, newest first. Date, decision, why.

## 2026-12-14 — v1.9.0 conversion unlock

- **Trial columns live on `user_preferences`, not `stripe_customers`.** A cardless trial has no Stripe customer, and `stripe_customers.stripe_customer_id` is NOT NULL. Keeping the trial out of that table also leaves `hadSubscription` and the `SELECT * FROM stripe_customers` reader in support analytics untouched. A third column, `trial_expired_at`, lets every replica's expiry pass claim each ended trial exactly once.
- **Unlimited is sold through new prices: `STRIPE_PRICE_UNLIMITED_ANNUAL` / `_MONTHLY`, which map to `unlimited_*` plans that grant the Ultimate role.** The existing `annual` and `monthly` prices are Uplink at $79.99 and $9.99, and the Ultimate prices are $399.99 and $49.99. Neither matches the $59/yr and $6.99/mo shown in the app. While the env vars are unset, desktop checkout answers 503 and the app opens the website instead, so it can never charge a price the app didn't show.
- **Desktop checkout never adds a Stripe trial.** The cardless trial is now the trial, and someone who clicks "Upgrade now" has chosen to pay.
- **Trial expiry removes only the Ultimate role, and only when nothing paid covers it.** Lifetime, Unlimited, Ultimate and a Stripe trial all keep it; a paid Uplink or Pro plan keeps its own role. Over-cap widgets are disabled newest-first by the existing `PruneWidgetsForTier`. Widgets are never deleted.
- **Free tier, multiple monitors: picking a second screen moves the bar instead of adding one.** A Free bar can still sit on any screen. Showing it on more than one screen, or switching a display to Fill, needs Unlimited. Anything already saved is never switched off. Known ceiling: someone who sets up extra screens or Fill during the trial keeps them after it ends, because the app has no record of when a setting was saved.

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
