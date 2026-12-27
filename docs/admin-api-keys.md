# Managing API keys

All `/admin/keys` routes require the `ADMIN_TOKEN` configured by the operator.
The token can be sent in `X-Admin-Token` or as a bearer token.

`GET /admin/keys` returns the live keys by default. It returns key identifiers,
labels, scopes, rate and quota settings, creation time, expiry, last-used time
(`lastUsedAt`, null if the key has never authenticated) and revocation state; it
never returns the stored hash or plaintext key.

Pagination uses `limit` and `offset`. The default page size is 50 and the
maximum is 100. Set `revoked=true` to list revoked keys instead; the default
`revoked=false` view hides them.

```http
GET /admin/keys?limit=50&offset=0&revoked=false
X-Admin-Token: <admin-token>
```

The response contains a `keys` array and `pagination` metadata including the
total number of records matching the revoked filter.

## Named admin credentials

`ADMIN_TOKEN` is one secret shared by everyone, so nothing it does can be
attributed to a person and it cannot be revoked for one person. Named admin
credentials fix both. They are accepted in the same places as `ADMIN_TOKEN`
(`X-Admin-Token`, or `Authorization: Bearer`).

```http
POST /admin/credentials
X-Admin-Token: <ADMIN_TOKEN or an existing admin_ credential>
Content-Type: application/json

{ "name": "alice" }
```

The response contains the credential (`admin_` followed by 48 hex characters)
exactly once; only its hash is stored. Names are unique (`409` on a repeat).
`GET /admin/credentials` lists them without secrets, and
`DELETE /admin/credentials/:id` revokes one.

`ADMIN_TOKEN` keeps working and is attributed as `legacy-admin`. It is also the
bootstrap secret you use to create the first named credential, so migrate by
creating one per admin, then unset `ADMIN_TOKEN` once nobody depends on it. A
server with no `ADMIN_TOKEN` still accepts a valid named credential; anything
else gets `503 admin_not_configured`.

Each key records the admin who created it in `created_by_admin_id`.

## Audit log

API key creation, rotation, and revocation (`key_created`, `key_rotated`,
`key_revoked`), admin credential creation and revocation
(`admin_credential_created`, `admin_credential_revoked`), and rejected admin
secrets (`admin_auth_failed`) are written to the `audit_logs` table with the
acting admin, the target key or credential id, the source address, and a
details object. Plaintext keys, key hashes, and admin tokens are never written
to `audit_logs`. The address is `request.ip`, never the client-supplied
`X-Forwarded-For` header, which the person being audited could forge. Lens does
not currently set Fastify's `trustProxy`, so behind a load balancer this is the
balancer's address.

```http
GET /admin/audit?limit=100
X-Admin-Token: <ADMIN_TOKEN or an admin_ credential>
```

`limit` defaults to 100 and is capped at 1000; newest first. An audit write that
fails is logged at error level and does not fail the operation it describes.

**Failed-auth throttling:** Because admin authentication rejects invalid tokens
before the route rate limiter runs, `admin_auth_failed` database writes are
capped at `AUDIT_AUTH_FAIL_MAX_PER_IP_PER_MIN` rows per source IP per minute
(default 5) and `AUDIT_AUTH_FAIL_MAX_PER_MIN` rows per instance per minute
globally (default 60). Setting either limit to `0` suppresses failed-auth rows
completely while keeping the `admin_auth_failures_total` metric and `401`
responses unchanged. Authenticated admin actions are never throttled.

**Retention:** `src/jobs/adminAuditRetention.ts` prunes `audit_logs` rows older
than `AUDIT_LOG_RETENTION_DAYS` (default 90 days, minimum floor 1 day) on an
hourly schedule in bounded batches, with automatic in-process fallback when
Redis is unavailable.

## Key lifetime

A new key has no expiry unless `API_KEY_DEFAULT_LIFETIME_DAYS` is set. With it
set, keys from `POST /admin/keys`, key rotation and `npm run key:issue` expire
that many days after creation; `0` or an empty value means no expiry, and a value
that is not a whole number is an error. Pass `expiresAt` to `POST /admin/keys` to
choose a date for one key. There is no lifetime by default because a key must not
stop working on a date nobody chose.
