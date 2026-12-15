import type { CollectionConfig } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { createActor, grant, message, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A collection with `trash: true` is emptied by an update: moving a document to the
 * trash sets `deletedAt`, and no delete hook runs. A host can turn trash on for the
 * roles and grants collections through their `overrides`.
 *
 * A trashed role or grant gives nothing, so trashing is judged as a delete and
 * restoring as a create.
 */
let app: TestApp
let roles: Record<string, ID>
const now = () => new Date().toISOString()
const trashed = async (collection: string, id: ID): Promise<boolean> => {
  const doc = (await app.payload.findByID({ id, collection, depth: 0, disableErrors: true, trash: true } as never)) as Doc | null
  return Boolean(doc?.deletedAt)
}
const superUser = async (token: string) => (await rest(app, 'GET', '/permissions/me', { token })).json?.superUser

beforeAll(async () => {
  app = await startApp('trash', {
    collections: (collections) =>
      collections.map((collection) =>
        ['teams', 'users'].includes(collection.slug) ? ({ ...collection, trash: true } as CollectionConfig) : collection,
      ),
    options: {
      grants: { overrides: (collection) => ({ ...collection, trash: true }) as CollectionConfig },
      roles: { overrides: (collection) => ({ ...collection, trash: true }) as CollectionConfig },
    },
  })
  const { docs } = await app.payload.find({ collection: 'roles', pagination: false })
  roles = Object.fromEntries(docs.map((role) => [role.key, role.id])) as Record<string, ID>
})
afterAll(() => app?.stop())

describe('a system role in a roles collection with trash', () => {
  const refusal = 'The role "admin" is a system role and cannot be deleted.'

  it('cannot be trashed by a role manager, by an administrator or in a bulk update', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const manager = await createActor(app, { capabilities: ['permissions:manage-roles'] })
    for (const actor of [manager, admin]) {
      const response = await rest(app, 'PATCH', `/roles/${roles.admin}`, { body: { deletedAt: now() }, token: actor.token })
      expect(response.status).toBe(400)
      expect(message(response)).toBe(refusal)
    }
    await rest(app, 'PATCH', '/roles?where[key][equals]=admin', { body: { deletedAt: now() }, token: admin.token })
    expect(await trashed('roles', roles.admin)).toBe(false)
    expect((await rest(app, 'DELETE', `/roles/${roles.admin}`, { token: admin.token })).status).toBe(400)
    app.perms.invalidateRoles(app.payload)
    expect(await superUser(admin.token)).toBe(true)
  })

  it('cannot be trashed by server code that overrides access', async () => {
    await expect(
      app.payload.update({ id: roles.admin, collection: 'roles', data: { deletedAt: now() } as never }),
    ).rejects.toThrow(refusal)
    expect(await trashed('roles', roles.admin)).toBe(false)
  })

  it('is taken out of the trash at the next start when the database has it there', async () => {
    // Straight into the database, as an installation has it that trashed the role
    // before this rule existed.
    await app.payload.db.updateOne({ id: roles.editor, collection: 'roles', data: { deletedAt: now() } as never })
    expect(await trashed('roles', roles.editor)).toBe(true)
    // A trashed system role cannot be deleted for good either.
    const admin = await createActor(app, { roles: ['admin'] })
    const response = await rest(app, 'DELETE', `/roles/${roles.editor}?trash=true`, { token: admin.token })
    expect(response.status).toBe(400)
    await app.secondInstance()
    expect(await trashed('roles', roles.editor)).toBe(false)
    const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: 'editor' } } })
    expect(docs).toHaveLength(1)
  })
})

