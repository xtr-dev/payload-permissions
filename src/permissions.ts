import type { Access, AccessArgs, CollectionSlug, FieldAccess, Payload, PayloadRequest, Where } from 'payload'

import type { PermissionsSnapshot, SnapshotCheckOptions } from './snapshot.js'

import { allOf, anyOf, firstOf } from './combinators.js'
import { MANAGE_GRANTS, MANAGE_ROLES, snapshotHas, WILDCARD } from './snapshot.js'

type DocumentID = number | string

/**
 * The four operations `crud` checks a capability of the same name for. Other action names
 * are allowed in a declaration, as capabilities the host checks itself.
 */
const CRUD_ACTIONS = ['create', 'read', 'update', 'delete'] as const
type CrudAction = (typeof CRUD_ACTIONS)[number]

interface CollectionDeclarationObject<TScope extends string = string> {
  /**
   * Action names; each becomes the capability `<slug>:<action>`. `perms.crud` closes the
   * operations among `create`, `read`, `update` and `delete` that are not listed here.
   */
  actions: readonly string[]
  /**
   * Capabilities of this collection that the creating user receives on the new document,
   * as a grant scoped to that document. Needs `documentGrants`.
   */
  creatorCapabilities?: readonly string[]
  /**
   * `false` leaves out the plugin's two hooks on the scope fields, which refuse, under
   * access control, a create in none of the scopes where the user holds
   * `<slug>:create`, and an update that puts the document in a scope where they do not
   * hold `<slug>:update`. Do that only when the collection's own access decides who may
   * write where, for instance by a rule the plugin cannot express.
   * @default true
   */
  scopeWriteChecks?: boolean
  /** Allows grants whose scope is one document of this collection. */
  documentGrants?: boolean
  /**
   * How a document belongs to scopes: scope type name to the name of the relationship
   * field on the document that holds the scope, or to several such fields. A field with
   * many values puts the document in each of them.
   */
  scopedBy?: { readonly [K in TScope]?: readonly string[] | string }
}

export type CollectionDeclaration<TScope extends string = string> =
  | CollectionDeclarationObject<TScope>
  | readonly string[]

export interface ScopeTypeDeclaration {
  /** The collection whose documents are the instances of this scope type. */
  collection: string
}

export interface GroupMembershipArgs {
  payload: Payload
  /** Present when the check was made with a request. */
  req?: PayloadRequest
  user: { [key: string]: unknown; collection: string; id: DocumentID }
}

/**
 * A collection whose documents can hold grants on behalf of their members, such as
 * `teams`. Exactly one of `userField`, `membersField` and `groupsOf` says who the
 * members are.
 */
export interface GroupDeclaration {
  /** The collection whose documents are the groups. */
  collection: string
  /**
   * Custom membership: the ids of the groups the user is in. Called once per request,
   * on the first check.
   */
  groupsOf?: (args: GroupMembershipArgs) => DocumentID[] | Promise<DocumentID[]>
  /**
   * The inverse of `groupsOf`, used by `usersWhere`: the ids of the users (of
   * `userCollection`) in any of these groups. Without it, `usersWhere` leaves out the
   * members of groups declared with `groupsOf`.
   */
  membersOf?: (args: {
    groupIDs: DocumentID[]
    payload: Payload
    userCollection: string
  }) => DocumentID[] | Promise<DocumentID[]>
  /** Name of a relationship field on the group document that lists its member users. */
  membersField?: string
  /** Name of a relationship field on the user document that lists the user's groups. */
  userField?: string
}

interface PermissionsDefinition<
  TCollections extends Record<string, CollectionDeclaration<keyof TScopes & string>>,
  TCustom extends readonly string[],
  TScopes extends Record<string, ScopeTypeDeclaration>,
> {
  /**
   * Capabilities per collection slug: a list of action names, or an object with
   * `actions` and the scope options. Only the collections listed here get any.
   *
   * `perms.crud(slug)` and the `enforce` option check `create`, `read`, `update` and
   * `delete` against the capability of that name, and refuse the ones left out of the
   * list to everyone except a super user. List all four on a collection whose documents
   * users create and delete.
   */
  collections?: TCollections
  /** Capabilities that do not belong to a collection, such as `reports:export`. */
  custom?: TCustom
  /**
   * Group types: collections whose documents can be the holder of a grant, so that
   * every member holds it. A group is who holds a grant; a scope is where it holds.
   * One collection can be declared as both.
   */
  groups?: Record<string, GroupDeclaration>
  /** Scope types: a name for each collection whose documents grants can be limited to. */
  scopes?: TScopes
}

type ActionsOf<TDeclaration> = TDeclaration extends readonly (infer TAction extends string)[]
  ? TAction
  : TDeclaration extends { actions: readonly (infer TAction extends string)[] }
    ? TAction
    : never

type CollectionCapability<TCollections> = {
  [K in keyof TCollections & string]: `${K}:${ActionsOf<TCollections[K]>}`
}[keyof TCollections & string]

/** The capability union of a `definePermissions` result: `InferCapability<typeof perms>`. */
export type InferCapability<TPermissions> =
  TPermissions extends Permissions<infer TCapability, string, string> ? TCapability : never

/** A grant as a resolver returns it. */
export interface Grant<TCapability extends string = string, TScope extends string = string> {
  /** Capabilities given directly. */
  capabilities?: readonly TCapability[]
  /** Keys of roles whose capabilities the grant includes. */
  roles?: readonly string[]
  /**
   * Where the grant counts: `{ <scope type>: id }`, `{ collection, id }` for one document
   * of a collection with `documentGrants`, or nothing for everywhere.
   */
  scope?: { collection: string; id: DocumentID } | { readonly [K in TScope]?: DocumentID } | null
}

interface GrantResolverArgs {
  payload: Payload
  /** Present when the check was made with a request. */
  req?: PayloadRequest
  user: { [key: string]: unknown; collection: string; id: DocumentID }
}

/**
 * A source of grants other than the plugin's own storage, such as a memberships
 * collection the host already has.
 */
export interface GrantResolver<TCapability extends string = string, TScope extends string = string> {
  /** The grants of one user. Called once per request, on the first check. */
  grantsFor: (
    args: GrantResolverArgs,
  ) => Grant<TCapability, TScope>[] | Promise<Grant<TCapability, TScope>[]>
  /**
   * Ids of the users in `userCollection` who hold one of `capabilities` directly or one
   * of the roles in `roleKeys`, in `scope` (or globally when `scope` is absent).
   * `usersWhere` calls it; without it the resolver's users are missing from that result.
   */
  holders?: (args: {
    capabilities: string[]
    payload: Payload
    roleKeys: string[]
    scope?: { collection: string; id: DocumentID }
    userCollection: string
  }) => DocumentID[] | Promise<DocumentID[]>
}

