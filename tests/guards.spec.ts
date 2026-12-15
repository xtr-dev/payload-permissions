import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { PermissionChangeEvent } from '../src/index.js'
import type { Actor, TestApp } from './helpers/app.js'

import { defaultMessages } from '../src/messages.js'
import { createActor, rest, startApp } from './helpers/app.js'

let app: TestApp
let admin: Actor
let member: Actor
/** May edit roles, and holds `posts:read` besides. */
let roleManager: Actor
/** May assign roles and capabilities, and holds `posts:read` besides. */
let grantManager: Actor
const roleID: Record<string, number | string> = {}
const events: PermissionChangeEvent[] = []

beforeAll(async () => {
  app = await startApp('guards', {
    options: {
      messages: { systemRoleDelete: ({ key }) => `Translated: ${key} stays.` },
      onChange: (event) => void events.push(event),
    },
  })
  admin = await createActor(app, { roles: ['admin'] })
  member = await createActor(app)
  roleManager = await createActor(app, { capabilities: ['permissions:manage-roles', 'posts:read'] })
  grantManager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:read'] })
  const { docs } = await app.payload.find({ collection: 'roles' })
  for (const role of docs) {
    roleID[role.key as string] = role.id
  }
})
afterAll(() => app?.stop())

const storedUser = (actor: Actor) => app.payload.findByID({ id: actor.id, collection: 'users', depth: 0 })
const storedRole = (key: string) => app.payload.findByID({ id: roleID[key], collection: 'roles', depth: 0 })

describe('system roles', () => {
  it('cannot be deleted, by an administrator or by server code', async () => {
    const response = await rest(app, 'DELETE', `/roles/${roleID.editor}`, { token: admin.token })
    expect(response.status).toBe(400)
    expect(response.json.errors[0].message).toBe('Translated: editor stays.')
    await expect(app.payload.delete({ id: roleID.editor, collection: 'roles' })).rejects.toThrow(/editor stays/)
    expect((await storedRole('editor')).key).toBe('editor')
  })

  it('keep their key', async () => {
    const response = await rest(app, 'PATCH', `/roles/${roleID.editor}`, { body: { key: 'renamed' }, token: admin.token })
    expect(response.status).toBe(400)
    await expect(app.payload.update({ id: roleID.editor, collection: 'roles', data: { key: 'renamed' } })).rejects.toThrow(/cannot be changed/)
    expect((await storedRole('editor')).key).toBe('editor')
  })

  it('keep the wildcard when protected', async () => {
    const response = await rest(app, 'PATCH', `/roles/${roleID.admin}`, { body: { capabilities: ['posts:read'] }, token: admin.token })
    expect(response.status).toBe(400)
    await expect(app.payload.update({ id: roleID.admin, collection: 'roles', data: { capabilities: [] } })).rejects.toThrow(/must keep/)
    expect((await storedRole('admin')).capabilities).toEqual(['*'])
  })

  it('cannot be told by a request to skip these two rules, as the plugin\'s own start-up sync is', async () => {
    // The sync marks its writes on the request context. A client has no way to set that.
    const marked = { context: { permissionsSystemRoleSync: true }, permissionsSystemRoleSync: true }
    const query = '?context[permissionsSystemRoleSync]=true&permissionsSystemRoleSync=true'
    const emptied = await rest(app, 'PATCH', `/roles/${roleID.admin}${query}`, { body: { ...marked, capabilities: ['posts:read'] }, token: admin.token })
    expect(emptied.status).toBe(400)
    const widened = await rest(app, 'PATCH', `/roles/${roleID.viewer}${query}`, { body: { ...marked, capabilities: ['posts:read', 'posts:update'] }, token: admin.token })
    expect(widened.status).toBe(400)
    expect((await storedRole('admin')).capabilities).toEqual(['*'])
    expect((await storedRole('viewer')).capabilities).toEqual(['posts:read'])
  })

  it('refuse edits to capabilities that code owns, and take them from code at start-up', async () => {
    const response = await rest(app, 'PATCH', `/roles/${roleID.viewer}`, { body: { capabilities: ['posts:read', 'posts:update'] }, token: admin.token })
    expect(response.status).toBe(400)
    // The label is not owned by code.
    expect((await rest(app, 'PATCH', `/roles/${roleID.viewer}`, { body: { label: 'Reader' }, token: admin.token })).status).toBe(200)
    // Data changed behind the application's back is put right by the next start.
    // The whole document: older Payload versions write every column in this call.
    await app.payload.db.updateOne({ id: roleID.viewer, collection: 'roles', data: { ...(await storedRole('viewer')), capabilities: ['posts:delete'] } })
    await app.config.onInit?.(app.payload)
    expect((await storedRole('viewer')).capabilities).toEqual(['posts:read'])
  })

  it('keep an administrator\'s edits when code does not own the capabilities', async () => {
    await app.payload.update({ id: roleID.member, collection: 'roles', data: { capabilities: ['pages:read'] } })
    await app.config.onInit?.(app.payload)
    expect((await storedRole('member')).capabilities).toEqual(['pages:read'])
    await app.payload.update({ id: roleID.member, collection: 'roles', data: { capabilities: [] } })
  })

  it('carry a system flag that follows the declaration and not the client', async () => {
    const created = await rest(app, 'POST', '/roles', { body: { capabilities: [], key: 'custom', label: 'Custom', system: true }, token: admin.token })
    expect(created.status).toBe(201)
    expect(created.json.doc.system).toBe(false)
    await rest(app, 'PATCH', `/roles/${roleID.editor}`, { body: { system: false }, token: admin.token })
    expect((await storedRole('editor')).system).toBe(true)
    // And without the flag the role is an ordinary one that can go.
    expect((await rest(app, 'DELETE', `/roles/${created.json.doc.id}`, { token: admin.token })).status).toBe(200)
  })
})

