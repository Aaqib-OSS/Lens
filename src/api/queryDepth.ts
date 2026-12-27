import {
  GraphQLError,
  Kind,
  type DocumentNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValidationContext,
  type ValidationRule,
} from 'graphql'
import { getEnvironment } from '../environment'

/** The deepest application selection in the current schema is three fields. */
export const DEFAULT_MAX_GRAPHQL_QUERY_DEPTH = 3

/** Reads the GraphQL selection-depth ceiling at server registration time. */
export function getMaxGraphQLQueryDepth(env: Record<string, string | undefined> = getEnvironment()): number {
  const raw = env.GRAPHQL_MAX_QUERY_DEPTH
  if (raw === undefined) return DEFAULT_MAX_GRAPHQL_QUERY_DEPTH

  // A bad value is a startup error: treating it as "no limit" would turn a
  // deployment typo into a security regression.
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error('GRAPHQL_MAX_QUERY_DEPTH must be a positive integer.')
  }

  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new Error('GRAPHQL_MAX_QUERY_DEPTH must be a positive integer.')
  }
  return value
}

export function selectedOperation(document: DocumentNode, operationName?: string | null): OperationDefinitionNode | undefined {
  const operations = document.definitions.filter(
    (definition): definition is OperationDefinitionNode => definition.kind === Kind.OPERATION_DEFINITION,
  )

  if (operationName) return operations.find(operation => operation.name?.value === operationName)
  return operations.length === 1 ? operations[0] : undefined
}

/** What a named fragment counts, by its name. */
type FragmentCount = (name: string) => number

/**
 * Counts every named fragment that the operation reaches. Each one is counted
 * once, after the fragments that are spread in it, and its count is used again
 * wherever it is spread. The specified GraphQL rules report fragments that
 * spread each other in a circle.
 */
function countFragments(
  context: ValidationContext,
  operation: OperationDefinitionNode,
  count: (selectionSet: SelectionSetNode, fragmentCount: FragmentCount) => number,
): FragmentCount {
  const counts = new Map<string, number>()
  const fragmentCount: FragmentCount = name => counts.get(name) ?? 0
  const opened = new Set<string>()
  const waiting = context.getFragmentSpreads(operation.selectionSet).map(spread => spread.name.value)

  for (let name = waiting.pop(); name !== undefined; name = waiting.pop()) {
    const fragment = context.getFragment(name)
    if (!fragment || counts.has(name)) continue

    if (opened.has(name)) {
      counts.set(name, count(fragment.selectionSet, fragmentCount))
      continue
    }

    // The fragments spread in this one come first, then its own turn.
    opened.add(name)
    waiting.push(name)
    for (const spread of context.getFragmentSpreads(fragment.selectionSet)) waiting.push(spread.name.value)
  }

  return fragmentCount
}

/** How a count reads in an error message. */
export function countText(count: number): string {
  return Number.isSafeInteger(count) ? String(count) : `more than ${Number.MAX_SAFE_INTEGER}`
}

/**
 * Returns the greatest number of field selections along any application-field
 * path. Fragment nodes themselves do not add depth; their selected fields do.
 * `rootFragmentDepth` is given for the selections at the operation root only.
 */
function selectionDepth(
  selectionSet: SelectionSetNode,
  fragmentDepth: FragmentCount,
  rootFragmentDepth?: FragmentCount,
): number {
  let maximum = 0

  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      // Full-schema introspection is exempt only at the operation root. A
      // mixed operation still has its application branch measured.
      if (rootFragmentDepth && (selection.name.value === '__schema' || selection.name.value === '__type')) continue

      const nested = selection.selectionSet ? selectionDepth(selection.selectionSet, fragmentDepth) : 0
      maximum = Math.max(maximum, 1 + nested)
      continue
    }

    if (selection.kind === Kind.INLINE_FRAGMENT) {
      maximum = Math.max(maximum, selectionDepth(selection.selectionSet, fragmentDepth, rootFragmentDepth))
      continue
    }

    maximum = Math.max(maximum, (rootFragmentDepth ?? fragmentDepth)(selection.name.value))
  }

  return maximum
}

