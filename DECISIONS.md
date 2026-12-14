# Decisions

Non-obvious calls, newest first. Date, decision, why.

## 2026-12-14 — v1.9.0 conversion unlock

- **Trial columns live on `user_preferences`, not `stripe_customers`.** A cardless trial has no Stripe customer, and `stripe_customers.stripe_customer_id` is NOT NULL. Keeping the trial out of that table also leaves `hadSubscription` and the `SELECT * FROM stripe_customers` reader in support analytics untouched. A third column, `trial_expired_at`, records each ended trial once its access is removed, so the expiry pass handles it exactly once.
- **Desktop checkout sells the same two prices as the website: `STRIPE_PRICE_MONTHLY` and `STRIPE_PRICE_ANNUAL` (one source of truth since #602).** It resolves them through `purchasablePlan`, so a retired price can never be sold from the app. If they are unset (a dev stack without Stripe), it answers 503 and the app opens the website instead.
- **Desktop checkout never adds a Stripe trial.** The cardless trial is now the trial, and someone who clicks "Upgrade now" has chosen to pay.
- **A used cardless trial reports `had_prior_sub: true`.** Checkout already refuses the 7-day Stripe trial after it (`hadPriorSubscription`), so the subscription answer says the same and `/uplink` never promises a trial it will not give. On the website a cardless trial is not a Stripe subscriber: Account shows the trial with a Subscribe CTA and no Manage/Cancel buttons (they would hit a subscription that does not exist), and `/uplink` sells them Uplink.
- **Trial expiry removes only the Ultimate role, and only when nothing paid covers it.** Every live paid plan grants Ultimate (`tierForPlan`), so any purchase, lifetime, or Stripe trial keeps it. Over-cap widgets are disabled newest-first by the existing `PruneWidgetsForTier`. Widgets are never deleted.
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
