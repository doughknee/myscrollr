# Decisions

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
