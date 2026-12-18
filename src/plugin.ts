import type {
  Access,
  CollectionBeforeValidateHook,
  CollectionConfig,
  CollectionSlug,
  Config,
  Field,
  FieldHook,
  Payload,
  PayloadRequest,
  Where,
} from 'payload'

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { APIError, createLocalReq } from 'payload'

import type { PermissionMessages } from './messages.js'
import type { Effective, GrantResolver, Permissions } from './permissions.js'

import { defaultMessages } from './messages.js'
import { relationID } from './permissions.js'
import { OWN_COMPUTED_FIELD, queryGuard } from './queryGuard.js'
import { anonymousSnapshot, MANAGE_GRANTS, MANAGE_ROLES, WILDCARD } from './snapshot.js'

type DocumentID = number | string

export interface SystemRole<TCapability extends string = string> {
  /** The capabilities the role is created with. */
  capabilities: readonly TCapability[]
  /**
   * The capabilities come from here on every start, and a write that changes them is
   * refused. Without it, the role is created once and then belongs to the admins.
   */
  codeOwned?: boolean
  description?: string
  /** The stable identifier of the role. It cannot be changed or deleted while declared here. */
  key: string
  label?: string
  /** The role must keep the wildcard, so that nobody can lock every administrator out by one edit. */
  protected?: boolean
}

/** What `onChange` receives after roles or grants changed. */
export interface PermissionChangeEvent {
  /** The document after the change, or `null` after a delete. */
  after: null | Record<string, unknown>
  /** The document before the change, or `null` after a create. */
  before: null | Record<string, unknown>
  /** The collection the document is in. */
  collection: string
  /**
   * `role`: a role document. `user`: the roles or capabilities on a user, also when a
   * user who held any is deleted. `grant`: a scoped grant.
   */
  kind: 'grant' | 'role' | 'user'
  operation: 'create' | 'delete' | 'update'
  req: PayloadRequest
}

export interface PermissionsPluginOptions<
  TCapability extends string = string,
  TScope extends string = string,
> {
  admin?: {
    /**
     * Shows capability lists as a picker in the admin panel, and as comma-separated
     * text in list views. Both are custom components, so the host's import map must be
     * regenerated. `false` leaves the plain tag input of a text field, and list views
     * then show the list as JSON.
     * @default true
     */
    capabilityPicker?: boolean
    /** The admin navigation group of the roles and grants collections. */
    group?: string
  }
  /**
   * The role (by key) given to a user who is created without any role, in every user
   * collection. The first user of the admin panel's collection gets `firstUserRole`
   * instead when that is set.
   */
  defaultRole?: string
  /**
   * The endpoint that returns the current user's effective capabilities for the client
   * provider, or `false` for none.
   * @default { path: '/permissions/me' }
   */
  endpoint?: { path?: string } | false
  /**
   * Collections (declared in `definePermissions`) on which the plugin itself puts
   * `perms.crud(slug)`: `create`, `read`, `update`, `delete` and `readVersions` are
   * replaced, and an operation whose action is not declared is closed to everyone
   * except a super user. Other collections are never touched. List this plugin after
   * the plugins that add those collections.
   */
  enforce?: readonly string[]
  /**
   * The role (by key) given to the user created while the admin panel's user collection
   * (`config.admin.user`) is empty, in addition to any roles sent with that create: the
   * create-first-user screen shows the roles field, and whatever is picked there the
   * installation needs an administrator. A Local API call that names roles itself, such
   * as a seed script, gets exactly the roles it names. First users of other user
   * collections get the default role.
   */
  firstUserRole?: string
  /** Sources of grants besides the plugin's own storage. */
  grantResolvers?: GrantResolver<TCapability, TScope>[]
  /** The collection of scoped grants, or `false` to store none (resolvers only). */
  grants?: { overrides?: (collection: CollectionConfig) => CollectionConfig; slug?: string } | false
  /** Texts of the errors users can see; each replaces the English default. */
  messages?: Partial<PermissionMessages>
  /**
   * Called after a role, a user's global roles or capabilities, or a scoped grant
   * changed, and after a user who held roles or capabilities was deleted.
   */
  onChange?: (event: PermissionChangeEvent) => Promise<void> | void
  /**
   * Called when a role, a user, a stored grant or a grant from a resolver names a
   * capability the code does not define. `source` says which. The default logs a
   * warning. The capability grants nothing either way.
   */
  onUnknownCapability?: (info: { capabilities: string[]; payload: Payload; source: string }) => void
  /**
   * How long an instance may use its copy of the roles, in milliseconds. This is the
   * longest a role edit made on another instance can go unnoticed. `0` reloads the
   * roles on every request that makes a check.
   * @default 5000
   */
  roleCacheTtlMs?: number
  /** The roles collection. */
  roles?: { overrides?: (collection: CollectionConfig) => CollectionConfig; slug?: string }
  /**
   * A way in that does not depend on stored roles: users for whom this returns `true`
   * pass every check. Called once per request and user. Judge `user`, not `req.user`:
   * when the effective capabilities of another user are computed, for the `permissions`
   * field on that user's document, `req` is the request of whoever is reading.
   */
  superAdmin?: (args: {
    payload: Payload
    req?: PayloadRequest
    user: Record<string, unknown>
  }) => boolean | Promise<boolean>
  /** Roles that must exist. They are created on start and cannot be deleted or re-keyed. */
  systemRoles?: readonly SystemRole<TCapability>[]
  /**
   * The auth collections whose users can hold roles and grants.
   * @default [config.admin.user ?? 'users']
   */
  userCollections?: readonly string[]
  /** Names of the fields added to the user collections. */
  userFields?: { capabilities?: string; effective?: string; roles?: string }
}

/** Marks the plugin's own role sync on `req.context`, which requests cannot set. */
const SYNC_CONTEXT = 'permissionsSystemRoleSync'

/**
 * A capability list as a client may send it. A single string counts as a list of one,
 * because a database adapter may store it that way; reading it as "no capabilities"
 * would let it past the checks below.
 */
const stringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.map(String)
    : value === undefined || value === null
      ? []
      : // Anything else is no capability; as text it is refused as an unknown one.
        [typeof value === 'string' ? value : JSON.stringify(value)]

/**
 * A capability list as it is stored: always a list, and of strings only. A single
 * string becomes a list of one, since the SQL adapters would otherwise store nothing
 * for it. Any other entry (a nested list, an object) is no capability and is named in
 * the refusal as the client sent it.
 */
const capabilityList = (value: unknown, refuse: (entries: string[]) => Error): string[] => {
  const list: unknown[] = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  const odd = list.filter((entry) => typeof entry !== 'string')
  if (odd.length > 0) {
    throw refuse(odd.map((entry) => JSON.stringify(entry)))
  }
  return list as string[]
}

const idList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .map(relationID)
    .filter((id): id is DocumentID => id !== undefined)
    .map(String)

/** Finds a named field at the top level of a document, looking through layout-only wrappers. */
const findField = (fields: Field[], name: string): Field | undefined => {
  for (const field of fields) {
    if ('name' in field && field.name === name) {
      return field
    }
    if (field.type === 'row' || field.type === 'collapsible') {
      const found = findField(field.fields, name)
      if (found) {
        return found
      }
    }
    if (field.type === 'tabs') {
      for (const tab of field.tabs) {
        if (!('name' in tab && tab.name)) {
          const found = findField(tab.fields, name)
          if (found) {
            return found
          }
        }
      }
    }
  }
  return undefined
}

const addFieldHook = (field: Field, kind: 'beforeChange' | 'beforeValidate', hook: FieldHook): void => {
  const target = field as { hooks?: Partial<Record<string, FieldHook[]>> }
  target.hooks = { ...target.hooks, [kind]: [...(target.hooks?.[kind] ?? []), hook] }
}

/**
 * Adds roles, grants and their guards to a Payload config, and connects `perms` to them.
 *
 * It adds a roles collection, a grants collection (when anything is scoped), three
 * fields on each user collection and one endpoint. It sets `access` only on the
 * collections listed in `enforce`.
 */
