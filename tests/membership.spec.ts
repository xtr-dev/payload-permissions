import type { CollectionConfig } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { definePermissions, permissionsPlugin } from '../src/index.js'
import { createActor, grant, graphql, message, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A member of a group holds every grant of the group. The field that stores membership
 * is therefore a field through which a user comes to hold something, like the roles and
 * the capabilities, and a write that adds a group to it is judged like creating the
 * grants of that group for the user: the writer must manage grants in the scope of each
 * and hold what it contains there.
 *
 * The rule is the plugin's own, so it holds on routes where Payload does not ask the
 * field access of the host: `first-register` creates an account with access control
 * overridden, for a visitor and for a user of another collection alike.
 *
 * `customers` is a second user collection whose `teams` field has no field access at
 * all, and every logged-in user may create, update and duplicate customers. Team H
 * holds the editor role and grant management in organisation O. Team E holds nothing.
 */
let app: TestApp
let H: Doc, E: Doc, O: Doc
/** A user of `users` without any rights. */
let low: Actor
/** Manages grants in organisation O and holds there what team H holds. */
let manager: Actor
let admin: Actor

const cannotManage = 'You cannot grant what you do not hold yourself: "permissions:manage-grants".'
let counter = 0
const account = (extra: object = {}) => ({
  email: `member-${++counter}@example.com`,
  password: 'test-password',
  ...extra,
})
const customers = async (): Promise<Doc[]> =>
  (await app.payload.find({ collection: 'customers', depth: 0, pagination: false })).docs as Doc[]
const teamsOf = async (id: ID): Promise<string[]> =>
  (((await app.payload.findByID({ id, collection: 'customers', depth: 0 })) as Doc).teams ?? []).map(String)
const loggedIn = async (data: { email: string; password: string }) =>
  (await rest(app, 'POST', '/customers/login', { body: data })).json.token as string

beforeAll(async () => {
  app = await startApp('membership', {
    collections: (collections) =>
      collections.map((collection): CollectionConfig =>
        collection.slug === 'customers'
          ? {
              ...collection,
              access: { create: ({ req }) => Boolean(req.user), update: ({ req }) => Boolean(req.user) },
              disableDuplicate: false,
              fields: [{ name: 'teams', type: 'relationship', hasMany: true, relationTo: 'teams' }],
            }
          : collection,
      ),
    options: { firstUserRole: 'admin', userCollections: ['users', 'customers'] },
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
  H = await create('teams', { name: 'H' })
  E = await create('teams', { name: 'E' })
  O = await create('organisations', { name: 'O' })
  await grant(app, { id: H.id, collection: 'teams' }, { id: O.id, collection: 'organisations' }, {
    capabilities: ['permissions:manage-grants'],
    roles: ['editor'],
  })
  // The first user of the admin collection gets the first-user role.
  admin = await createActor(app)
  low = await createActor(app)
  manager = await createActor(app)
  await grant(app, manager, { id: O.id, collection: 'organisations' }, {
    capabilities: ['permissions:manage-grants'],
    roles: ['editor'],
  })
})
afterAll(() => app?.stop())

describe('first-register of an empty user collection that names a group', () => {
  it('is refused for a visitor and for a user of another collection, and stores nothing', async () => {
    for (const token of [undefined, low.token]) {
      const response = await rest(app, 'POST', '/customers/first-register', { body: account({ teams: [H.id] }), token })
      expect(response.status).toBe(403)
      expect(message(response)).toBe(cannotManage)
      expect(await customers()).toHaveLength(0)
    }
  })

  it('passes for somebody who manages grants where the group holds them and holds the same', async () => {
    const data = account({ teams: [H.id] })
    const response = await rest(app, 'POST', '/customers/first-register', { body: data, token: manager.token })
    expect(response.status).toBe(200)
    const [created] = await customers()
    expect(await teamsOf(created.id)).toEqual([String(H.id)])
    await app.payload.delete({ id: created.id, collection: 'customers' })
  })

  it('passes without a group, and with a group that holds nothing', async () => {
    const plain = await rest(app, 'POST', '/customers/first-register', { body: account() })
    expect(plain.status).toBe(200)
    await app.payload.delete({ collection: 'customers', where: { id: { exists: true } } })
    const data = account({ teams: [E.id] })
    const empty = await rest(app, 'POST', '/customers/first-register', { body: data })
    expect(empty.status).toBe(200)
    const snapshot = await rest(app, 'GET', '/permissions/me', { token: await loggedIn(data) })
    expect(snapshot.json.scopes).toEqual({})
  })
})

describe('a write to a user that adds a group, on a field without field access', () => {
  let target: Doc
  let targetData: { email: string; password: string }

  beforeAll(async () => {
    targetData = account()
    target = (await app.payload.create({ collection: 'customers', data: targetData })) as Doc
  })

  it('is refused for every operation, for a user who does not hold what the group holds', async () => {
    const before = (await customers()).length
    const attempts: Array<[string, () => Promise<{ status: number } | { errors?: unknown[] }>]> = [
      ['create', () => rest(app, 'POST', '/customers', { body: account({ teams: [H.id] }), token: low.token })],
      ['update', () => rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [H.id] }, token: low.token })],
      [
        'update with other groups',
        () => rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [E.id, H.id] }, token: low.token }),
      ],
      [
        'own account',
        async () =>
          rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [H.id] }, token: await loggedIn(targetData) }),
      ],
      [
        'bulk update',
        () =>
          rest(app, 'PATCH', `/customers?where[id][equals]=${target.id}`, { body: { teams: [H.id] }, token: low.token }),
      ],
      [
        'graphql update',
        () =>
          graphql(
            app,
            `mutation { updateCustomer(id: ${JSON.stringify(target.id)}, data: { teams: [${JSON.stringify(H.id)}] }) { id } }`,
            low.token,
          ),
      ],
      [
        'graphql create',
        () =>
          graphql(
            app,
            `mutation { createCustomer(data: { email: "gql-${++counter}@example.com", password: "test-password", teams: [${JSON.stringify(H.id)}] }) { id } }`,
            low.token,
          ),
      ],
    ]
    for (const [name, send] of attempts) {
      const response = await send()
      if ('status' in response) {
        // A bulk update lists the refusal per document, under a status of its own.
        expect(name === 'bulk update' ? [200, 400, 403] : [403], name).toContain(response.status)
      } else {
        expect(response.errors?.length, name).toBeGreaterThan(0)
      }
      expect(await teamsOf(target.id), name).toEqual([])
    }
    expect(await customers()).toHaveLength(before)
  })

  it('is refused for a duplicate of a member, whatever the copy says about its groups', async () => {
    const member = (await app.payload.create({ collection: 'customers', data: account({ teams: [H.id] }) })) as Doc
    const inH = async () => (await customers()).filter((doc) => (doc.teams ?? []).map(String).includes(String(H.id)))
    for (const override of [{}, { teams: [] }, { teams: null }, { teams: [H.id] }]) {
      const response = await rest(app, 'POST', `/customers/${member.id}/duplicate`, {
        body: account(override),
        token: low.token,
      })
      expect(await inH(), JSON.stringify(override)).toHaveLength(1)
      // An empty list in the body makes a copy without groups on the Payload versions
      // that keep it, which is allowed, and a refusal on the others.
      if (response.status !== 201) {
        expect(response.status, JSON.stringify(override)).toBe(403)
      }
    }
    await app.payload.delete({ id: member.id, collection: 'customers' })
  })

  it('passes for the manager, for an administrator and for server code, and anybody may remove', async () => {
    const byManager = await rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [H.id] }, token: manager.token })
    expect(byManager.status).toBe(200)
    expect(await teamsOf(target.id)).toEqual([String(H.id)])
    // Repeating the group that is there adds nothing.
    const repeat = await rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [H.id, E.id] }, token: low.token })
    expect(repeat.status).toBe(200)
    const removed = await rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [] }, token: low.token })
    expect(removed.status).toBe(200)
    expect(await teamsOf(target.id)).toEqual([])
    const byAdmin = await rest(app, 'PATCH', `/customers/${target.id}`, { body: { teams: [H.id] }, token: admin.token })
    expect(byAdmin.status).toBe(200)
    await app.payload.update({ id: target.id, collection: 'customers', data: { teams: [] } } as never)
    await app.payload.update({ id: target.id, collection: 'customers', data: { teams: [H.id] } } as never)
    expect(await teamsOf(target.id)).toEqual([String(H.id)])
  })

  it('does not tell a user without rights what the group holds', async () => {
    const response = await rest(app, 'POST', '/customers', { body: account({ teams: [H.id] }), token: low.token })
    expect(message(response)).toBe(cannotManage)
  })
})

describe('a membership field that is a path into another field', () => {
  it('is refused when the config is built', () => {
    for (const group of [
      { collection: 'teams', userField: 'profile.teams' },
      { collection: 'teams', membersField: 'people.members' },
    ]) {
      const perms = definePermissions({
        collections: { posts: { actions: ['read'], scopedBy: { team: 'team' } } },
        groups: { team: group },
        scopes: { team: { collection: 'teams' } },
      })
      expect(() =>
        permissionsPlugin(perms)({
          collections: [
            {
              slug: 'users',
              auth: true,
              fields: [
                {
                  name: 'profile',
                  type: 'group',
                  fields: [{ name: 'teams', type: 'relationship', hasMany: true, relationTo: 'teams' }],
                },
              ],
            },
            { slug: 'teams', fields: [] },
            { slug: 'posts', fields: [{ name: 'team', type: 'relationship', relationTo: 'teams' }] },
          ],
        } as never),
      ).toThrow(/must be a field at the top level of the document/)
    }
  })
})
