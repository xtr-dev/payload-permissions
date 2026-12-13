import type { CollectionConfig } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * Restoring a version is an update whose data is the old version. The guards have to
 * see it as one: it can put a document back in a scope, give a user back a role, or
 * give a role or a grant back a capability.
 *
 * Payload runs the field hooks and field access of an update on a restore, and the
 * plugin's guards live there. This file fails on a Payload version that writes a
 * restored version without them.
 */
let app: TestApp
let admin: Actor
let teamA: Doc, teamB: Doc

const versioned = (collection: CollectionConfig): CollectionConfig => ({ ...collection, versions: true })

beforeAll(async () => {
  app = await startApp('restore', {
    collections: (collections) =>
      collections.map((collection) => (['posts', 'users'].includes(collection.slug) ? versioned(collection) : collection)),
    options: { defaultRole: undefined, grants: { overrides: versioned }, roles: { overrides: versioned } },
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  teamA = await create('teams', { name: 'A' })
  teamB = await create('teams', { name: 'B' })
  admin = await createActor(app, { roles: ['admin'] })
})
afterAll(() => app?.stop())

const stored = (collection: string, id: ID) => app.payload.findByID({ id, collection, depth: 0 }) as Promise<Doc>

/** The id of the version of a document for which `matches` is true. */
const versionOf = async (collection: string, id: ID, matches: (version: Doc) => boolean): Promise<ID> => {
  const { docs } = await app.payload.findVersions({
    collection,
    depth: 0,
    pagination: false,
    where: { parent: { equals: id } },
  })
  const found = docs.find((candidate) => matches(candidate.version as Doc))
  if (!found) {
    throw new Error(`No such version of ${collection}/${String(id)}`)
  }
  return found.id
}
const restore = (collection: string, versionID: ID, actor: Actor) =>
  rest(app, 'POST', `/${collection}/versions/${versionID}`, { token: actor.token })

describe('restoring a version', () => {
  it('cannot move a document into a scope where the user does not hold the update capability', async () => {
    const post = (await app.payload.create({ collection: 'posts', data: { team: teamB.id, title: 'was B' } })) as Doc
    await app.payload.update({ id: post.id, collection: 'posts', data: { team: teamA.id, title: 'now A' } })
    const actor = await createActor(app)
    await grant(app, actor, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:update'] })
    const old = await versionOf('posts', post.id, (version) => version.title === 'was B')

    const refused = await restore('posts', old, actor)
    expect(refused.status).toBe(403)
    expect(String((await stored('posts', post.id)).team)).toBe(String(teamA.id))

    // A holder everywhere may, and so may the scoped holder when the version stays in their scope.
    await app.payload.update({ id: post.id, collection: 'posts', data: { title: 'still A' } })
    const sameScope = await versionOf('posts', post.id, (version) => version.title === 'now A')
    expect((await restore('posts', sameScope, actor)).status).toBe(200)
    expect((await stored('posts', post.id)).title).toBe('now A')
    expect((await restore('posts', old, admin)).status).toBe(200)
    expect(String((await stored('posts', post.id)).team)).toBe(String(teamB.id))
  })

  it('cannot give a user back roles or capabilities that the restoring user may not give', async () => {
    const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: 'admin' } } })
    const demoted = await createActor(app, { capabilities: ['posts:delete'], roles: ['admin'] })
    await app.payload.update({ id: demoted.id, collection: 'users', data: { capabilities: [], roles: [] } })
    const old = await versionOf('users', demoted.id, (version) => (version.roles ?? []).length > 0)

    // The user themselves, who holds nothing any more.
    const bySelf = await restore('users', old, demoted)
    expect(bySelf.status).toBe(403)
    // Somebody who manages grants and holds less than the version contains.
    const manager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:delete'] })
    expect((await restore('users', old, manager)).status).toBe(403)
    const after = await stored('users', demoted.id)
    expect(after.roles ?? []).toEqual([])
    expect(after.capabilities ?? []).toEqual([])

    // An administrator holds everything the version contains.
    expect((await restore('users', old, admin)).status).toBe(200)
    expect((await stored('users', demoted.id)).roles).toEqual([docs[0].id])
  })

  it('cannot give a role back a capability that the restoring user does not hold', async () => {
    const role = (await app.payload.create({
      collection: 'roles',
      data: { capabilities: ['posts:read', 'posts:delete'], key: 'restored', label: 'Restored' },
    })) as Doc
    await app.payload.update({ id: role.id, collection: 'roles', data: { capabilities: ['posts:read'] } })
    const old = await versionOf('roles', role.id, (version) => (version.capabilities ?? []).includes('posts:delete'))

    const manager = await createActor(app, { capabilities: ['permissions:manage-roles', 'posts:read'] })
    expect((await restore('roles', old, manager)).status).toBe(403)
    const outsider = await createActor(app)
    expect((await restore('roles', old, outsider)).status).toBe(403)
    expect((await stored('roles', role.id)).capabilities).toEqual(['posts:read'])

    expect((await restore('roles', old, admin)).status).toBe(200)
    expect((await stored('roles', role.id)).capabilities).toEqual(['posts:read', 'posts:delete'])
  })

  it('cannot give a grant back a capability that the restoring user does not hold in its scope', async () => {
    const lead = await createActor(app)
    const target = await createActor(app)
    await grant(app, lead, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const given = (await grant(app, target, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:delete'] })) as Doc
    await app.payload.update({ id: given.id, collection: 'permission-grants', data: { capabilities: ['posts:read'] } })
    const old = await versionOf('permission-grants', given.id, (version) => (version.capabilities ?? []).includes('posts:delete'))

    expect((await restore('permission-grants', old, lead)).status).toBe(403)
    expect((await restore('permission-grants', old, target)).status).toBe(403)
    expect((await stored('permission-grants', given.id)).capabilities).toEqual(['posts:read'])

    expect((await restore('permission-grants', old, admin)).status).toBe(200)
    expect((await stored('permission-grants', given.id)).capabilities).toEqual(['posts:read', 'posts:delete'])
  })

  it('keeps the versions of roles and grants from users who do not manage them', async () => {
    const outsider = await createActor(app)
    const roleVersions = await rest(app, 'GET', '/roles/versions', { token: outsider.token })
    const grantVersions = await rest(app, 'GET', '/permission-grants/versions', { token: outsider.token })
    expect(roleVersions.status).toBe(403)
    expect(grantVersions.status).toBe(403)
    expect((await rest(app, 'GET', '/roles/versions', { token: admin.token })).status).toBe(200)
    expect((await rest(app, 'GET', '/permission-grants/versions', { token: admin.token })).status).toBe(200)
  })
})
