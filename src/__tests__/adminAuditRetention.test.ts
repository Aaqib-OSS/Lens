import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }))

vi.mock('../db', () => ({
  prisma: {},
  pgPool: { query: mockQuery },
  longRunningDb: { query: mockQuery },
}))

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {},
}))

import {
  AUDIT_LOG_RETENTION_DAYS,
  DEFAULT_AUDIT_LOG_RETENTION_DAYS,
  MIN_AUDIT_LOG_RETENTION_DAYS,
  AUDIT_LOG_PRUNE_BATCH_SIZE,
  pruneOldAuditLogs,
  adminAuditRetentionJob,
} from '../jobs/adminAuditRetention'

describe('admin audit_logs retention', () => {
  beforeEach(() => {
    mockQuery.mockReset()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('defaults to 90 days with a 1-day minimum floor', () => {
    expect(DEFAULT_AUDIT_LOG_RETENTION_DAYS).toBe(90)
    expect(AUDIT_LOG_RETENTION_DAYS).toBe(90)
    expect(MIN_AUDIT_LOG_RETENTION_DAYS).toBe(1)
  })

  it('deletes expired audit_logs rows in bounded batches using FOR UPDATE SKIP LOCKED', async () => {
    mockQuery
      .mockResolvedValueOnce({ rowCount: 2 })
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rowCount: 0 })
    const sleep = vi.fn(async (_ms: number) => {})

    const pruned = await pruneOldAuditLogs(90, { batchSize: 2, batchPauseMs: 50, sleep })

    expect(pruned).toBe(3)
    expect(mockQuery).toHaveBeenCalledTimes(3)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toMatch(/DELETE FROM audit_logs AS audit_rows/)
    expect(sql).toMatch(/timestamp < NOW\(\) - \(\$1 \|\| ' days'\)::interval/)
    expect(sql).toMatch(/LIMIT \$2\s+FOR UPDATE SKIP LOCKED/)
    expect(params).toEqual([90, 2])
    // Pauses between batches, not before the first.
    expect(sleep).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(50)
  })

  it('stops at the per-run batch cap and leaves remaining rows for the next run', async () => {
    mockQuery.mockResolvedValue({ rowCount: 2 })

    const pruned = await pruneOldAuditLogs(30, { batchSize: 2, maxBatches: 2, batchPauseMs: 0 })

    expect(pruned).toBe(4)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it('rejects a retention window below the 1-day floor before querying', async () => {
    await expect(pruneOldAuditLogs(0)).rejects.toThrow(/at least 1/)
    await expect(pruneOldAuditLogs(-5)).rejects.toThrow(/at least 1/)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('rejects invalid batch options before querying', async () => {
    await expect(pruneOldAuditLogs(30, { batchSize: 0 })).rejects.toThrow(/batch size/)
    await expect(pruneOldAuditLogs(30, { maxBatches: 0 })).rejects.toThrow(/max batches/)
    await expect(pruneOldAuditLogs(30, { batchPauseMs: -1 })).rejects.toThrow(/batch pause/)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('honours AUDIT_LOG_RETENTION_DAYS in the scheduled job and falls back to 90 on invalid values', async () => {
    mockQuery.mockResolvedValue({ rowCount: 0 })

    vi.stubEnv('AUDIT_LOG_RETENTION_DAYS', '45')
    await adminAuditRetentionJob.run()
    expect(mockQuery.mock.calls[0][1]).toEqual([45, AUDIT_LOG_PRUNE_BATCH_SIZE])

    mockQuery.mockClear()
    vi.stubEnv('AUDIT_LOG_RETENTION_DAYS', '0')
    await adminAuditRetentionJob.run()
    expect(mockQuery.mock.calls[0][1]).toEqual([90, AUDIT_LOG_PRUNE_BATCH_SIZE])
  })
})