export const permissionsPlugin =
  <TCapability extends string, TScope extends string, TSlug extends string>(
    perms: Permissions<TCapability, TScope, TSlug>,
    options: PermissionsPluginOptions<TCapability, TScope> = {},
  ) =>
  (incoming: Config): Config => {
    const messages: PermissionMessages = { ...defaultMessages, ...options.messages }
    const rolesSlug = options.roles?.slug ?? 'roles'
    const adminUserCollection = incoming.admin?.user ?? 'users'
    const userCollections = [...(options.userCollections ?? [adminUserCollection])]
    const fields = {
      capabilities: options.userFields?.capabilities ?? 'capabilities',
      effective: options.userFields?.effective ?? 'permissions',
      roles: options.userFields?.roles ?? 'roles',
    }
    const scopeCollections = perms.scopeCollections()
    const grantsSlug =
      options.grants === false || scopeCollections.length === 0
        ? null
        : (options.grants?.slug ?? 'permission-grants')
    const holderCollections = [...new Set([...userCollections, ...perms.groupCollections()])]
    const systemRoles = new Map((options.systemRoles ?? []).map((role) => [role.key, role]))
    const pickerEnabled = options.admin?.capabilityPicker !== false

    for (const role of systemRoles.values()) {
      const unknown = role.capabilities.filter((capability) => !perms.isKnown(capability))
      if (unknown.length > 0) {
        throw new Error(
          `permissionsPlugin: the system role "${role.key}" lists unknown capabilities: ${unknown.join(', ')}.`,
        )
      }
      if (role.protected && !role.capabilities.includes(WILDCARD as TCapability)) {
        throw new Error(`permissionsPlugin: the protected role "${role.key}" must list "*".`)
      }
    }
    for (const key of [options.defaultRole, options.firstUserRole]) {
      if (key !== undefined && !systemRoles.has(key)) {
        throw new Error(
          `permissionsPlugin: the role "${key}" is named in defaultRole or firstUserRole but is not in systemRoles.`,
        )
      }
    }

    /**
     * The relationship field `name` of a collection, checked to point at exactly
     * `target`. The checks compare ids only, so a field that can also hold documents
     * of another collection would let an id of that collection count.
     */
    const relationshipTo = (
      slug: string,
      name: string,
      target: readonly string[],
      why: string,
    ): string | undefined => {
      const collection = (incoming.collections ?? []).find((candidate) => candidate.slug === slug)
      if (!collection) {
        // Reported further down, with the hint about plugin order.
        return undefined
      }
      const field = findField(collection.fields, name)
      if (!field) {
        throw new Error(
          `permissionsPlugin: "${slug}" has no field "${name}" at its top level (${why}).`,
        )
      }
      if (
        (field.type !== 'relationship' && field.type !== 'upload') ||
        typeof field.relationTo !== 'string' ||
        !target.includes(field.relationTo)
      ) {
        throw new Error(
          `permissionsPlugin: the field "${name}" of "${slug}" (${why}) must be a relationship to ${target.map((value) => `"${value}"`).join(' or ')} alone.`,
        )
      }
      // A localised field holds a value per locale. A document would be in one scope in
      // one language and in another in the next, and a write with `locale=all` sends
      // an object keyed by locale where the checks read ids.
      if (field.localized) {
        throw new Error(`permissionsPlugin: the field "${name}" of "${slug}" (${why}) cannot be localized.`)
      }
      return field.relationTo
    }

    for (const [slug, declaration] of perms.collections) {
      for (const scopeField of declaration.scopeFields) {
        relationshipTo(slug, scopeField.field, [scopeField.collection], `scopedBy ${scopeField.type}`)
      }
    }
    const memberCollections: Record<string, string> = {}
    for (const [groupCollection, group] of perms.groups) {
      // Membership decides what a user holds, so the field that stores it gets the
      // checks above and a guard on every write. Both find the field by its name at
      // the top level of the document. A path into a group or an array would get
      // neither, and would still be read when the grants of a user are worked out.
      for (const [option, name] of [
        ['membersField', group.membersField],
        ['userField', group.userField],
      ] as const) {
        if (name?.includes('.')) {
          throw new Error(
            `permissionsPlugin: the ${option} "${name}" of the group "${groupCollection}" must be a field at the top level of the document, not a path into another field.`,
          )
        }
      }
      if (group.membersField) {
        const pointsAt = relationshipTo(
          groupCollection,
          group.membersField,
          userCollections,
          'membersField of a group',
        )
        if (pointsAt) {
          memberCollections[groupCollection] = pointsAt
        }
      }
      if (group.userField) {
        for (const userCollection of userCollections) {
          const collection = (incoming.collections ?? []).find(({ slug }) => slug === userCollection)
          // A user collection without the field has no members of this group type.
          if (collection && findField(collection.fields, group.userField)) {
            relationshipTo(userCollection, group.userField, [groupCollection], 'userField of a group')
          }
        }
      }
    }

    perms.bind({
      fields,
      grantsSlug,
      memberCollections,
      onUnknownCapability:
        options.onUnknownCapability ??
        (({ capabilities, payload, source }) =>
          payload.logger.warn(
            `payload-permissions: ${source} names capabilities the code does not define: ${capabilities.join(', ')}.`,
          )),
      resolvers: (options.grantResolvers ?? []) as GrantResolver[],
      roleCacheTtlMs: options.roleCacheTtlMs ?? 5000,
      rolesSlug,
      superAdmin: options.superAdmin,
      userCollections,
    })

    const forbidden = (message: string) => new APIError(message, 403)
    const invalid = (message: string) => new APIError(message, 400)
    const manageRoles = MANAGE_ROLES as TCapability
    const manageGrants = MANAGE_GRANTS as TCapability

    const notify = async (event: PermissionChangeEvent): Promise<void> => {
      await options.onChange?.(event)
    }

    /** The picker component for a capability list, when the host has not switched it off. */
    const capabilityFieldAdmin = (description: string) => ({
      description,
      ...(pickerEnabled
        ? {
            components: {
              Cell: '@xtr-dev/payload-permissions/admin#CapabilitiesCell',
              Field: {
                clientProps: {
                  options: [WILDCARD, ...perms.capabilities].map((value) => ({ label: value, value })),
                },
                path: '@xtr-dev/payload-permissions/admin#CapabilitiesField',
              },
            },
          }
        : {}),
    })

    /** Refuses capabilities that are new to the stored list and that the code does not define. */
    const refuseUnknown = (next: string[], previous: string[], req: PayloadRequest): void => {
      const unknown = next.filter(
        (capability) => !perms.isKnown(capability) && !previous.includes(capability),
      )
      if (unknown.length > 0) {
        throw invalid(messages.unknownCapability({ capabilities: unknown, req }))
      }
    }

    /** The refusal for entries of a capability list that are not text. */
    const notCapabilities = (req: PayloadRequest) => (entries: string[]) =>
      invalid(messages.unknownCapability({ capabilities: entries, req }))

    const holds = (effective: Effective, capability: string, scope?: { collection: string; id: DocumentID }) => {
      if (effective.global.has(WILDCARD) || effective.global.has(capability)) {
        return true
      }
      const held = scope && effective.scoped.get(scope.collection)?.get(String(scope.id))?.capabilities
      return Boolean(held && (held.has(WILDCARD) || held.has(capability)))
    }

    /**
     * The capabilities of the roles with these ids, as the database has them. They
     * decide whether the writer may hand the roles out, and the instance's copy can
     * lack a capability that another instance has just added to one of them.
     */
    const capabilitiesOfRoles = async (req: PayloadRequest, roleIDs: string[]): Promise<string[]> => {
      if (roleIDs.length === 0) {
        return []
      }
      const catalogue = await perms.storedRoles(req)
      // An id that is not a role's id exactly as stored is refused, not read as a role
      // without capabilities: the database may still resolve it to a role ("01" is
      // stored as 1, an ObjectId in capitals as the same ObjectId).
      const unknown = roleIDs.filter((id) => !catalogue.byId.has(id))
      if (unknown.length > 0) {
        throw invalid(messages.unknownRole({ ids: unknown, req }))
      }
      return roleIDs.flatMap((id) => catalogue.byId.get(id)?.capabilities ?? [])
    }

    /**
     * Throws unless the request's user holds every one of these capabilities (in
     * `scope`, or globally). What the user holds is worked out from the roles as the
     * database has them: this decides what gets stored, and a capability that another
     * instance has just taken from the user's role must not be passed on.
     */
    const requireHolds = async (
      req: PayloadRequest,
      capabilities: string[],
      scope?: { collection: string; id: DocumentID },
    ): Promise<void> => {
      const effective = await perms.effective(req, { stored: true })
      const missing = [...new Set(capabilities)].filter(
        (capability) => !holds(effective, capability, scope),
      )
      if (missing.length > 0) {
        throw forbidden(messages.cannotGrant({ capabilities: missing, req }))
      }
    }

    /**
     * What a write does to the place of a document in the trash, on a collection where
     * the host has turned trash on. Payload moves a document there by an update that
     * sets `deletedAt` and takes it out by one that sets `null`, and no delete hook
     * runs for either.
     *
     * The answer goes by the stored value and the one sent, never by whether the sent
     * value is truthy: Payload's own validation lets `0`, `""` and `false` through, and
     * the databases store them as a date, as nothing or as a value they cannot read
     * back. So anything that is not a date or `null` is refused here, before a hook
     * can judge the write as something it is not.
     */
    const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/

    /**
     * The time a text names, if it is a whole date and time that exists: a day of the
     * month that the month has, an hour up to 23, a year from 0001 and an offset no
     * time zone exceeds (14 hours). JavaScript reads 30 February as 1 March and
     * 24:00:00 as the next day, and PostgreSQL refuses both with an error, as it
     * does the year 0000.
     */
    const timeOf = (text: string): number => {
      const parts = ISO_DATE_TIME.exec(text)
      if (!parts) {
        return Number.NaN
      }
      const [year, month, day, hour, minute, second, offsetHours = 0, offsetMinutes = 0] = parts.slice(1).map((part) => Number(part ?? 0))
      const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
      const exists =
        year >= 1 &&
        days !== undefined &&
        day >= 1 &&
        day <= days &&
        hour <= 23 &&
        minute <= 59 &&
        second <= 59 &&
        offsetMinutes <= 59 &&
        offsetHours * 60 + offsetMinutes <= 14 * 60
      return exists ? Date.parse(text) : Number.NaN
    }

    const trashChange = (
      data: Record<string, unknown> | undefined,
      originalDoc: Record<string, unknown> | undefined,
      req: PayloadRequest,
    ): 'none' | 'restore' | 'trash' => {
      const value = data?.deletedAt
      if (value === undefined) {
        return 'none'
      }
      const stored = Boolean(originalDoc?.deletedAt)
      if (value === null) {
        return stored ? 'restore' : 'none'
      }
      // A whole date and time, as Payload sends it. JavaScript reads "0" and "2020"
      // as dates too, and the databases do not agree on what to store for them.
      const time =
        value instanceof Date
          ? value.getTime()
          : typeof value === 'string'
            ? timeOf(value)
            : Number.NaN
      if (Number.isNaN(time)) {
        throw invalid(messages.invalidDeletedAt({ req }))
      }
      return stored ? 'none' : 'trash'
    }

    /**
     * Refuses a `deletedAt` that is not a date or `null`. A collection hook, so that
     * it applies to every write and every writer and runs before anything is stored.
     */
    const validDeletedAt: CollectionBeforeValidateHook = ({ data, originalDoc, req }) => {
      trashChange(data, originalDoc, req)
      return data
    }

    /** Whether a user collection has no users at all, the ones in its trash included. */
    const hasNoUsers = async (req: PayloadRequest, userCollection: string): Promise<boolean> => {
      // Not `count`: without a filter MongoDB answers it with an estimate, which it
      // refuses to give inside the transaction a create runs in.
      const { docs } = await req.payload.find({
        collection: userCollection,
        depth: 0,
        limit: 1,
        overrideAccess: true,
        pagination: false,
        req,
        select: {},
        // A collection whose users were all trashed is not a new installation.
        trash: true,
      })
      return docs.length === 0
    }

    /**
     * Whether a write to a user is the host's own code, which may put any roles,
     * capabilities and groups on the user.
     *
     * Code that overrides access is trusted, with one exception: a create that a
     * request carries. Payload's `first-register` route exists for every auth
     * collection. While the collection has no users it creates an account from the
     * body of the request with access control overridden, for a visitor and equally
     * for somebody who is logged in to another user collection. A host endpoint that
     * passes the request and its body on looks the same from here. Such a create is
     * therefore judged like one that does not override access: by what the user of
     * the request manages and holds. Nothing in it is read from the route or the body,
     * so no request can be dressed up as a trusted one.
     *
     * The first account of the admin panel's collection is let through: that is the
     * create-first-user screen, and there is nobody yet who could hold anything.
     */
    const trustedWrite = async (args: {
      operation: string | undefined
      overrideAccess: boolean | undefined
      req: PayloadRequest
      userCollection: string
    }): Promise<boolean> => {
      const { operation, overrideAccess, req, userCollection } = args
      if (!overrideAccess) {
        return false
      }
      const carriedCreate = operation === 'create' && req.payloadAPI !== 'local'
      return !carriedCreate || (userCollection === adminUserCollection && (await hasNoUsers(req, userCollection)))
    }

    /** Throws unless the request's user may give these capabilities to a user everywhere. */
    const requireGivesEverywhere = async (
      req: PayloadRequest,
      capabilities: () => Promise<string[]> | string[],
    ): Promise<void> => {
      if (!req.user) {
        throw forbidden(messages.anonymousGrant({ req }))
      }
      // First the right to give anything at all. Its refusal names only that
      // capability, so that somebody who may not read what a role contains does not
      // learn it from the refusal of the role.
      await requireHolds(req, [MANAGE_GRANTS])
      await requireHolds(req, await capabilities())
    }

    /**
     * Throws unless the request's user may hand out everything these groups hold. A
     * member of a group holds each grant of the group, so putting somebody in a group
     * is giving them those grants, and is judged like creating them: the writer must
     * manage grants in the scope of each and hold what it contains there.
     *
     * A group that holds nothing asks nothing here. Who may put people in it at all is
     * for the access rules of the host: a grant made to the group later reaches
     * everybody who is in it by then.
     */
    const requireHoldsOfGroups = async (
      req: PayloadRequest,
      groupCollection: string,
      groupIDs: string[],
    ): Promise<void> => {
      if (!grantsSlug || groupIDs.length === 0) {
        return
      }
      const { docs } = await req.payload.find({
        collection: grantsSlug,
        depth: 0,
        overrideAccess: true,
        pagination: false,
        req,
        where: {
          and: [{ 'holder.relationTo': { equals: groupCollection } }, { 'holder.value': { in: groupIDs } }],
        },
      })
      const catalogue = docs.length > 0 ? await perms.storedRoles(req) : undefined
      for (const doc of docs as unknown as Array<Record<string, unknown>>) {
        const scope = doc.scope as { relationTo?: unknown; value?: unknown } | null | undefined
        const id = relationID(scope?.value)
        // A grant without a scope gives nothing, see where grants are gathered.
        if (typeof scope?.relationTo !== 'string' || id === undefined) {
          continue
        }
        const within = { id, collection: scope.relationTo }
        await requireHolds(req, [MANAGE_GRANTS], within)
        await requireHolds(
          req,
          [
            ...stringList(doc.capabilities),
            // A role that no longer exists gives nothing.
            ...idList(doc.roles).flatMap((role) => catalogue?.byId.get(role)?.capabilities ?? []),
          ],
          within,
        )
      }
    }

    /**
     * A field of a user document through which the user comes to hold something: the
     * roles, the capabilities, and each field that stores membership of a group.
     * `judge` throws unless the request's user may give what `added` stands for.
     */
    type HoldingField = { judge: (req: PayloadRequest, added: string[]) => Promise<void>; name: string }

    /**
     * The creates of users whose holding fields have been judged, by the data object
     * that Payload hands to every hook of one create, with the values that were judged.
     *
     * A field hook is told whether access control is overridden, but does not always
     * see the value that will be stored: on a duplicate, Payload versions before 3.78
     * put the copied user's value in place of an empty one after the field's hooks
     * have run. The collection hook sees the stored values but is not told about
     * access control. So the field hooks leave a note here and the collection hook
     * (`judgeStoredHoldings`) judges whatever is in the data beyond it.
     */
    const judgedCreates = new WeakMap<object, { seen: Map<string, string[]>; trusted: boolean }>()

    /**
     * The judgements of the holding fields of one write, one after the other.
     *
     * Payload runs the hooks of the fields of a document side by side. When one of
     * them refuses, Payload ends the transaction while the others are still reading
     * in it, and MongoDB answers a later request on that connection with an error.
     * Each judgement therefore waits for the one before it, and does not start when
     * that one has refused: the refusal is passed on instead.
     *
     * The key is the stored document on an update, which is one object per document
     * also in a bulk update, and the data on a create.
     */
    const turns = new WeakMap<object, Promise<void>>()

    const judgeHolding = (args: {
      data: Record<string, unknown> | undefined
      holding: HoldingField
      next: string[]
      operation: string | undefined
      originalDoc: Record<string, unknown> | undefined
      overrideAccess: boolean | undefined
      previous: string[]
      req: PayloadRequest
      userCollection: string
    }): Promise<void> => {
      const { data, holding, next, operation, req } = args
      const judge = async (): Promise<void> => {
        // A user in the trash holds nothing. Taking them out gives them everything on
        // their document again, so all of it counts as given by this write.
        const restored = operation === 'update' && trashChange(data, args.originalDoc, req) === 'restore'
        const previous = operation === 'update' && !restored ? args.previous : []
        const added = next.filter((entry) => !previous.includes(entry))
        if (added.length === 0 && operation !== 'create') {
          return
        }
        const trusted = await trustedWrite(args)
        if (!trusted && added.length > 0) {
          await holding.judge(req, added)
        }
        if (operation === 'create' && data) {
          const note = judgedCreates.get(data) ?? { seen: new Map<string, string[]>(), trusted }
          note.seen.set(holding.name, next)
          judgedCreates.set(data, note)
        }
      }
      const key = operation === 'update' ? args.originalDoc : data
      if (!key) {
        return judge()
      }
      const turn = (turns.get(key) ?? Promise.resolve()).then(judge)
      turns.set(key, turn)
      return turn
    }

    /**
     * The collection hook that judges a new user as it will be stored, beyond what
     * the field hooks have judged (see `judgedCreates`). It is put before the
     * collection's own hooks, one of which may return a new data object that the
     * note is not on. A create without a note is judged as one under access control.
     */
    const judgeStoredHoldings =
      (holdings: HoldingField[]): CollectionBeforeValidateHook =>
      async ({ data, operation, req }) => {
        if (operation !== 'create' || !data) {
          return data
        }
        const note = judgedCreates.get(data)
        if (note?.trusted) {
          return data
        }
        for (const holding of holdings) {
          const stored = data[holding.name]
          const final = holding.name === fields.capabilities ? stringList(stored) : idList(stored)
          const seen = note?.seen.get(holding.name) ?? []
          const unjudged = final.filter((entry) => !seen.includes(entry))
          if (unjudged.length > 0) {
            await holding.judge(req, unjudged)
          }
        }
        return data
      }

    // -------------------------------------------------------------------------------
    // Roles collection
    // -------------------------------------------------------------------------------

    const rolesCollection: CollectionConfig = {
      slug: rolesSlug,
      access: {
        create: perms.can(manageRoles),
        delete: perms.can(manageRoles),
        // Labels and keys are needed by the role picker on a user or grant. What a role
        // allows is behind the field access of `capabilities`.
        read: ({ req }) => Boolean(req.user && userCollections.includes(req.user.collection)),
        // Only matters when a host turns versions on through `roles.overrides`. Payload
        // would otherwise let every logged-in user read them, and an old version of a
        // role is of no use to somebody who cannot restore it.
        readVersions: perms.can(manageRoles),
        update: perms.can(manageRoles),
      },
      admin: {
        defaultColumns: ['label', 'key', 'system', 'updatedAt'],
        group: options.admin?.group,
        useAsTitle: 'label',
      },
      fields: [
        {
          name: 'key',
          type: 'text',
          admin: { description: 'A stable identifier that code refers to.' },
          index: true,
          required: true,
          unique: true,
        },
        { name: 'label', type: 'text', required: true },
        { name: 'description', type: 'textarea' },
        {
          name: 'capabilities',
          type: 'text',
          access: {
            read: async ({ req }) =>
              (await perms.has(req, manageRoles)) ||
              (await perms.has(req, manageGrants, { anyScope: true })),
          },
          admin: capabilityFieldAdmin('What every holder of this role may do. "*" is everything.'),
          hasMany: true,
          hooks: {
            beforeValidate: [
              async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
                if (operation === 'read') {
                  return value
                }
                // On an update this is the stored role. On a create there is a document
                // only when the create is a duplicate, and then it is the copied role.
                const existing = stringList(originalDoc?.capabilities)
                // What the role gave before this write. A new role gave nothing, also
                // when it is a copy of another. Neither did a role in the trash: taking
                // it out gives its holders everything it contains again.
                const restored = operation === 'update' && trashChange(data, originalDoc, req) === 'restore'
                const before = operation === 'update' && !restored ? existing : []
                // Payload fills in a value the client did not send from the existing
                // document, before this hook on some versions and after it on others.
                const next = value === undefined ? existing : capabilityList(value, notCapabilities(req))
                refuseUnknown(next, existing, req)
                // Somebody who may edit roles could otherwise add a capability to a role
                // they hold themselves, and so hold everything.
                if (!overrideAccess) {
                  await requireHolds(
                    req,
                    next.filter((capability) => !before.includes(capability)),
                  )
                }
                // The list as checked, so that a single string is stored as a list of one.
                return value === undefined ? value : next
              },
            ],
          },
        },
        {
          name: 'system',
          type: 'checkbox',
          access: { create: () => false, update: () => false },
          label: 'System role',
          admin: {
            description: 'Declared in code. A system role cannot be deleted and keeps its key.',
            readOnly: true,
          },
          defaultValue: false,
        },
      ],
      hooks: {
        afterChange: [
          async ({ doc, operation, previousDoc, req }) => {
            perms.invalidateRoles(req.payload)
            perms.forget(req)
            await notify({
              after: doc,
              before: operation === 'create' ? null : previousDoc,
              collection: rolesSlug,
              kind: 'role',
              operation,
              req,
            })
          },
        ],
        afterDelete: [
          async ({ doc, req }) => {
            perms.invalidateRoles(req.payload)
            perms.forget(req)
            await notify({
              after: null,
              before: doc,
              collection: rolesSlug,
              kind: 'role',
              operation: 'delete',
              req,
            })
          },
        ],
        beforeValidate: [validDeletedAt],
        // These guards protect the installation from being locked out, so they apply to
        // every write, also to server code that overrides access.
        beforeChange: [
          async ({ context, data, operation, originalDoc, req }) => {
            const storedKey = operation === 'update' ? String(originalDoc?.key) : undefined
            if (storedKey !== undefined && systemRoles.has(storedKey)) {
              if (data.key !== undefined && data.key !== storedKey) {
                throw invalid(messages.systemRoleKey({ key: storedKey, req }))
              }
              // Where a host has turned trash on for this collection, a document is
              // moved there by an update that sets `deletedAt`, and no delete hook runs.
              // A trashed role gives its holders nothing, so this is a delete.
              if (trashChange(data, originalDoc, req) === 'trash') {
                throw invalid(messages.systemRoleDelete({ key: storedKey, req }))
              }
            }
            const key = storedKey ?? String(data.key)
            const declared = systemRoles.get(key)
            if (declared && operation === 'create' && !context[SYNC_CONTEXT]) {
              // A second role with the key of a system role is refused by the unique
              // index on `key`. The rules below are for the system role itself, and
              // would answer with a message about a role this write does not touch.
              const { docs } = await req.payload.find({
                collection: rolesSlug,
                depth: 0,
                limit: 1,
                overrideAccess: true,
                pagination: false,
                req,
                select: {},
                trash: true,
                where: { key: { equals: key } },
              })
              if (docs.length > 0) {
                return data
              }
            }
            if (declared && data.capabilities !== undefined && !context[SYNC_CONTEXT]) {
              const next = stringList(data.capabilities)
              if (declared.protected && !next.includes(WILDCARD)) {
                throw invalid(messages.protectedRole({ key, req }))
              }
              const previous = stringList(originalDoc?.capabilities)
              const changed =
                next.length !== previous.length || next.some((capability) => !previous.includes(capability))
              if (declared.codeOwned && operation === 'update' && changed) {
                throw invalid(messages.codeOwnedRole({ key, req }))
              }
            }
            // The flag is for display. It follows the declaration, so that a client
            // cannot set or clear it.
            data.system = systemRoles.has(String(data.key ?? key))
            return data
          },
        ],
        beforeDelete: [
          async ({ id, req }) => {
            const role = await req.payload.findByID({
              id,
              collection: rolesSlug,
              depth: 0,
              disableErrors: true,
              overrideAccess: true,
              req,
              // A system role that is in the trash is still a system role.
              trash: true,
            })
            const key = role ? String((role as Record<string, unknown>).key) : undefined
            if (key !== undefined && systemRoles.has(key)) {
              throw invalid(messages.systemRoleDelete({ key, req }))
            }
          },
        ],
      },
    }

    // -------------------------------------------------------------------------------
    // Fields on the user collections
    // -------------------------------------------------------------------------------

    /** The user concerned, or somebody who manages global grants. */
    const selfOrManager =
      (userCollection: string) =>
      async ({ id, doc, req }: { doc?: { id?: unknown }; id?: DocumentID; req: PayloadRequest }) => {
        const documentID = id ?? relationID(doc?.id)
        if (
          req.user &&
          req.user.collection === userCollection &&
          documentID !== undefined &&
          String(req.user.id) === String(documentID)
        ) {
          return true
        }
        return perms.has(req, manageGrants)
      }

    const rolesHolding: HoldingField = {
      name: fields.roles,
      judge: (req, added) => requireGivesEverywhere(req, () => capabilitiesOfRoles(req, added)),
    }
    const capabilitiesHolding: HoldingField = {
      name: fields.capabilities,
      judge: (req, added) => requireGivesEverywhere(req, () => added),
    }
    /**
     * What a user holds that no field of their own document shows: the grants made
     * to them, and the groups that list them in a `membersField`. A write to the user
     * changes none of it, except the write that takes the user out of the trash:
     * while they are there they cannot log in, so they hold nothing, and the restore
     * gives all of it back. `previous` and `next` are the same one entry for this
     * holding, so that only a restore, which empties `previous`, has it judged.
     */
    const heldElsewhere = (userCollection: string, id: string): HoldingField => ({
      name: 'grants and memberships',
      judge: async (req) => {
        await requireHoldsOfGroups(req, userCollection, [id])
        for (const [groupCollection, group] of perms.groups) {
          if (!group.membersField) {
            continue
          }
          const { docs } = await req.payload.find({
            collection: groupCollection,
            depth: 0,
            overrideAccess: true,
            pagination: false,
            req,
            where: { [group.membersField]: { in: [id] } },
          })
          await requireHoldsOfGroups(
            req,
            groupCollection,
            docs.map((doc) => String(doc.id)),
          )
        }
      },
    })

    /** The fields of a user collection that store membership of a group, with their group. */
    const membershipFields = (collection: CollectionConfig): Array<{ group: string } & HoldingField> =>
      [...perms.groups].flatMap(([groupCollection, group]) =>
        group.userField && findField(collection.fields, group.userField)
          ? [
              {
                name: group.userField,
                group: groupCollection,
                judge: (req: PayloadRequest, added: string[]) =>
                  requireHoldsOfGroups(req, groupCollection, added),
              },
            ]
          : [],
      )

    /**
     * The request in which the `permissions` field of a user document was computed, by
     * the value of the field. An authentication strategy gets the user with that value
     * and can then go on in the same request, where what the user holds is known.
     */
    const snapshotRequests = new WeakMap<object, PayloadRequest>()

    const userFields = (userCollection: string): Field[] => [
      {
        name: fields.roles,
        type: 'relationship',
        access: {
          create: perms.canField(manageGrants),
          read: selfOrManager(userCollection),
          update: perms.canField(manageGrants),
        },
        admin: { description: 'Roles this user holds everywhere.' },
        hasMany: true,
        hooks: {
          beforeValidate: [
            async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
              if (operation === 'read') {
                return value
              }
              // On a create there is a document only when the create is a duplicate.
              // The copy starts with the roles of the copied user unless the client
              // sends others, and a new account held nothing before.
              const existing = idList(originalDoc?.[fields.roles])
              await judgeHolding({
                data,
                holding: rolesHolding,
                next: value === undefined ? existing : idList(value),
                operation,
                originalDoc,
                overrideAccess,
                previous: existing,
                req,
                userCollection,
              })
              // What the user holds without a field of their own document saying so
              // comes back with them from the trash, and is judged with the roles.
              if (operation === 'update' && originalDoc?.id !== undefined) {
                await judgeHolding({
                  data,
                  holding: heldElsewhere(userCollection, String(originalDoc.id)),
                  next: ['held'],
                  operation,
                  originalDoc,
                  overrideAccess,
                  previous: ['held'],
                  req,
                  userCollection,
                })
              }
              return value
            },
          ],
        },
        relationTo: rolesSlug,
      },
      {
        name: fields.capabilities,
        type: 'text',
        access: {
          create: perms.canField(manageGrants),
          read: selfOrManager(userCollection),
          update: perms.canField(manageGrants),
        },
        admin: capabilityFieldAdmin('Capabilities this user holds everywhere, besides those of the roles.'),
        hasMany: true,
        hooks: {
          beforeValidate: [
            async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
              if (operation === 'read') {
                return value
              }
              // As for the roles above: on a duplicate the copied user's capabilities
              // count as added.
              const existing = stringList(originalDoc?.[fields.capabilities])
              const next = value === undefined ? existing : capabilityList(value, notCapabilities(req))
              refuseUnknown(next, existing, req)
              await judgeHolding({
                data,
                holding: capabilitiesHolding,
                next,
                operation,
                originalDoc,
                overrideAccess,
                previous: existing,
                req,
                userCollection,
              })
              // The list as checked, so that a single string is stored as a list of one.
              return value === undefined ? value : next
            },
          ],
        },
      },
      {
        name: fields.effective,
        type: 'json',
        custom: { [OWN_COMPUTED_FIELD]: true },
        access: {
          create: () => false,
          read: selfOrManager(userCollection),
          update: () => false,
        },
        // Out of the list view as well: the field is never computed for a list, so a
        // column of it would show every user as holding nothing.
        admin: { disableListColumn: true, disableListFilter: true, hidden: true },
        hooks: {
          afterRead: [
            async ({ findMany, originalDoc, req }) => {
              // In a list this would cost a grants query per row. Single reads are
              // what the admin panel and the JWT strategy do for the current user.
              if (findMany || !originalDoc || originalDoc.id === undefined) {
                return undefined
              }
              const snapshot = await perms.snapshot({
                payload: req.payload,
                req,
                user: { ...originalDoc, collection: userCollection },
              })
              snapshotRequests.set(snapshot, req)
              return snapshot
            },
          ],
        },
        virtual: true,
      },
    ]

    const withUserFields = (collection: CollectionConfig): CollectionConfig => {
      const memberships = membershipFields(collection)
      const ownFields = memberships.length > 0 ? cloneFields(collection.fields) : collection.fields
      for (const holding of memberships) {
        // Present: `membershipFields` lists only fields that the collection has.
        const field = findField(ownFields, holding.name) as Field
        addFieldHook(field, 'beforeValidate', async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
          if (operation !== 'create' && operation !== 'update') {
            return value
          }
          const existing = idList(originalDoc?.[holding.name])
          await judgeHolding({
            data,
            holding,
            next: value === undefined ? existing : idList(value),
            operation,
            originalDoc,
            overrideAccess,
            previous: existing,
            req,
            userCollection: collection.slug,
          })
          return value
        })
      }
      const holdings: HoldingField[] = [rolesHolding, capabilitiesHolding, ...memberships]
      return {
      ...collection,
      fields: [...ownFields, ...userFields(collection.slug)],
      hooks: {
        ...collection.hooks,
        beforeValidate: [
          validDeletedAt,
          judgeStoredHoldings(holdings),
          ...(collection.hooks?.beforeValidate ?? []),
        ],
        afterDelete: [
          ...(collection.hooks?.afterDelete ?? []),
          // A deleted user's roles and capabilities are gone with them, which an audit
          // log has to show like any other change to who holds what. A user who held
          // neither changes nothing. Their scoped grants are deleted and reported one by
          // one, as grants.
          async ({ doc, req }) => {
            if ([fields.roles, fields.capabilities].some((name) => idList(doc?.[name]).length > 0)) {
              await notify({
                after: null,
                before: doc,
                collection: collection.slug,
                kind: 'user',
                operation: 'delete',
                req,
              })
            }
          },
        ],
        afterChange: [
          ...(collection.hooks?.afterChange ?? []),
          async ({ doc, operation, previousDoc, req }) => {
            const changed = [fields.roles, fields.capabilities].some(
              (name) =>
                JSON.stringify(idList(doc?.[name]).sort()) !==
                JSON.stringify(idList(operation === 'create' ? [] : previousDoc?.[name]).sort()),
            )
            if (changed) {
              perms.forget(req)
              await notify({
                after: doc,
                before: operation === 'create' ? null : previousDoc,
                collection: collection.slug,
                kind: 'user',
                operation,
                req,
              })
            }
          },
        ],
        beforeChange: [
          ...(collection.hooks?.beforeChange ?? []),
          // Runs after the field access and field hooks above, so a role put here is
          // the plugin's own choice and not something the client asked for.
          async ({ data, operation, req }) => {
            if (operation !== 'create') {
              return data
            }
            const given: unknown[] = Array.isArray(data[fields.roles])
              ? data[fields.roles]
              : data[fields.roles] === undefined || data[fields.roles] === null
                ? []
                : [data[fields.roles]]
            const named = idList(given).length > 0
            // Server code that names the roles of the account it creates outside any
            // request, such as a seed script, gets exactly those: a demo account that a
            // seed happens to create first must not become an administrator.
            if (named && req.payloadAPI === 'local') {
              return data
            }
            const roleID = async (key: string): Promise<DocumentID | undefined> => {
              const {
                docs: [role],
              } = await req.payload.find({
                collection: rolesSlug,
                depth: 0,
                limit: 1,
                overrideAccess: true,
                req,
                where: { key: { equals: key } },
              })
              return role?.id
            }
            // Only in the collection whose users log in to the admin panel. In any other
            // user collection, such as one for customers who register themselves, the
            // first account would otherwise receive what is usually the administrator role.
            if (options.firstUserRole && collection.slug === adminUserCollection) {
              if (await hasNoUsers(req, collection.slug)) {
                // The role is added to what the create-first-user screen of the admin
                // panel sent, and does not depend on it: that screen shows the roles
                // field, and somebody who picks another role there would otherwise
                // leave the installation without an administrator.
                const first = await roleID(options.firstUserRole)
                if (first !== undefined && !idList(given).includes(String(first))) {
                  data[fields.roles] = [...given, first]
                }
                return data
              }
            }
            if (!named && options.defaultRole) {
              const fallback = await roleID(options.defaultRole)
              if (fallback !== undefined) {
                data[fields.roles] = [fallback]
              }
            }
            return data
          },
        ],
      },
      }
    }

    // -------------------------------------------------------------------------------
    // Grants collection
    // -------------------------------------------------------------------------------

    /** The grants in the scopes where the user manages grants. */
    const managedGrants = (effective: Effective): undefined | Where => {
      const branches: Where[] = []
      for (const [collection, byId] of effective.scoped) {
        const ids = [...byId.values()]
          .filter(({ capabilities }) => capabilities.has(WILDCARD) || capabilities.has(MANAGE_GRANTS))
          .map(({ id }) => id)
        if (ids.length > 0) {
          branches.push({
            and: [{ 'scope.relationTo': { equals: collection } }, { 'scope.value': { in: ids } }],
          })
        }
      }
      if (branches.length === 0) {
        return undefined
      }
      return branches.length === 1 ? branches[0] : { or: branches }
    }

    const grantsWrite: Access = async ({ req }) => {
      // From the stored roles, like every rule that decides a write to permission data.
      const effective = await perms.effective(req, { stored: true })
      if (!effective.user) {
        return false
      }
      if (holds(effective, MANAGE_GRANTS)) {
        return true
      }
      // On create Payload reads this constraint as consent; the hook on `scope` then
      // checks the scope the new grant names.
      return managedGrants(effective) ?? false
    }

    const ownGrants: Access = ({ req }) => {
      if (!req.user || !userCollections.includes(req.user.collection)) {
        return false
      }
      const own: Where = {
        and: [
          { 'holder.relationTo': { equals: req.user.collection } },
          { 'holder.value': { equals: req.user.id } },
        ],
      }
      return own
    }

    /**
     * The title of a document as the admin panel shows it: the value of the field its
     * collection uses as title, or its id when there is none. Read without access
     * control, because a grant's title is computed once and stored for all who read it.
     */
    const titleOf = async (req: PayloadRequest, relation: unknown): Promise<string> => {
      const { relationTo } = (relation ?? {}) as { relationTo?: unknown }
      const id = relationID(relation)
      if (typeof relationTo !== 'string' || id === undefined) {
        return ''
      }
      const field = req.payload.collections[relationTo]?.config.admin?.useAsTitle
      if (field && field !== 'id') {
        const doc = (await req.payload.findByID({
          id,
          collection: relationTo,
          depth: 0,
          disableErrors: true,
          overrideAccess: true,
          req,
          trash: true,
        })) as Record<string, unknown> | null
        const value = doc?.[field]
        if ((typeof value === 'string' && value !== '') || typeof value === 'number') {
          return String(value)
        }
      }
      return String(id)
    }

    const grantsCollection: CollectionConfig | null = grantsSlug
      ? {
          slug: grantsSlug,
          access: {
            create: grantsWrite,
            delete: grantsWrite,
            read: perms.anyOf(grantsWrite, ownGrants),
            // Only matters when a host turns versions on through `grants.overrides`.
            // Payload would otherwise let every logged-in user read every version of
            // every grant. The constraints of `read` are written for the grants
            // themselves and do not fit the versions collection, so versions are for
            // those who manage grants everywhere.
            readVersions: perms.can(manageGrants),
            update: grantsWrite,
          },
          admin: {
            defaultColumns: ['holder', 'scope', 'roles', 'capabilities'],
            description:
              'What a user or group may do within one scope, which is one document. Roles that count everywhere are on the user.',
            group: options.admin?.group,
            // Payload accepts no virtual field here when the relationships it would be
            // built from are polymorphic, so the title is stored. It is written on every
            // save of the grant and does not follow a later rename of its holder or scope.
            useAsTitle: 'title',
          },
          fields: [
            {
              name: 'title',
              type: 'text',
              admin: { hidden: true, readOnly: true },
            },
            {
              name: 'holder',
              type: 'relationship',
              admin: { description: 'Who holds the grant: a user, or a group whose members all hold it.' },
              index: true,
              relationTo: holderCollections,
              required: true,
            },
            {
              name: 'scope',
              type: 'relationship',
              admin: { description: 'Where the grant counts: the one document it is limited to.' },
              hooks: {
                beforeValidate: [
                  async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
                    if (operation === 'read') {
                      return value
                    }
                    const merged = { ...originalDoc, ...data } as Record<string, unknown>
                    const capabilities = stringList(merged.capabilities)
                    refuseUnknown(capabilities, stringList(originalDoc?.capabilities), req)
                    if (overrideAccess) {
                      return value
                    }
                    const scope = (value ?? originalDoc?.scope) as
                      | { relationTo?: unknown; value?: unknown }
                      | undefined
                    const id = relationID(scope?.value)
                    // Anything but one `{ relationTo, value }` is refused here. Payload's
                    // own validation accepts a list of them on this field, and the SQL
                    // adapters would store its first entry, unchecked.
                    if (
                      !scope ||
                      Array.isArray(scope) ||
                      typeof scope.relationTo !== 'string' ||
                      !scopeCollections.includes(scope.relationTo) ||
                      id === undefined
                    ) {
                      throw invalid(messages.invalidScope({ req }))
                    }
                    // The writer must manage grants in this scope. This is asked first
                    // and by itself, so that the refusal of somebody who does not
                    // names that capability and not what the grant's roles contain.
                    const within = { id, collection: scope.relationTo }
                    await requireHolds(req, [MANAGE_GRANTS], within)
                    // A grant in the trash gives nothing. Moving it there takes away,
                    // which is not limited to what the remover holds, as on delete.
                    // Taking it out is judged below like creating it, and so is any
                    // write that changes what a grant in the trash says: it would
                    // otherwise be rewritten there unseen and taken out by somebody
                    // who holds what it used to contain.
                    const change = trashChange(data, originalDoc, req)
                    const inTrash = change === 'trash' || (change === 'none' && Boolean(originalDoc?.deletedAt))
                    const holderOf = (grant: Record<string, unknown> | undefined) => {
                      const holder = grant?.holder as { relationTo?: unknown; value?: unknown } | undefined
                      return `${String(holder?.relationTo)}/${String(relationID(holder?.value))}`
                    }
                    const same = (one: string[], other: string[]) =>
                      one.length === other.length && one.every((entry) => other.includes(entry))
                    const rewritten =
                      operation !== 'update' ||
                      !originalDoc ||
                      !same(capabilities, stringList(originalDoc.capabilities)) ||
                      !same(idList(merged.roles), idList(originalDoc.roles)) ||
                      holderOf(merged) !== holderOf(originalDoc) ||
                      relationID((originalDoc.scope as { value?: unknown } | undefined)?.value) === undefined ||
                      String(relationID((originalDoc.scope as { value?: unknown }).value)) !== String(id) ||
                      (originalDoc.scope as { relationTo?: unknown }).relationTo !== scope.relationTo
                    if (inTrash && !rewritten) {
                      return value
                    }
                    // The writer can pass on only what they hold there (or everywhere)
                    // themselves.
                    await requireHolds(
                      req,
                      [...capabilities, ...(await capabilitiesOfRoles(req, idList(merged.roles)))],
                      within,
                    )
                    return value
                  },
                ],
              },
              index: true,
              relationTo: scopeCollections,
              required: true,
            },
            {
              name: 'roles',
              type: 'relationship',
              admin: { description: 'Roles held within the scope.' },
              hasMany: true,
              relationTo: rolesSlug,
            },
            {
              name: 'capabilities',
              type: 'text',
              admin: capabilityFieldAdmin('Capabilities held within the scope, besides those of the roles.'),
              hasMany: true,
              hooks: {
                beforeValidate: [
                  // What the list may contain is judged by the hook on `scope`, which
                  // sees the whole grant. This one settles the form it is stored in.
                  ({ operation, req, value }) =>
                    value === undefined || operation === 'read'
                      ? value
                      : capabilityList(value, notCapabilities(req)),
                ],
              },
            },
          ],
          hooks: {
            beforeValidate: [validDeletedAt],
            beforeChange: [
              // The title is set here on every write, so a value a client sends is replaced.
              async ({ data, originalDoc, req }) => {
                const merged = { ...originalDoc, ...data } as Record<string, unknown>
                const holder = await titleOf(req, merged.holder)
                const scope = await titleOf(req, merged.scope)
                return { ...data, title: `${holder} in ${scope}` }
              },
            ],
            afterChange: [
              async ({ doc, operation, previousDoc, req }) => {
                perms.forget(req)
                await notify({
                  after: doc,
                  before: operation === 'create' ? null : previousDoc,
                  collection: grantsSlug,
                  kind: 'grant',
                  operation,
                  req,
                })
              },
            ],
            afterDelete: [
              async ({ doc, req }) => {
                perms.forget(req)
                await notify({
                  after: null,
                  before: doc,
                  collection: grantsSlug,
                  kind: 'grant',
                  operation: 'delete',
                  req,
                })
              },
            ],
          },
        }
      : null

    // -------------------------------------------------------------------------------
    // Host collections
    // -------------------------------------------------------------------------------

    const collections = [...(incoming.collections ?? [])]
    const indexOf = (slug: string, why: string): number => {
      const index = collections.findIndex((collection) => collection.slug === slug)
      if (index === -1) {
        throw new Error(
          `permissionsPlugin: the collection "${slug}" (${why}) is not in the config. If another plugin adds it, list permissionsPlugin after that plugin.`,
        )
      }
      return index
    }
    const replace = (slug: string, why: string, change: (collection: CollectionConfig) => CollectionConfig) => {
      const index = indexOf(slug, why)
      collections[index] = change(collections[index])
    }

    for (const slug of userCollections) {
      replace(slug, 'a user collection', withUserFields)
    }

    // The trash of every other collection that the definition names. Payload stores
    // what it is sent there, and a value that is not a date leaves SQLite with a row
    // it cannot read back.
    const namedCollections = new Set([
      ...perms.collections.keys(),
      ...perms.groups.keys(),
      ...Object.values(perms.scopeTypes),
    ])
    for (const slug of namedCollections) {
      if (userCollections.includes(slug) || !collections.some((collection) => collection.slug === slug)) {
        continue
      }
      replace(slug, 'named in the definition', (collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          beforeValidate: [validDeletedAt, ...(collection.hooks?.beforeValidate ?? [])],
        },
      }))
    }

    // Membership kept on the group document is the same kind of input as membership
    // kept on the user: adding somebody to the list gives them what the group holds.
    for (const [groupCollection, group] of perms.groups) {
      const name = group.membersField
      if (!name) {
        continue
      }
      replace(groupCollection, 'a group', (collection) => {
        const copy: CollectionConfig = { ...collection, fields: cloneFields(collection.fields) }
        // Present: `relationshipTo` has checked every members field.
        const field = findField(copy.fields, name) as Field
        addFieldHook(field, 'beforeValidate', async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
          // A new group holds nothing yet, also when it is a copy of another: grants
          // name their holder by id.
          if (overrideAccess || operation !== 'update' || originalDoc?.id === undefined) {
            return value
          }
          // A group in the trash gives its members nothing, so taking it out gives
          // every member what the group holds, as adding them would.
          const restored = trashChange(data, originalDoc, req) === 'restore'
          const before = restored ? [] : idList(originalDoc[name])
          const after = value === undefined ? idList(originalDoc[name]) : idList(value)
          if (after.some((id) => !before.includes(id))) {
            await requireHoldsOfGroups(req, groupCollection, [String(originalDoc.id)])
          }
          return value
        })
        return copy
      })
    }

    /**
     * Grants to delete once a document is really gone, per request and document.
     *
     * They are looked up before the delete, because on the SQL adapters the database
     * clears the reference when the document goes and they could not be found
     * afterwards. They are deleted after it, because `beforeDelete` also runs for a
     * delete that access control then refuses (Payload 3.67 runs the hook before it
     * applies the constraint that delete access returned), and an attempt must not cost
     * anybody their grants.
     */
    const doomedGrants = new WeakMap<PayloadRequest, Map<string, DocumentID[]>>()

    const cleanUp = (slug: string, sides: Array<'holder' | 'scope'>) => {
      if (!grantsSlug) {
        return
      }
      replace(slug, 'a holder or scope of grants', (collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          afterDelete: [
            ...(collection.hooks?.afterDelete ?? []),
            async ({ id, req }) => {
              const grantIDs = doomedGrants.get(req)?.get(`${slug}:${String(id)}`) ?? []
              doomedGrants.get(req)?.delete(`${slug}:${String(id)}`)
              if (grantIDs.length > 0) {
                await req.payload.delete({
                  collection: grantsSlug,
                  overrideAccess: true,
                  req,
                  where: { id: { in: grantIDs } },
                })
              }
            },
          ],
          beforeDelete: [
            ...(collection.hooks?.beforeDelete ?? []),
            async ({ id, req }) => {
              const { docs } = await req.payload.find({
                collection: grantsSlug,
                depth: 0,
                overrideAccess: true,
                pagination: false,
                req,
                select: {},
                where: {
                  or: sides.map((side) => ({
                    and: [{ [`${side}.relationTo`]: { equals: slug } }, { [`${side}.value`]: { equals: id } }],
                  })),
                },
              })
              const pending = doomedGrants.get(req) ?? new Map<string, DocumentID[]>()
              pending.set(
                `${slug}:${String(id)}`,
                docs.map((doc) => doc.id),
              )
              doomedGrants.set(req, pending)
            },
          ],
        },
      }))
    }
    for (const slug of new Set([...holderCollections, ...scopeCollections])) {
      cleanUp(slug, [
        ...(holderCollections.includes(slug) ? (['holder'] as const) : []),
        ...(scopeCollections.includes(slug) ? (['scope'] as const) : []),
      ])
    }

    for (const [slug, declaration] of perms.collections) {
      const createCapability = `${slug}:create`
      const updateCapability = `${slug}:update`
      const checksCreate = declaration.actions.includes('create')
      const checksUpdate = declaration.actions.includes('update')
      // Access functions built by `perms` already judge the incoming data. These hooks
      // repeat the judgement for every write under access control, for two reasons.
      // A collection whose access was written by hand, or with the wrong helper, must
      // not become a way to put a document in a scope the user has no rights in. And
      // Payload does not hand the incoming data to update access on every route: a
      // bulk update gets none on Payload 3.67, and a version restore gets none on any
      // version, so the access function alone cannot be relied on to see a move.
      // They are `beforeValidate` hooks because that is the stage at which Payload tells
      // a field hook whether access control is overridden.
      //
      // A create is judged on the data as it will be stored, which a field hook does
      // not have: Payload fills in a field's default, and on a duplicate the value of
      // the copied document, after that field's hooks have run. The collection's
      // `beforeValidate` hook runs after all fields and sees them, but is not told
      // whether access control is overridden. So the field hook notes the data objects
      // of creates that override access, and the collection hook judges every other
      // create. Payload hands both hooks the same object. Should a Payload version stop
      // doing so, trusted creates would be refused, which the tests notice, rather than
      // untrusted ones let through.
      const trustedCreates = new WeakSet<object>()
      if (
        declaration.scopeWriteChecks &&
        declaration.scopeFields.length > 0 &&
        (checksCreate || checksUpdate)
      ) {
        replace(slug, 'declared with scopedBy', (collection) => {
          const copy: CollectionConfig = {
            ...collection,
            fields: cloneFields(collection.fields),
            hooks: {
              ...collection.hooks,
              beforeValidate: [
                // Before the collection's own hooks: one of them may return a new data
                // object, which the note taken by the field hook would not be on.
                async ({ data, operation, req }) => {
                  if (operation === 'create' && checksCreate && !(data && trustedCreates.has(data))) {
                    const effective = await perms.effective(req)
                    if (!perms.createAllowed(effective, createCapability, slug, data)) {
                      throw forbidden(messages.outsideScope({ capability: createCapability, req }))
                    }
                  }
                  return data
                },
                ...(collection.hooks?.beforeValidate ?? []),
              ],
            },
          }
          declaration.scopeFields.forEach((scopeField, index) => {
            // Present: `relationshipTo` has checked every scope field.
            const field = findField(copy.fields, scopeField.field) as Field
            addFieldHook(
              field,
              'beforeValidate',
              async ({ data, operation, originalDoc, overrideAccess, req, value }) => {
                if (overrideAccess) {
                  if (operation === 'create' && index === 0 && data) {
                    trustedCreates.add(data)
                  }
                  return value
                }
                if (operation === 'update' && checksUpdate && value !== undefined) {
                  const before = idList(originalDoc?.[scopeField.field])
                  const added = idList(value).filter((id) => !before.includes(id))
                  if (added.length > 0) {
                    const effective = await perms.effective(req)
                    const everywhere = holds(effective, updateCapability)
                    if (
                      !everywhere &&
                      added.some(
                        (id) =>
                          !holds(effective, updateCapability, { id, collection: scopeField.collection }),
                      )
                    ) {
                      throw forbidden(messages.outsideScope({ capability: updateCapability, req }))
                    }
                  }
                  // A document in no scope is reached only by those who hold the
                  // capability everywhere. A scoped holder who empties the last scope
                  // field takes it away from everybody who works with it, themselves
                  // included, which an update right in one scope does not cover.
                  if (before.length > 0 && idList(value).length === 0) {
                    const stored = { ...originalDoc, ...data, [scopeField.field]: value } as Record<string, unknown>
                    const inNoScope = declaration.scopeFields.every(
                      (other) => idList(stored[other.field]).length === 0,
                    )
                    if (inNoScope && !holds(await perms.effective(req), updateCapability)) {
                      throw forbidden(messages.emptiedScope({ capability: updateCapability, req }))
                    }
                  }
                }
                return value
              },
            )
          })
          return copy
        })
      }
      if (declaration.creatorCapabilities.length > 0 && grantsSlug) {
        replace(slug, 'declared with creatorCapabilities', (collection) => ({
          ...collection,
          hooks: {
            ...collection.hooks,
            afterChange: [
              ...(collection.hooks?.afterChange ?? []),
              async ({ doc, operation, req }) => {
                if (
                  operation === 'create' &&
                  req.user &&
                  userCollections.includes(req.user.collection)
                ) {
                  await req.payload.create({
                    collection: grantsSlug,
                    data: {
                      capabilities: [...declaration.creatorCapabilities],
                      holder: { relationTo: req.user.collection, value: req.user.id },
                      scope: { relationTo: slug, value: doc.id },
                    },
                    overrideAccess: true,
                    req,
                  })
                  perms.forget(req)
                }
                return doc
              },
            ],
          },
        }))
      }
    }

    for (const slug of options.enforce ?? []) {
      if (!perms.collections.get(slug)?.actions.length) {
        throw new Error(
          `permissionsPlugin: "${slug}" is in enforce but has no actions declared in definePermissions.`,
        )
      }
      replace(slug, 'listed in enforce', (collection) => {
        return { ...collection, access: { ...collection.access, ...perms.crud(slug as TSlug) } }
      })
    }

    // -------------------------------------------------------------------------------
    // Config
    // -------------------------------------------------------------------------------

    const applyOverrides = (
      collection: CollectionConfig,
      overrides?: (collection: CollectionConfig) => CollectionConfig,
    ) => (overrides ? overrides(collection) : collection)

    collections.push(applyOverrides(rolesCollection, options.roles?.overrides))
    if (grantsCollection) {
      collections.push(
        applyOverrides(
          grantsCollection,
          options.grants === false ? undefined : options.grants?.overrides,
        ),
      )
    }

    const endpoints = [...(incoming.endpoints ?? [])]
    if (options.endpoint !== false) {
      endpoints.push({
        handler: async (req) =>
          // A visitor gets an empty answer, without the names of the scope types: they
          // are of use only for looking up what a user holds in a scope.
          Response.json(req.user ? await perms.snapshot(req) : anonymousSnapshot(), {
            // The answer differs per user and must never come from a shared cache.
            headers: { 'Cache-Control': 'private, no-store' },
          }),
        method: 'get',
        path: options.endpoint?.path ?? '/permissions/me',
      })
    }

    const syncSystemRoles = async (payload: Payload): Promise<void> => {
      for (const role of systemRoles.values()) {
        const {
          docs: [existing],
        } = await payload.find({
          collection: rolesSlug,
          depth: 0,
          limit: 1,
          overrideAccess: true,
          // A system role that somebody moved to the trash, where a host has turned
          // trash on for this collection, is found and taken out again below. Left
          // there, it would be missing for everybody who holds it and the create
          // further down would fail on its key.
          trash: true,
          where: { key: { equals: role.key } },
        })
        const data = {
          capabilities: [...role.capabilities],
          description: role.description,
          key: role.key,
          label: role.label ?? role.key,
        }
        try {
          if (!existing) {
            await payload.create({ collection: rolesSlug, context: { [SYNC_CONTEXT]: true }, data })
          } else if (role.codeOwned || existing.deletedAt) {
            await payload.update({
              id: existing.id,
              collection: rolesSlug,
              context: { [SYNC_CONTEXT]: true },
              data: {
                ...(role.codeOwned ? { capabilities: data.capabilities } : {}),
                ...(existing.deletedAt ? { deletedAt: null } : {}),
              },
              trash: true,
            })
          }
        } catch (error) {
          // Two instances starting together both try to create the role; the unique
          // key lets one win. Anything else is a real failure.
          const { totalDocs } = await payload.count({
            collection: rolesSlug,
            overrideAccess: true,
            trash: true,
            where: { key: { equals: role.key } },
          })
          if (totalDocs === 0) {
            throw error
          }
        }
      }
      perms.invalidateRoles(payload)
    }

    /**
     * Puts the `permissions` field on the user of every request, whichever way the
     * request authenticated. The synchronous checks (`userHas`, `userIsSuperUser`,
     * `hidden`) read it there.
     *
     * A login token already has it: Payload reads the token's user by id, and the hook
     * of the field computes it on such a read. The user of an API key is found with a
     * list query, where that hook leaves the field out because of its cost per row,
     * and a strategy of the host builds the user object in its own way.
     *
     * The field is added here, to the user a strategy has just returned, and not in a
     * hook on the user collection. A hook would have to tell Payload's own lookup from
     * a list that a client asks for, and everything it could go by (the query, the
     * headers) comes from the client on some supported Payload version. What a
     * strategy returns is the authenticated user and nothing else.
     *
     * Payload builds `authStrategies` before it calls `onInit`. The entries are
     * replaced, not changed, because a strategy object from the config is shared by
     * every Payload instance built from it.
     */
    const snapshotOnAuthentication = (payload: Payload): void => {
      payload.authStrategies = (payload.authStrategies ?? []).map((strategy) => ({
        ...strategy,
        authenticate: async (args) => {
          ensureGuarded(args.payload)
          const result = await strategy.authenticate(args)
          const user = result?.user as null | Record<string, unknown> | undefined
          if (!user || typeof user.collection !== 'string') {
            return result
          }
          // Newer Payload versions hand the strategy the request. With it, the checks
          // of the request reuse what is computed here. Older versions do not: there
          // the strategy read the user in a request of its own, in which the
          // `permissions` field was computed, and that request serves the steps
          // below, so that they reuse what it computed.
          const computed = user[fields.effective]
          const req =
            (args as { req?: PayloadRequest }).req ??
            (typeof computed === 'object' && computed !== null ? snapshotRequests.get(computed) : undefined) ??
            (await createLocalReq({ user: user as never }, args.payload))
          if (userCollections.includes(user.collection) && user[fields.effective] === undefined) {
            user[fields.effective] = await perms.snapshot({ payload: args.payload, req, user })
          }
          // Payload reads the user of a request with access control switched off, and
          // fills in the documents it relates to the same way. This user is what
          // `payload.auth` returns and what the admin panel sends to the browser, so
          // what it holds of other documents is made what the user reads, here.
          const auth = args.payload.collections[user.collection]?.config.auth as { depth?: number } | undefined
          await guard.checkUser(req, user.collection, user, { depth: (args as { isGraphQL?: boolean }).isGraphQL ? 0 : auth?.depth })
          return result
        },
      }))
    }

    /** The collections whose documents this plugin decides access to. */
    const guardedCollections = new Set<string>([
      rolesSlug,
      ...(grantsSlug ? [grantsSlug] : []),
      ...userCollections,
      ...perms.collections.keys(),
    ])

    /**
     * The admin panel keeps the order of a list as a preference of the user, and reads
     * the list in that order on every visit. An order the user may not ask for (typed
     * into the address by hand, or kept from a time when they could read the field)
     * would leave the list empty on every visit, with no column heading to choose
     * another order by. So when a refused `sort` is the one stored for the user and
     * the collection, it is taken out of the preference, and the query is answered
     * in the order of the collection.
     */
    const forgetStoredSort = async (req: PayloadRequest, slug: string, sort: unknown): Promise<boolean> => {
      if (!req.user) {
        return false
      }
      const found = await req.payload.find({
        collection: 'payload-preferences',
        depth: 0,
        limit: 1,
        overrideAccess: true,
        pagination: false,
        where: {
          and: [
            { key: { equals: `collection-${slug}` } },
            { 'user.relationTo': { equals: req.user.collection } },
            { 'user.value': { equals: req.user.id } },
          ],
        },
      })
      const preference = found.docs[0] as { id: number | string; value?: unknown } | undefined
      const value = preference?.value as ({ sort?: unknown } & Record<string, unknown>) | null | undefined
      // REST hands a sort over as a list and the admin panel stores it as one text.
      const written = (order: unknown): string =>
        ([] as unknown[])
          .concat(order ?? [])
          .flatMap((entry) => (typeof entry === 'string' ? entry.split(',') : [JSON.stringify(entry)]))
          .map((entry) => entry.trim())
          .filter(Boolean)
          .join(',')
      if (!preference || typeof value !== 'object' || value === null || written(value.sort) === '' || written(value.sort) !== written(sort)) {
        return false
      }
      const { sort: _refused, ...rest } = value
      await req.payload.update({
        id: preference.id,
        collection: 'payload-preferences',
        // The collection fills in its `user` field from the user of the write.
        data: { value: rest },
        depth: 0,
        overrideAccess: true,
        user: req.user,
      })
      return true
    }

    const guard = queryGuard({ beforeJudging: (req) => ensureGuarded(req.payload), forgetSort: forgetStoredSort })

    /**
     * Payload keeps a lock per document that somebody has open in the admin panel, in
     * a collection of its own that every logged-in user may write to. While a lock
     * that is not theirs exists, nobody can update or delete the document through the
     * API. Without this check, any user could lock a role, a grant or another user and
     * so keep an administrator from changing it.
     *
     * Payload stores a `document` sent as a list of one as the same lock, and may
     * read other shapes in ways this check does not know. The value is therefore
     * accepted in exactly one shape, `{ relationTo, value }`, and refused otherwise.
     *
     * The admin panel writes its locks through the database adapter when a user opens
     * the edit view. No hook runs there, so this check does not see those locks.
     */
    const lockGuard: FieldHook = async ({ operation, overrideAccess, req, value }) => {
      if (overrideAccess || (operation !== 'create' && operation !== 'update')) {
        return value
      }
      // An update that leaves the lock on its document, and a lock on a global.
      if (value === undefined || value === null) {
        return value
      }
      // One shape is understood: `{ relationTo, value }` with an id. Payload and the
      // database adapters read others as well, a list of one for example, and the
      // check below would be for a document other than the one that gets locked.
      const target = value as { relationTo?: unknown; value?: unknown }
      const known =
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value as object).every((key) => key === 'relationTo' || key === 'value') &&
        typeof target.relationTo === 'string' &&
        (typeof target.value === 'string' || typeof target.value === 'number')
      if (!known) {
        throw forbidden(messages.lockWithoutUpdate({ req }))
      }
      const id = target.value as number | string
      if (!guardedCollections.has(target.relationTo as string)) {
        return value
      }
      const slug = target.relationTo as string
      const update = req.payload.collections[slug]?.config.access?.update
      let allowed: unknown = update ? await Promise.resolve(update({ id, req })).catch(() => false) : Boolean(req.user)
      if (allowed && allowed !== true) {
        // A constraint: the document must be one of those it matches.
        const { totalDocs } = await req.payload.count({
          collection: slug,
          overrideAccess: true,
          req,
          where: { and: [allowed as Where, { id: { equals: id } }] },
        })
        allowed = totalDocs > 0
      }
      if (!allowed) {
        throw forbidden(messages.lockWithoutUpdate({ req }))
      }
      return value
    }

    /**
     * Adds the query guard to every collection, and the lock guard to Payload's
     * collection of locks. The collections of the config get the query guard when the
     * plugin runs (see the returned config). This is for the ones that exist only once
     * Payload has built its config: its own collections (locked documents,
     * preferences, jobs) are added after the plugins have run, and a query on one of
     * them can sort or filter through a relationship as well. The config a Payload
     * instance holds is shared with every other instance built from it, so a hook
     * that is there already is not added again.
     */
    const guardBuiltCollections = (payload: Payload): void => {
      for (const collection of payload.config.collections) {
        const hooks = collection.hooks as { afterOperation?: unknown[]; beforeOperation?: unknown[] }
        // The check on queries goes last, behind the hooks of plugins that are listed
        // after this one: a hook that ran after it could write a query nobody judges.
        hooks.beforeOperation = [...withoutGuards(hooks.beforeOperation), guard.beforeOperation]
        hooks.afterOperation = [...withoutGuards(hooks.afterOperation), guard.afterOperation]
        if (collection.slug === 'payload-locked-documents') {
          const document = collection.fields.find((field) => 'name' in field && field.name === 'document') as
            | { hooks?: { beforeValidate?: FieldHook[] } }
            | undefined
          if (document) {
            document.hooks = {
              ...document.hooks,
              beforeValidate: [...withoutGuards(document.hooks?.beforeValidate), lockGuard],
            }
          }
        }
      }
    }

    // How `ensureGuarded` finds these steps from a config that holds this hook.
    Object.assign(guard.beforeOperation, { [GUARD_BUILT]: guardBuiltCollections })
    const afterHotReload = ({ payload }: { payload: Payload }): void => ensureGuarded(payload)
    for (const hook of [guard.beforeOperation, guard.afterOperation, lockGuard, afterHotReload]) {
      Object.assign(hook, { [GUARD]: true })
    }

    return {
      ...incoming,
      collections: collections.map((collection) => ({
        ...collection,
        hooks: {
          ...collection.hooks,
          afterOperation: [...withoutGuards(collection.hooks?.afterOperation), guard.afterOperation],
          beforeOperation: [...withoutGuards(collection.hooks?.beforeOperation), guard.beforeOperation],
        },
      })),
      endpoints,
      hooks: {
        ...incoming.hooks,
        afterHotReload: [...withoutGuards((incoming.hooks as { afterHotReload?: unknown[] } | undefined)?.afterHotReload), afterHotReload],
      } as Config['hooks'],
      onInit: async (payload) => {
        requireSupportedPayload()
        snapshotOnAuthentication(payload)
        ensureGuarded(payload)
        // The roles first: the host's own onInit may create users, who need them.
        await syncSystemRoles(payload)
        await incoming.onInit?.(payload)
      },
    }
  }

