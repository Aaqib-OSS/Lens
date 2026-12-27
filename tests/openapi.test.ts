import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance, RouteOptions } from 'fastify'
import YAML from 'js-yaml'
import { buildApp } from '../src/app'
import {
  INTERNAL_ROUTES,
  isInternalRoute,
  isUndocumentableOperation,
  isVersionedPath,
  toBarePath,
  toOpenApiPath,
  toVersionedPath,
} from '../src/openapi/coverage'
import { rewriteVersionedApiUrl } from '../src/api/versioning'
import { renderOpenApiJson } from '../scripts/generate-openapi'
import {
  extractQuestionIndex,
  renderQuestionIndexMarkdown,
  renderReadmeQuestionTable,
  validateQuestionCoverage,
} from '../scripts/generate-question-index'

// Keep OpenAPI example replay tests isolated from any real Postgres database.
vi.mock('../src/db', () => ({
  pgPool: {
    query: vi.fn().mockResolvedValue({ rows: [] }),
  },
  prisma: {
    pairConfig: { findMany: vi.fn().mockResolvedValue([]) },
    apiKey: { findUnique: vi.fn().mockResolvedValue(null) },
    pricePoint: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    poolSnapshot: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    priceAggregate: { findMany: vi.fn().mockResolvedValue([]) },
    ingestionGap: { findMany: vi.fn().mockResolvedValue([]) },
    webhook: { findMany: vi.fn().mockResolvedValue([]) },
    oracleComparison: { findMany: vi.fn().mockResolvedValue([]) },
    lendingRate: { findMany: vi.fn().mockResolvedValue([]) },
    venueDispersion: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  },
  // The real function answers null for every error but a full pool or a query
  // timeout, and such an error keeps its own status.
  databaseErrorReply: vi.fn().mockReturnValue(null),
}))

// Keep replayed GET examples (e.g. /book, /assets, /price) from dialing Horizon or RPC.
vi.mock('../src/network/clients', () => ({
  getHorizonServer: vi.fn(() => ({
    loadAccount: vi.fn().mockRejectedValue(new Error('mocked horizon')),
    assets: () => ({
      forCode: () => ({
        forIssuer: () => ({
          call: vi.fn().mockResolvedValue({ records: [] }),
        }),
      }),
    }),
    orderbook: () => ({
      limit: () => ({
        call: vi.fn().mockResolvedValue({ asks: [], bids: [] }),
      }),
    }),
    trades: () => ({
      forAssetPair: () => ({
        order: () => ({
          limit: () => ({
            call: vi.fn().mockResolvedValue({ records: [] }),
          }),
        }),
      }),
    }),
    liquidityPools: () => ({
      forAssets: () => ({
        limit: () => ({
          call: vi.fn().mockResolvedValue({ records: [] }),
        }),
      }),
    }),
  })),
  getRpcServer: vi.fn(() => ({
    simulateTransaction: vi.fn().mockRejectedValue(new Error('mocked rpc')),
  })),
  resetNetworkClients: vi.fn(),
}))

const specPath = fileURLToPath(new URL('../openapi.yaml', import.meta.url))
const jsonPath = fileURLToPath(new URL('../openapi.json', import.meta.url))

interface RegisteredRoute {
  method: string
  path: string
  /** The route's Fastify `config`, which is where access control is declared. */
  config: Record<string, unknown>
}

interface SpecParameter {
  $ref?: string
  name: string
  in: string
}

interface Spec {
  paths: Record<string, Record<string, unknown>>
  components: { parameters: Record<string, SpecParameter> }
}

let app: FastifyInstance
let registered: RegisteredRoute[]
let registeredPaths: Set<string>
let spec: Spec

/** The versioned path a registered route is documented under. */
function documentedPath(route: RegisteredRoute): string {
  return toVersionedPath(route.path)
}

beforeAll(async () => {
  registered = []
  // Boot the real app so the route list is exactly what the process exposes —
  // re-listing the routes here would drift and defeat the purpose.
  app = await buildApp({
    onRoute: (route: RouteOptions) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method]
      for (const method of methods) {
        // HEAD is auto-generated from GET and OPTIONS is framework-level;
        // neither needs its own OpenAPI operation.
        //
        // QUERY is the safe, idempotent alternative to POST that Mercurius
        // registers on /graphql. OpenAPI 3.0 has no `query` operation to
        // describe it with, and the operation itself is already documented
        // under POST /graphql — the method is a different transport for the
        // same thing, not a different endpoint.
        if (method === 'HEAD' || method === 'OPTIONS' || method === 'QUERY') continue
        registered.push({
          method,
          path: toOpenApiPath(route.url),
          config: (route.config ?? {}) as Record<string, unknown>,
        })
      }
    },
  })
  await app.ready()
  registeredPaths = new Set(registered.map(r => r.path))
  spec = YAML.load(readFileSync(specPath, 'utf8')) as Spec
})

