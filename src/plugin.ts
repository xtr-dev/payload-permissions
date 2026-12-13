import type {
  Access,
  CollectionConfig,
  Config,
  Field,
  FieldHook,
  Payload,
  PayloadRequest,
  Where,
} from 'payload'

import { APIError } from 'payload'

import type { PermissionMessages } from './messages.js'
import type { Effective, GrantResolver, Permissions } from './permissions.js'

import { defaultMessages } from './messages.js'
import { relationID } from './permissions.js'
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
     * Decides whether a write may put roles or capabilities on a user. `capabilities`
     * returns what the write adds: the capabilities themselves, or those of the roles.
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
    const requireMayGive = async (args: {
      capabilities: () => Promise<string[]> | string[]
      operation: string | undefined
      overrideAccess: boolean | undefined
      req: PayloadRequest
      userCollection: string
    }): Promise<void> => {
      const { operation, overrideAccess, req, userCollection } = args
      const carriedCreate = operation === 'create' && req.payloadAPI !== 'local'
      if (overrideAccess && !carriedCreate) {
        return
      }
      if (overrideAccess && userCollection === adminUserCollection && (await hasNoUsers(req, userCollection))) {
        return
      }
      if (!req.user) {
        throw forbidden(messages.anonymousGrant({ req }))
      }
      // First the right to give anything at all. Its refusal names only that
      // capability, so that somebody who may not read what a role contains does not
      // learn it from the refusal of the role.
      await requireHolds(req, [MANAGE_GRANTS])
      await requireHolds(req, await args.capabilities())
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
                const restored =
                  operation === 'update' && Boolean(originalDoc?.deletedAt) && data?.deletedAt === null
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
              if (data.deletedAt) {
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
            async ({ operation, originalDoc, overrideAccess, req, value }) => {
              if (operation === 'read') {
                return value
              }
              // On a create there is a document only when the create is a duplicate.
              // The copy starts with the roles of the copied user unless the client
              // sends others, and a new account held nothing before.
              const existing = idList(originalDoc?.[fields.roles])
              const previous = operation === 'update' ? existing : []
              const added = (value === undefined ? existing : idList(value)).filter((id) => !previous.includes(id))
              if (added.length > 0) {
                await requireMayGive({
                  capabilities: () => capabilitiesOfRoles(req, added),
                  operation,
                  overrideAccess,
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
            async ({ operation, originalDoc, overrideAccess, req, value }) => {
              if (operation === 'read') {
                return value
              }
              // As for the roles above: on a duplicate the copied user's capabilities
              // count as added.
              const existing = stringList(originalDoc?.[fields.capabilities])
              const previous = operation === 'update' ? existing : []
              const next = value === undefined ? existing : capabilityList(value, notCapabilities(req))
              const added = next.filter((capability) => !previous.includes(capability))
              refuseUnknown(next, existing, req)
              if (added.length > 0) {
                await requireMayGive({
                  capabilities: () => added,
                  operation,
                  overrideAccess,
                  req,
                  userCollection,
                })
              }
              // The list as checked, so that a single string is stored as a list of one.
              return value === undefined ? value : next
            },
          ],
        },
      },
      {
        name: fields.effective,
        type: 'json',
        access: {
          create: () => false,
          read: selfOrManager(userCollection),
          update: () => false,
        },
        admin: { hidden: true },
        hooks: {
          afterRead: [
            async ({ findMany, originalDoc, req }) => {
              // In a list this would cost a grants query per row. Single reads are
              // what the admin panel and the JWT strategy do for the current user.
              if (findMany || !originalDoc || originalDoc.id === undefined) {
                return undefined
              }
              return perms.snapshot({
                payload: req.payload,
                req,
                user: { ...originalDoc, collection: userCollection },
              })
            },
          ],
        },
        virtual: true,
      },
    ]

    const withUserFields = (collection: CollectionConfig): CollectionConfig => ({
      ...collection,
      fields: [...collection.fields, ...userFields(collection.slug)],
      hooks: {
        ...collection.hooks,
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
    })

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
          },
          fields: [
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
                    // Taking it out is an update of the whole grant and is judged below.
                    if (merged.deletedAt) {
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

    /**
     * Grants to delete once a document is really gone, per request and document.
     *
     * They are looked up before the delete, because on the SQL adapters the database
     * clears the reference when the document goes and they could not be found
     * afterwards. They are deleted after it, because `beforeDelete` also runs for a
     * delete that access control then refuses (Payload 3.50 runs the hook before it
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
      // bulk update gets none on Payload 3.50, and a version restore gets none on any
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
          const result = await strategy.authenticate(args)
          const user = result?.user as null | Record<string, unknown> | undefined
          if (
            user &&
            typeof user.collection === 'string' &&
            userCollections.includes(user.collection) &&
            user[fields.effective] === undefined
          ) {
            // Newer Payload versions hand the strategy the request. With it, the
            // checks of the request reuse what is computed here.
            const { req } = args as { req?: PayloadRequest }
            user[fields.effective] = await perms.snapshot({ payload: args.payload, req, user })
          }
          return result
        },
      }))
    }

    return {
      ...incoming,
      collections,
      endpoints,
      onInit: async (payload) => {
        snapshotOnAuthentication(payload)
        // The roles first: the host's own onInit may create users, who need them.
        await syncSystemRoles(payload)
        await incoming.onInit?.(payload)
      },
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