/**
 * Marks the hooks that the plugin puts on collections Payload has built, and names the
 * steps that put them there. Both are registered symbols: in development the module of
 * the plugin can be loaded again while Payload keeps running, and a hook of the
 * earlier load must still be known as one of the plugin's.
 */
const GUARD = Symbol.for('payload-permissions.guard')
const GUARD_BUILT = Symbol.for('payload-permissions.guardBuiltCollections')

/**
 * A list of hooks without the plugin's own. The plugin adds its hook after this, so
 * that a list holds it once, also when the steps are taken a second time or by a
 * second call of the plugin on a config that was built again.
 */
const withoutGuards = <T>(hooks: T[] | undefined): T[] => (hooks ?? []).filter((hook) => !(hook as { [GUARD]?: boolean })[GUARD])
const guardedConfigs = new WeakSet<object>()

/**
 * Takes the steps of `guardBuiltCollections` once for every config a Payload instance
 * turns out to hold. Payload's hot reload in development puts a config that was built
 * again in place of the one `onInit` saw, and does not call `onInit` again, so the
 * steps would be missing from the new config. They are taken after a hot reload where
 * Payload has a hook for that, and otherwise at the next request or operation.
 *
 * A config that was built again comes from another call of the plugin than the one
 * that wrapped the authentication strategies, which Payload keeps over a reload. So
 * the steps are looked up in the config itself: the plugin's hook on queries carries
 * those of the call that made it.
 */