afterAll(async () => {
  await app?.close()
})

describe('OpenAPI route coverage', () => {
  it('boots an app with routes to check', () => {
    expect(registered.length).toBeGreaterThan(20)
  })

  it('documents every non-internal route in openapi.yaml', () => {
    const missing = registered.filter(
      r => !isInternalRoute(r.path) && !(documentedPath(r) in spec.paths),
    )
    expect(missing, `Undocumented routes: ${JSON.stringify(missing.map(documentedPath))}`).toEqual([])
  })

  it('documents the HTTP method for every documented route', () => {
    const missing = registered.filter(
      r =>
        !isInternalRoute(r.path) &&
        // QUERY /graphql has no OpenAPI 3.0 operation key; see
        // UNDOCUMENTABLE_OPERATIONS. Matched on the bare path, which is how
        // the allow-list is written.
        !isUndocumentableOperation(r.method, r.path) &&
        !(r.method.toLowerCase() in (spec.paths[documentedPath(r)] ?? {})),
    )
    expect(missing, `Undocumented operations: ${JSON.stringify(missing)}`).toEqual([])
  })

  it('documents only versioned paths that map back to a registered route', () => {
    const phantom = Object.keys(spec.paths).filter(
      p => !isVersionedPath(p) || !registeredPaths.has(toBarePath(p)),
    )
    expect(phantom, `Documented but unregistered: ${JSON.stringify(phantom)}`).toEqual([])
  })

  it('documents only operations that are actually registered', () => {
    const registeredOperations = new Set(
      registered.map(r => `${r.method.toLowerCase()} ${documentedPath(r)}`),
    )
    const phantom: string[] = []
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const method of Object.keys(operations)) {
        if (!registeredOperations.has(`${method.toLowerCase()} ${path}`)) {
          phantom.push(`${method.toUpperCase()} ${path}`)
        }
      }
    }
    expect(phantom, `Documented but unregistered: ${JSON.stringify(phantom)}`).toEqual([])
  })

  it('declares the legacy REST access policy without marking any route public', () => {
    const routes = ["GET /usage","GET /usage/me","GET /impact/{assetA}/{assetB}","POST /pairs","GET /movers","GET /rates","GET /rates/{asset}","GET /correlation","GET /dispersion","GET /dispersion/{assetA}/{assetB}"]
    const scopedReads = new Set(routes.filter(route => route !== 'POST /pairs' && !route.startsWith('GET /usage')))
    for (const key of routes) {
      const route = registered.find(r => `${r.method} ${r.path}` === key)
      expect(route, key).toBeDefined()
      expect(route?.config.auth, key).toBe('api-key')
      expect(route?.config.public, key).not.toBe(true)
      expect(route?.config.scope, key).toBe(
        scopedReads.has(key) && process.env.LEGACY_READ_PRICES_SCOPE === 'true' ? 'read:prices' : undefined,
      )
    }
  })

  it('declares access control on every non-internal route', () => {
    // Access control lives in a route's options object, which is the easiest
    // thing to leave out when a handler is written straight after the path
    // string — and nothing fails when it is. Five routes lost their scope this
    // week in PRs about unrelated things, and /premium shipped without one.
    //
    // Every public route must say what it is: an API-key scope, an explicit
    // `public: true`, or the admin pair. Silence is not a policy.
    // #626 declares the prior legacy REST routes explicitly. The read-scope
    // cutover is operator-controlled; GraphQL remains the intentional exception.
    const UNDECLARED_LEGACY = new Set([
      // /graphql is deliberate: #623 enforces scope per field against
      // FIELD_SCOPES, because one route-level scope cannot express a document
      // that selects fields with different requirements.
      'GET /graphql',
      'POST /graphql',
    ])

    const undeclared = registered.filter(r => {
      if (isInternalRoute(r.path)) return false
      if (UNDECLARED_LEGACY.has(`${r.method} ${r.path}`)) return false
      const c = r.config
      return !('scope' in c) && c.public !== true && c.admin !== true && !('auth' in c)
    })

    expect(
      undeclared,
      `Routes with no scope, no public flag and no admin config: ${JSON.stringify(
        undeclared.map(r => `${r.method} ${r.path}`),
      )}`,
    ).toEqual([])
  })

  it('allow-lists only routes that are actually registered', () => {
    const stale = INTERNAL_ROUTES.filter(p => !registeredPaths.has(p))
    expect(stale, `Stale internal routes: ${JSON.stringify(stale)}`).toEqual([])
  })
})

