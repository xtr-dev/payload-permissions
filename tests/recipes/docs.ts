/**
 * The TypeScript code blocks of docs/scopes.md and docs/guards.md, in the order they
 * appear there, so that the type-check covers them. The blocks of docs/recipes.md are in
 * siblings.ts. When a block changes in a page, change it here too.
 */
import type { Access, CollectionBeforeChangeHook, CollectionConfig, Endpoint, Payload } from 'payload'

import type { PermissionsSnapshot as ExportedSnapshot } from '../../src/index.js'

import { permissionsPlugin } from '../../src/index.js'
import { perms, scoped } from './readme.js'

// --- docs/scopes.md: What a grant reaches -------------------------------------------

const membersOfOwnBookings: Access = async ({ req }) => {
  if (!req.user) {
    return false
  }
  const { docs } = await req.payload.find({
    collection: 'bookings',
    depth: 0,
    overrideAccess: false,
    pagination: false,
    select: { member: true },
    user: req.user,
  })
  const members = docs.flatMap((booking) => (booking.member ? [booking.member as number | string] : []))
  return members.length > 0 ? { id: { in: members } } : false
}

/** The read access of a users collection that lets a holder read the members of the bookings they read. */
export const usersRead: Access = scoped.anyOf(({ req }) => (req.user ? { id: { equals: req.user.id } } : false), membersOfOwnBookings)

// --- docs/scopes.md: Memberships you already store ---------------------------------

export const fromMemberships = permissionsPlugin(scoped, {
  grantResolvers: [
    {
      grantsFor: async ({ payload, req, user }) => {
        const { docs } = await payload.find({
          collection: 'memberships',
          depth: 0,
          pagination: false,
          req,
          where: { user: { equals: user.id } },
        })
        // `role` holds the key of a role, and `team` the id of a team.
        return docs.map((membership) => ({ roles: [membership.role], scope: { team: membership.team } }))
      },
    },
  ],
  grants: false, // no grants collection: everything comes from the resolver
})

// --- docs/scopes.md: Finding the users who hold a capability -----------------------

export const findEditors = async (payload: Payload, teamID: number | string) => {
  const editors = await payload.find({
    collection: 'users',
    where: await scoped.usersWhere(payload, 'posts:update', { scope: { team: teamID } }),
  })
  return editors
}

// --- docs/guards.md: Public sign-up ------------------------------------------------
// The `defaultRole` block is `signUpWithDefaultRole` in readme.ts. The three blocks below
// are also compiled against generated Payload types, in typed/signUp.ts.

/** Gives every account that signs up by itself the customer role, whatever the request said. */
export const giveCustomerRole: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
  if (operation === 'create' && !req.user) {
    const { docs } = await req.payload.find({
      collection: 'roles',
      depth: 0,
      limit: 1,
      req,
      where: { key: { equals: 'customer' } },
    })
    // Assign, do not add to what is there: `data` can hold what the client sent.
    data.roles = docs.map((role) => role.id)
    data.capabilities = []
  }
  return data
}

export const signUp: Endpoint = {
  handler: async (req) => {
    const body = (await req.json?.()) as { email?: unknown; password?: unknown }
    if (typeof body.email !== 'string' || typeof body.password !== 'string') {
      return Response.json({ message: 'Send an email and a password.' }, { status: 400 })
    }
    const customer = await req.payload.create({
      collection: 'customers',
      // Only the fields a visitor may choose. Never spread the request body in here.
      data: { email: body.email, password: body.password },
      overrideAccess: true,
      req,
    })
    return Response.json({ id: customer.id }, { status: 201 })
  },
  method: 'post',
  path: '/sign-up',
}

export const Customers: CollectionConfig = {
  slug: 'customers',
  auth: true,
  endpoints: [signUp],
  fields: [],
  hooks: { beforeChange: [giveCustomerRole] },
}

// --- docs/guards.md: `superAdmin`: a way back in -----------------------------------

export const withSuperAdmin = permissionsPlugin(perms, {
  superAdmin: ({ user }) => user.email === process.env.ROOT_EMAIL,
})

// --- docs/guards.md: An audit log --------------------------------------------------

export const withAuditLog = permissionsPlugin(perms, {
  onChange: async ({ after, before, kind, operation, req }) => {
    await req.payload.create({
      collection: 'audit-log',
      data: { actor: req.user?.id, after, before, kind, operation },
      req,
    })
  },
})

// --- docs/guards.md: Messages ------------------------------------------------------

export const withMessages = permissionsPlugin(perms, {
  messages: {
    cannotGrant: ({ capabilities, req }) =>
      req?.i18n.language === 'nl'
        ? `Je kunt niet geven wat je zelf niet hebt: ${capabilities.join(', ')}.`
        : `You cannot give what you do not hold: ${capabilities.join(', ')}.`,
  },
})

// --- docs/reference.md: The snapshot and the endpoint ------------------------------

/**
 * The interface as docs/reference.md prints it, with a function in each direction that
 * compiles only while it and the exported type accept the same values.
 */
export const snapshotAsDocumented = () => {
  interface PermissionsSnapshot {
    /** Capabilities held everywhere. A super user has `['*']` here. */
    global: string[]
    /** Collection slug of the scope document, then its id, then the capabilities held there. */
    scopes: Record<string, Record<string, string[]>>
    /** Scope type name to collection slug, so that `{ team: id }` can be looked up in `scopes`. */
    scopeTypes: Record<string, string>
    /** True when the user holds the wildcard everywhere or the `superAdmin` option says so. */
    superUser: boolean
    /** The user the snapshot is for, or `null` when no one is logged in. */
    user: { collection: string; id: number | string } | null
  }
  const toExported = (snapshot: PermissionsSnapshot): ExportedSnapshot => snapshot
  const toDocumented = (snapshot: ExportedSnapshot): PermissionsSnapshot => snapshot
  return { toDocumented, toExported }
}