const ensureGuarded = (payload: Payload): void => {
  if (guardedConfigs.has(payload.config)) {
    return
  }
  guardedConfigs.add(payload.config)
  for (const collection of payload.config.collections) {
    for (const hook of collection.hooks?.beforeOperation ?? []) {
      const steps = (hook as { [GUARD_BUILT]?: (payload: Payload) => void })[GUARD_BUILT]
      if (steps) {
        steps(payload)
        return
      }
    }
  }
}

/** The oldest Payload version the plugin's hooks are written for. */
const MIN_PAYLOAD = [3, 67, 0] as const

/**
 * The version of the Payload that is running: the package that `payload` resolves to
 * from this file, which is the one whose hooks call the plugin. The folder the
 * application was started in can hold another copy, in a monorepo for one. Nothing
 * where the package cannot be found or read (a bundle without `node_modules`).
 */
const runningPayloadVersion = (): string | undefined => {
  try {
    let folder = dirname(createRequire(import.meta.url).resolve('payload'))
    for (let steps = 0; steps < 6; steps++) {
      const file = join(folder, 'package.json')
      if (existsSync(file)) {
        const found = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string }
        if (found.name === 'payload') {
          return found.version
        }
      }
      folder = dirname(folder)
    }
  } catch {
    // Not resolvable here: the check is left out.
  }
  return undefined
}

