import type { Access, AccessArgs, AccessResult, Where } from 'payload'

const isWhere = (result: AccessResult): result is Where => typeof result === 'object' && result !== null

/**
 * Logical OR of access functions: the user needs one of them.
 *
 * Any `true` gives `true`. Otherwise the `Where` results are joined with `or`, so a
 * document that matches any of them is allowed; a single one is returned as it is, and
 * none gives `false`. Unlike `firstOf`, a `Where` from an early function does not hide
 * the documents a later function would allow.
 */
export const anyOf =
  (...accesses: Access[]): Access =>
  async (args: AccessArgs) => {
    const constraints: Where[] = []
    for (const access of accesses) {
      const result = await access(args)
      if (result === true) {
        return true
      }
      if (isWhere(result)) {
        constraints.push(result)
      }
    }
    if (constraints.length === 0) {
      return false
    }
    return constraints.length === 1 ? constraints[0] : { or: constraints }
  }

/**
 * Logical AND of access functions: the user needs all of them.
 *
 * The first `false` gives `false` and the remaining functions are not called. `true`
 * adds no constraint. `Where` results are joined with `and`; a single one is returned
 * as it is, and none gives `true`. With no functions at all the result is `false`,
 * because an empty list is far more likely a mistake than a decision to allow everyone.
 */
export const allOf =
  (...accesses: Access[]): Access =>
  async (args: AccessArgs) => {
    if (accesses.length === 0) {
      return false
    }
    const constraints: Where[] = []
    for (const access of accesses) {
      const result = await access(args)
      if (isWhere(result)) {
        constraints.push(result)
      } else if (result !== true) {
        return false
      }
    }
    if (constraints.length === 0) {
      return true
    }
    return constraints.length === 1 ? constraints[0] : { and: constraints }
  }

/**
 * The first function that does not refuse decides: its `true` or `Where` is returned
 * and later functions are not called. Use it when an early rule should win outright.
 * When two rules can each return a `Where` and both should count, use `anyOf`.
 */
export const firstOf =
  (...accesses: Access[]): Access =>
  async (args: AccessArgs) => {
    for (const access of accesses) {
      const result = await access(args)
      if (result === true || isWhere(result)) {
        return result
      }
    }
    return false
  }
