import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { buildSchema, parse } from 'graphql'

// The real GraphQL registration and request lifecycle. Everything a resolver
// reads from is a mock, so a test can tell whether anything was read.
vi.mock('../redis', () => ({ getCachedPrice: vi.fn() }))
vi.mock('../db', () => ({ pgPool: { query: vi.fn() } }))
vi.mock('../aggregator/vwap', () => ({ getAggregatedPrice: vi.fn() }))
vi.mock('../aggregator/bestRoute', () => ({ getBestRoute: vi.fn() }))
vi.mock('../config', () => {
  const pairs = [{
    assetA: { code: 'XLM' },
    assetB: { code: 'USDC' },
    pairKey: 'USDC/XLM',
  }]
  return {
    activeNetwork: 'testnet',
    config: { pairs },
    getNetworkConfig: () => ({ pairs }),
  }
})
vi.mock('../ingest/oracles/reflector', () => ({ reflectorOracleAdapter: {} }))
vi.mock('../services/oracleComparison', () => ({ compareOracles: vi.fn() }))

import { registerGraphQL, schema as codeSchema } from '../api/graphql'
import { getMaxGraphQLQueryCost, DEFAULT_MAX_GRAPHQL_QUERY_COST, GRAPHQL_FIELD_COSTS } from '../api/queryComplexity'
import { COSTLY_ROOT_FIELDS, countText } from '../api/queryDepth'
import { getAggregatedPrice } from '../aggregator/vwap'
import { getBestRoute } from '../aggregator/bestRoute'
import { pgPool } from '../db'
import { getCachedPrice } from '../redis'
import { compareOracles } from '../services/oracleComparison'

const READERS = [getCachedPrice, getAggregatedPrice, getBestRoute, compareOracles, pgPool.query]

const prices = (count: number) =>
  Array.from({ length: count }, (_, index) => `p${index}: getPrice(assetA: "XLM", assetB: "USDC") { price }`).join('\n')

async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  await registerGraphQL(app)
  await app.ready()
  return app
}

async function post(
  app: FastifyInstance,
  query: string,
  options: { operationName?: string; variables?: Record<string, unknown> } = {},
) {
  const response = await app.inject({ method: 'POST', url: '/graphql', payload: { query, ...options } })
  return { statusCode: response.statusCode, body: response.json() }
}

/** The answer names the cost and the limit, and no reader was called. */
function expectRefused(response: Awaited<ReturnType<typeof post>>, cost: number, maximum = 100) {
  expect(response.statusCode).toBe(400)
  expect(response.body.data).toBeNull()
  expect(response.body.errors.map((error: { message: string }) => error.message)).toEqual([
    `Query costs ${cost}, which exceeds the maximum of ${maximum} per request. Split it into several requests.`,
  ])
  for (const reader of READERS) expect(reader).not.toHaveBeenCalled()
}

