---
'lens': patch
---

`GET /assets/:code` with an issuer answers for that issuer's asset, also when the code is `XLM`. Without an issuer, `XLM` and `native` are lumens. An issued asset is `verified` only when the `stellar.toml` at its issuer's home domain has an entry with its code that names this issuer.
