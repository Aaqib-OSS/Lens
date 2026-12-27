import { GraphQLError, type ValidationRule } from 'graphql'
import { getEnvironment } from '../environment'
import { countRootFields, countText, selectedOperation } from './queryDepth'

/**
 * What one selection of a root field costs.
 *
 * Every root field that reads the cache, the database or the network has its
 * cost here, except COSTLY_ROOT_FIELDS (queryDepth.ts), which have a limit of
 * their own. A field that is not in the table costs nothing.
 */
export const GRAPHQL_FIELD_COSTS: Readonly<Record<string, number>> = {
  getPrice: 10,
  getBestRoute: 10,
  getPriceHistory: 10,
  pairs: 10,
  oracle: 10,
  screener: 10,
  volumes: 10,
  spreads: 10,
}

/** Room for ten of the fields above in one document. */
export const DEFAULT_MAX_GRAPHQL_QUERY_COST = 100

/** Reads the maximum cost at server registration time. A bad value is a startup error. */
export function getMaxGraphQLQueryCost(env: Record<string, string | undefined> = getEnvironment()): number {
  const raw = env.GRAPHQL_MAX_QUERY_COST
  if (raw === undefined) return DEFAULT_MAX_GRAPHQL_QUERY_COST

  const value = Number(raw)
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error('GRAPHQL_MAX_QUERY_COST must be a positive integer.')
  }
  return value
}

/** Refuses an operation whose root fields together cost more than the maximum, before any resolver runs. */
export function queryCostValidationRules(maximumCost: number, operationName?: string | null): ValidationRule[] {
  return [context => ({
    Document(node) {
      const operation = selectedOperation(node, operationName)
      // Missing or ambiguous operation names are reported by the specified
      // GraphQL rules with a more precise message.
      if (!operation) return false

      const cost = countRootFields(context, operation, name =>
        Object.hasOwn(GRAPHQL_FIELD_COSTS, name) ? GRAPHQL_FIELD_COSTS[name] : 0)
      if (cost > maximumCost) {
        context.reportError(new GraphQLError(
          `Query costs ${countText(cost)}, which exceeds the maximum of ${maximumCost} per request. ` +
          'Split it into several requests.',
          { nodes: [operation] },
        ))
      }
      return false
    },
  })]
}
