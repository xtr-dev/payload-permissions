import { createLocalReq } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, ids, rest, severalInstances, startApp } from './helpers/app.js'

let app: TestApp
let admin: Actor
let editor: Actor
let viewer: Actor
let member: Actor
let direct: Actor
let customer: Actor
let post: { id: number | string }
const unknownReports = vi.fn()

beforeAll(async () => {
  app = await startApp('core', {
    options: {
      // Answers for one user only, with a capability the code does not define.
      grantResolvers: [
        {
          grantsFor: ({ user }) =>
            user.name === 'resolved' ? [{ capabilities: ['retired:resolved', 'pages:read'] as never, scope: null }] : [],
        },
      ],
      onUnknownCapability: unknownReports,
    },
  })
  admin = await createActor(app, { roles: ['admin'] })
  editor = await createActor(app, { roles: ['editor'] })
  viewer = await createActor(app, { roles: ['viewer'] })
  member = await createActor(app)
  direct = await createActor(app, { capabilities: ['reports:export', 'pages:read'] })
  customer = await createActor(app, { collection: 'customers' })
  post = await app.payload.create({
    collection: 'posts',
    data: { internalNotes: 'secret', title: 'First' },
  })
  await app.payload.create({ collection: 'pages', data: { title: 'Home' } })
})
afterAll(() => app?.stop())

const asUser = (actor: Actor) => ({ overrideAccess: false, user: actor.user }) as const

