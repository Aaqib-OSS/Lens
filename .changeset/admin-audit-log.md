---
'lens': minor
---

Audit trail for API key and admin credential operations. Key creation, rotation, and revocation, admin credential creation and revocation, and throttled failed admin authentication attempts are recorded in `audit_logs` (without storing any secrets or hashes) and readable at `GET /admin/audit`. A failed audit write is logged and never fails the operation it describes. Failed-auth audit writes are rate-limited per IP (`AUDIT_AUTH_FAIL_MAX_PER_IP_PER_MIN`, default 5) and globally (`AUDIT_AUTH_FAIL_MAX_PER_MIN`, default 60), and a scheduled retention job prunes `audit_logs` rows older than `AUDIT_LOG_RETENTION_DAYS` (default 90 days). Adds migration `20261227000000_add_audit_logs`.
