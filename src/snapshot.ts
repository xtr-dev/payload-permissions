// This module is imported by the browser entry as well as the server, so it must not
// import from `payload` or anything else that only runs in Node.

/** The capability that satisfies every check within the scope of the grant that holds it. */
export const WILDCARD = '*'

/** Lets its holder create, edit and delete roles. Always part of the capability union. */
export const MANAGE_ROLES = 'permissions:manage-roles'

/**
 * Lets its holder give roles and capabilities to users: globally when held globally,
 * and within one scope when held there.
 */
export const MANAGE_GRANTS = 'permissions:manage-grants'

/**
 * A user's effective capabilities in a form that survives JSON: what the `permissions`
 * field on the user document and the plugin's endpoint return, and what the client
 * provider works from.
 */
export interface PermissionsSnapshot {
  /** Capabilities held everywhere. A super user has `['*']` here. */
  global: string[]
  /** Collection slug of the scope document, then its id, then the capabilities held there. */
  scopes: Record<string, Record<string, string[]>>
  /** Scope type name to collection slug, so that `{ team: id }` can be looked up in `scopes`. */
  scopeTypes: Record<string, string>
  /** True when the user holds the wildcard globally or the host's `superAdmin` says so. */
  superUser: boolean
  /** The user the snapshot is for, or `null` when nobody is logged in. */
  user: { collection: string; id: number | string } | null
}

export interface SnapshotCheckOptions {
  /** Also pass when the capability is held in any scope at all. */
  anyScope?: boolean
  /** Also pass when the capability is held on this one document. */
  document?: { collection: string; id: number | string }
  /** Also pass when the capability is held in this scope, written as `{ <scope type>: id }`. */
  scope?: Record<string, number | string>
}

const emptySnapshot: PermissionsSnapshot = {
  global: [],
  scopes: {},
  scopeTypes: {},
  superUser: false,
  user: null,
}

/** The snapshot of somebody who holds nothing, used for anonymous visitors. */
export const anonymousSnapshot = (scopeTypes: Record<string, string> = {}): PermissionsSnapshot => ({
  ...emptySnapshot,
  scopeTypes,
})

const isSnapshot = (value: unknown): value is PermissionsSnapshot =>
  typeof value === 'object' &&
  value !== null &&
  Array.isArray((value as PermissionsSnapshot).global) &&
  typeof (value as PermissionsSnapshot).scopes === 'object' &&
  (value as PermissionsSnapshot).scopes !== null

const includes = (capabilities: unknown, capability: string): boolean =>
  Array.isArray(capabilities) && (capabilities.includes(WILDCARD) || capabilities.includes(capability))

/**
 * Whether a snapshot holds a capability. Anything that is not a snapshot (a user
 * document without the field, `undefined`) holds nothing, so callers fail closed.
 */
export const snapshotHas = (
  snapshot: unknown,
  capability: string,
  options: SnapshotCheckOptions = {},
): boolean => {
  if (!isSnapshot(snapshot)) {
    return false
  }
  if (includes(snapshot.global, capability)) {
    return true
  }
  if (options.scope) {
    for (const [type, id] of Object.entries(options.scope)) {
      const collection = snapshot.scopeTypes?.[type]
      if (collection && includes(snapshot.scopes[collection]?.[String(id)], capability)) {
        return true
      }
    }
  }
  if (options.document) {
    const { id, collection } = options.document
    if (includes(snapshot.scopes[collection]?.[String(id)], capability)) {
      return true
    }
  }
  if (options.anyScope) {
    for (const byId of Object.values(snapshot.scopes)) {
      for (const capabilities of Object.values(byId ?? {})) {
        if (includes(capabilities, capability)) {
          return true
        }
      }
    }
  }
  return false
}