/**
 * Stops Payload from starting on a version older than the plugin supports. A package
 * manager only warns about the peer range, and on an older Payload some queries do not
 * run the hooks of this plugin at all, so its checks would be missing without a sign.
 * Where the running version cannot be read, the check is left out.
 */
const requireSupportedPayload = (): void => {
  const version = runningPayloadVersion()
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number)
  if (!version || !parts) {
    return
  }
  for (const [index, least] of MIN_PAYLOAD.entries()) {
    if (parts[index] > least) {
      return
    }
    if (parts[index] < least) {
      throw new Error(
        `@xtr-dev/payload-permissions needs Payload ${MIN_PAYLOAD.join('.')} or newer, and this project has Payload ${version}. On older versions some queries do not run the plugin's checks. Update payload and the @payloadcms packages.`,
      )
    }
  }
}

/**
 * Copies a field list deeply enough that adding a hook to one field does not change the
 * host's own field objects, which it may share between collections.
 */
const cloneFields = (fields: Field[]): Field[] =>
  fields.map((field) => {
    const copy = { ...field } as Field
    if ('fields' in copy && Array.isArray(copy.fields) && (copy.type === 'row' || copy.type === 'collapsible')) {
      copy.fields = cloneFields(copy.fields)
    }
    if (copy.type === 'tabs') {
      copy.tabs = copy.tabs.map((tab) => ({ ...tab, fields: cloneFields(tab.fields) }))
    }
    return copy
  })
