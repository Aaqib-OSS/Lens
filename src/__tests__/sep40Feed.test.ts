/**
 * `ContractSep40Feed.report`, when a write ends without a confirmed result.
 *
 * The SDK signs a transaction, sends it and then asks for its result, and each
 * of these steps can throw. A stand-in for the SDK's client throws at the step
 * under test, so nothing here needs a network.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { contract, Keypair, StrKey } from '@stellar/stellar-sdk'

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

vi.mock('../logger', () => ({ createLogger: () => log }))

import { ContractSep40Feed, type ReportInput } from '../publish/onchain'

const TX_HASH = 'ab'.repeat(32)

const INPUT: ReportInput = {
  asset: { kind: 'other', symbol: 'XLM' },
  price: 5_000_000_000_000n,
  timestamp: 1_760_000_400,
  venues: ['SDEX'],
}

/** A feed on a contract client whose `report` method is the given one. */
function feedWith(report: () => Promise<unknown>) {
  vi.spyOn(contract.Client, 'from').mockResolvedValue({ report } as never)
  return new ContractSep40Feed('testnet', StrKey.encodeContract(Buffer.alloc(32)), Keypair.random().secret())
}

describe('ContractSep40Feed.report without a confirmed result', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps the hash of a signed transaction in the error and in the log', async () => {
    const tx = {
      signed: undefined as { hash(): Buffer } | undefined,
      async signAndSend() {
        tx.signed = { hash: () => Buffer.from(TX_HASH, 'hex') }
        throw new Error('the status request failed')
      },
    }
    await expect(feedWith(async () => tx).report(INPUT)).rejects.toMatchObject({
      name: 'FeedWriteError',
      txHash: TX_HASH,
    })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ txHash: TX_HASH }), expect.any(String))
  })

  it.each([
    ['simulated', async () => { throw new Error('the simulation failed') }],
    ['signed', async () => ({ signAndSend: async () => { throw new Error('the signature failed') } })],
  ])('has no hash when the transaction could not be %s', async (_step, report) => {
    await expect(feedWith(report).report(INPUT)).rejects.toMatchObject({ name: 'FeedWriteError', txHash: null })
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ txHash: null }), expect.any(String))
  })
})
