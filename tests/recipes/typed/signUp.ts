/**
 * The sign-up block of docs/guards.md ("Giving new accounts a role"), type-checked
 * against generated types, as it is in an application that has run
 * `payload generate:types`. With generated types `payload.create` wants `email` and
 * `password` as strings, which the untyped configs of the other recipe files do not show.
 *
 * This folder is a TypeScript project of its own (see tsconfig.json), because
 * payload-types.ts declares the collections for every file compiled with it.
 * Regenerate that file after changing the collections in payload.config.ts:
 *
 *   PAYLOAD_CONFIG_PATH=tests/recipes/typed/payload.config.ts pnpm payload generate:types
 */
import type { CollectionBeforeChangeHook, CollectionConfig, Endpoint } from 'payload'

/** Gives every account that signs up by itself the customer role, whatever the request said. */
const giveCustomerRole: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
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

const signUp: Endpoint = {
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
