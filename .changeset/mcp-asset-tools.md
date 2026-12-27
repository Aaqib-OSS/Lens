---
'lens': minor
---

Add the `lens_list_assets` and `lens_get_asset` MCP tools, so an agent can ask which assets Lens tracks and who issues each of them. They answer with the same fields as `GET /assets` and `GET /assets/:code`: the issuer in full, its home domain, and `verified`, which means that the `stellar.toml` at that domain lists the asset and says nothing about who runs the domain. A host offers both tools by passing `createLensAssetQueries()` as `assetQueries`.
