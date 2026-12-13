import type { CollectionConfig, Endpoint } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { createActor, graphql, message, rest, severalInstances, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * Payload's `first-register` route exists for every auth collection. While the
 * collection is empty it creates an account from the body of the request, with access
 * control overridden, for whoever asks: a visitor, or a user who is logged in to
 * another user collection. The same goes for a host endpoint that passes the request
 * and its body on with `overrideAccess: true`.
 *
 * Roles and capabilities in such a create are judged as if access were not overridden:
 * the sender must manage grants everywhere and hold what the account would get. The one
 * exception is the first account of the admin panel's collection.
 *
 * `users` is the admin panel's collection. `customers` and `members` are two more user
 * collections, and `members` stays empty until a test fills it.
 */
let app: TestApp
let roles: Record<string, ID>

/** A host endpoint that passes the whole body on with the request, access overridden. */
const naive: Endpoint = {
  handler: async (req) => {
    const created = await req.payload.create({
      collection: 'customers',
      data: (await req.json?.()) as never,
      overrideAccess: true,
      req,
    })
    return Response.json({ id: created.id }, { status: 201 })
  },
  method: 'post',
  path: '/naive',
}

beforeAll(async () => {
  app = await startApp('first-register', {
    collections: (collections) => [
      ...collections.map((collection): CollectionConfig =>
        collection.slug === 'customers' ? { ...collection, endpoints: [naive] } : collection,
      ),
      { slug: 'members', auth: true, fields: [] },
    ],
    options: { firstUserRole: 'admin', userCollections: ['users', 'customers', 'members'] },
  })
  const { docs } = await app.payload.find({ collection: 'roles', pagination: false })
  roles = Object.fromEntries(docs.map((role) => [role.key, role.id])) as Record<string, ID>
  // The first user of the admin collection gets the first-user role. The actors of
  // the tests come after this one and hold only what a test gives them.
  await createActor(app)
})
afterAll(() => app?.stop())

let counter = 0
const account = (extra: object = {}) => ({
  email: `register-${++counter}@example.com`,
  password: 'test-password',
  ...extra,
})
const all = async (collection: string): Promise<Doc[]> =>
  (await app.payload.find({ collection, depth: 0, pagination: false })).docs as Doc[]
const empty = async (collection: string) => {
  await app.payload.delete({ collection, where: { id: { exists: true } } })
}

describe('first-register of another user collection, sent by a logged-in user', () => {
  it('refuses a user without rights who names the administrator role or the wildcard', async () => {
    const low = await createActor(app)
    for (const extra of [{ roles: [roles.admin] }, { capabilities: ['*'] }, { capabilities: '*' }, { roles: [roles.viewer] }]) {
      const response = await rest(app, 'POST', '/customers/first-register', { body: account(extra), token: low.token })
      expect(response.status, JSON.stringify(extra)).toBe(403)
      expect(message(response)).toBe('You cannot grant what you do not hold yourself: "permissions:manage-grants".')
    }
    expect(await all('customers')).toHaveLength(0)
  })

  it('refuses a customer who registers the first member, the first user of a third collection', async () => {
    const customer = await createActor(app, { collection: 'customers' })
    for (const extra of [{ roles: [roles.admin] }, { capabilities: ['*'] }]) {
      const response = await rest(app, 'POST', '/members/first-register', { body: account(extra), token: customer.token })
      expect(response.status, JSON.stringify(extra)).toBe(403)
    }
    expect(await all('members')).toHaveLength(0)
    await empty('customers')
  })

  it('refuses a holder of permissions:manage-grants who names more than they hold', async () => {
    const manager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const response = await rest(app, 'POST', '/customers/first-register', {
      body: account({ roles: [roles.admin] }),
      token: manager.token,
    })
    expect(response.status).toBe(403)
    expect(message(response)).toBe('You cannot grant what you do not hold yourself: "*".')
    expect(await all('customers')).toHaveLength(0)
  })

  it('lets a holder of permissions:manage-grants give what they hold, as on any create', async () => {
    const manager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const response = await rest(app, 'POST', '/customers/first-register', {
      body: account({ capabilities: ['posts:read'], roles: [roles.viewer] }),
      token: manager.token,
    })
    expect(response.status).toBe(200)
    const [customer] = await all('customers')
    expect(customer.capabilities).toEqual(['posts:read'])
    expect(customer.roles).toEqual([roles.viewer])
    await empty('customers')
  })

  it('registers an account without roles, which gets the default role', async () => {
    const low = await createActor(app)
    const response = await rest(app, 'POST', '/customers/first-register', { body: account(), token: low.token })
    expect(response.status).toBe(200)
    expect((await all('customers'))[0].roles).toEqual([roles.member])
    await empty('customers')
  })
})

describe('the same create by other routes', () => {
  it('refuses a visitor on first-register, with the message for a create without a login', async () => {
    for (const collection of ['customers', 'members']) {
      const response = await rest(app, 'POST', `/${collection}/first-register`, { body: account({ roles: [roles.admin] }) })
      expect(response.status).toBe(403)
      expect(message(response)).toBe('Roles and capabilities cannot be set without being logged in.')
      expect(await all(collection)).toHaveLength(0)
    }
  })

  it('refuses a logged-in user without rights on a host endpoint that passes the body on', async () => {
    const low = await createActor(app)
    for (const extra of [{ roles: [roles.admin] }, { capabilities: ['*'] }]) {
      const response = await rest(app, 'POST', '/customers/naive', { body: account(extra), token: low.token })
      expect(response.status, JSON.stringify(extra)).toBe(403)
    }
    expect(await all('customers')).toHaveLength(0)
  })

  it('refuses the GraphQL create mutation with roles or capabilities', async () => {
    const low = await createActor(app)
    for (const extra of [`roles: [${JSON.stringify(roles.admin)}]`, 'capabilities: ["*"]']) {
      const answer = await graphql(
        app,
        `mutation { createCustomer(data: { email: "gql-${++counter}@example.com", password: "test-password", ${extra} }) { id } }`,
        low.token,
      )
      expect(answer.errors?.[0]?.message, extra).toBe(
        'You cannot grant what you do not hold yourself: "permissions:manage-grants".',
      )
    }
    expect(await all('customers')).toHaveLength(0)
  })

  it('stores what server code names in a Local API call outside a request', async () => {
    const created = (await app.payload.create({
      collection: 'customers',
      data: account({ capabilities: ['posts:read'], roles: [roles.admin] }),
    })) as Doc
    const stored = (await app.payload.findByID({ id: created.id, collection: 'customers', depth: 0 })) as Doc
    expect(stored.roles).toEqual([roles.admin])
    expect(stored.capabilities).toEqual(['posts:read'])
    await empty('customers')
  })
})

/**
 * Payload's `first-register` looks only at users outside the trash, so it opens again
 * when every user of a collection with `trash: true` has been trashed. That is not a
 * new installation: nobody gets the first-user role there, and nobody picks roles.
 */
describe.skipIf(!severalInstances)('first-register of the admin collection after every user was trashed', () => {
  let trashed: TestApp
  let trashedRoles: Record<string, ID>
  beforeAll(async () => {
    trashed = await startApp('first-register-trash', {
      collections: (collections) =>
        collections.map((collection) =>
          collection.slug === 'users' ? ({ ...collection, trash: true } as CollectionConfig) : collection,
        ),
      options: { firstUserRole: 'admin', userCollections: ['users', 'customers'] },
    })
    const { docs } = await trashed.payload.find({ collection: 'roles', pagination: false })
    trashedRoles = Object.fromEntries(docs.map((role) => [role.key, role.id])) as Record<string, ID>
  })
  afterAll(() => trashed?.stop())

  it('gives the first user the first-user role, and accepts roles picked on the form', async () => {
    const response = await rest(trashed, 'POST', '/users/first-register', {
      body: { email: 'owner@example.com', password: 'test-password', roles: [trashedRoles.editor] },
    })
    expect(response.status).toBe(200)
    const { docs } = await trashed.payload.find({ collection: 'users', depth: 0 })
    expect(docs[0].roles).toEqual([trashedRoles.editor, trashedRoles.admin])
  })

  it('refuses roles and capabilities once that user is in the trash', async () => {
    const { docs } = await trashed.payload.find({ collection: 'users', depth: 0 })
    await trashed.payload.update({
      id: docs[0].id,
      collection: 'users',
      data: { deletedAt: new Date().toISOString() } as never,
    })
    for (const extra of [{ roles: [trashedRoles.admin] }, { capabilities: ['*'] }]) {
      const response = await rest(trashed, 'POST', '/users/first-register', {
        body: { email: 'visitor@example.com', password: 'test-password', ...extra },
      })
      expect(response.status, JSON.stringify(extra)).toBe(403)
      expect(message(response)).toBe('Roles and capabilities cannot be set without being logged in.')
    }
    expect((await trashed.payload.find({ collection: 'users' })).docs).toHaveLength(0)
  })

  it('gives an account registered then the default role and not the first-user role', async () => {
    const response = await rest(trashed, 'POST', '/users/first-register', {
      body: { email: 'visitor@example.com', password: 'test-password' },
    })
    // Payload itself opens the route again. The plugin decides only what the account holds.
    expect(response.status).toBe(200)
    const { docs } = await trashed.payload.find({ collection: 'users', depth: 0 })
    expect(docs[0].roles).toEqual([trashedRoles.member])
  })
})
