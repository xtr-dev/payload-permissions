import type { CollectionConfig } from 'payload'

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { createActor, grant, graphql, message, rest, startApp } from './helpers/app.js'

/** The installed Payload. Its package does not export `package.json`, so the file is read. */
const payloadVersion = (
  JSON.parse(readFileSync(new URL('../node_modules/payload/package.json', import.meta.url), 'utf8')) as { version: string }
).version

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * What a refusal tells its reader, what a request can make the server do, and how
 * often a request reads what its user holds.
 *
 * `users` can be created without a login here, as on a site with open sign-up. A grant
 * resolver and the `superAdmin` option count their calls.
 */
let app: TestApp
let roles: Record<string, ID>
let secret: Doc
const calls = { grantsFor: 0, superAdmin: 0 }
const needsManageGrants = 'You cannot grant what you do not hold yourself: "permissions:manage-grants".'
const anonymous = 'Roles and capabilities cannot be set without being logged in.'

beforeAll(async () => {
  app = await startApp('refusals', {
    collections: (collections) =>
      collections.map((collection): CollectionConfig =>
        collection.slug === 'users' ? { ...collection, access: { create: () => true } } : collection,
      ),
    options: {
      grantResolvers: [
        {
          grantsFor: () => {
            calls.grantsFor++
            return []
          },
        },
      ],
      superAdmin: () => {
        calls.superAdmin++
        return false
      },
    },
  })
  const { docs } = await app.payload.find({ collection: 'roles', pagination: false })
  roles = Object.fromEntries(docs.map((role) => [role.key, role.id])) as Record<string, ID>
  secret = (await app.payload.create({
    collection: 'roles',
    data: { capabilities: ['reports:export', 'posts:delete'], key: 'secret', label: 'Secret' },
  })) as Doc
})
afterAll(() => app?.stop())

