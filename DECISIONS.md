# Decisions

## 2026-12-14 · Finance subscriptions

Keep the searchable symbol catalog separate from the live quote set.
Use the first 50 entries of each enabled watchlist in saved order, plus
13 symbols from the public feed. This bounds demand from oversized lists
while preserving the user's order and saved data. A refresh failure keeps
the last working set. At startup, the enabled catalog is the fallback
until the first successful demand query. (E04, E34)