describe('perms.can', () => {
  it('lets a holder read and refuses everybody else, through the local API', async () => {
    const found = await app.payload.find({ collection: 'posts', ...asUser(editor) })
    expect(ids(found.docs)).toEqual(ids([post]))
    await expect(app.payload.find({ collection: 'posts', ...asUser(member) })).rejects.toThrow(/not allowed/i)
    await expect(app.payload.find({ collection: 'posts', overrideAccess: false })).rejects.toThrow(/not allowed/i)
  })

  it('refuses over REST without the capability, without a login, and for a user of another collection', async () => {
    expect((await rest(app, 'GET', '/posts', { token: editor.token })).status).toBe(200)
    expect((await rest(app, 'GET', '/posts', { token: member.token })).status).toBe(403)
    expect((await rest(app, 'GET', '/posts')).status).toBe(403)
    expect((await rest(app, 'GET', '/posts', { token: customer.token })).status).toBe(403)
    expect((await rest(app, 'GET', `/posts/${post.id}`, { token: member.token })).status).toBe(403)
  })

  it('checks each operation against its own capability', async () => {
    // A viewer reads but does not write.
    expect((await rest(app, 'GET', '/posts', { token: viewer.token })).status).toBe(200)
    expect((await rest(app, 'POST', '/posts', { body: { title: 'x' }, token: viewer.token })).status).toBe(403)
    expect((await rest(app, 'PATCH', `/posts/${post.id}`, { body: { title: 'x' }, token: viewer.token })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/posts/${post.id}`, { token: viewer.token })).status).toBe(403)
    const stored = await app.payload.findByID({ id: post.id, collection: 'posts' })
    expect(stored.title).toBe('First')
  })

  it('lets the wildcard pass every check', async () => {
    const created = await rest(app, 'POST', '/posts', { body: { title: 'By admin' }, token: admin.token })
    expect(created.status).toBe(201)
    expect((await rest(app, 'DELETE', `/posts/${created.json.doc.id}`, { token: admin.token })).status).toBe(200)
  })
})

describe('enforce', () => {
  it('sets access for the declared actions of the listed collection', async () => {
    expect((await rest(app, 'GET', '/pages', { token: member.token })).status).toBe(403)
    expect((await rest(app, 'GET', '/pages', { token: direct.token })).status).toBe(200)
    expect((await rest(app, 'GET', '/pages', { token: admin.token })).json.totalDocs).toBe(1)
  })

  it('replaces the operations crud covers on that collection and leaves all other collections alone', () => {
    const pages = app.config.collections.find((collection) => collection.slug === 'pages')
    const comments = app.config.collections.find((collection) => collection.slug === 'comments')
    const organisations = app.config.collections.find((collection) => collection.slug === 'organisations')
    // Payload fills in its default for operations nobody set; the plugin's own are async.
    // `pages` declares read and update: create and delete are replaced as well, by the
    // function that closes an undeclared action.
    for (const operation of ['create', 'read', 'update', 'delete', 'readVersions'] as const) {
      expect(pages?.access[operation].constructor.name, operation).toBe('AsyncFunction')
    }
    expect(pages?.access.create).not.toBe(organisations?.access.create)
    expect(pages?.access.unlock).toBe(organisations?.access.unlock)
    expect(comments?.access.update).toBe(organisations?.access.update)
  })
})

describe('perms.canField', () => {
  it('hides a gated field from a reader and shows it to a holder', async () => {
    const forViewer = await rest(app, 'GET', `/posts/${post.id}`, { token: viewer.token })
    expect(forViewer.json.title).toBe('First')
    expect(forViewer.json).not.toHaveProperty('internalNotes')
    const forEditor = await rest(app, 'GET', `/posts/${post.id}`, { token: editor.token })
    expect(forEditor.json.internalNotes).toBe('secret')
  })

  it('drops a write to a gated field by somebody who may not write it', async () => {
    const poster = await createActor(app, { capabilities: ['posts:create', 'posts:read'] })
    const created = await rest(app, 'POST', '/posts', {
      body: { internalNotes: 'smuggled', published: true, title: 'Mine' },
      token: poster.token,
    })
    expect(created.status).toBe(201)
    const stored = await app.payload.findByID({ id: created.json.doc.id, collection: 'posts' })
    expect(stored.internalNotes ?? null).toBeNull()
    expect(stored.published ?? false).toBe(false)
  })
})

describe('perms.has and perms.isSuperUser', () => {
  it('accepts a request and a payload with a user', async () => {
    const req = await createLocalReq({ user: direct.user as never }, app.payload)
    expect(await app.perms.has(req, 'reports:export')).toBe(true)
    expect(await app.perms.has({ payload: app.payload, user: direct.user }, 'reports:export')).toBe(true)
    // A user object that was built by hand, without `collection`.
    expect(await app.perms.has({ payload: app.payload, user: { ...direct.user, collection: undefined } }, 'reports:export')).toBe(true)
  })

  it('refuses without the capability, without a user, and for a user of another collection', async () => {
    const context = (user: unknown) => ({ payload: app.payload, user })
    expect(await app.perms.has(context(member.user), 'reports:export')).toBe(false)
    expect(await app.perms.has(context(editor.user), 'reports:export')).toBe(false)
    expect(await app.perms.has(context(null), 'reports:export')).toBe(false)
    expect(await app.perms.has(context(undefined), 'reports:export')).toBe(false)
    expect(await app.perms.has(context({}), 'reports:export')).toBe(false)
    expect(await app.perms.has(context(customer.user), 'reports:export')).toBe(false)
    // A customer whose id and fields imitate an administrator's is still not a user.
    expect(await app.perms.has(context({ ...admin.user, collection: 'customers' }), 'reports:export')).toBe(false)
  })

  it('knows the super user', async () => {
    expect(await app.perms.isSuperUser({ payload: app.payload, user: admin.user })).toBe(true)
    expect(await app.perms.isSuperUser({ payload: app.payload, user: editor.user })).toBe(false)
    expect(await app.perms.isSuperUser({ payload: app.payload, user: null })).toBe(false)
    expect(await app.perms.has({ payload: app.payload, user: admin.user }, 'reports:export')).toBe(true)
  })
})

describe('perms.adminAccess', () => {
  it('returns a boolean for holders and non-holders', async () => {
    const access = app.perms.adminAccess('admin:access')
    const holder = await createActor(app, { capabilities: ['admin:access'] })
    expect(await access({ req: await createLocalReq({ user: holder.user as never }, app.payload) })).toBe(true)
    expect(await access({ req: await createLocalReq({ user: member.user as never }, app.payload) })).toBe(false)
    expect(await access({ req: await createLocalReq({}, app.payload) })).toBe(false)
  })
})

describe('perms.usersWhere', () => {
  it('matches holders through a role, directly and through the wildcard, and nobody else', async () => {
    const where = await app.perms.usersWhere(app.payload, 'reports:export')
    const { docs } = await app.payload.find({ collection: 'users', pagination: false, where })
    expect(ids(docs)).toEqual(ids([admin, direct]))
    const readers = await app.payload.find({
      collection: 'users',
      pagination: false,
      where: await app.perms.usersWhere(app.payload, 'posts:read'),
    })
    expect(ids(readers.docs)).toEqual(expect.arrayContaining(ids([admin, editor, viewer])))
    expect(ids(readers.docs)).not.toContain(String(member.id))
    expect(ids(readers.docs)).not.toContain(String(direct.id))
  })
})

describe('the permissions field and perms.hidden', () => {
  it('puts the effective set on a single read of the user and leaves it out of lists', async () => {
    const one = await app.payload.findByID({ id: direct.id, collection: 'users' })
    expect(one.permissions).toMatchObject({ global: expect.arrayContaining(['reports:export']), superUser: false })
    const many = await app.payload.find({ collection: 'users', limit: 3 })
    expect(many.docs.every((doc) => doc.permissions === undefined || doc.permissions === null)).toBe(true)
  })

  it('shows it to the user concerned and to grant managers only', async () => {
    const me = await rest(app, 'GET', '/users/me', { token: direct.token })
    expect(me.json.user.permissions.global).toEqual(expect.arrayContaining(['reports:export']))
    const mine = await rest(app, 'GET', `/users/${direct.id}`, { token: direct.token })
    expect(mine.json.permissions.global).toEqual(expect.arrayContaining(['reports:export']))
    const other = await rest(app, 'GET', `/users/${direct.id}`, { token: editor.token })
    expect(other.status).toBe(200)
    expect(other.json).not.toHaveProperty('permissions')
    expect(other.json).not.toHaveProperty('roles')
    expect(other.json).not.toHaveProperty('capabilities')
    const forAdmin = await rest(app, 'GET', `/users/${direct.id}`, { token: admin.token })
    expect(forAdmin.json.capabilities).toEqual(expect.arrayContaining(['reports:export']))
  })

  it('cannot be written', async () => {
    const forged = { global: ['*'], scopes: {}, scopeTypes: {}, superUser: true, user: null }
    await rest(app, 'PATCH', `/users/${member.id}`, { body: { permissions: forged }, token: member.token })
    const me = await rest(app, 'GET', '/users/me', { token: member.token })
    expect(me.json.user.permissions.global).toEqual([])
    expect(me.json.user.permissions.superUser).toBe(false)
  })

  it('hides a collection from users without the capability and from users without the field', async () => {
    const hidden = app.perms.hidden('posts:read')
    const user = async (actor: Actor) => app.payload.findByID({ id: actor.id, collection: 'users' })
    expect(hidden({ user: await user(editor) })).toBe(false)
    expect(hidden({ user: await user(admin) })).toBe(false)
    expect(hidden({ user: await user(member) })).toBe(true)
    expect(hidden({ user: { id: editor.id } })).toBe(true)
    expect(hidden({ user: null })).toBe(true)
    expect(app.perms.userIsSuperUser(await user(admin))).toBe(true)
    expect(app.perms.userIsSuperUser(await user(editor))).toBe(false)
    expect(app.perms.userIsSuperUser({ permissions: { global: ['*'] } })).toBe(false)
  })
})

describe('stored capabilities the code does not define', () => {
  it('are ignored and reported, and the rest of the role still works', async () => {
    const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: 'editor' } } })
    // Written past the hooks, as a capability removed from the code would be left behind.
    await app.payload.db.updateOne({
      id: docs[0].id,
      collection: 'roles',
      // The whole document: older Payload versions write every column in this call.
      data: { ...docs[0], capabilities: [...(docs[0].capabilities as string[]), 'retired:capability'] },
    })
    app.perms.invalidateRoles(app.payload)
    expect(await app.perms.has({ payload: app.payload, user: editor.user }, 'posts:read')).toBe(true)
    expect(await app.perms.has({ payload: app.payload, user: editor.user }, 'retired:capability' as never)).toBe(false)
    expect(unknownReports).toHaveBeenCalledWith(
      expect.objectContaining({ capabilities: ['retired:capability'], source: 'role "editor"' }),
    )
    const snapshot = await app.perms.snapshot({ payload: app.payload, user: editor.user })
    expect(snapshot.global).not.toContain('retired:capability')
  })

  it('are reported for a stored grant and for a grant from a resolver too', async () => {
    const team = await app.payload.create({ collection: 'teams', data: { name: 'Reports' } })
    const holder = await createActor(app)
    const stored = await grant(app, holder, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    // Written past the hooks, as a capability removed from the code would be left behind.
    await app.payload.db.updateOne({
      id: stored.id,
      collection: 'permission-grants',
      data: { ...(await app.payload.findByID({ id: stored.id, collection: 'permission-grants', depth: 0 })), capabilities: ['posts:read', 'retired:granted'] },
    })
    const inTeam = { scope: { team: team.id } }
    expect(await app.perms.has({ payload: app.payload, user: holder.user }, 'posts:read', inTeam)).toBe(true)
    expect(await app.perms.has({ payload: app.payload, user: holder.user }, 'retired:granted' as never, inTeam)).toBe(false)
    expect(unknownReports).toHaveBeenCalledWith(
      expect.objectContaining({ capabilities: ['retired:granted'], source: `grant permission-grants/${String(stored.id)}` }),
    )

    const resolved = await createActor(app)
    const user = await app.payload.update({ id: resolved.id, collection: 'users', data: { name: 'resolved' } })
    const context = { payload: app.payload, user: { ...user, collection: 'users' } }
    expect(await app.perms.has(context, 'pages:read')).toBe(true)
    expect(await app.perms.has(context, 'retired:resolved' as never)).toBe(false)
    expect(unknownReports).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilities: ['retired:resolved'],
        source: `grant resolver 1 for user users/${String(resolved.id)}`,
      }),
    )
  })

  it('cannot be added through a write', async () => {
    const response = await rest(app, 'PATCH', `/users/${member.id}`, {
      body: { capabilities: ['made:up'] },
      token: admin.token,
    })
    expect(response.status).toBe(400)
    await expect(
      app.payload.create({ collection: 'roles', data: { capabilities: ['made:up'], key: 'x', label: 'X' } }),
    ).rejects.toThrow(/The code does not define these capabilities: "made:up"\./)
  })
})

describe('the superAdmin option', () => {
  it.skipIf(!severalInstances)('lets the named user pass every check and nobody else', async () => {
    const other = await startApp('core-super', {
      options: { superAdmin: ({ user }) => user.name === 'root' },
    })
    try {
      const root = await createActor(other)
      await other.payload.update({ id: root.id, collection: 'users', data: { name: 'root' } })
      const plain = await createActor(other)
      expect((await rest(other, 'GET', '/posts', { token: root.token })).status).toBe(200)
      expect((await rest(other, 'GET', '/posts', { token: plain.token })).status).toBe(403)
      expect((await rest(other, 'GET', '/permissions/me', { token: root.token })).json.superUser).toBe(true)
      expect(await other.perms.isSuperUser({ payload: other.payload, user: { ...root.user, name: 'root' } })).toBe(true)
    } finally {
      await other.stop()
    }
  })
})