/** What the plugin tells the permissions object when it is added to a config. */
export interface PermissionsBinding {
  fields: { capabilities: string; effective: string; roles: string }
  /**
   * For each group collection declared with `membersField`: the user collection that
   * field points at.
   */
  memberCollections: Record<string, string>
  /** Slug of the grants collection, or `null` when the plugin does not store scoped grants. */
  grantsSlug: null | string
  onUnknownCapability: (info: { capabilities: string[]; payload: Payload; source: string }) => void
  resolvers: GrantResolver[]
  roleCacheTtlMs: number
  rolesSlug: string
  superAdmin?: (args: {
    payload: Payload
    req?: PayloadRequest
    user: Record<string, unknown>
  }) => boolean | Promise<boolean>
  userCollections: string[]
}

/** What a check is made for: a request, or a Payload instance and a user. */
export type CheckContext =
  | { payload: Payload; req?: PayloadRequest; user: unknown }
  | PayloadRequest

export interface HasOptions<TScope extends string = string> {
  /** Also pass when the capability is held in any scope. */
  anyScope?: boolean
  /** With `doc`: the collection the document belongs to. Defaults to the capability's own. */
  collection?: string
  /** Also pass when the capability is held in a scope this document maps to. */
  doc?: Record<string, unknown>
  /** Also pass when the capability is held in this scope. */
  scope?: { readonly [K in TScope]?: DocumentID }
}

export interface AccessOptions {
  /**
   * The collection whose scope mapping applies. Defaults to the collection in the
   * capability's name; needed when a custom capability guards a scoped collection.
   */
  collection?: string
}

interface RoleInfo {
  capabilities: string[]
  id: string
  key: string
}

export interface RoleCatalogue {
  byId: Map<string, RoleInfo>
  byKey: Map<string, RoleInfo>
  loadedAt: number
}

interface CatalogueState {
  current?: RoleCatalogue
  /** Raised by every invalidation, so that a load that started earlier is not stored. */
  generation: number
  inflight?: Promise<RoleCatalogue>
}

/** A user's capabilities, worked out once per request. */
export interface Effective {
  global: Set<string>
  /** Collection slug of the scope document, then its id as a string. */
  scoped: Map<string, Map<string, { capabilities: Set<string>; id: DocumentID }>>
  superUser: boolean
  user: { collection: string; id: DocumentID } | null
}

/**
 * What a user holds before the roles are looked up: the references to roles and the
 * capabilities named next to them, from the user document, the stored grants and the
 * grant resolvers. Reading it is what costs queries, so it is read once per request and
 * turned into an `Effective` with whichever copy of the roles a check asks for.
 */
interface Holdings {
  grants: Array<{
    capabilities: string[]
    /** How `roles` names its roles: stored grants by id, resolvers by key. */
    roleNames: 'byId' | 'byKey'
    roles: unknown
    /** `null` for a grant that counts everywhere. */
    scope: { collection: string; id: DocumentID } | null
  }>
  /** The `superAdmin` option accepted the user. Nothing else is read then. */
  superAdmin: boolean
  user: { collection: string; id: DocumentID } | null
}

interface NormalisedCollection {
  actions: readonly string[]
  scopeWriteChecks: boolean
  creatorCapabilities: readonly string[]
  documentGrants: boolean
  /** Pairs of scope collection slug and field name on the document. */
  scopeFields: Array<{ collection: string; field: string; type: string }>
  /** True when a grant scoped to a document of this collection covers that document. */
  selfScoped: boolean
}

/** The id inside a relationship value, whatever depth it was read at. */
export const relationID = (value: unknown): DocumentID | undefined => {
  if (typeof value === 'string' || typeof value === 'number') {
    return value
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    // A polymorphic relationship is `{ relationTo, value }`, where `value` is an id or a document.
    if ('relationTo' in record && 'value' in record) {
      return relationID(record.value)
    }
    if ('id' in record) {
      return relationID(record.id)
    }
  }
  return undefined
}

const relationIDs = (value: unknown): DocumentID[] =>
  (Array.isArray(value) ? value : [value])
    .map(relationID)
    .filter((id): id is DocumentID => id !== undefined)

const valueAtPath = (data: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (current, key) =>
        typeof current === 'object' && current !== null
          ? (current as Record<string, unknown>)[key]
          : undefined,
      data,
    )

/**
 * How many scopes an update may name where its user does not hold the capability. An
 * update may repeat the scopes its document is in already, and each of those the user
 * does not hold becomes a condition of the query that finds the document.
 */
const MAX_REPEATED_FOREIGN_SCOPES = 20

const isRequest = (context: CheckContext): context is PayloadRequest =>
  'payloadAPI' in context || 'context' in context

/**
 * The object that what is remembered for a request is kept under.
 *
 * The request object itself does not serve. Payload calls access functions with a proxy
 * of the request in several places (`isolateObjectProperty(req, 'transactionID')`: when
 * it validates the fields of a query, once per collection the query touches, and in
 * update and restore), and each proxy is another object, so everything remembered under
 * the request would be read again for each of them.
 *
 * The request's data loader is the key instead. Payload makes one for every request it
 * builds, for REST and GraphQL before the user is authenticated and for the Local API
 * before any hook runs, and never replaces it. A proxy passes it on from the request it
 * wraps, and a Local API call that is given the request keeps it. It is never shared
 * between two requests, which `req.context` can be: a caller may pass the same context
 * object to many Local API calls, and what one of them remembered there would be used
 * by all the later ones.
 *
 * A request without a data loader (an object built by hand) is its own key, as is a
 * context object that is not a request.
 */
const cacheKey = (context: CheckContext): object => {
  const req = isRequest(context) ? context : context.req
  if (!req) {
    return context
  }
  const loader: unknown = req.payloadDataLoader
  return typeof loader === 'object' && loader !== null ? loader : req
}

/**
 * The capability registry and every helper bound to it. Create one with
 * `definePermissions` and pass it to `permissionsPlugin`.
 */
export class Permissions<
  TCapability extends string = string,
  TScope extends string = string,
  TSlug extends string = string,
