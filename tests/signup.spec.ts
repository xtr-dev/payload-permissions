import type { CollectionConfig, Endpoint } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { createFixture } from '../dev/fixture.js'
import { createActor, rest, startApp } from './helpers/app.js'
import { giveCustomerRole, signUp } from './recipes/readme.js'

/**
 * Sign-up endpoints a host might write, on three user collections besides `users`:
 *
 * - `customers` has no hook, so new accounts get the default role (`member`).
 * - `subscribers` uses the README's `beforeChange` hook, which sets the `customer` role.
 * - `leads` sets the same role in a collection `beforeValidate` hook.
 *
 * Each has three endpoints. `/sign-up` is the README's: it passes on the email address
 * and password only. `/naive` passes the whole request body on with the request.
 * `/detached` passes the whole body on without the request, which makes the create a
 * Local API call that the plugin cannot tell from a seed script.
 */
let app: TestApp
let adminRole: number | string

const endpoints = (slug: string): Endpoint[] => [
  {
    ...signUp,
    handler: async (req) => {
      const body = (await req.json?.()) as { email?: string; password?: string }
      const created = await req.payload.create({
        collection: slug,
        data: { email: body.email, password: body.password },
        overrideAccess: true,
        req,
      })
      return Response.json({ id: created.id }, { status: 201 })
    },
  },
  {
    handler: async (req) => {
      const created = await req.payload.create({ collection: slug, data: await req.json?.(), overrideAccess: true, req })
      return Response.json({ id: created.id }, { status: 201 })
    },
    method: 'post',
    path: '/naive',
  },
  {
    handler: async (req) => {
      const created = await req.payload.create({ collection: slug, data: await req.json?.() })
      return Response.json({ id: created.id }, { status: 201 })
    },
    method: 'post',
    path: '/detached',
  },
]

beforeAll(async () => {
  const { pluginOptions } = createFixture()
  app = await startApp('signup', {
    collections: (collections) => [
      ...collections.map((collection): CollectionConfig =>
        collection.slug === 'customers' ? { ...collection, endpoints: endpoints('customers') } : collection,
      ),
      { slug: 'subscribers', auth: true, endpoints: endpoints('subscribers'), fields: [], hooks: { beforeChange: [giveCustomerRole] } },
      { slug: 'leads', auth: true, endpoints: endpoints('leads'), fields: [], hooks: { beforeValidate: [giveCustomerRole as never] } },
    ],
    options: {
      systemRoles: [...(pluginOptions.systemRoles ?? []), { capabilities: ['posts:read'], key: 'customer' }],
      userCollections: ['users', 'customers', 'subscribers', 'leads'],
    },
  })
  const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: 'admin' } } })
  adminRole = docs[0].id
})
afterAll(() => app?.stop())

let counter = 0
const account = (extra: object = {}) => ({ email: `signup-${++counter}@example.com`, password: 'test-password', ...extra })
const stored = async (collection: string, id: number | string) => {
  const doc = await app.payload.findByID({ id, collection, depth: 1 })
  return {
    capabilities: (doc.capabilities ?? []) as string[],
    roles: ((doc.roles ?? []) as Array<{ key: string }>).map((role) => role.key),
  }
}
const count = async (collection: string) => (await app.payload.count({ collection })).totalDocs

describe('a sign-up endpoint that passes the request body on', () => {
  it('is refused when the body carries roles or capabilities, in every collection and hook variant', async () => {
    for (const collection of ['customers', 'subscribers', 'leads']) {
      const before = await count(collection)
      for (const extra of [{ roles: [adminRole] }, { capabilities: ['*'] }, { capabilities: '*' }]) {
        const response = await rest(app, 'POST', `/${collection}/naive`, { body: account(extra) })
        expect(response.status, collection).toBe(403)
        expect(response.json.errors[0].message).toBe('Roles and capabilities cannot be set without being logged in.')
      }
      expect(await count(collection)).toBe(before)
    }
  })

  it('works without them, and the account gets the default role', async () => {
    const response = await rest(app, 'POST', '/customers/naive', { body: account() })
    expect(response.status).toBe(201)
    expect(await stored('customers', response.json.id)).toEqual({ capabilities: [], roles: ['member'] })
  })

  it('accepts empty lists, which grant nothing', async () => {
    const response = await rest(app, 'POST', '/customers/naive', { body: account({ capabilities: [], roles: [] }) })
    expect(response.status).toBe(201)
    expect(await stored('customers', response.json.id)).toEqual({ capabilities: [], roles: ['member'] })
  })
})

describe('a sign-up endpoint with a hook that sets the role', () => {
  it('stores the role of a collection beforeChange hook', async () => {
    const response = await rest(app, 'POST', '/subscribers/sign-up', { body: account() })
    expect(response.status).toBe(201)
    expect(await stored('subscribers', response.json.id)).toEqual({ capabilities: [], roles: ['customer'] })
  })

  it('stores the role of a collection beforeValidate hook', async () => {
    const response = await rest(app, 'POST', '/leads/sign-up', { body: account() })
    expect(response.status).toBe(201)
    expect(await stored('leads', response.json.id)).toEqual({ capabilities: [], roles: ['customer'] })
  })

  it('ignores roles in the body, because the endpoint passes on two fields only', async () => {
    const response = await rest(app, 'POST', '/subscribers/sign-up', { body: account({ capabilities: ['*'], roles: [adminRole] }) })
    expect(response.status).toBe(201)
    expect(await stored('subscribers', response.json.id)).toEqual({ capabilities: [], roles: ['customer'] })
  })
})

describe('a create without the request', () => {
  it('is a Local API call to the plugin: what the endpoint passes in is stored', async () => {
    const response = await rest(app, 'POST', '/customers/detached', { body: account({ capabilities: ['*'], roles: [adminRole] }) })
    expect(response.status).toBe(201)
    // The plugin trusts server code here. Passing the body on was the endpoint's mistake.
    expect(await stored('customers', response.json.id)).toEqual({ capabilities: ['*'], roles: ['admin'] })
  })

  it('still cannot smuggle anything past a hook that assigns', async () => {
    for (const collection of ['subscribers', 'leads']) {
      const response = await rest(app, 'POST', `/${collection}/detached`, { body: account({ capabilities: ['*'], roles: [adminRole] }) })
      expect(response.status).toBe(201)
      expect(await stored(collection, response.json.id)).toEqual({ capabilities: [], roles: ['customer'] })
    }
  })
})

describe('creates the rule leaves alone', () => {
  it('lets server code outside a request create an account with a role', async () => {
    const created = await app.payload.create({ collection: 'customers', data: account({ roles: [adminRole] }) })
    expect((await stored('customers', created.id)).roles).toEqual(['admin'])
  })

  it('lets a logged-in holder of permissions:manage-grants give what they hold, and no more', async () => {
    const manager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const allowed = await rest(app, 'POST', '/customers', { body: account({ capabilities: ['posts:read'] }), token: manager.token })
    expect(allowed.status).toBe(201)
    expect((await stored('customers', allowed.json.doc.id)).capabilities).toEqual(['posts:read'])
    const refused = await rest(app, 'POST', '/customers', { body: account({ roles: [adminRole] }), token: manager.token })
    expect(refused.status).toBe(403)
  })
})