describe('API versioning', () => {
  it('resolves every documented versioned path onto a registered bare alias', () => {
    const unrouted = Object.keys(spec.paths).filter(
      p => !registeredPaths.has(rewriteVersionedApiUrl({ url: p })),
    )
    expect(unrouted, `Versioned paths with no route: ${JSON.stringify(unrouted)}`).toEqual([])
  })

  it('keeps the unversioned alias registered for every versioned path', () => {
    const missing = Object.keys(spec.paths).filter(p => !registeredPaths.has(toBarePath(p)))
    expect(missing, `Missing aliases: ${JSON.stringify(missing)}`).toEqual([])
  })

  it('answers the unversioned alias identically and warns the caller', async () => {
    const versioned = await app.inject({ method: 'POST', url: '/v1/verify' })
    const alias = await app.inject({ method: 'POST', url: '/verify' })

    expect(alias.statusCode).toBe(versioned.statusCode)
    expect(alias.body).toBe(versioned.body)

    // The versioned request is not deprecated...
    expect(versioned.headers.deprecation).toBeUndefined()

    // ...the alias is, and it points at the successor path.
    expect(alias.headers.deprecation).toBe('true')
    expect(alias.headers.link).toContain('</v1/verify>')
    expect(alias.headers.link).toContain('rel="successor-version"')
  })
})

describe('generated openapi.json', () => {
  it('matches the committed file', () => {
    expect(renderOpenApiJson()).toBe(readFileSync(jsonPath, 'utf8'))
  })

  it('regenerates deterministically', () => {
    expect(renderOpenApiJson()).toBe(renderOpenApiJson())
  })
})

describe('Question-led route index', () => {
  it('assigns a plain-English question and non-elided example to every documented operation', () => {
    const entries = extractQuestionIndex()
    expect(entries.length).toBeGreaterThan(20)
    for (const entry of entries) {
      expect(entry.question).toBeTruthy()
      expect(entry.question.length).toBeGreaterThan(10)
      expect(entry.example).toBeTruthy()
      // Never elide addresses or parameters
      expect(entry.example).not.toContain('...')
      expect(entry.example).not.toContain('…')
      expect(entry.order).toBeGreaterThan(0)
      expect(entry.category).toBeTruthy()
    }
  })

  it('keeps every example to the path and the query parameters of its own operation', () => {
    // An answer does not show these mistakes: a wrong path can belong to another
    // route, and Lens ignores a query parameter that it does not know.
    for (const { method, openApiPath, example } of extractQuestionIndex()) {
      const [verb, target] = example.split(' ')
      const { pathname, searchParams } = new URL(target, 'http://localhost')
      const ownPath = toBarePath(openApiPath).replace(/\{\w+\}/g, '[^/]+')
      expect(verb, example).toBe(method)
      expect(pathname, example).toMatch(new RegExp(`^${ownPath}$`))

      const operation = spec.paths[openApiPath][method.toLowerCase()] as { parameters?: SpecParameter[] }
      const documented = (operation.parameters ?? [])
        .map(p => (p.$ref ? spec.components.parameters[p.$ref.split('/').pop()!] : p))
        .filter(p => p.in === 'query')
        .map(p => p.name)
      // Every route reads `network` (src/middleware/network.ts).
      const unknown = [...searchParams.keys()].filter(
        name => name !== 'network' && !documented.includes(name),
      )
      expect(unknown, `Undocumented query parameters in "${example}"`).toEqual([])
    }
  })

  it('covers every registered Fastify route under a plain-English question', () => {
    const nonInternalRegistered = registered.filter(r => !isInternalRoute(r.path))
    const missing: string[] = []
    for (const route of nonInternalRegistered) {
      // Routes register bare and `/v1/...` resolves onto them, but openapi.yaml
      // documents the versioned path — so the lookup has to go through
      // `documentedPath`, exactly as the other coverage checks here do. Reading
      // `spec.paths[route.path]` finds nothing and reports all 50 as missing.
      const op = spec.paths[documentedPath(route)]?.[route.method.toLowerCase()] as
        | Record<string, unknown>
        | undefined
      if (!op || !op['x-question'] || typeof op['x-question'] !== 'string' || !op['x-question'].trim()) {
        missing.push(`${route.method.toUpperCase()} ${route.path}`)
      }
    }
    expect(missing, `Registered routes missing a question: ${JSON.stringify(missing)}`).toEqual([])
  })

  it('fails when a route exists with no question', () => {
    const badSpec = {
      paths: {
        '/test/route': {
          get: {
            summary: 'A route with no question',
          },
        },
      },
    }
    const result = validateQuestionCoverage(badSpec)
    expect(result.missing).toContain('GET /test/route')
    expect(() => extractQuestionIndex(YAML.dump(badSpec))).toThrow(/Missing x-question on GET \/test\/route/)
  })

  it('assigns unique newcomer ordering (x-order) to every operation', () => {
    const entries = extractQuestionIndex()
    const orders = entries.map(e => e.order)
    expect(orders.length).toBeGreaterThan(20)
    const uniqueOrders = new Set(orders)
    expect(uniqueOrders.size).toBe(orders.length)
    const minOrder = Math.min(...orders)
    const maxOrder = Math.max(...orders)
    expect(minOrder).toBe(1)
    expect(maxOrder).toBe(orders.length)
  })

  it('committed docs/what-lens-knows.md matches the generated question index', () => {
    const committed = readFileSync(fileURLToPath(new URL('../docs/what-lens-knows.md', import.meta.url)), 'utf8')
    expect(committed).toBe(renderQuestionIndexMarkdown())
  })

  it('committed README.md question-led index table matches the generated table', () => {
    const committed = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8')
    const startMarker = '<!-- QUESTION_INDEX_START -->'
    const endMarker = '<!-- QUESTION_INDEX_END -->'
    expect(committed).toContain(startMarker)
    expect(committed).toContain(endMarker)
    const tableInReadme = committed.substring(
      committed.indexOf(startMarker) + startMarker.length,
      committed.indexOf(endMarker),
    ).trim()
    expect(tableInReadme).toBe(renderReadmeQuestionTable().trim())
  })

  it('regenerates docs/what-lens-knows.md deterministically', () => {
    expect(renderQuestionIndexMarkdown()).toBe(renderQuestionIndexMarkdown())
  })
})