describe('another role in the trash', () => {
  it('gives nothing while it is there, and can be restored only by somebody who holds what it contains', async () => {
    const role = (await app.payload.create({
      collection: 'roles',
      data: { capabilities: ['posts:read', 'posts:delete'], key: 'seasonal', label: 'Seasonal' },
    })) as Doc
    const holder = await createActor(app, { roles: ['seasonal'] })
    const manager = await createActor(app, { capabilities: ['permissions:manage-roles', 'posts:read'], roles: ['seasonal'] })
    const global = async (token: string) => (await rest(app, 'GET', '/permissions/me', { token })).json.global as string[]
    expect(await global(holder.token)).toContain('posts:delete')

    expect((await rest(app, 'PATCH', `/roles/${role.id}`, { body: { deletedAt: now() }, token: manager.token })).status).toBe(200)
    app.perms.invalidateRoles(app.payload)
    expect(await global(holder.token)).toEqual([])

    // The manager holds the role, which no longer gives them `posts:delete`. Restoring
    // it would hand that capability back to themselves.
    const refused = await rest(app, 'PATCH', `/roles/${role.id}?trash=true`, { body: { deletedAt: null }, token: manager.token })
    expect(refused.status).toBe(403)
    expect(message(refused)).toBe('You cannot grant what you do not hold yourself: "posts:delete".')
    expect(await trashed('roles', role.id)).toBe(true)

    const admin = await createActor(app, { roles: ['admin'] })
    expect((await rest(app, 'PATCH', `/roles/${role.id}?trash=true`, { body: { deletedAt: null }, token: admin.token })).status).toBe(200)
    app.perms.invalidateRoles(app.payload)
    expect(await global(holder.token)).toContain('posts:delete')
  })
})

describe('a grant in the trash', () => {
  it('gives nothing, and is trashed and restored under the rules for writing it', async () => {
    const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
    const teamA = await create('teams', { name: 'A' })
    const teamB = await create('teams', { name: 'B' })
    await create('posts', { team: teamA.id, title: 'a' })
    const reader = await createActor(app)
    const readerGrant = (await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:delete'] })) as Doc
    const inB = (await grant(app, reader, { id: teamB.id, collection: 'teams' }, { capabilities: ['posts:read'] })) as Doc
    // Manages grants in team A, and holds `posts:read` there but not `posts:delete`.
    const manager = await createActor(app)
    await grant(app, manager, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const posts = async () => (await rest(app, 'GET', '/posts', { token: reader.token })).json?.totalDocs

    expect(await posts()).toBe(1)
    // A grant in a scope the manager does not manage is out of reach.
    const foreign = await rest(app, 'PATCH', `/permission-grants/${inB.id}`, { body: { deletedAt: now() }, token: manager.token })
    expect([403, 404]).toContain(foreign.status)
    expect(await trashed('permission-grants', inB.id)).toBe(false)

    // Taking away is not limited to what the remover holds, in the trash as on delete.
    expect((await rest(app, 'PATCH', `/permission-grants/${readerGrant.id}`, { body: { deletedAt: now() }, token: manager.token })).status).toBe(200)
    expect(await posts()).toBe(0)

    // Restoring gives the whole grant back, `posts:delete` included.
    const refused = await rest(app, 'PATCH', `/permission-grants/${readerGrant.id}?trash=true`, { body: { deletedAt: null }, token: manager.token })
    expect(refused.status).toBe(403)
    expect(await trashed('permission-grants', readerGrant.id)).toBe(true)
    await app.payload.update({ id: readerGrant.id, collection: 'permission-grants', data: { deletedAt: null }, trash: true } as never)
    expect(await posts()).toBe(1)
  })
})

describe('a user in the trash', () => {
  it('is not logged in any more, so holds nothing, and holds everything again once restored', async () => {
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'U' } })) as Doc
    await app.payload.create({ collection: 'posts', data: { team: team.id, title: 'u' } } as never)
    const user = await createActor(app, { capabilities: ['reports:export'] })
    await grant(app, user, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const me = async () => (await rest(app, 'GET', '/permissions/me', { token: user.token })).json
    const posts = async () => (await rest(app, 'GET', '/posts', { token: user.token })).json?.totalDocs ?? 0

    expect((await me()).global).toContain('reports:export')
    expect(await posts()).toBe(1)
    await app.payload.update({ id: user.id, collection: 'users', data: { deletedAt: now() } as never })
    expect(await me()).toEqual({ global: [], scopes: {}, scopeTypes: {}, superUser: false, user: null })
    expect(await posts()).toBe(0)
    await app.payload.update({ id: user.id, collection: 'users', data: { deletedAt: null } as never, trash: true } as never)
    expect((await rest(app, 'POST', '/users/login', { body: { email: user.user.email, password: 'test-password' } })).status).toBe(200)
  })
})