describe('the refusal of a role', () => {
  it('does not tell a user without rights what the role contains', async () => {
    const low = await createActor(app)
    for (const role of [secret.id, roles.admin, roles.viewer]) {
      const response = await rest(app, 'PATCH', `/users/${low.id}`, { body: { roles: [role] }, token: low.token })
      expect(response.status).toBe(403)
      expect(message(response)).toBe(needsManageGrants)
    }
    const answer = await graphql(
      app,
      `mutation { updateUser(id: ${JSON.stringify(low.id)}, data: { roles: [${JSON.stringify(secret.id)}] }) { id } }`,
      low.token,
    )
    expect(answer.errors?.[0]?.message).toBe(needsManageGrants)
    const created = await rest(app, 'POST', '/users', {
      body: { email: 'by-low@example.com', password: 'test-password', roles: [secret.id] },
      token: low.token,
    })
    expect(message(created)).toBe(needsManageGrants)
  })

  it('does not tell a visitor either, where accounts can be created without a login', async () => {
    // The last role has no capabilities. It is refused like the others, not dropped.
    for (const extra of [{ roles: [secret.id] }, { capabilities: ['posts:read'] }, { roles: [roles.member] }]) {
      const response = await rest(app, 'POST', '/users', {
        body: { email: 'visitor@example.com', password: 'test-password', ...extra },
      })
      expect(response.status, JSON.stringify(extra)).toBe(403)
      expect(message(response)).toBe(anonymous)
    }
    expect((await app.payload.count({ collection: 'users', where: { email: { equals: 'visitor@example.com' } } })).totalDocs).toBe(0)
  })

  it('names what is missing to somebody who manages grants, and so may read what roles contain', async () => {
    const manager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:delete'] })
    const response = await rest(app, 'PATCH', `/users/${manager.id}`, { body: { roles: [secret.id] }, token: manager.token })
    expect(response.status).toBe(403)
    expect(message(response)).toBe('You cannot grant what you do not hold yourself: "reports:export".')
    const list = await rest(app, 'GET', `/roles/${secret.id}`, { token: manager.token })
    expect(list.json.capabilities).toEqual(['reports:export', 'posts:delete'])
  })

  it('names only the missing right to manage grants in a scope the writer does not manage', async () => {
    const teamA = (await app.payload.create({ collection: 'teams', data: { name: 'A' } })) as Doc
    const teamB = (await app.payload.create({ collection: 'teams', data: { name: 'B' } })) as Doc
    const manager = await createActor(app)
    await grant(app, manager, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants'] })
    const response = await rest(app, 'POST', '/permission-grants', {
      body: {
        holder: { relationTo: 'users', value: manager.id },
        roles: [secret.id],
        scope: { relationTo: 'teams', value: teamB.id },
      },
      token: manager.token,
    })
    expect(response.status).toBe(403)
    expect(message(response)).toBe(needsManageGrants)
  })
})

describe('an update that names many scopes where the user holds nothing', () => {
  it('is refused without a query per scope', async () => {
    const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
    const workspace = await create('workspaces', { name: 'W' })
    const folder = await create('folders', { name: 'F' })
    const document = await create('documents', { folder: folder.id, title: 'd', workspace: workspace.id })
    const editor = await createActor(app)
    await grant(app, editor, { id: workspace.id, collection: 'workspaces' }, { capabilities: ['documents:read', 'documents:update'] })
    // Ids of folders that do not exist, in the form the database uses for ids.
    const foreign = (count: number): ID[] =>
      Array.from({ length: count }, (_, index) =>
        typeof folder.id === 'number' ? 900_000 + index : (0xa00000 + index).toString(16).padStart(24, '0'),
      )
    const update = (body: object) =>
      rest(app, 'PATCH', `/documents/${document.id}`, { body: { ...body, title: 'changed' }, token: editor.token })

    // Repeating the folder the document is in passes, although the user holds nothing there.
    expect((await update({ folder: folder.id })).status).toBe(200)
    for (const count of [21, 100, 5000]) {
      const started = Date.now()
      const response = await update({ ancestors: foreign(count) })
      expect(response.status, String(count)).toBe(403)
      expect(Date.now() - started, String(count)).toBeLessThan(2000)
    }
    expect((await app.payload.findByID({ id: document.id, collection: 'documents', depth: 0 })).ancestors).toEqual([])
  })
})

describe('the endpoint for the current user', () => {
  it('tells a visitor nothing about the scope types', async () => {
    const response = await rest(app, 'GET', '/permissions/me')
    expect(response.status).toBe(200)
    expect(response.json).toEqual({ global: [], scopes: {}, scopeTypes: {}, superUser: false, user: null })
    const low = await createActor(app)
    expect(Object.keys((await rest(app, 'GET', '/permissions/me', { token: low.token })).json.scopeTypes).sort()).toEqual([
      'folder',
      'organisation',
      'team',
      'workspace',
    ])
  })
})

describe('what a user holds', () => {
  /**
   * Payload hands its auth strategies the request from 3.90 on, and the `permissions`
   * field of the request's user is then computed on the request itself. Before that a
   * strategy loads the user in a request of its own, so the holdings are read there
   * and once more for the request.
   */
  const [, minor] = payloadVersion.split('.').map(Number)
  const perRequest = minor >= 90 ? 1 : 2

  it('is read once for a request that makes several checks', async () => {
    const low = await createActor(app)
    for (const path of ['/posts', '/permissions/me', `/users/${low.id}`, '/users?limit=5']) {
      calls.grantsFor = 0
      calls.superAdmin = 0
      await rest(app, 'GET', path, { token: low.token })
      expect(calls.grantsFor, path).toBe(perRequest)
      expect(calls.superAdmin, path).toBe(perRequest)
    }
  })

  it('is read once when Payload hands the access functions a copy of the request', async () => {
    // Payload validates a query's fields with a proxy of the request, made anew for each
    // collection it looks at (`isolateObjectProperty(req, 'transactionID')`), and calls the
    // read access of that collection with it. A query has fields to validate as soon as it
    // has a `where`, from the client or from an access function, and each related
    // collection that is filled in brings its own.
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'Proxied' } })) as Doc
    const post = (await app.payload.create({ collection: 'posts', data: { team: team.id, title: 'Proxied post' } })) as Doc
    await app.payload.create({ collection: 'comments', data: { post: post.id, text: 'Proxied comment' } })
    const scoped = await createActor(app)
    await grant(app, scoped, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    for (const path of [
      // The access function answers with a constraint on `team`.
      '/posts?depth=0',
      '/posts?depth=0&where[title][equals]=Proxied%20post',
      // Each comment's post is filled in behind the read access of posts.
      `/comments?depth=2&where[post][equals]=${post.id}`,
      `/comments?depth=2&where[text][equals]=Proxied%20comment&sort=-createdAt`,
    ]) {
      calls.grantsFor = 0
      calls.superAdmin = 0
      const response = await rest(app, 'GET', path, { token: scoped.token })
      expect(response.status, path).toBe(200)
      expect(response.json.docs, path).toHaveLength(1)
      expect(calls.grantsFor, `grantsFor for ${path}`).toBe(perRequest)
      expect(calls.superAdmin, `superAdmin for ${path}`).toBe(perRequest)
    }
  })

  it('is read as often for a request that checks permissions:manage-roles or manage-grants as for any other', async () => {
    const manager = await createActor(app, { capabilities: ['permissions:manage-roles', 'permissions:manage-grants'] })
    for (const [method, path, body] of [
      ['GET', '/roles', undefined],
      ['GET', '/permission-grants', undefined],
      ['PATCH', `/users/${manager.id}`, { name: 'renamed' }],
      ['PATCH', `/roles/${secret.id}`, { label: 'Secret role' }],
    ] as const) {
      calls.grantsFor = 0
      calls.superAdmin = 0
      const response = await rest(app, method, path, { body, token: manager.token })
      expect(response.status, path).toBe(200)
      expect(calls.grantsFor, `grantsFor for ${method} ${path}`).toBe(perRequest)
      expect(calls.superAdmin, `superAdmin for ${method} ${path}`).toBe(perRequest)
    }
  })
})