describe('Documented GET examples', () => {
  let exampleApp: FastifyInstance

  beforeAll(async () => {
    // Without API keys and without a payment address, every GET example reaches
    // its own route instead of stopping at 401 or 402. Lens reads these settings
    // while the app is built, so they are put back right after. The scope switch
    // goes with the API keys: Lens does not start with it on and the keys off.
    vi.stubEnv('REQUIRE_API_KEY', 'false')
    vi.stubEnv('LEGACY_READ_PRICES_SCOPE', undefined)
    vi.stubEnv('ORACLE_PAYMENT_ADDRESS', undefined)
    vi.stubEnv('ORACLE_PAYMENT_ADDRESS_TESTNET', undefined)
    vi.stubEnv('ORACLE_PAYMENT_ADDRESS_MAINNET', undefined)
    try {
      exampleApp = await buildApp()
      await exampleApp.ready()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  afterAll(async () => {
    await exampleApp?.close()
  })

  /** The answer, when Lens refuses the request for the way it is written. */
  async function refusal(url: string): Promise<string | undefined> {
    const res = await exampleApp.inject({ method: 'GET', url })
    const answer = `${res.statusCode} ${res.body}`
    // A GraphQL query with mistakes gets no data, often with status 200. An error
    // of a resolver, such as a pair that is not watched, leaves `data` an object.
    if (url.startsWith('/graphql')) return res.json().data ? undefined : answer
    // STALE_DATA is about the stored prices of a watched pair, not the request.
    return res.statusCode === 400 && res.json().code !== 'STALE_DATA' ? answer : undefined
  }

  it('executes every documented GET x-example without refusing the request', async () => {
    // Extract dynamically from openapi.yaml so future GET examples are covered
    // automatically. POST and DELETE x-example entries omit request bodies
    // (e.g. "POST /pairs"), so they cannot be replayed standalone and are excluded.
    const getExamples = extractQuestionIndex().filter(e => e.method === 'GET')
    expect(getExamples.length).toBeGreaterThan(20)

    const refused: string[] = []
    for (const entry of getExamples) {
      // Only a refusal fails this test: the documented URL or query string itself
      // is malformed and rejected by the route's own validation. Other statuses
      // (401, 404, 5xx) are allowed because this test runs against a mocked/empty
      // database without live upstreams or credentials.
      const answer = await refusal(entry.example.slice(entry.example.indexOf(' ') + 1))
      if (answer) refused.push(`${entry.example} -> ${answer}`)
    }

    expect(refused, `Documented GET examples that Lens refuses:\n${refused.join('\n')}`).toEqual([])
  })

  it('counts a wrong parameter and a query with wrong fields as refused', async () => {
    // This route stands behind the API key and the payment, so its 400 also shows
    // that the examples get past both.
    expect(await refusal('/price/XLM/USDC/route?amount=none&network=testnet')).toMatch(/^400 /)

    const query = encodeURIComponent('{getPrice(assetA:"XLM",assetB:"USDC"){cost amount}}')
    expect(await refusal(`/graphql?query=${query}`)).toContain('"data":null')
  })
})
