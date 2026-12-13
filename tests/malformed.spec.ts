import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, startApp } from './helpers/app.js'

type ID = number | string

/**
 * Requests whose values are not in the form the admin panel sends, but which Payload's
 * validation accepts and a database adapter stores as something meaningful. Each must be
 * judged as what it would become, or refused.
 */
let app: TestApp
/** Holds `permissions:manage-grants` and `posts:read` in team A. */
let teamManager: Actor
/** Holds `permissions:manage-grants` and `posts:read` everywhere, and not the wildcard. */
let grantManager: Actor
/** Holds `permissions:manage-roles` and `posts:read` everywhere. */
let roleManager: Actor
let target: Actor
let teamA: { id: ID }, teamB: { id: ID }
let adminRole: ID, editorRole: ID

/** The same id, written so that it is not equal to the stored one as a string. */
const disguised = (id: ID): string => (typeof id === 'number' ? `0${id}` : id.toUpperCase())

const grantsOf = async (actor: Actor) =>
  (
    await app.payload.find({
      collection: 'permission-grants',
      depth: 0,
      where: { and: [{ 'holder.relationTo': { equals: 'users' } }, { 'holder.value': { equals: actor.id } }] },
    })
  ).docs
const storedUser = (actor: Actor) => app.payload.findByID({ id: actor.id, collection: 'users', depth: 0 })

beforeAll(async () => {
  app = await startApp('malformed')
  teamA = await app.payload.create({ collection: 'teams', data: { name: 'A' } })
  teamB = await app.payload.create({ collection: 'teams', data: { name: 'B' } })
  teamManager = await createActor(app)
  grantManager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:read'] })
  roleManager = await createActor(app, { capabilities: ['permissions:manage-roles', 'posts:read'] })
  target = await createActor(app)
  await grant(app, teamManager, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants', 'posts:read'] })
  const { docs } = await app.payload.find({ collection: 'roles' })
  adminRole = docs.find((role) => role.key === 'admin')!.id
  editorRole = docs.find((role) => role.key === 'editor')!.id
})
afterAll(() => app?.stop())

describe('a grant whose scope is not one document', () => {
  it('is refused, as a list, without an id and in a collection that is no scope', async () => {
    const holder = { relationTo: 'users', value: target.id }
    const scopes = [
      [{ relationTo: 'teams', value: teamB.id }],
      [{ relationTo: 'teams', value: teamA.id }, { relationTo: 'teams', value: teamB.id }],
      { relationTo: 'teams', value: null },
      { relationTo: 'users', value: target.id },
      String(teamB.id),
    ]
    for (const scope of scopes) {
      const response = await rest(app, 'POST', '/permission-grants', {
        body: { capabilities: ['*'], holder, scope },
        token: teamManager.token,
      })
      expect(response.status, JSON.stringify(scope)).toBeGreaterThanOrEqual(400)
    }
    expect(await grantsOf(target)).toEqual([])
  })

  it('cannot be made of an existing grant either', async () => {
    const own = await grant(app, target, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const response = await rest(app, 'PATCH', `/permission-grants/${own.id}`, {
      body: { capabilities: ['*'], scope: [{ relationTo: 'teams', value: teamB.id }] },
      token: teamManager.token,
    })
    expect(response.status).toBeGreaterThanOrEqual(400)
    const [after] = await grantsOf(target)
    expect(after.capabilities).toEqual(['posts:read'])
    expect(after.scope).toEqual({ relationTo: 'teams', value: teamA.id })
    await app.payload.delete({ id: own.id, collection: 'permission-grants' })
  })
})

describe('a role named by an id in another spelling', () => {
  it('is refused in a grant', async () => {
    for (const role of [adminRole, editorRole]) {
      const response = await rest(app, 'POST', '/permission-grants', {
        body: {
          holder: { relationTo: 'users', value: target.id },
          roles: [disguised(role)],
          scope: { relationTo: 'teams', value: teamA.id },
        },
        token: teamManager.token,
      })
      expect(response.status).toBe(400)
    }
    expect(await grantsOf(target)).toEqual([])
  })

  it('is refused on a user', async () => {
    const before = (await storedUser(target)).roles
    for (const actor of [grantManager.id, target.id]) {
      const response = await rest(app, 'PATCH', `/users/${actor}`, {
        body: { roles: [disguised(adminRole)] },
        token: grantManager.token,
      })
      expect(response.status).toBe(400)
    }
    expect((await storedUser(target)).roles).toEqual(before)
    expect(await app.perms.isSuperUser({ payload: app.payload, user: await storedUser(grantManager) })).toBe(false)
  })
})

describe('a capability list sent as one string', () => {
  it('is judged as a list of one', async () => {
    const role = await app.payload.create({ collection: 'roles', data: { capabilities: ['posts:read'], key: 'plain', label: 'Plain' } })
    const attempts: Array<[string, Actor, object]> = [
      [`/roles/${role.id}`, roleManager, { capabilities: '*' }],
      [`/users/${target.id}`, grantManager, { capabilities: '*' }],
      [`/users/${target.id}`, grantManager, { capabilities: 'nonsense' }],
    ]
    for (const [path, actor, body] of attempts) {
      const response = await rest(app, 'PATCH', path, { body, token: actor.token })
      expect([400, 403], path).toContain(response.status)
    }
    const created = await rest(app, 'POST', '/permission-grants', {
      body: { capabilities: '*', holder: { relationTo: 'users', value: target.id }, scope: { relationTo: 'teams', value: teamA.id } },
      token: teamManager.token,
    })
    expect(created.status).toBe(403)
    expect((await app.payload.findByID({ id: role.id, collection: 'roles' })).capabilities).toEqual(['posts:read'])
    expect((await storedUser(target)).capabilities ?? []).toEqual([])
    expect(await grantsOf(target)).toEqual([])
  })
})
