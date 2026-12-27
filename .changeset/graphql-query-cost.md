---
'lens': minor
---

A GraphQL operation has a cost limit. `getPrice`, `getBestRoute`, `getPriceHistory`, `pairs`, `oracle`, `screener`, `volumes` and `spreads` cost 10 each time one is selected, and an operation that costs more than 100 is refused before anything is read. `GRAPHQL_MAX_QUERY_COST` sets another maximum. The `query` of a request has to be GraphQL text; a syntax tree in its place is answered with 400.
