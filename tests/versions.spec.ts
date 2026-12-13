import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

/**
 * Versions hold the same data as the documents. `perms.crud` sets `readVersions`, with
 * the scope constraint written for the versions collection.
 */
let app: TestApp
let admin: Actor, inTeamA: Actor, onPostB: Actor, outsider: Actor
let pA: Doc, pB: Doc

beforeAll(async () => {
  app = await startApp('versions', {
    collections: (collections) =>
      collections.map((collection) => (collection.slug === 'posts' ? { ...collection, versions: true } : collection)),
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  const [teamA, teamB] = [await create('teams', { name: 'A' }), await create('teams', { name: 'B' })]
  // Filler, so that on the SQL adapters version ids and post ids do not run in step.
  const filler = await create('posts', { title: 'filler' })
  await app.payload.update({ id: filler.id, collection: 'posts', data: { title: 'filler 2' } })
  await app.payload.update({ id: filler.id, collection: 'posts', data: { title: 'filler 3' } })
  pA = await create('posts', { team: teamA.id, title: 'A' })
  pB = await create('posts', { team: teamB.id, title: 'B' })
  await app.payload.update({ id: pA.id, collection: 'posts', data: { title: 'A2' } })
  admin = await createActor(app, { roles: ['admin'] })
  inTeamA = await createActor(app)
  onPostB = await createActor(app)
  outsider = await createActor(app)
  await grant(app, inTeamA, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
  await grant(app, onPostB, { id: pB.id, collection: 'posts' }, { capabilities: ['posts:read'] })
})
afterAll(() => app?.stop())

const versionTitles = async (actor: Actor) =>
  (
    await app.payload.findVersions({ collection: 'posts', depth: 0, limit: 100, overrideAccess: false, user: actor.user })
  ).docs
    .map((version) => (version.version as Doc).title)
    .sort()

describe('reading versions', () => {
  it('follows the scopes of the documents', async () => {
    expect(await versionTitles(admin)).toEqual(['A', 'A2', 'B', 'filler', 'filler 2', 'filler 3'])
    expect(await versionTitles(inTeamA)).toEqual(['A', 'A2'])
    expect(await versionTitles(onPostB)).toEqual(['B'])
  })

  it('is refused without the capability', async () => {
    await expect(versionTitles(outsider)).rejects.toThrow(/not allowed/i)
  })

  it('refuses a version of a document outside the scope by its id', async () => {
    const { docs } = await app.payload.findVersions({ collection: 'posts', depth: 0, where: { parent: { equals: pB.id } } })
    await expect(
      app.payload.findVersionByID({ id: docs[0].id, collection: 'posts', overrideAccess: false, user: inTeamA.user }),
    ).rejects.toThrow()
    const own = await app.payload.findVersionByID({ id: docs[0].id, collection: 'posts', overrideAccess: false, user: onPostB.user })
    expect((own.version as Doc).title).toBe('B')
  })
})
