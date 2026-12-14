import type { CollectionConfig } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { definePermissions } from '../src/index.js'
import { createActor, grant, graphql, message, rest, startCustom } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A scope field with several values, on a document that is in a scope where its editor
 * holds the capability and in one where they do not. The admin panel sends the whole
 * list on every save, so a save that repeats it must pass, in any order. What a save
 * may change:
 *
 * - adding a scope needs the capability in that scope,
 * - removing one is part of updating the document, whoever holds what in it,
 * - leaving the document in no scope at all needs the capability everywhere, because
 *   nobody with a grant in a scope reaches such a document again.
 *
 * `memos` has one scope field with many values, `cards` one with a single value.
 */
const perms = definePermissions({
  collections: {
    cards: { actions: ['read', 'update'], scopedBy: { team: 'team' } },
    memos: { actions: ['read', 'create', 'update', 'delete'], scopedBy: { team: 'teams' } },
  },
  scopes: { team: { collection: 'teams' } },
})

const collections: CollectionConfig[] = [
  { slug: 'users', auth: true, fields: [] },
  { slug: 'teams', fields: [{ name: 'name', type: 'text' }] },
  {
    slug: 'memos',
    access: perms.crud('memos'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'teams', type: 'relationship', hasMany: true, relationTo: 'teams' },
    ],
  },
  {
    slug: 'cards',
    access: perms.crud('cards'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'team', type: 'relationship', relationTo: 'teams' },
    ],
  },
]

let app: TestApp<typeof perms>
let A: Doc, B: Doc
const others: Doc[] = []
/** Holds `memos:read`, `memos:update`, `cards:read` and `cards:update` in team A. */
let holder: Actor
let everywhere: Actor

const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
const memo = (teams: ID[]) => create('memos', { teams, title: 'before' })
const stored = async (doc: Doc) => (await app.payload.findByID({ id: doc.id, collection: 'memos', depth: 0 })) as Doc
const teamsOf = async (doc: Doc) => ((await stored(doc)).teams as ID[]).map(String)
const save = (doc: Doc, body: object, actor: Actor = holder) =>
  rest(app, 'PATCH', `/memos/${doc.id}`, { body, token: actor.token })

beforeAll(async () => {
  app = await startCustom('scope-lists', perms, collections)
  A = await create('teams', { name: 'A' })
  B = await create('teams', { name: 'B' })
  for (let index = 0; index < 21; index++) {
    others.push(await create('teams', { name: `other ${index}` }))
  }
  holder = await createActor(app)
  await grant(app, holder, { id: A.id, collection: 'teams' }, {
    capabilities: ['memos:read', 'memos:update', 'cards:read', 'cards:update'],
  })
  everywhere = await createActor(app, { capabilities: ['memos:read', 'memos:update', 'cards:read', 'cards:update'] })
})
afterAll(() => app?.stop())