describe('editing roles', () => {
  it('needs the capability', async () => {
    expect((await rest(app, 'POST', '/roles', { body: { key: 'mine', label: 'Mine' }, token: member.token })).status).toBe(403)
    expect((await rest(app, 'PATCH', `/roles/${roleID.member}`, { body: { capabilities: ['*'] }, token: member.token })).status).toBe(403)
    expect((await rest(app, 'PATCH', `/roles/${roleID.member}`, { body: { capabilities: ['*'] }, token: grantManager.token })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/roles/${roleID.member}`, { token: grantManager.token })).status).toBe(403)
    expect((await storedRole('member')).capabilities ?? []).toEqual([])
  })

  it('cannot add a capability the editor does not hold', async () => {
    // Without this, somebody who may edit roles could give everything to a role they hold.
    for (const capabilities of [['*'], ['posts:read', 'posts:delete'], ['permissions:manage-grants']]) {
      const response = await rest(app, 'PATCH', `/roles/${roleID.member}`, { body: { capabilities }, token: roleManager.token })
      expect(response.status).toBe(403)
      expect(response.json.errors[0].message).toMatch(/do not hold/)
    }
    expect((await rest(app, 'POST', '/roles', { body: { capabilities: ['*'], key: 'god', label: 'God' }, token: roleManager.token })).status).toBe(403)
    await expect(
      app.payload.update({ id: roleID.member, collection: 'roles', data: { capabilities: ['*'] }, overrideAccess: false, user: roleManager.user }),
    ).rejects.toThrow(/do not hold/)
    expect((await storedRole('member')).capabilities ?? []).toEqual([])
  })

  it('can add what the editor holds and remove anything', async () => {
    expect((await rest(app, 'PATCH', `/roles/${roleID.member}`, { body: { capabilities: ['posts:read'] }, token: roleManager.token })).status).toBe(200)
    // `posts:update` is already there: keeping it is not adding it.
    const kept = await rest(app, 'PATCH', `/roles/${roleID.editor}`, { body: { capabilities: ['posts:read', 'posts:update'] }, token: roleManager.token })
    expect(kept.status).toBe(200)
    expect((await storedRole('editor')).capabilities).toEqual(['posts:read', 'posts:update'])
    await app.payload.update({ id: roleID.member, collection: 'roles', data: { capabilities: [] } })
  })

  it('shows what a role allows only to those who manage roles or grants', async () => {
    const forMember = await rest(app, 'GET', '/roles', { token: member.token })
    expect(forMember.status).toBe(200)
    expect(forMember.json.docs.length).toBeGreaterThan(0)
    expect(forMember.json.docs.every((role: object) => !('capabilities' in role))).toBe(true)
    const forManager = await rest(app, 'GET', `/roles/${roleID.admin}`, { token: grantManager.token })
    expect(forManager.json.capabilities).toEqual(['*'])
    expect((await rest(app, 'GET', '/roles')).status).toBe(403)
  })
})

describe('global roles and capabilities on a user', () => {
  it('cannot be changed without the capability: not one\'s own, not another\'s', async () => {
    for (const body of [{ roles: [roleID.admin] }, { capabilities: ['*'] }, { capabilities: ['posts:read'] }]) {
      await rest(app, 'PATCH', `/users/${member.id}`, { body, token: member.token })
      await rest(app, 'PATCH', `/users/${member.id}`, { body, token: roleManager.token })
      await app.payload
        .update({ id: member.id, collection: 'users', data: body, overrideAccess: false, user: member.user })
        .catch(() => undefined)
    }
    const stored = await storedUser(member)
    expect(stored.roles).toEqual([roleID.member])
    expect(stored.capabilities ?? []).toEqual([])
  })

  it('cannot be set while creating a user either', async () => {
    const refused = await rest(app, 'POST', '/users', {
      body: { capabilities: ['*'], email: 'sneaky@example.com', password: 'test-password', roles: [roleID.admin] },
      token: member.token,
    })
    expect(refused.status).toBe(403)
    const { totalDocs } = await app.payload.count({ collection: 'users', where: { email: { equals: 'sneaky@example.com' } } })
    expect(totalDocs).toBe(0)
    // Asking only for what one holds is refused too, because this user may not assign
    // anything at all. The refusal names that and nothing else.
    for (const extra of [{ capabilities: ['posts:read'] }, { roles: [roleID.member] }]) {
      const quiet = await rest(app, 'POST', '/users', {
        body: { email: 'quiet@example.com', password: 'test-password', ...extra },
        token: roleManager.token,
      })
      expect(quiet.status).toBe(403)
      expect(quiet.json.errors[0].message).toBe(
        'You cannot grant what you do not hold yourself: "permissions:manage-grants".',
      )
    }
    // Without the two fields the same user creates an account, which gets the default role.
    const created = await rest(app, 'POST', '/users', {
      body: { email: 'quiet@example.com', password: 'test-password' },
      token: roleManager.token,
    })
    expect(created.status).toBe(201)
    const stored = await app.payload.findByID({ id: created.json.doc.id, collection: 'users', depth: 0 })
    expect(stored.roles).toEqual([roleID.member])
    expect(stored.capabilities ?? []).toEqual([])
  })

  it('cannot include what the manager does not hold', async () => {
    const attempts = [
      { roles: [roleID.admin] },
      { roles: [roleID.member, roleID.editor] },
      { capabilities: ['*'] },
      { capabilities: ['posts:read', 'reports:export'] },
    ]
    for (const body of attempts) {
      const response = await rest(app, 'PATCH', `/users/${member.id}`, { body, token: grantManager.token })
      expect(response.status).toBe(403)
      // A manager cannot lift themselves either.
      expect((await rest(app, 'PATCH', `/users/${grantManager.id}`, { body, token: grantManager.token })).status).toBe(403)
    }
    const created = await rest(app, 'POST', '/users', {
      body: { email: 'lifted@example.com', password: 'test-password', roles: [roleID.admin] },
      token: grantManager.token,
    })
    expect(created.status).toBe(403)
    expect((await storedUser(member)).roles).toEqual([roleID.member])
    expect((await storedUser(grantManager)).capabilities).toEqual(['permissions:manage-grants', 'posts:read'])
  })

  it('can include what the manager holds, and anything can be taken away', async () => {
    const target = await createActor(app, { capabilities: ['reports:export'], roles: ['editor'] })
    const given = await rest(app, 'PATCH', `/users/${target.id}`, {
      body: { capabilities: ['reports:export', 'posts:read'], roles: [roleID.editor, roleID.viewer] },
      token: grantManager.token,
    })
    expect(given.status).toBe(200)
    const taken = await rest(app, 'PATCH', `/users/${target.id}`, { body: { capabilities: [], roles: [] }, token: grantManager.token })
    expect(taken.status).toBe(200)
    const stored = await storedUser(target)
    expect(stored.roles ?? []).toEqual([])
    expect(stored.capabilities ?? []).toEqual([])
  })

  it('are given freely by server code that overrides access', async () => {
    const lifted = await createActor(app, { roles: ['admin'] })
    expect((await storedUser(lifted)).roles).toEqual([roleID.admin])
  })
})

describe('defaults for new users', () => {
  it('gives the default role to a user created without one', async () => {
    expect((await storedUser(member)).roles).toEqual([roleID.member])
  })

  it('gives the first user of the empty admin collection the first-user role', async () => {
    const other = await startApp('guards-first', {
      options: { firstUserRole: 'admin', userCollections: ['users', 'customers'] },
    })
    try {
      // The first account of a collection that is not the admin panel's does not count.
      const customer = await other.payload.create({ collection: 'customers', data: { email: 'customer@example.com', password: 'test-password' } })
      const storedCustomer = await other.payload.findByID({ id: customer.id, collection: 'customers', depth: 1 })
      expect((storedCustomer.roles as Array<{ key: string }>).map((role) => role.key)).toEqual(['member'])
      const first = await other.payload.create({ collection: 'users', data: { email: 'first@example.com', password: 'test-password' } })
      const second = await other.payload.create({ collection: 'users', data: { email: 'second@example.com', password: 'test-password' } })
      const key = async (user: Record<string, unknown>) =>
        (await other.payload.findByID({ id: (user.roles as Array<number | string>)[0], collection: 'roles' })).key
      const read = (id: number | string) => other.payload.findByID({ id, collection: 'users', depth: 0 })
      expect(await key(await read(first.id))).toBe('admin')
      expect(await key(await read(second.id))).toBe('member')
    } finally {
      await other.stop()
    }
  })

  it('refuses roles and capabilities from an anonymous first registration outside the admin collection', async () => {
    // Payload's first-register route creates the first account of any auth collection
    // with access control overridden and the visitor's own data.
    const other = await startApp('guards-register', { options: { userCollections: ['users', 'customers'] } })
    try {
      const { docs } = await other.payload.find({ collection: 'roles', where: { key: { equals: 'admin' } } })
      const account = { email: 'visitor@example.com', password: 'test-password' }
      for (const extra of [{ capabilities: ['*'] }, { roles: [docs[0].id] }]) {
        const response = await rest(other, 'POST', '/customers/first-register', { body: { ...account, ...extra } })
        expect(response.status).toBe(403)
      }
      expect((await other.payload.count({ collection: 'customers' })).totalDocs).toBe(0)
      // Without them the route works and gives the default role.
      expect((await rest(other, 'POST', '/customers/first-register', { body: account })).status).toBe(200)
      const { docs: customers } = await other.payload.find({ collection: 'customers', depth: 1 })
      expect((customers[0].roles as Array<{ key: string }>).map((role) => role.key)).toEqual(['member'])
      expect(customers[0].capabilities ?? []).toEqual([])
      // Server code may still create such an account with a role.
      await other.payload.create({ collection: 'customers', data: { email: 'seeded@example.com', password: 'test-password', roles: [docs[0].id] } })
    } finally {
      await other.stop()
    }
  })
})

describe('configuration mistakes', () => {
  it('are refused when the config is built', async () => {
    const start = (options: object) => startApp('guards-bad', { options })
    await expect(start({ defaultRole: 'nobody' })).rejects.toThrow(/not in systemRoles/)
    await expect(start({ systemRoles: [{ capabilities: ['nope'], key: 'a' }] })).rejects.toThrow(/unknown capabilities/)
    await expect(start({ defaultRole: undefined, systemRoles: [{ capabilities: [], key: 'a', protected: true }] })).rejects.toThrow(/must list/)
    await expect(start({ enforce: ['comments'] })).rejects.toThrow(/no actions declared/)
    await expect(start({ userCollections: ['people'] })).rejects.toThrow(/not in the config/)
    // A scope field that can also hold documents of another collection would let
    // their ids count as scopes.
    await expect(
      startApp('guards-bad', {
        collections: (collections) =>
          collections.map((collection) =>
            collection.slug === 'posts'
              ? {
                  ...collection,
                  fields: collection.fields.map((field) =>
                    'name' in field && field.name === 'team'
                      ? { name: 'team', type: 'relationship' as const, relationTo: ['teams', 'organisations'] }
                      : field,
                  ),
                }
              : collection,
          ),
      }),
    ).rejects.toThrow(/must be a relationship to "teams" alone/)
  })
})

describe('onChange', () => {
  it('reports changes to roles, to a user\'s global grants and to scoped grants', async () => {
    events.length = 0
    const role = await app.payload.create({ collection: 'roles', data: { capabilities: ['posts:read'], key: 'audited', label: 'Audited' } })
    const user = await createActor(app)
    await app.payload.update({ id: user.id, collection: 'users', data: { roles: [role.id] } })
    await app.payload.update({ id: user.id, collection: 'users', data: { name: 'No grant change' } })
    const team = await app.payload.create({ collection: 'teams', data: { name: 'Audit' } })
    const grant = await app.payload.create({
      collection: 'permission-grants',
      data: { capabilities: ['posts:read'], holder: { relationTo: 'users', value: user.id }, scope: { relationTo: 'teams', value: team.id } },
    })
    await app.payload.delete({ id: grant.id, collection: 'permission-grants' })
    await app.payload.delete({ id: role.id, collection: 'roles' })
    expect(events.map((event) => `${event.kind}:${event.operation}`)).toEqual([
      'role:create',
      // Creating the user gave them the default role.
      'user:create',
      'user:update',
      'grant:create',
      'grant:delete',
      'role:delete',
    ])
    expect(events[2].before).toMatchObject({ id: user.id })
    expect(events[5].after).toBeNull()
  })
})

describe('onChange after a user is deleted', () => {
  it('reports the roles and capabilities that went with the user, and stays silent for a user who held none', async () => {
    const holder = await createActor(app, { capabilities: ['posts:read'], roles: ['editor'] })
    const empty = await createActor(app)
    await app.payload.update({ id: empty.id, collection: 'users', data: { roles: [] } })
    events.length = 0
    await app.payload.delete({ id: holder.id, collection: 'users' })
    await app.payload.delete({ id: empty.id, collection: 'users' })
    expect(events.map((event) => `${event.kind}:${event.operation}`)).toEqual(['user:delete'])
    expect(events[0].after).toBeNull()
    expect(events[0].collection).toBe('users')
    expect(events[0].before).toMatchObject({ id: holder.id, capabilities: ['posts:read'] })
    const roles = (events[0].before?.roles as Array<{ id: number | string } | number | string>).map((role) =>
      String(typeof role === 'object' ? role.id : role),
    )
    expect(roles).toEqual([String(roleID.editor)])
  })
})

describe('messages', () => {
  it('uses the defaults where no override is given', async () => {
    const spy = vi.fn()
    await app.payload.update({ id: roleID.admin, collection: 'roles', data: { capabilities: [] } }).catch((error: Error) => spy(error.message))
    expect(spy).toHaveBeenCalledWith('The role "admin" must keep the capability "*".')
  })

  it('keeps a capability in one piece in the toast of the admin panel', () => {
    // The panel shows the text before the first colon of a refusal, then the rest as
    // a list split at the commas (`createErrorsFromMessage` in @payloadcms/ui).
    const shown = (text: string): string[] => {
      const colon = text.indexOf(':')
      return colon === -1 ? [text] : [text.slice(0, colon), ...text.slice(colon + 1).split(',').map((part) => part.trim())]
    }
    const values = { capabilities: ['posts:create', 'teams:read'], capability: 'posts:create', ids: ['7'], key: 'editor' }
    for (const [name, write] of Object.entries(defaultMessages)) {
      const parts = shown((write as (args: typeof values) => string)(values))
      for (const part of parts) {
        // A part that names a capability names all of it.
        expect(!part.includes('posts') || part.includes('posts:create'), `${name}: ${part}`).toBe(true)
        expect(!part.includes('teams') || part.includes('teams:read'), `${name}: ${part}`).toBe(true)
      }
    }
    expect(shown(defaultMessages.outsideScope({ capability: 'posts:create' }))).toEqual([
      'You can only put this document in a scope where you hold this capability',
      '"posts:create".',
    ])
  })
})