describe('a scope document in the trash', () => {
  it('keeps its grants: the documents in it are still there to be read and written', async () => {
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'S' } })) as Doc
    await app.payload.create({ collection: 'posts', data: { team: team.id, title: 's' } } as never)
    const reader = await createActor(app)
    await grant(app, reader, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    await app.payload.update({ id: team.id, collection: 'teams', data: { deletedAt: now() } as never })
    expect((await rest(app, 'GET', '/posts', { token: reader.token })).json.totalDocs).toBe(1)
  })
})

/**
 * Payload's own validation of `deletedAt` lets `0`, `""` and `false` through. The
 * databases store them as the first second of 1970, as nothing, or as a value they
 * cannot read back, so each of them trashes, restores or breaks a document depending on
 * the database. The plugin's collections accept a date or `null` and nothing else.
 */
describe('a deletedAt that is not a date', () => {
  const refusal = 'deletedAt must be a date and time in ISO 8601 form, or null to take the document out of the trash.'
  // The last four are dates to JavaScript, and the databases store different things for them.
  const odd: unknown[] = [0, 1, '', ' ', 'soon', false, true, [], {}, '0', '2020', '2020-01-01', 'December 17, 2026']
  // Whole dates and times in form that do not exist. JavaScript reads the first four
  // as a later moment, and PostgreSQL answers each of them with an error.
  odd.push(
    '2026-02-30T10:00:00.000Z',
    '2025-02-29T10:00:00.000Z',
    '2026-04-31T10:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-13-01T10:00:00Z',
    '2026-01-00T10:00:00Z',
    '2026-01-01T10:60:00Z',
    '0000-01-01T00:00:00Z',
    '2026-01-01T00:00:00+23:59',
  )
  /** The value as the database has it, read without any hook. */
  const raw = async (collection: string, id: ID): Promise<unknown> => {
    const row = await app.payload.db.findOne<Doc>({ collection, where: { id: { equals: id } } } as never)
    return row?.deletedAt ?? null
  }

  it('is refused on a system role before anything is stored, for a manager and an administrator', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const manager = await createActor(app, { capabilities: ['permissions:manage-roles'] })
    for (const actor of [manager, admin]) {
      for (const value of odd) {
        const response = await rest(app, 'PATCH', `/roles/${roles.admin}`, { body: { deletedAt: value }, token: actor.token })
        expect(response.status, JSON.stringify(value)).toBe(400)
        expect(message(response), JSON.stringify(value)).toBe(refusal)
        expect(await raw('roles', roles.admin), JSON.stringify(value)).toBeNull()
      }
    }
    const bulk = await rest(app, 'PATCH', '/roles?where[key][equals]=admin', { body: { deletedAt: 0 }, token: manager.token })
    expect(bulk.json?.docs ?? []).toHaveLength(0)
    expect(await raw('roles', roles.admin)).toBeNull()
    await expect(
      app.payload.update({ id: roles.admin, collection: 'roles', data: { deletedAt: 0 } as never }),
    ).rejects.toThrow(refusal)
    app.perms.invalidateRoles(app.payload)
    expect(await superUser(admin.token)).toBe(true)
    expect((await rest(app, 'GET', '/roles?limit=1', { token: admin.token })).status).toBe(200)
  })

  it('does not take a role out of the trash for a manager who does not hold what it contains', async () => {
    const role = (await app.payload.create({
      collection: 'roles',
      data: { capabilities: ['posts:delete'], key: 'stowed', label: 'Stowed' },
    })) as Doc
    const manager = await createActor(app, { capabilities: ['permissions:manage-roles'] })
    await app.payload.update({ id: role.id, collection: 'roles', data: { deletedAt: now() } as never })
    const before = await raw('roles', role.id)
    expect(before).not.toBeNull()
    for (const value of odd) {
      for (const path of [`/roles/${role.id}?trash=true`, `/roles/${role.id}`, '/roles?where[key][equals]=stowed&trash=true']) {
        const response = await rest(app, 'PATCH', path, { body: { deletedAt: value }, token: manager.token })
        expect(response.json?.docs ?? [], `${JSON.stringify(value)} ${path}`).toHaveLength(0)
        expect(await raw('roles', role.id), `${JSON.stringify(value)} ${path}`).toEqual(before)
      }
    }
    const byNull = await rest(app, 'PATCH', `/roles/${role.id}?trash=true`, { body: { deletedAt: null }, token: manager.token })
    expect(byNull.status).toBe(403)
    expect(await raw('roles', role.id)).toEqual(before)
  })

  it('is refused on a grant and on a user', async () => {
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'D' } })) as Doc
    const user = await createActor(app)
    const held = (await grant(app, user, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })) as Doc
    const admin = await createActor(app, { roles: ['admin'] })
    for (const value of odd) {
      const onGrant = await rest(app, 'PATCH', `/permission-grants/${held.id}`, { body: { deletedAt: value }, token: admin.token })
      expect(onGrant.status, JSON.stringify(value)).toBe(400)
      expect(message(onGrant), JSON.stringify(value)).toBe(refusal)
      expect(await raw('permission-grants', held.id), JSON.stringify(value)).toBeNull()
      const onUser = await rest(app, 'PATCH', `/users/${user.id}`, { body: { deletedAt: value }, token: admin.token })
      expect(onUser.status, JSON.stringify(value)).toBe(400)
      expect(await raw('users', user.id), JSON.stringify(value)).toBeNull()
    }
  })
})