describe('a save that repeats a scope list with one held and one foreign scope', () => {
  it('passes in the stored order, in another order and without the list', async () => {
    const doc = await memo([A.id, B.id])
    for (const [title, teams] of [
      ['same order', [A.id, B.id]],
      ['other order', [B.id, A.id]],
      ['no list', undefined],
    ] as const) {
      const response = await save(doc, { title, ...(teams ? { teams } : {}) })
      expect(response.status, title).toBe(200)
      expect((await stored(doc)).title).toBe(title)
    }
    expect((await teamsOf(doc)).sort()).toEqual([String(A.id), String(B.id)].sort())
  })

  it('passes over GraphQL and in a bulk update, which reaches no document of another scope', async () => {
    const doc = await memo([A.id, B.id])
    const foreign = await memo([B.id])
    const answer = await graphql(
      app,
      `mutation { updateMemo(id: ${JSON.stringify(doc.id)}, data: { title: "graphql", teams: [${JSON.stringify(A.id)}, ${JSON.stringify(B.id)}] }) { id } }`,
      holder.token,
    )
    expect(answer.errors).toBeUndefined()
    expect((await stored(doc)).title).toBe('graphql')
    const bulk = await rest(app, 'PATCH', `/memos?where[id][in]=${doc.id},${foreign.id}`, {
      body: { teams: [A.id, B.id], title: 'bulk' },
      token: holder.token,
    })
    expect(bulk.status).toBe(200)
    expect((await stored(doc)).title).toBe('bulk')
    expect((await stored(foreign)).title).toBe('before')
    expect(await teamsOf(foreign)).toEqual([String(B.id)])
  })

  it('refuses a list that adds a scope where the user holds nothing, also next to the stored ones', async () => {
    const doc = await memo([A.id, B.id])
    const added = await save(doc, { teams: [A.id, B.id, others[0].id], title: 'moved' })
    expect(added.status).toBe(403)
    const foreign = await memo([B.id])
    expect([403, 404]).toContain((await save(foreign, { teams: [A.id, B.id] })).status)
    expect((await stored(doc)).title).toBe('before')
    expect(await teamsOf(foreign)).toEqual([String(B.id)])
  })

  it('lets the user remove the foreign scope, or the one they hold, which ends their own reach', async () => {
    const one = await memo([A.id, B.id])
    expect((await save(one, { teams: [A.id] })).status).toBe(200)
    expect(await teamsOf(one)).toEqual([String(A.id)])
    const other = await memo([A.id, B.id])
    expect((await save(other, { teams: [B.id] })).status).toBe(200)
    expect(await teamsOf(other)).toEqual([String(B.id)])
    expect([403, 404]).toContain((await save(other, { title: 'gone' })).status)
  })

  it('passes with twenty foreign scopes and is refused with twenty-one', async () => {
    const twenty = others.slice(0, 20).map(({ id }) => id)
    const doc = await memo([A.id, ...twenty])
    expect((await save(doc, { teams: [A.id, ...twenty], title: 'twenty' })).status).toBe(200)
    const all = others.map(({ id }) => id)
    const larger = await memo([A.id, ...all])
    const response = await save(larger, { teams: [A.id, ...all], title: 'twenty-one' })
    expect(response.status).toBe(403)
    expect((await stored(larger)).title).toBe('before')
    // The limit is on what is sent. A save without the list passes.
    expect((await save(larger, { title: 'no list' })).status).toBe(200)
  })
})

describe('a save that leaves a document in no scope', () => {
  const refusal = (capability: string) =>
    `Only somebody who holds "${capability}" everywhere can take this document out of every scope.`

  it('is refused for a holder in a scope, for a list and for a single value', async () => {
    const doc = await memo([A.id])
    for (const teams of [[], null]) {
      const response = await save(doc, { teams })
      expect(response.status, JSON.stringify(teams)).toBe(403)
      expect(message(response)).toBe(refusal('memos:update'))
    }
    expect(await teamsOf(doc)).toEqual([String(A.id)])
    const card = await create('cards', { team: A.id, title: 'card' })
    const response = await rest(app, 'PATCH', `/cards/${card.id}`, { body: { team: null }, token: holder.token })
    expect(response.status).toBe(403)
    expect(message(response)).toBe(refusal('cards:update'))
    const bulk = await rest(app, 'PATCH', `/cards?where[id][equals]=${card.id}`, { body: { team: null }, token: holder.token })
    expect(bulk.json?.docs ?? []).toHaveLength(0)
    const after = (await app.payload.findByID({ id: card.id, collection: 'cards', depth: 0 })) as Doc
    expect(String(after.team)).toBe(String(A.id))
  })

  it('passes for a holder of the capability everywhere and for server code', async () => {
    const doc = await memo([A.id])
    expect((await save(doc, { teams: [] }, everywhere)).status).toBe(200)
    expect(await teamsOf(doc)).toEqual([])
    const other = await memo([A.id])
    await app.payload.update({ id: other.id, collection: 'memos', data: { teams: [] } } as never)
    expect(await teamsOf(other)).toEqual([])
  })
})
