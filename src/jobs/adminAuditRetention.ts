import { longRunningDb } from '../db'
import { activeNetwork } from '../config'
import { createLogger } from '../logger'
import { getEnvironment } from '../environment'
import type { ScheduledJobDefinition } from './scheduledJob'

const log = createLogger('job:admin-audit-retention')

const JOB_NAME = 'admin-audit-retention'

/**
 * Minimum retention window for `audit_logs`, in days.
 *
 * Mirrors `MIN_RETENTION_DAYS` in `src/jobs/auditRetention.ts`: a 0-day or
 * negative window would erase the entire audit trail, so anything below the
 * floor logs an error and falls back to the 90-day default.
 */
export const MIN_AUDIT_LOG_RETENTION_DAYS = 1

/**
 * Default retention window for `audit_logs`, in days.
 *
 * Ninety days covers a standard incident-review window while preventing the
 * table from growing without bound (matching `ORACLE_PUBLICATION_RETENTION_DAYS`).
 */
export const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 90

/**
 * Resolves `AUDIT_LOG_RETENTION_DAYS` with the same floor semantics as
 * `src/jobs/auditRetention.ts`: unset/empty uses the 90-day default, and
 * non-numeric or sub-floor values log an error and fall back to the default
 * rather than throwing at module load or pruning the whole table.
 */
export function resolveAuditLogRetentionDays(rawValue: string | undefined): number {
  if (rawValue === undefined || rawValue.trim() === '') return DEFAULT_AUDIT_LOG_RETENTION_DAYS
  const days = Number(rawValue)
  if (!Number.isFinite(days)) {
    log.error(
      { env: 'AUDIT_LOG_RETENTION_DAYS', value: rawValue, defaultDays: DEFAULT_AUDIT_LOG_RETENTION_DAYS },
      'invalid retention window: not a number of days; falling back to the default',
    )
    return DEFAULT_AUDIT_LOG_RETENTION_DAYS
  }
  if (days < MIN_AUDIT_LOG_RETENTION_DAYS) {
    log.error(
      {
        env: 'AUDIT_LOG_RETENTION_DAYS',
        value: rawValue,
        days,
        minDays: MIN_AUDIT_LOG_RETENTION_DAYS,
        defaultDays: DEFAULT_AUDIT_LOG_RETENTION_DAYS,
      },
      'invalid retention window: below the minimum for this table; falling back to the default',
    )
    return DEFAULT_AUDIT_LOG_RETENTION_DAYS
  }
  return days
}

/** Configured retention window for `audit_logs`, in days. */
export const AUDIT_LOG_RETENTION_DAYS = resolveAuditLogRetentionDays(
  getEnvironment().AUDIT_LOG_RETENTION_DAYS,
)

/** Maximum rows removed by one DELETE statement during a retention run. */
export const AUDIT_LOG_PRUNE_BATCH_SIZE = 1_000

/** Maximum batches executed in a single run; any remainder drains on the next run. */
export const AUDIT_LOG_PRUNE_MAX_BATCHES = 100

/** Pause between consecutive delete batches, in milliseconds. */
export const AUDIT_LOG_PRUNE_BATCH_PAUSE_MS = 100

const FIRST_RUN_DELAY_MS = 60 * 1000
const RUN_EVERY_MS = 60 * 60 * 1000

export interface AuditLogPruneOptions {
  batchSize?: number
  maxBatches?: number
  batchPauseMs?: number
  sleep?: (ms: number) => Promise<void>
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

/**
 * Deletes `audit_logs` rows older than `retentionDays` in bounded batches.
 *
 * Uses `FOR UPDATE SKIP LOCKED` on the indexed `timestamp` column and pauses
 * between batches so concurrent admin requests and multi-instance prunes do
 * not contend for locks.
 */
export async function pruneOldAuditLogs(
  retentionDays: number = resolveAuditLogRetentionDays(getEnvironment().AUDIT_LOG_RETENTION_DAYS),
  options: AuditLogPruneOptions = {},
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays < MIN_AUDIT_LOG_RETENTION_DAYS) {
    throw new RangeError(
      `Audit log retention days must be at least ${MIN_AUDIT_LOG_RETENTION_DAYS}, got ${retentionDays}`,
    )
  }
  const batchSize = options.batchSize ?? AUDIT_LOG_PRUNE_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError('Audit log prune batch size must be a positive integer')
  }
  const maxBatches = options.maxBatches ?? AUDIT_LOG_PRUNE_MAX_BATCHES
  if (!Number.isSafeInteger(maxBatches) || maxBatches <= 0) {
    throw new RangeError('Audit log prune max batches must be a positive integer')
  }
  const batchPauseMs = options.batchPauseMs ?? AUDIT_LOG_PRUNE_BATCH_PAUSE_MS
  if (!Number.isFinite(batchPauseMs) || batchPauseMs < 0) {
    throw new RangeError('Audit log prune batch pause must be a non-negative number of milliseconds')
  }
  const sleep = options.sleep ?? defaultSleep

  let totalPruned = 0
  let batchNumber = 0
  let capped = false

  while (true) {
    if (batchNumber >= maxBatches) {
      capped = true
      break
    }
    if (batchNumber > 0 && batchPauseMs > 0) {
      await sleep(batchPauseMs)
    }

    const result = await longRunningDb.query(
      `WITH batch AS (
         SELECT ctid
         FROM audit_logs
         WHERE timestamp < NOW() - ($1 || ' days')::interval
         ORDER BY timestamp
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM audit_logs AS audit_rows
       USING batch
       WHERE audit_rows.ctid = batch.ctid`,
      [retentionDays, batchSize],
    )
    const pruned = result.rowCount ?? 0
    if (pruned === 0) break

    totalPruned += pruned
    batchNumber += 1
    log.info({ batch: batchNumber, rows: pruned, total: totalPruned, retentionDays }, 'pruned audit_logs retention batch')
  }

  if (capped) {
    log.warn(
      { maxBatches, totalPruned, retentionDays },
      'audit_logs prune hit the per-run batch cap; remaining expired rows will be pruned by the next run',
    )
  }

  return totalPruned
}

export const adminAuditRetentionJob: ScheduledJobDefinition = {
  name: JOB_NAME,
  queueName: `${activeNetwork}:${JOB_NAME}`,
  everyMs: RUN_EVERY_MS,
  firstRunDelayMs: FIRST_RUN_DELAY_MS,
  run: async () => {
    const retentionDays = resolveAuditLogRetentionDays(getEnvironment().AUDIT_LOG_RETENTION_DAYS)
    const pruned = await pruneOldAuditLogs(retentionDays)
    if (pruned > 0) {
      log.info({ pruned, retentionDays }, 'pruned audit_logs rows older than retention window')
    }
  },
}