describe('a grant in the trash that somebody rewrites', () => {
  it('is judged like any write to a grant: what it would give must be held by the writer', async () => {
    const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
    const team = await create('teams', { name: 'R' })
    const victim = await createActor(app)
    const held = (await grant(app, victim, { id: team.id, collection: 'teams' }, { capabilities: ['posts:delete'] })) as Doc
    const manager = await createActor(app)
    await grant(app, manager, { id: team.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const stored = async () => (await app.payload.findByID({ id: held.id, collection: 'permission-grants', depth: 0, trash: true } as never)) as Doc
    const patch = (body: object) => rest(app, 'PATCH', `/permission-grants/${held.id}?trash=true`, { body, token: manager.token })

    expect((await rest(app, 'PATCH', `/permission-grants/${held.id}`, { body: { deletedAt: now() }, token: manager.token })).status).toBe(200)
    const more = await patch({ capabilities: ['posts:delete', 'posts:update', 'permissions:manage-roles'] })
    expect(more.status).toBe(403)
    const toSelf = await patch({ holder: { relationTo: 'users', value: manager.id } })
    expect(toSelf.status).toBe(403)
    const after = await stored()
    expect(after.capabilities).toEqual(['posts:delete'])
    expect(String(after.holder.value)).toBe(String(victim.id))
    // Less than the writer holds is theirs to write, in the trash as outside it.
    expect((await patch({ capabilities: ['posts:read'] })).status).toBe(200)
    expect((await patch({ deletedAt: null })).status).toBe(200)
  })
})

describe('a user in the trash whom somebody takes out', () => {
  it('gets roles and capabilities back only from a writer who may give them', async () => {
    const user = await createActor(app, { capabilities: ['reports:export'], roles: ['admin'] })
    const low = await createActor(app)
    const admin = await createActor(app, { roles: ['admin'] })
    await app.payload.update({ id: user.id, collection: 'users', data: { deletedAt: now() } as never })
    const restore = (token: string) => rest(app, 'PATCH', `/users/${user.id}?trash=true`, { body: { deletedAt: null }, token })
    const refused = await restore(low.token)
    expect(refused.status).toBe(403)
    expect(await trashed('users', user.id)).toBe(true)
    expect((await restore(admin.token)).status).toBe(200)
    expect(await trashed('users', user.id)).toBe(false)
  })
})