describe('a capability list that is not a list of text', () => {
  it('is refused with 400 when an entry is not text, on a role, a user and a grant', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'T' } })) as Doc
    for (const capabilities of [[['*']], [{ a: 1 }], [1]]) {
      const attempts = [
        rest(app, 'PATCH', `/roles/${secret.id}`, { body: { capabilities }, token: admin.token }),
        rest(app, 'PATCH', `/users/${admin.id}`, { body: { capabilities }, token: admin.token }),
        rest(app, 'POST', '/permission-grants', {
          body: { capabilities, holder: { relationTo: 'users', value: admin.id }, scope: { relationTo: 'teams', value: team.id } },
          token: admin.token,
        }),
      ]
      for (const response of await Promise.all(attempts)) {
        expect(response.status, JSON.stringify(capabilities)).toBe(400)
        expect(message(response)).toContain('The code does not define these capabilities:')
      }
    }
  })

  it('is stored as a list of one when it is a single text', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const role = await rest(app, 'POST', '/roles', { body: { capabilities: 'posts:read', key: 'single', label: 'Single' }, token: admin.token })
    expect(role.status).toBe(201)
    expect((await app.payload.findByID({ id: role.json.doc.id, collection: 'roles', depth: 0 })).capabilities).toEqual(['posts:read'])
    const user = await rest(app, 'PATCH', `/users/${admin.id}`, { body: { capabilities: 'posts:read' }, token: admin.token })
    expect(user.status).toBe(200)
    expect((await app.payload.findByID({ id: admin.id, collection: 'users', depth: 0 })).capabilities).toEqual(['posts:read'])
  })
})

describe('a second role with the key of a system role', () => {
  it('is refused for its key, not with the rule for the system role', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const response = await rest(app, 'POST', '/roles', { body: { capabilities: ['posts:read'], key: 'admin', label: 'Again' }, token: admin.token })
    expect(response.status).toBe(400)
    expect(JSON.stringify(response.json)).not.toContain('must keep the capability')
    expect(JSON.stringify(response.json)).toContain('key')
    const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: 'admin' } } })
    expect(docs).toHaveLength(1)
    expect(docs[0].capabilities).toEqual(['*'])
  })
})
