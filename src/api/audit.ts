import type { FastifyRequest } from 'fastify'
import type { Prisma } from '@prisma/client'
import { prisma } from '../db'
import { createLogger } from '../logger'
import { getEnvironment } from '../environment'

const log = createLogger('audit')

export type AuditAction =
  | 'key_created'
  | 'key_revoked'
  | 'key_rotated'
  | 'admin_credential_created'
  | 'admin_credential_revoked'
  | 'admin_auth_failed'

/** Default maximum `admin_auth_failed` audit rows written per source IP per minute. */
export const DEFAULT_AUDIT_AUTH_FAIL_MAX_PER_IP_PER_MIN = 5

/** Default maximum `admin_auth_failed` audit rows written across all callers per minute. */
export const DEFAULT_AUDIT_AUTH_FAIL_MAX_PER_MIN = 60

/** Fixed window duration (ms) for throttling failed-auth audit writes. */
export const AUDIT_AUTH_FAIL_WINDOW_MS = 60_000

/** Upper bound on distinct source IPs tracked in memory so spoofed floods cannot leak memory. */
const MAX_TRACKED_AUTH_FAIL_IPS = 10_000

interface ThrottleBucket {
  windowStart: number
  count: number
  suppressed: number
}

const authFailByIp = new Map<string, ThrottleBucket>()
let authFailGlobal: ThrottleBucket = { windowStart: 0, count: 0, suppressed: 0 }

function readNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback
  return parsed
}

export function getAuditAuthFailMaxPerIpPerMin(): number {
  return readNonNegativeInt(
    getEnvironment().AUDIT_AUTH_FAIL_MAX_PER_IP_PER_MIN,
    DEFAULT_AUDIT_AUTH_FAIL_MAX_PER_IP_PER_MIN,
  )
}

export function getAuditAuthFailMaxPerMin(): number {
  return readNonNegativeInt(
    getEnvironment().AUDIT_AUTH_FAIL_MAX_PER_MIN,
    DEFAULT_AUDIT_AUTH_FAIL_MAX_PER_MIN,
  )
}

/** Test seam: clear in-memory failed-auth audit throttle counters. */
export function resetAdminAuthFailureThrottle(): void {
  authFailByIp.clear()
  authFailGlobal = { windowStart: 0, count: 0, suppressed: 0 }
}

/**
 * Decides whether an `admin_auth_failed` event may write a row to `audit_logs`.
 *
 * The admin auth hook rejects unauthenticated requests with 401 before the
 * route rate limiter runs (`src/app.ts`), so without a write throttle any
 * caller sending wrong tokens could grow `audit_logs` without bound. Both a
 * per-IP ceiling and a global per-instance ceiling are enforced here; setting
 * either cap to `0` suppresses failed-auth rows entirely while keeping the
 * `admin_auth_failures_total` metric intact.
 */
export function shouldRecordAdminAuthFailure(
  sourceIp: string | null,
  now: number = Date.now(),
): boolean {
  const maxPerIp = getAuditAuthFailMaxPerIpPerMin()
  const maxGlobal = getAuditAuthFailMaxPerMin()
  if (maxPerIp <= 0 || maxGlobal <= 0) return false

  if (now - authFailGlobal.windowStart >= AUDIT_AUTH_FAIL_WINDOW_MS) {
    authFailGlobal = { windowStart: now, count: 0, suppressed: 0 }
  }
  if (authFailGlobal.count >= maxGlobal) {
    authFailGlobal.suppressed += 1
    if (authFailGlobal.suppressed === 1) {
      log.warn(
        { maxPerMin: maxGlobal },
        'throttling admin_auth_failed audit log writes (global per-minute cap reached)',
      )
    }
    return false
  }

  const key = sourceIp ?? 'unknown'
  const existing = authFailByIp.get(key)
  const bucket: ThrottleBucket =
    existing && now - existing.windowStart < AUDIT_AUTH_FAIL_WINDOW_MS
      ? existing
      : { windowStart: now, count: 0, suppressed: 0 }

  if (bucket.count >= maxPerIp) {
    bucket.suppressed += 1
    if (bucket.suppressed === 1) {
      log.warn(
        { sourceIp: key, maxPerIpPerMin: maxPerIp },
        'throttling admin_auth_failed audit log writes for source IP',
      )
    }
    // Refresh insertion order so active offenders stay tracked inside the cap.
    authFailByIp.delete(key)
    authFailByIp.set(key, bucket)
    return false
  }

  bucket.count += 1
  authFailGlobal.count += 1
  authFailByIp.delete(key)
  authFailByIp.set(key, bucket)

  if (authFailByIp.size > MAX_TRACKED_AUTH_FAIL_IPS) {
    for (const [trackedIp, trackedBucket] of authFailByIp) {
      if (now - trackedBucket.windowStart >= AUDIT_AUTH_FAIL_WINDOW_MS) {
        authFailByIp.delete(trackedIp)
      }
      if (authFailByIp.size <= MAX_TRACKED_AUTH_FAIL_IPS) break
    }
    while (authFailByIp.size > MAX_TRACKED_AUTH_FAIL_IPS) {
      const oldest = authFailByIp.keys().next().value
      if (oldest === undefined) break
      authFailByIp.delete(oldest)
    }
  }

  return true
}

/**
 * Logs an audit event for API key operations, admin credential operations,
 * and failed admin authentication attempts.
 *
 * Returns true when a row was written, false when suppressed by the
 * failed-auth throttle or when the database write failed.
 */
export async function logAuditEvent(
  action: AuditAction,
  options: {
    targetKeyId?: string
    adminId?: string
    adminName?: string
    req?: FastifyRequest
    details?: Record<string, unknown>
  },
): Promise<boolean> {
  const { targetKeyId, adminId, adminName, req, details } = options

  // `req.ip` honours Fastify's `trustProxy` setting. The X-Forwarded-For header
  // is deliberately NOT read here: it is client-supplied, so trusting it lets
  // whoever is being audited choose the address that is recorded against them.
  const sourceIp = req?.ip ?? null

  if (action === 'admin_auth_failed' && !shouldRecordAdminAuthFailure(sourceIp)) {
    return false
  }

  // Best effort by design. This runs AFTER the thing it records (a key or
  // credential was minted, rotated, or revoked), so throwing would turn a
  // committed change into a 500 — for a created secret, one whose plaintext the
  // caller never receives. A failure is logged at error level rather than
  // swallowed, so a missing audit table (e.g. an unapplied migration) is loud,
  // not silent.
  try {
    await prisma.auditLog.create({
      data: {
        action,
        targetKeyId,
        adminId,
        adminName,
        sourceIp,
        // Omitted rather than `null`: Prisma's JSON input type rejects a bare
        // null (it wants Prisma.JsonNull), and an omitted column is NULL anyway.
        ...(details ? { details: details as Prisma.InputJsonObject } : {}),
      },
    })
    return true
  } catch (err) {
    log.error({ err, action, targetKeyId, adminId }, 'failed to write audit log entry')
    return false
  }
}

/**
 * Retrieves recent audit logs, limited to the specified count.
 *
 * @param limit - Maximum number of entries to return (default: 100)
 * @returns Array of audit log entries
 */
export async function getAuditLogs(limit: number = 100) {
  return prisma.auditLog.findMany({
    orderBy: { timestamp: 'desc' },
    take: limit,
  })
}