describe('GraphQL query cost limit', () => {
  let app: FastifyInstance

  beforeEach(async () => {
    delete process.env.GRAPHQL_MAX_QUERY_COST
    vi.clearAllMocks()
    vi.mocked(getCachedPrice).mockResolvedValue(JSON.stringify({ price: 0.1234 }))
    app = await buildServer()
  })

  afterEach(async () => {
    await app.close()
  })

  it('answers one getPrice and reads it once', async () => {
    const response = await post(app, `{ ${prices(1)} }`)

    expect(response.statusCode).toBe(200)
    expect(response.body).toEqual({ data: { p0: { price: 0.1234 } } })
    expect(getCachedPrice).toHaveBeenCalledTimes(1)
  })

  it('refuses fifty aliased getPrice selections before anything is read', async () => {
    expectRefused(await post(app, `{ ${prices(50)} }`), 500)
  })

  it('counts the operation that operationName selects', async () => {
    const document = `
      query One { ${prices(1)} }
      query Fifty { ${prices(50)} }
    `
    expectRefused(await post(app, document, { operationName: 'Fifty' }), 500)

    const one = await post(app, document, { operationName: 'One' })
    expect(one.body).toEqual({ data: { p0: { price: 0.1234 } } })
    expect(getCachedPrice).toHaveBeenCalledTimes(1)
  })

  it('counts a selection whatever @include and @skip say', async () => {
    const included = `query Q($on: Boolean = true) { ... @include(if: $on) { ${prices(50)} } }`
    expectRefused(await post(app, included), 500)
    expectRefused(await post(app, included, { variables: { on: false } }), 500)
    expectRefused(await post(app, `{ ... @skip(if: true) { ${prices(11)} } }`), 110)
  })

  it('counts a named fragment each time it is spread, with the fragments inside it', async () => {
    expectRefused(await post(app, `
      { ...Outer ... { ...Outer } }
      fragment Outer on Query { ...Prices ... on Query { pairs { pairKey } } }
      fragment Prices on Query { ${prices(5)} }
    `), 120)
  })

  it('answers an operation that costs exactly the maximum and refuses one selection more', async () => {
    const response = await post(app, `{ listPairs __typename ${prices(10)} }`)
    expect(response.statusCode).toBe(200)
    expect(Object.keys(response.body.data)).toHaveLength(12)
    expect(getCachedPrice).toHaveBeenCalledTimes(10)

    vi.mocked(getCachedPrice).mockClear()
    expectRefused(await post(app, `{ listPairs __typename ${prices(11)} }`), 110)
  })

  it('adds the costs of different fields together', async () => {
    expectRefused(await post(app, `{
      ${prices(3)}
      getPrice(assetA: "XLM", assetB: "USDC") { price }
      getBestRoute(assetA: "XLM", assetB: "USDC", amount: 1) { route }
      getPriceHistory(assetA: "XLM", assetB: "USDC", window: "1h") { bucket }
      pairs { pairKey }
      oracle(asset: "XLM") { status }
      screener { hasMore }
      volumes(asset: "XLM") { status }
      spreads(asset: "XLM") { window }
    }`), 110)
  })

  it('answers a query that is not GraphQL text with 400 and reads nothing', async () => {
    const syntaxTree = JSON.stringify(parse(`{ ${prices(1)} }`))
    for (const query of [syntaxTree, '{}', 'null']) {
      const response = await post(app, query)
      expect(response.statusCode, query).toBe(400)
      expect(response.body, query).toEqual({
        data: null,
        errors: [{ message: 'The query must be GraphQL text.', extensions: { code: 'INVALID_INPUT' } }],
      })
    }
    // A query that arrives as an object, as it can over WebSocket, gets the same answer.
    await expect(app.graphql(JSON.parse(syntaxTree))).rejects.toThrow('The query must be GraphQL text.')

    for (const reader of READERS) expect(reader).not.toHaveBeenCalled()
  })

  it('uses the default, takes GRAPHQL_MAX_QUERY_COST and does not start with a bad value', async () => {
    expect(getMaxGraphQLQueryCost({})).toBe(DEFAULT_MAX_GRAPHQL_QUERY_COST)
    for (const value of ['', '0', '-1', '2.5', 'many', '9007199254740992']) {
      expect(() => getMaxGraphQLQueryCost({ GRAPHQL_MAX_QUERY_COST: value }), value).toThrow(
        'GRAPHQL_MAX_QUERY_COST must be a positive integer.',
      )
    }

    process.env.GRAPHQL_MAX_QUERY_COST = '20'
    const smallApp = await buildServer()
    expectRefused(await post(smallApp, `{ ${prices(3)} }`), 30, 20)
    expect((await post(smallApp, `{ ${prices(2)} }`)).statusCode).toBe(200)
    await smallApp.close()

    process.env.GRAPHQL_MAX_QUERY_COST = 'many'
    const invalidApp = Fastify({ logger: false })
    await expect(registerGraphQL(invalidApp)).rejects.toThrow('GRAPHQL_MAX_QUERY_COST must be a positive integer.')
    await invalidApp.close()
  })

  it('writes a count in full as long as it is exact', () => {
    expect(countText(110)).toBe('110')
    expect(countText(2 ** 60)).toBe('more than 9007199254740991')
  })

  it('has a cost, a limit of its own or a reason to be free for every root field of the schema', () => {
    // Root fields that cost nothing, and why.
    const free = {
      listPairs: 'the watched pairs are in memory',
      priceUpdated: 'waits for the next price and reads nothing itself',
    }

    const parsed = buildSchema(codeSchema)
    const rootFields = [parsed.getQueryType(), parsed.getMutationType(), parsed.getSubscriptionType()]
      .flatMap(type => Object.keys(type?.getFields() ?? {}))

    expect(
      [...Object.keys(GRAPHQL_FIELD_COSTS), ...COSTLY_ROOT_FIELDS, ...Object.keys(free)].sort(),
      'each root field stands once: in GRAPHQL_FIELD_COSTS, in COSTLY_ROOT_FIELDS or above with a reason',
    ).toEqual(rootFields.sort())
  })
})
