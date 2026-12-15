import type { Field } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

/**
 * Create access is asked in three situations where the data names no scope although the
 * document will be in one: the permissions overview that the admin panel reads to decide
 * whether to show "Create New" (no data at all), a duplicate (the scope comes from the
 * copied document) and a field default. In each the scope fields' own check, which runs
 * on the data as it will be stored, has to make the decision.
 */
let app: TestApp
/** Holds `posts:read` and `posts:create` in team A, and `posts:read` in team B. */
let creator: Actor
/** Holds `posts:create` in organisation D, the default of the `organisation` field. */
let inDefault: Actor
/** Holds `posts:read` in team A. */
let reader: Actor
let teamA: Doc, teamB: Doc, orgD: Doc
let postA: Doc, postB: Doc

const allowed = (permission: unknown): boolean =>
  permission === true || (permission as { permission?: boolean } | undefined)?.permission === true
const posts = async () => (await app.payload.count({ collection: 'posts' })).totalDocs

beforeAll(async () => {
  app = await startApp('scoped-create', {
    collections: (collections) =>
      collections.map((collection) =>
        collection.slug === 'posts'
          ? {
              ...collection,
              fields: collection.fields.map(
                (field): Field =>
                  'name' in field && field.name === 'organisation'
                    ? ({ ...field, defaultValue: () => orgD?.id } as Field)
                    : field,
              ),
            }
          : collection,
      ),
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  teamA = await create('teams', { name: 'A' })
  teamB = await create('teams', { name: 'B' })
  const other = await create('organisations', { name: 'other' })
  postA = await create('posts', { organisation: other.id, team: teamA.id, title: 'of A' })
  postB = await create('posts', { organisation: other.id, team: teamB.id, title: 'of B' })
  orgD = await create('organisations', { name: 'D' })
  creator = await createActor(app)
  inDefault = await createActor(app)
  reader = await createActor(app)
  await grant(app, creator, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:create'] })
  await grant(app, creator, { id: teamB.id, collection: 'teams' }, { capabilities: ['posts:read'] })
  // The two posts are also in this organisation. A copy of one lands there too.
  await grant(app, creator, { id: other.id, collection: 'organisations' }, { capabilities: ['posts:create'] })
  await grant(app, inDefault, { id: orgD.id, collection: 'organisations' }, { capabilities: ['posts:create'] })
  await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
})
afterAll(() => app?.stop())

describe('create access for a holder in a scope, asked without a scope in the data', () => {
  it('tells the admin panel that the user may create, and a user without the capability that they may not', async () => {
    const overview = async (actor: Actor) => (await rest(app, 'GET', '/access', { token: actor.token })).json.collections.posts
    expect(allowed((await overview(creator)).create)).toBe(true)
    expect(allowed((await overview(inDefault)).create)).toBe(true)
    expect(allowed((await overview(reader)).create)).toBe(false)
  })

  it('duplicates a document of a scope where the user may create, and of no other', async () => {
    const copy = await rest(app, 'POST', `/posts/${postA.id}/duplicate`, { token: creator.token })
    expect([200, 201]).toContain(copy.status)
    expect(String(copy.json.doc.team?.id ?? copy.json.doc.team)).toBe(String(teamA.id))
    const before = await posts()
    const foreign = await rest(app, 'POST', `/posts/${postB.id}/duplicate`, { token: creator.token })
    expect(foreign.status).toBe(403)
    expect(await posts()).toBe(before)
  })

  it('creates in the scope that a field default names, when the user holds the capability there', async () => {
    const created = await rest(app, 'POST', '/posts', { body: { title: 'default' }, token: inDefault.token })
    expect(created.status).toBe(201)
    expect(String(created.json.doc.organisation?.id ?? created.json.doc.organisation)).toBe(String(orgD.id))
  })

  it('still refuses a document that ends up in no scope where the user holds the capability', async () => {
    const before = await posts()
    // The default names organisation D, where this user holds nothing.
    expect((await rest(app, 'POST', '/posts', { body: { title: 'no scope' }, token: creator.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/posts', { token: creator.token })).status).toBeGreaterThanOrEqual(400)
    expect((await rest(app, 'POST', '/posts', { body: { title: 'no scope' }, token: reader.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/posts', { body: { team: teamB.id, title: 'foreign' }, token: creator.token })).status).toBe(403)
    // Team A alone would do, but the default adds organisation D to the document.
    const withDefault = await rest(app, 'POST', '/posts', { body: { team: teamA.id, title: 'default added' }, token: creator.token })
    expect(withDefault.status).toBe(403)
    expect(withDefault.json.errors[0].message).toBe('You can only put this document in a scope where you hold this capability: "posts:create".')
    await expect(
      app.payload.create({ collection: 'posts', data: { title: 'local' }, overrideAccess: false, user: creator.user }),
    ).rejects.toThrow()
    expect(await posts()).toBe(before)
  })

  it('stays closed for a collection without the scope fields\' own check, whose create nothing else would judge', async () => {
    const workspace = (await app.payload.create({ collection: 'workspaces', data: { name: 'W' } })) as Doc
    const user = await createActor(app)
    await grant(app, user, { id: workspace.id, collection: 'workspaces' }, { capabilities: ['documents:create'] })
    // `documents` is declared with `scopeWriteChecks: false`.
    const access = app.perms.canCreate('documents:create')
    const req = { payload: app.payload, user: user.user }
    expect(await access({ req } as never)).toBe(false)
    expect(await access({ data: {}, req } as never)).toBe(false)
    expect(await access({ data: { workspace: workspace.id }, req } as never)).toBe(true)
  })
})