/** A fragment is counted for the operation root, where introspection is exempt, and for everywhere else. */
function operationDepth(context: ValidationContext, operation: OperationDefinitionNode): number {
  const fragmentDepth = countFragments(context, operation, selectionDepth)
  const rootFragmentDepth = countFragments(context, operation, (selectionSet, atRoot) =>
    selectionDepth(selectionSet, fragmentDepth, atRoot))
  return selectionDepth(operation.selectionSet, fragmentDepth, rootFragmentDepth)
}

/**
 * Root fields that fan out into several network and database reads each:
 * `depth` reads every AMM pool snapshot plus a fee lookup per pool, `impact`
 * reads the same reserves, and `book` reads the Horizon order book and the
 * pool snapshots. `tvl` and `tvlHistory` scan price_points and pool_snapshots.
 * The other root fields that read data have a cost each in queryComplexity.ts.
 */
export const COSTLY_ROOT_FIELDS = ['depth', 'impact', 'book', 'tvl', 'tvlHistory'] as const

/**
 * How many costly root field selections one document may contain.
 *
 * The depth limit alone does not bound these: aliases let one document name the
 * same field many times (`a: book(...) b: book(...)`) without adding depth, so a
 * single request could otherwise trigger hundreds of Horizon and Postgres
 * round-trips. Five leaves room to compare several arguments in one round-trip
 * while keeping the worst case bounded.
 */
export const MAX_COSTLY_ROOT_FIELDS = 5

/**
 * Adds up what the root fields of an operation count, through aliases, inline
 * fragments and named fragments, whatever `@skip` and `@include` say.
 */
export function countRootFields(
  context: ValidationContext,
  operation: OperationDefinitionNode,
  fieldCount: (name: string) => number,
): number {
  const count = (selectionSet: SelectionSetNode, fragmentCount: FragmentCount): number => {
    let total = 0
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        // Every Field node counts, aliased or not: an alias is a separate
        // execution of the resolver, which is exactly what this bound is for.
        total += fieldCount(selection.name.value)
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        total += count(selection.selectionSet, fragmentCount)
      } else {
        total += fragmentCount(selection.name.value)
      }
    }
    return total
  }

  return count(operation.selectionSet, countFragments(context, operation, count))
}

/**
 * Caps how many costly root field selections one document may make, counting
 * aliases and fields reached through fragments. Rejected before any resolver
 * runs, so a request cannot multiply the cost of a single query with aliases.
 */
export function costlyRootFieldValidationRules(operationName?: string | null): ValidationRule[] {
  return [context => ({
    Document(node) {
      const operation = selectedOperation(node, operationName)
      // Missing or ambiguous operation names are reported by the specified
      // GraphQL rules with a more precise message.
      if (!operation) return false

      const requested = countRootFields(context, operation, name =>
        (COSTLY_ROOT_FIELDS as readonly string[]).includes(name) ? 1 : 0)
      if (requested > MAX_COSTLY_ROOT_FIELDS) {
        context.reportError(new GraphQLError(
          `Query selects ${countText(requested)} expensive fields (${COSTLY_ROOT_FIELDS.join(', ')}), ` +
          `which exceeds the maximum of ${MAX_COSTLY_ROOT_FIELDS} per request. Split it into several requests.`,
          { nodes: [operation] },
        ))
      }
      return false
    },
  })]
}

/**
 * Creates Mercurius-compatible validation rules for the requested operation.
 *
 * Depth is the maximum count of field selections from an operation root to a
 * leaf. Aliases, inline fragments, and fragment spreads do not count on their
 * own. A pure __schema or __type operation is exempt so GraphiQL's standard
 * introspection query keeps working; an operation with application selections
 * still measures those selections and cannot use introspection as a bypass.
 */
export function queryDepthValidationRules(
  maximumDepth: number,
  operationName?: string | null,
): ValidationRule[] {
  return [context => ({
    Document(node) {
      const operation = selectedOperation(node, operationName)
      // The specified GraphQL rules give a more precise error for missing or
      // ambiguous operation names and malformed documents.
      if (!operation) return false

      const requestedDepth = operationDepth(context, operation)
      if (requestedDepth > maximumDepth) {
        context.reportError(new GraphQLError(
          `Query depth ${requestedDepth} exceeds the maximum allowed depth of ${maximumDepth}.`,
          { nodes: [operation] },
        ))
      }
      return false
    },
  })]
}