> {
  private binding?: PermissionsBinding
  private readonly catalogues = new WeakMap<Payload, CatalogueState>()
  /** Per request (or per context object): user key to the holdings being read. */
  private readonly holdings = new WeakMap<object, Map<string, Promise<Holdings>>>()
  private readonly known: Set<string>
  /** Per request (or per context object): user key to the effective set being computed. */
  private readonly memo = new WeakMap<object, Map<string, Promise<Effective>>>()
  /** Per request (or per context object): the roles as read from the database for it. */
  private readonly stored = new WeakMap<object, Promise<RoleCatalogue>>()

  /** Combine access functions; see the truth tables in docs/DESIGN.md. */
  readonly allOf = allOf
  readonly anyOf = anyOf
  /** Every capability except the wildcard, in declaration order. */
  readonly capabilities: readonly TCapability[]
  /** The declared collections, normalised. Read by the plugin. */
  readonly collections: ReadonlyMap<string, NormalisedCollection>
  readonly firstOf = firstOf
  /** The declared group types, keyed by collection slug. */
  readonly groups: ReadonlyMap<string, GroupDeclaration>
  /** Scope type name to collection slug. */
  readonly scopeTypes: Readonly<Record<string, string>>
  readonly wildcard = WILDCARD

  constructor(definition: {
    collections?: Record<string, CollectionDeclaration>
    custom?: readonly string[]
    groups?: Record<string, GroupDeclaration>
    scopes?: Record<string, ScopeTypeDeclaration>
  }) {
    const groups = new Map<string, GroupDeclaration>()
    for (const [type, declaration] of Object.entries(definition.groups ?? {})) {
      const ways = [declaration.userField, declaration.membersField, declaration.groupsOf]
      if (ways.filter((way) => way !== undefined).length !== 1) {
        throw new Error(
          `definePermissions: the group type "${type}" needs exactly one of userField, membersField and groupsOf.`,
        )
      }
      if (groups.has(declaration.collection)) {
        throw new Error(
          `definePermissions: the collection "${declaration.collection}" is declared as two group types.`,
        )
      }
      groups.set(declaration.collection, declaration)
    }
    this.groups = groups

    const scopeTypes: Record<string, string> = {}
    const scopeCollections = new Set<string>()
    for (const [type, declaration] of Object.entries(definition.scopes ?? {})) {
      if (type === 'collection' || type === 'id') {
        throw new Error(`definePermissions: a scope type cannot be named "${type}".`)
      }
      if (scopeCollections.has(declaration.collection)) {
        throw new Error(
          `definePermissions: the collection "${declaration.collection}" is declared as two scope types.`,
        )
      }
      scopeCollections.add(declaration.collection)
      scopeTypes[type] = declaration.collection
    }

    const capabilities: string[] = [MANAGE_ROLES, MANAGE_GRANTS]
    const collections = new Map<string, NormalisedCollection>()
    for (const [slug, declaration] of Object.entries(definition.collections ?? {})) {
      // `permissions:manage-roles` and `permissions:manage-grants` are built in. A
      // collection of this name would make them look like its own capabilities.
      if (slug === 'permissions') {
        throw new Error('definePermissions: a collection named "permissions" cannot be declared.')
      }
      const object: CollectionDeclarationObject = Array.isArray(declaration)
        ? { actions: declaration as readonly string[] }
        : (declaration as CollectionDeclarationObject)
      const scopeFields = Object.entries(object.scopedBy ?? {}).flatMap(([type, fields]) => {
        if (!(type in scopeTypes)) {
          throw new Error(
            `definePermissions: "${slug}" is scoped by "${type}", which is not a declared scope type.`,
          )
        }
        return (typeof fields === 'string' ? [fields] : (fields as readonly string[])).map(
          (field) => ({ type, collection: scopeTypes[type], field }),
        )
      })
      const own = object.actions.map((action) => `${slug}:${action}`)
      for (const capability of object.creatorCapabilities ?? []) {
        if (!own.includes(capability)) {
          throw new Error(
            `definePermissions: creatorCapabilities of "${slug}" lists "${capability}", which is not one of its capabilities.`,
          )
        }
      }
      if (object.creatorCapabilities?.length && !object.documentGrants) {
        throw new Error(`definePermissions: creatorCapabilities of "${slug}" needs documentGrants.`)
      }
      capabilities.push(...own)
      collections.set(slug, {
        actions: object.actions,
        scopeWriteChecks: object.scopeWriteChecks !== false,
        creatorCapabilities: object.creatorCapabilities ?? [],
        documentGrants: object.documentGrants === true,
        scopeFields,
        selfScoped: object.documentGrants === true || scopeCollections.has(slug),
      })
    }
    // A scope collection that is not declared still needs an entry: a grant in a team
    // covers the team document itself, for capabilities checked with `collection: 'teams'`.
    for (const collection of scopeCollections) {
      if (!collections.has(collection)) {
        collections.set(collection, {
          actions: [],
          scopeWriteChecks: false,
          creatorCapabilities: [],
          documentGrants: false,
          scopeFields: [],
          selfScoped: true,
        })
      }
    }
    capabilities.push(...(definition.custom ?? []))

    const duplicates = capabilities.filter((value, index) => capabilities.indexOf(value) !== index)
    if (duplicates.length > 0) {
      throw new Error(
        `definePermissions: these capabilities are declared more than once: ${duplicates.join(', ')}.`,
      )
    }
    if (capabilities.includes(WILDCARD)) {
      throw new Error('definePermissions: "*" is the wildcard and cannot be declared.')
    }

    this.capabilities = capabilities as TCapability[]
    this.known = new Set([...capabilities, WILDCARD])
    this.collections = collections
    this.scopeTypes = scopeTypes
  }

  // ---------------------------------------------------------------------------------
  // Wiring. The plugin calls these; application code has no reason to.
  // ---------------------------------------------------------------------------------

  /** Connects the helpers to the collections and options of one plugin call. */
  bind(binding: PermissionsBinding): void {
    this.binding = binding
  }

  private get bound(): PermissionsBinding {
    if (!this.binding) {
      throw new Error(
        'payload-permissions: this permissions object is not in use. Add permissionsPlugin(perms) to the plugins of the Payload config.',
      )
    }
    return this.binding
  }

  /** Whether the code defines this capability (the wildcard counts). */
  isKnown(capability: string): boolean {
    return this.known.has(capability)
  }

  /** The collections a grant's holder can come from besides the user collections. */
  groupCollections(): string[] {
    return [...this.groups.keys()]
  }

  /** The collections a grant's scope can point at: scope types and `documentGrants` collections. */
  scopeCollections(): string[] {
    const slugs = new Set<string>(Object.values(this.scopeTypes))
    for (const [slug, collection] of this.collections) {
      if (collection.documentGrants) {
        slugs.add(slug)
      }
    }
    return [...slugs]
  }

  /** Drops the cached roles of this instance, so that the next check loads them again. */
  invalidateRoles(payload: Payload): void {
    const state = this.catalogueState(payload)
    state.current = undefined
    state.inflight = undefined
    state.generation++
  }

  /**
   * Forgets the effective set computed for this request, after something changed that
   * the rest of the request should see (a grant written in a hook, for instance).
   */
  forget(context: CheckContext): void {
    const holder = cacheKey(context)
    this.memo.delete(holder)
    this.holdings.delete(holder)
    this.stored.delete(holder)

  }

  private catalogueState(payload: Payload): CatalogueState {
    let state = this.catalogues.get(payload)
    if (!state) {
      state = { generation: 0 }
      this.catalogues.set(payload, state)
    }
    return state
  }

  private async loadCatalogue(payload: Payload, req?: PayloadRequest): Promise<RoleCatalogue> {
    const { onUnknownCapability, rolesSlug } = this.bound
    const { docs } = await payload.find({
      collection: rolesSlug,
      depth: 0,
      overrideAccess: true,
      pagination: false,
      req,
    })
    const catalogue: RoleCatalogue = { byId: new Map(), byKey: new Map(), loadedAt: Date.now() }
    for (const doc of docs as unknown as Array<Record<string, unknown>>) {
      const stored = Array.isArray(doc.capabilities) ? doc.capabilities.map(String) : []
      const unknown = stored.filter((capability) => !this.known.has(capability))
      if (unknown.length > 0) {
        onUnknownCapability({ capabilities: unknown, payload, source: `role "${String(doc.key)}"` })
      }
      const info: RoleInfo = {
        id: String(doc.id),
        capabilities: stored.filter((capability) => this.known.has(capability)),
        key: String(doc.key),
      }
      catalogue.byId.set(info.id, info)
      catalogue.byKey.set(info.key, info)
    }
    return catalogue
  }

  /**
   * The roles, from this instance's copy when it is younger than `roleCacheTtlMs`.
   *
   * Inside a database transaction the roles are read through that transaction and the
   * result is not kept: it may contain writes that are later rolled back, and a load
   * outside the transaction would need a second connection while the first is held.
   */
  async roles(payload: Payload, req?: PayloadRequest): Promise<RoleCatalogue> {
    const state = this.catalogueState(payload)
    const ttl = this.bound.roleCacheTtlMs
    if (state.current && ttl > 0 && Date.now() - state.current.loadedAt < ttl) {
      return state.current
    }
    if (req?.transactionID !== undefined) {
      return this.loadCatalogue(payload, req)
    }
    if (!state.inflight) {
      const generation = state.generation
      const load = this.loadCatalogue(payload).then((catalogue) => {
        if (state.generation === generation) {
          state.current = catalogue
        }
        return catalogue
      })
      state.inflight = load
      const clear = () => {
        if (state.inflight === load) {
          state.inflight = undefined
        }
      }
      load.then(clear, clear)
    }
    return state.inflight
  }

  /**
   * The roles as the database has them, read once for this request (or context object)
   * and through the request's transaction when it has one. This is what decides a write
   * to roles, to a user's roles and capabilities, or to a grant.
   *
   * The instance's copy (`roles`) can be up to `roleCacheTtlMs` behind an edit made on
   * another instance. An ordinary check that answers from it is wrong for a few seconds.
   * A write that is allowed from it stores what the edited roles forbid, and stays
   * stored after the copy has caught up.
   */
  storedRoles(context: CheckContext): Promise<RoleCatalogue> {
    const req = isRequest(context) ? context : context.req
    const holder = cacheKey(context)
    let pending = this.stored.get(holder)
    if (!pending) {
      const state = this.catalogueState(context.payload)
      const generation = state.generation
      pending = this.loadCatalogue(context.payload, req).then((catalogue) => {
        // The instance's copy is brought up to date as well, unless the read went
        // through a transaction, whose writes may still be rolled back.
        if (req?.transactionID === undefined && state.generation === generation) {
          state.current = catalogue
        }
        return catalogue
      })
      this.stored.set(holder, pending)
      // A failed load must not be remembered: the next check should try again.
      pending.catch(() => this.stored.delete(holder))
    }
    return pending
  }

  /**
   * Whether a check of this capability reads the roles from the database. The two
   * built-in capabilities decide who may write roles and grants, so every check of
   * them does, wherever it is made: in the plugin's own access functions and in a
   * host's, such as the access on a group's membership field.
   */
  private decidesWrites(capability: string): boolean {
    return capability === MANAGE_ROLES || capability === MANAGE_GRANTS
  }

  // ---------------------------------------------------------------------------------
  // Resolution
  // ---------------------------------------------------------------------------------

  private addGrant(
    effective: Effective,
    scope: { collection: string; id: DocumentID } | null,
    capabilities: Iterable<string>,
  ): void {
    let target = effective.global
    if (scope) {
      let byId = effective.scoped.get(scope.collection)
      if (!byId) {
        byId = new Map()
        effective.scoped.set(scope.collection, byId)
      }
      let entry = byId.get(String(scope.id))
      if (!entry) {
        entry = { id: scope.id, capabilities: new Set() }
        byId.set(String(scope.id), entry)
      }
      target = entry.capabilities
    }
    for (const capability of capabilities) {
      // A stored string the code no longer defines grants nothing.
      if (this.known.has(capability)) {
        target.add(capability)
      }
    }
  }

  /** Turns the scope of a resolver's grant into a document reference; `undefined` means "skip". */
  private resolverScope(scope: Grant['scope']): { collection: string; id: DocumentID } | null | undefined {
    if (scope === undefined || scope === null) {
      return null
    }
    const record = scope as Record<string, unknown>
    if (typeof record.collection === 'string' && record.id !== undefined) {
      // A document reference is honoured only for collections that grants may point at.
      return this.scopeCollections().includes(record.collection)
        ? { id: record.id as DocumentID, collection: record.collection }
        : undefined
    }
    const entries = Object.entries(record).filter(([, id]) => id !== undefined && id !== null)
    if (entries.length !== 1 || !(entries[0][0] in this.scopeTypes)) {
      // An unknown scope type or an ambiguous scope must not widen into a global grant.
      return undefined
    }
    const id = relationID(entries[0][1])
    return id === undefined ? undefined : { id, collection: this.scopeTypes[entries[0][0]] }
  }

  /**
   * Reads what the user holds from the user document, the stored grants and the grant
   * resolvers, and asks the `superAdmin` option. This is the part of a check that
   * costs queries and calls the host's functions.
   */
  private async gather(payload: Payload, rawUser: unknown, req: PayloadRequest | undefined): Promise<Holdings> {
    const binding = this.bound
    const holdings: Holdings = { grants: [], superAdmin: false, user: null }
    if (typeof rawUser !== 'object' || rawUser === null) {
      return holdings
    }
    const user = rawUser as Record<string, unknown>
    const id = relationID(user.id)
    // A user object without `collection` (built by hand) is taken to be from the one
    // configured collection. With several, guessing could hand one collection's grants
    // to a user of another with the same id.
    const collection =
      typeof user.collection === 'string'
        ? user.collection
        : binding.userCollections.length === 1
          ? binding.userCollections[0]
          : undefined
    if (id === undefined || !collection || !binding.userCollections.includes(collection)) {
      return holdings
    }
    holdings.user = { id, collection }

    if (binding.superAdmin && (await binding.superAdmin({ payload, req, user })) === true) {
      holdings.superAdmin = true
      return holdings
    }

    // Capabilities named outside a role: on the user, on a grant, by a resolver. Those
    // the code does not define grant nothing (`addGrant` leaves them out) and are
    // reported with where they came from, since they are usually what a renamed or
    // removed capability left behind. A role's are reported when the roles are loaded.
    const named = (capabilities: unknown, source: string): string[] => {
      const list = Array.isArray(capabilities) ? capabilities.map(String) : []
      const unknown = list.filter((capability) => !this.known.has(capability))
      if (unknown.length > 0) {
        binding.onUnknownCapability({ capabilities: unknown, payload, source })
      }
      return list
    }

    holdings.grants.push({
      capabilities: named(user[binding.fields.capabilities], `user ${collection}/${String(id)}`),
      roleNames: 'byId',
      roles: user[binding.fields.roles],
      scope: null,
    })

    if (binding.grantsSlug) {
      // The holders whose grants count for this user: the user, and every group they
      // are a member of at this moment. Membership is read per request and never
      // cached, so leaving a group takes its grants away on the next request.
      const holders: Where[] = [
        { and: [{ 'holder.relationTo': { equals: collection } }, { 'holder.value': { equals: id } }] },
      ]
      for (const [groupCollection, groupIDs] of await this.groupsOf(payload, { ...user, id, collection }, req)) {
        if (groupIDs.length > 0) {
          holders.push({
            and: [
              { 'holder.relationTo': { equals: groupCollection } },
              { 'holder.value': { in: groupIDs } },
            ],
          })
        }
      }
      const { docs } = await payload.find({
        collection: binding.grantsSlug,
        depth: 0,
        overrideAccess: true,
        pagination: false,
        req,
        where: holders.length === 1 ? holders[0] : { or: holders },
      })
      for (const doc of docs as unknown as Array<Record<string, unknown>>) {
        const scope = doc.scope as { relationTo?: unknown; value?: unknown } | null | undefined
        const scopeID = relationID(scope?.value)
        // A stored grant always has a scope. One without (data edited by hand) is
        // skipped; treating it as global would turn a scoped grant into a global one.
        if (typeof scope?.relationTo !== 'string' || scopeID === undefined) {
          continue
        }
        holdings.grants.push({
          capabilities: named(doc.capabilities, `grant ${binding.grantsSlug}/${String(doc.id)}`),
          roleNames: 'byId',
          roles: doc.roles,
          scope: { id: scopeID, collection: scope.relationTo },
        })
      }
    }

    for (const [index, resolver] of binding.resolvers.entries()) {
      const grants = await resolver.grantsFor({ payload, req, user: { ...user, id, collection } })
      // Resolvers have no name: the position in `grantResolvers`, counted from 1.
      const source = `grant resolver ${index + 1} for user ${collection}/${String(id)}`
      for (const grant of grants) {
        const scope = this.resolverScope(grant.scope)
        if (scope === undefined) {
          continue
        }
        holdings.grants.push({
          capabilities: named(grant.capabilities, source),
          roleNames: 'byKey',
          roles: grant.roles,
          scope,
        })
      }
    }
    return holdings
  }

  /** Turns holdings into capabilities, with the given copy of the roles. */
  private async resolve(holdings: Holdings, loadRoles: () => Promise<RoleCatalogue>): Promise<Effective> {
    const effective: Effective = { global: new Set(), scoped: new Map(), superUser: false, user: holdings.user }
    if (holdings.superAdmin) {
      effective.superUser = true
      effective.global.add(WILDCARD)
      return effective
    }
    if (!holdings.user) {
      return effective
    }
    const catalogue = await loadRoles()
    for (const grant of holdings.grants) {
      const ofRoles = (Array.isArray(grant.roles) ? grant.roles : []).flatMap((entry) => {
        const lookup = grant.roleNames === 'byId' ? relationID(entry) : entry
        return catalogue[grant.roleNames].get(String(lookup))?.capabilities ?? []
      })
      this.addGrant(effective, grant.scope, [...ofRoles, ...grant.capabilities])
    }
    effective.superUser = effective.global.has(WILDCARD)
    return effective
  }

  /** The groups the user is a member of, per group collection. */
  private async groupsOf(
    payload: Payload,
    user: GroupMembershipArgs['user'],
    req?: PayloadRequest,
  ): Promise<Map<string, DocumentID[]>> {
    const memberships = new Map<string, DocumentID[]>()
    for (const [collection, group] of this.groups) {
      if (group.userField) {
        memberships.set(collection, relationIDs(valueAtPath(user, group.userField)))
      } else if (group.membersField) {
        // The field holds ids of one user collection. A user of another collection
        // with the same id is not a member.
        if (this.bound.memberCollections[collection] !== user.collection) {
          continue
        }
        const { docs } = await payload.find({
          collection,
          depth: 0,
          overrideAccess: true,
          pagination: false,
          req,
          select: {},
          where: { [group.membersField]: { equals: user.id } },
        })
        memberships.set(collection, relationIDs(docs))
      } else if (group.groupsOf) {
        memberships.set(collection, relationIDs(await group.groupsOf({ payload, req, user })))
      }
    }
    return memberships
  }

  /** The users of `userCollection` who are members of any of these groups, as `Where` branches and ids. */
  private async membersOf(
    payload: Payload,
    collection: string,
    groupIDs: DocumentID[],
    userCollection: string,
  ): Promise<{ branches: Where[]; ids: DocumentID[] }> {
    const group = this.groups.get(collection)
    if (!group || groupIDs.length === 0) {
      return { branches: [], ids: [] }
    }
    if (group.userField) {
      return { branches: [{ [group.userField]: { in: groupIDs } }], ids: [] }
    }
    if (group.membersField) {
      if (this.bound.memberCollections[collection] !== userCollection) {
        return { branches: [], ids: [] }
      }
      const { docs } = await payload.find({
        collection,
        depth: 0,
        overrideAccess: true,
        pagination: false,
        where: { id: { in: groupIDs } },
      })
      const ids = (docs as unknown as Array<Record<string, unknown>>).flatMap((doc) =>
        relationIDs(valueAtPath(doc, group.membersField as string)),
      )
      return { branches: [], ids }
    }
    return {
      branches: [],
      ids: (await group.membersOf?.({ groupIDs, payload, userCollection })) ?? [],
    }
  }

  /**
   * The effective capabilities of the context's user. Computed on the first call for a
   * request (or for a `{ payload, user }` object) and reused by every later check on it.
   *
   * With `stored`, the roles are read from the database for this request instead of
   * taken from the instance's copy; see `storedRoles`. A request that has such an
   * answer uses it for its other checks too.
   */
  effective(context: CheckContext, options: { stored?: boolean } = {}): Promise<Effective> {
    const req = isRequest(context) ? context : context.req
    const holder = cacheKey(context)
    const user = context.user as { collection?: unknown; id?: unknown } | null | undefined
    const userKey = user ? `${String(user.collection)}:${String(relationID(user.id))}` : 'anonymous'
    let byUser = this.memo.get(holder)
    if (!byUser) {
      byUser = new Map()
      this.memo.set(holder, byUser)
    }
    const memo = byUser
    const storedKey = `stored:${userKey}`
    const key = options.stored || memo.has(storedKey) ? storedKey : `copy:${userKey}`
    let pending = memo.get(key)
    if (!pending) {
      // The holdings are read once for the request and its user. An answer from the
      // stored roles and one from the instance's copy differ only in the roles.
      let byHolder = this.holdings.get(holder)
      if (!byHolder) {
        byHolder = new Map()
        this.holdings.set(holder, byHolder)
      }
      const read = byHolder
      let holdings = read.get(userKey)
      if (!holdings) {
        holdings = this.gather(context.payload, context.user, req)
        read.set(userKey, holdings)
        // A failed read must not be remembered: the next check should try again.
        holdings.catch(() => read.delete(userKey))
      }
      const gathered = holdings
      pending = gathered.then((held) =>
        this.resolve(
          held,
          key === storedKey ? () => this.storedRoles(context) : () => this.roles(context.payload, req),
        ),
      )
      memo.set(key, pending)
      // A failed load must not be remembered: the next check should try again.
      pending.catch(() => memo.delete(key))
    }
    return pending
  }

  private holdsGlobally(effective: Effective, capability: string): boolean {
    return effective.global.has(WILDCARD) || effective.global.has(capability)
  }

  /** Ids of the documents of `collection` that the user holds the capability on as a scope. */
  private heldIDs(effective: Effective, collection: string, capability: string): DocumentID[] {
    const ids: DocumentID[] = []
    for (const entry of effective.scoped.get(collection)?.values() ?? []) {
      if (entry.capabilities.has(WILDCARD) || entry.capabilities.has(capability)) {
        ids.push(entry.id)
      }
    }
    return ids
  }

  private holdsIn(effective: Effective, collection: string, id: DocumentID, capability: string): boolean {
    const entry = effective.scoped.get(collection)?.get(String(id))
    return Boolean(entry && (entry.capabilities.has(WILDCARD) || entry.capabilities.has(capability)))
  }

  private collectionOf(capability: string, options?: AccessOptions): string | undefined {
    if (options?.collection) {
      return options.collection
    }
    const separator = capability.lastIndexOf(':')
    const slug = separator > 0 ? capability.slice(0, separator) : undefined
    return slug && this.collections.has(slug) ? slug : undefined
  }

  /** The constraint that limits a scoped holder to the documents they hold the capability for. */
  private scopedWhere(
    effective: Effective,
    capability: string,
    slug: string,
    versions = false,
  ): undefined | Where {
    const collection = this.collections.get(slug)
    if (!collection) {
      return undefined
    }
    const branches: Where[] = []
    for (const { collection: scopeCollection, field } of collection.scopeFields) {
      const ids = this.heldIDs(effective, scopeCollection, capability)
      if (ids.length > 0) {
        // A version keeps the document's fields under `version`, and the document's id
        // in `parent`. Its own `id` is the id of the version.
        branches.push({ [versions ? `version.${field}` : field]: { in: ids } })
      }
    }
    if (collection.selfScoped) {
      const ids = this.heldIDs(effective, slug, capability)
      if (ids.length > 0) {
        branches.push({ [versions ? 'parent' : 'id']: { in: ids } })
      }
    }
    if (branches.length === 0) {
      return undefined
    }
    return branches.length === 1 ? branches[0] : { or: branches }
  }

  /**
   * The scopes that `data` names through the collection's scope fields, each with whether
   * the user holds the capability there. Fields that `data` does not set are left out.
   */
  private namedScopes(
    effective: Effective,
    capability: string,
    slug: string,
    data: unknown,
  ): Array<{ field: string; held: boolean; id: DocumentID }> {
    const named: Array<{ field: string; held: boolean; id: DocumentID }> = []
    for (const { collection, field } of this.collections.get(slug)?.scopeFields ?? []) {
      for (const id of relationIDs(valueAtPath(data, field))) {
        named.push({ id, field, held: this.holdsIn(effective, collection, id, capability) })
      }
    }
    return named
  }

  /** Whether a scoped holder covers this document, through a scope field or the document itself. */
  private documentInScope(
    effective: Effective,
    capability: string,
    slug: string,
    doc: unknown,
    id?: DocumentID,
  ): boolean {
    const collection = this.collections.get(slug)
    if (!collection) {
      return false
    }
    if (this.namedScopes(effective, capability, slug, doc).some((scope) => scope.held)) {
      return true
    }
    const documentID = id ?? relationID((doc as { id?: unknown } | null | undefined)?.id)
    return (
      collection.selfScoped &&
      documentID !== undefined &&
      this.holdsIn(effective, slug, documentID, capability)
    )
  }

  /**
   * Whether the user may create a document with this data: a global holder always, a
   * scoped holder when the data names at least one scope and they hold the capability
   * in every scope it names.
   *
   * The plugin asks this twice for a create: in create access, of the data the client
   * sent, and in a hook, of the document as it will be stored. The second answer is
   * as strict as the first. A field default or, on a duplicate, the copied document
   * can add a scope that the client did not name, and the new document must not land
   * in a scope where its creator may not create.
   */
  createAllowed(effective: Effective, capability: string, slug: string | undefined, data: unknown): boolean {
    if (!effective.user) {
      return false
    }
    if (this.holdsGlobally(effective, capability)) {
      return true
    }
    if (!slug) {
      return false
    }
    const named = this.namedScopes(effective, capability, slug, data)
    if (named.length === 0) {
      return false
    }
    return named.every((scope) => scope.held)
  }

  // ---------------------------------------------------------------------------------
  // Helpers for access control
  // ---------------------------------------------------------------------------------

  /**
   * Collection access for one capability: `true` for a global holder, a `Where` for a
   * holder in some scopes, `false` otherwise. On update, a scope that the incoming data
   * names and where the user does not hold the capability narrows the `Where` to the
   * documents that are in that scope already, so repeating a document's scope passes
   * and moving it into such a scope finds no document to write.
   *
   * When the capability is the declared `<slug>:create`, the create form applies (see
   * `canCreate`), because Payload reads a `Where` from create access as plain consent.
   */
  can(capability: TCapability, options?: AccessOptions): Access {
    const slug = this.collectionOf(capability, options)
    if (slug && capability === `${slug}:create`) {
      return this.canCreate(capability, options)
    }
    return this.scopedAccess(capability, slug, false)
  }

  /**
   * Access to the versions of a collection (`readVersions`) for one capability. It is
   * `can` with the constraint written for the versions collection, where a document's
   * fields are under `version` and its id is in `parent`. `can` itself must not be used
   * there: its constraint would compare version ids with document ids.
   */
  canReadVersions(capability: TCapability, options?: AccessOptions): Access {
    return this.scopedAccess(capability, this.collectionOf(capability, options), true)
  }

  private scopedAccess(capability: string, slug: string | undefined, versions: boolean): Access {
    return async ({ id, data, req }: AccessArgs) => {
      const effective = await this.effective(req, { stored: this.decidesWrites(capability) })
      if (!effective.user) {
        return false
      }
      if (this.holdsGlobally(effective, capability)) {
        return true
      }
      if (!slug) {
        return false
      }
      const where = this.scopedWhere(effective, capability, slug, versions)
      if (!where) {
        return false
      }
      // `data` is the incoming change on update. A scope it names where the user does
      // not hold the capability is harmless when the document is in that scope
      // already, and a move into somebody else's scope when it is not. Clients repeat
      // unchanged scope fields all the time (the admin panel saves the whole
      // document), so the answer cannot simply be "refused".
      //
      const foreign = data && !versions ? this.namedScopes(effective, capability, slug, data).filter((scope) => !scope.held) : []
      if (foreign.length === 0) {
        return where
      }
      // A request could name thousands of such scopes. No document a user works on is
      // in that many scopes they hold nothing in, so past the limit the answer is a
      // plain refusal, which costs no query.
      if (foreign.length > MAX_REPEATED_FOREIGN_SCOPES) {
        return false
      }
      // For an update of one document, the stored document says whether it carries
      // each such scope in the same field already.
      if (id !== undefined && id !== null) {
        const stored = await req.payload.findByID({
          id,
          collection: slug,
          depth: 0,
          disableErrors: true,
          overrideAccess: true,
          req,
          // A document in the trash is updated by the write that takes it out.
          trash: true,
        } as Parameters<typeof req.payload.findByID>[0])
        const carried =
          stored && foreign.every((scope) => relationIDs(valueAtPath(stored, scope.field)).map(String).includes(String(scope.id)))
        return carried ? where : false
      }
      // A bulk update names no document, and the plugin's own check on the scope
      // fields then judges each document it reaches against what that document holds.
      const collection = this.collections.get(slug)
      if (collection?.scopeWriteChecks && capability === `${slug}:update` && collection.actions.includes('update')) {
        return where
      }
      // Without that check the constraint has to say it: only documents that already
      // carry each such scope match, so the write reaches no document it would move.
      // Each scope is one more condition. For a field with many values the SQL adapters
      // of newer Payload versions ask all conditions of one stored value, so two of
      // them match no document there and the update is refused: the safe side.
      return { and: [where, ...foreign.map(({ id: scope, field }) => ({ [field]: { in: [scope] } }))] }
    }
  }

  /**
   * Create access for one capability. It returns a boolean, never a `Where`: a scoped
   * holder is allowed when the incoming data names at least one scope and they hold the
   * capability in each scope it names.
   *
   * Data that names no scope is not always a document without one. Payload asks without
   * any data for the permissions overview from which the admin panel decides whether to
   * show "Create New", a duplicate takes its scope from the copied document, and a field
   * default is filled in after access has been checked. For the declared
   * `<slug>:create` of a collection whose scope fields carry the plugin's own check,
   * a holder in at least one scope therefore passes here, and that check, which sees the
   * data as it will be stored, refuses the create that ends up in no scope of theirs.
   * A collection declared with `scopeWriteChecks: false` has no such check, so there the
   * answer stays `false`.
   */
  canCreate(capability: TCapability, options?: AccessOptions): Access {
    const slug = this.collectionOf(capability, options)
    return async ({ data, req }: AccessArgs) => {
      const effective = await this.effective(req, { stored: this.decidesWrites(capability) })
      if (this.createAllowed(effective, capability, slug, data)) {
        return true
      }
      const collection = slug ? this.collections.get(slug) : undefined
      return Boolean(
        slug &&
          collection &&
          effective.user &&
          collection.scopeWriteChecks &&
          capability === `${slug}:create` &&
          collection.actions.includes('create') &&
          this.namedScopes(effective, capability, slug, data).length === 0 &&
          collection.scopeFields.some(
            (field) => this.heldIDs(effective, field.collection, capability).length > 0,
          ),
      )
    }
  }

  /**
   * Field access for one capability. A scoped holder passes when the document at hand
   * (the stored one on read and update, the incoming data on create) is in a scope where
   * they hold the capability; a document that lacks its scope fields does not pass.
   */
  canField(capability: TCapability, options?: AccessOptions): FieldAccess {
    const slug = this.collectionOf(capability, options)
    return async ({ id, data, doc, req }) => {
      const effective = await this.effective(req, { stored: this.decidesWrites(capability) })
      if (!effective.user) {
        return false
      }
      if (this.holdsGlobally(effective, capability)) {
        return true
      }
      // On create there is no stored document (Payload passes an empty one), so the
      // incoming data is what places the new document in a scope.
      const stored = relationID((doc as { id?: unknown } | undefined)?.id) !== undefined
      return slug
        ? this.documentInScope(effective, capability, slug, stored ? doc : data, id)
        : false
    }
  }

  /**
   * The `access` of a collection: a function for each of `create`, `read`, `update`,
   * `delete` and `readVersions`, ready to spread into the collection config.
   *
   * An operation whose action the collection declares in `definePermissions` checks the
   * capability `<slug>:<action>`. An operation whose action is not declared is closed:
   * its function answers `false` for everyone except a super user (a holder of `*`
   * everywhere, or a user the `superAdmin` option accepts). Payload's own default would
   * let every logged-in user through, so a forgotten action would be an open one.
   * `readVersions` follows `read`, declared or not.
   *
   * To give one operation another rule, set it after the spread:
   * `access: { ...perms.crud('teams'), create: ({ req }) => Boolean(req.user) }`.
   *
   * `admin` and `unlock`, which Payload reads on auth collections only, are not set.
   */
  crud(slug: TSlug): Record<'readVersions' | CrudAction, Access> {
    const collection = this.collections.get(slug)
    if (!collection) {
      throw new Error(`perms.crud: "${slug}" is not declared in definePermissions.`)
    }
    const declared = (action: CrudAction) => collection.actions.includes(action)
    const access = (action: CrudAction): Access =>
      declared(action) ? this.can(`${slug}:${action}` as TCapability) : this.superUserOnly
    return {
      create: access('create'),
      delete: access('delete'),
      read: access('read'),
      // Versions hold the same data as the documents, so they are exactly as readable.
      readVersions: declared('read')
        ? this.canReadVersions(`${slug}:read` as TCapability)
        : this.superUserOnly,
      update: access('update'),
    }
  }

  /**
   * Access for an operation that no capability stands for. A grant can only contain
   * capabilities, so no role and no scoped grant opens it, the wildcard in a scope
   * included. A super user passes because a super user passes every check, whatever is
   * declared.
   */
  private readonly superUserOnly: Access = async ({ req }) => (await this.effective(req)).superUser

  /**
   * For `access.admin`, which must return a boolean. Passes for a global holder, and
   * with `anyScope` also for a holder in any scope.
   */
  adminAccess(
    capability: TCapability,
    options: { anyScope?: boolean } = {},
  ): (args: { req: PayloadRequest }) => Promise<boolean> {
    return ({ req }) => this.has(req, capability, { anyScope: options.anyScope })
  }

  /**
   * Whether the context's user holds the capability: globally, or in what `options`
   * names. Without options only a global holder passes.
   */
  async has(
    context: CheckContext,
    capability: TCapability,
    options: HasOptions<TScope> = {},
  ): Promise<boolean> {
    const effective = await this.effective(context, { stored: this.decidesWrites(capability) })
    if (!effective.user) {
      return false
    }
    if (this.holdsGlobally(effective, capability)) {
      return true
    }
    for (const [type, value] of Object.entries(options.scope ?? {})) {
      const collection = this.scopeTypes[type]
      const id = relationID(value)
      if (collection && id !== undefined && this.holdsIn(effective, collection, id, capability)) {
        return true
      }
    }
    if (options.doc) {
      const slug = this.collectionOf(capability, { collection: options.collection })
      if (slug && this.documentInScope(effective, capability, slug, options.doc)) {
        return true
      }
    }
    if (options.anyScope) {
      for (const collection of effective.scoped.keys()) {
        if (this.heldIDs(effective, collection, capability).length > 0) {
          return true
        }
      }
    }
    return false
  }

  /** Whether the user holds the wildcard globally or is the host's super admin. */
  async isSuperUser(context: CheckContext): Promise<boolean> {
    return (await this.effective(context)).superUser
  }

  /** The user's effective capabilities as plain data, for a server component or an endpoint. */
  async snapshot(context: CheckContext): Promise<PermissionsSnapshot> {
    const effective = await this.effective(context)
    const scopes: PermissionsSnapshot['scopes'] = {}
    for (const [collection, byId] of effective.scoped) {
      scopes[collection] = {}
      for (const [id, entry] of byId) {
        scopes[collection][id] = [...entry.capabilities]
      }
    }
    return {
      global: [...effective.global],
      scopes,
      scopeTypes: { ...this.scopeTypes },
      superUser: effective.superUser,
      user: effective.user,
    }
  }

  /**
   * Synchronous check on a user document, for places that get the user and cannot wait,
   * such as `admin.hidden`. It reads the `permissions` field the plugin adds to the
   * document, and holds nothing for a document without it.
   */
  userHas(user: unknown, capability: TCapability, options: SnapshotCheckOptions = {}): boolean {
    const field = this.binding?.fields.effective ?? 'permissions'
    return snapshotHas((user as null | Record<string, unknown> | undefined)?.[field], capability, options)
  }

  /** Synchronous `isSuperUser` on a user document; see `userHas`. */
  userIsSuperUser(user: unknown): boolean {
    const field = this.binding?.fields.effective ?? 'permissions'
    const snapshot = (user as null | Record<string, unknown> | undefined)?.[field]
    return snapshotHas(snapshot, WILDCARD) && (snapshot as PermissionsSnapshot).superUser === true
  }

  /**
   * For `admin.hidden`: hides the collection from users who hold the capability neither
   * globally nor in any scope. It affects navigation only; set `access` as well.
   */
  hidden(capability: TCapability): (args: { user: unknown }) => boolean {
    return ({ user }) => !this.userHas(user, capability, { anyScope: true })
  }

  /**
   * A `Where` on a user collection that matches the users who hold the capability:
   * through a role, directly, or (with `scope`) through a grant in that scope that they
   * or one of their groups hold. Users who pass only because of the `superAdmin` option
   * are not in it.
   */
  async usersWhere(
    payload: Payload,
    capability: TCapability,
    options: { collection?: string; scope?: { readonly [K in TScope]?: DocumentID } } = {},
  ): Promise<Where> {
    const binding = this.bound
    const userCollection = options.collection ?? binding.userCollections[0]
    const catalogue = await this.roles(payload)
    const holding = [...catalogue.byId.values()].filter(
      (role) => role.capabilities.includes(WILDCARD) || role.capabilities.includes(capability),
    )
    const roleIDs = holding.map((role) => this.storedID(payload, binding.rolesSlug, role.id))
    const capabilities = [capability, WILDCARD]

    const branches: Where[] = [{ [binding.fields.capabilities]: { in: capabilities } }]
    if (roleIDs.length > 0) {
      branches.push({ [binding.fields.roles]: { in: roleIDs } })
    }

    const scopes: Array<{ collection: string; id: DocumentID } | undefined> = [undefined]
    for (const [type, value] of Object.entries(options.scope ?? {})) {
      const id = relationID(value)
      if (this.scopeTypes[type] && id !== undefined) {
        scopes.push({ id, collection: this.scopeTypes[type] })
      }
    }
    const userIDs = new Set<DocumentID>()
    for (const scope of scopes) {
      if (scope && binding.grantsSlug) {
        const held: Where[] = [{ capabilities: { in: capabilities } }]
        if (roleIDs.length > 0) {
          held.push({ roles: { in: roleIDs } })
        }
        const { docs } = await payload.find({
          collection: binding.grantsSlug,
          depth: 0,
          overrideAccess: true,
          pagination: false,
          where: {
            and: [
              { 'scope.relationTo': { equals: scope.collection } },
              { 'scope.value': { equals: scope.id } },
              { or: held },
            ],
          },
        })
        // A grant's holder is a user or a group; a group stands for its members.
        const groupIDs = new Map<string, DocumentID[]>()
        for (const doc of docs as unknown as Array<{ holder?: { relationTo?: string } }>) {
          const id = relationID(doc.holder)
          const holderCollection = doc.holder?.relationTo
          if (id === undefined || !holderCollection) {
            continue
          }
          if (holderCollection === userCollection) {
            userIDs.add(id)
          } else if (this.groups.has(holderCollection)) {
            groupIDs.set(holderCollection, [...(groupIDs.get(holderCollection) ?? []), id])
          }
        }
        for (const [groupCollection, ids] of groupIDs) {
          const members = await this.membersOf(payload, groupCollection, ids, userCollection)
          branches.push(...members.branches)
          members.ids.forEach((id) => userIDs.add(id))
        }
      }
      for (const resolver of binding.resolvers) {
        const ids = await resolver.holders?.({
          capabilities,
          payload,
          roleKeys: holding.map((role) => role.key),
          scope,
          userCollection,
        })
        ids?.forEach((id) => userIDs.add(id))
      }
    }
    if (userIDs.size > 0) {
      branches.push({ id: { in: [...userIDs] } })
    }
    return branches.length === 1 ? branches[0] : { or: branches }
  }

  /** A role id as the database stores it: a number on SQL with default ids, a string elsewhere. */
  private storedID(payload: Payload, slug: string, id: string): DocumentID {
    const idType = payload.collections[slug]?.customIDType ?? payload.db.defaultIDType
    return idType === 'number' ? Number(id) : id
  }
}

/**
 * Declares the capabilities of an application and returns the object that checks them.
 *
 * Every capability is spelled out here: `<slug>:<action>` for each listed collection
 * and action, the `custom` strings, the two the plugin needs for itself
 * (`permissions:manage-roles`, `permissions:manage-grants`) and the wildcard `*`. The
 * helpers of the result accept only those strings, so a typo does not compile.
 */
export const definePermissions = <
  const TCollections extends Record<string, CollectionDeclaration<keyof TScopes & string>> = Record<
    never,
    never
  >,
  const TCustom extends readonly string[] = readonly [],
  const TScopes extends Record<string, ScopeTypeDeclaration> = Record<never, never>,
>(
  definition: PermissionsDefinition<TCollections, TCustom, TScopes>,
): Permissions<
  | CollectionCapability<TCollections>
  | TCustom[number]
  | typeof MANAGE_GRANTS
  | typeof MANAGE_ROLES
  | typeof WILDCARD,
  keyof TScopes & string,
  keyof TCollections & string
> => new Permissions(definition)
