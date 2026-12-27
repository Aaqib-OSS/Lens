---
'lens': patch
---

`GET /premium/:assetA/:assetB` quotes both prices in the direction that was asked for, and `cex` names the exchange with the highest price in that direction, so a pair and its reverse can name different exchanges. The answer also carries the watched pair's `pairKey`, and a pair that is not watched is a 404 with code `unwatched_pair`. The newest price of each exchange is found with one small read, however long the pair's history is.
