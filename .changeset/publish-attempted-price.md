---
'lens': patch
---

A failed SEP-40 publication is recorded in `oracle_publications` with everything the attempt had computed: price, scaled price, trigger, venues, feed tick and deviation. The row and the log also carry the transaction hash from the moment the transaction was signed, so it can be looked up on chain; the hash alone does not say that it landed. A publication that is confirmed on chain counts as published even if its audit row cannot be stored, and repeating the insert never adds a second row.
