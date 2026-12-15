import type { CollectionConfig } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { definePermissions } from '../src/index.js'
import { createActor, grant, graphql, message, rest, startCustom } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A duplicate is a create whose data comes from two places: the copied document and
 * the body of the request. Create access sees the body only. The check on the document
 * as it will be stored must therefore be as strict as create access is for a plain
 * create: the writer holds the capability in every scope the copy ends up in.
 *
 * `articles` has two scope fields for teams, one of them with many values, and one for
 * an organisation.
 */
const perms = definePermissions({
  collections: {
    articles: {
      actions: ['read', 'create', 'update', 'delete'],
      scopedBy: { organisation: 'organisation', team: ['team', 'teams'] },
    },
  },
  scopes: { organisation: { collection: 'organisations' }, team: { collection: 'teams' } },
})

const collections: CollectionConfig[] = [
  { slug: 'users', auth: true, fields: [] },
  { slug: 'teams', fields: [{ name: 'name', type: 'text' }] },
  { slug: 'organisations', fields: [{ name: 'name', type: 'text' }] },
  {
    slug: 'articles',
    access: perms.crud('articles'),
    fields: [
      { name: 'title', type: 'text' },
      { name: 'team', type: 'relationship', relationTo: 'teams' },
      { name: 'teams', type: 'relationship', hasMany: true, relationTo: 'teams' },
      { name: 'organisation', type: 'relationship', relationTo: 'organisations' },
    ],
  },
]

let app: TestApp<typeof perms>
let A: Doc, B: Doc, C: Doc, O: Doc
let creator: Awaited<ReturnType<typeof createActor>>
let foreign: Doc, own: Doc

const outside = 'You can only put this document in a scope where you hold this capability: "articles:create".'
const count = async () => (await app.payload.count({ collection: 'articles' })).totalDocs
const duplicate = (id: ID, body: object) =>
  rest(app, 'POST', `/articles/${id}/duplicate`, { body, token: creator.token })

beforeAll(async () => {
  app = await startCustom('duplicate', perms, collections, {
    systemRoles: [{ capabilities: ['articles:read'], key: 'reader' }],
  })
  const create = (collection: string, data: object) =>
    app.payload.create({ collection, data } as never) as Promise<Doc>
  A = await create('teams', { name: 'A' })
  B = await create('teams', { name: 'B' })
  C = await create('teams', { name: 'C' })
  O = await create('organisations', { name: 'O' })
  // Reads every article, creates only in team A.
  creator = await createActor(app, { capabilities: ['articles:read'] })
  await grant(app, creator, { id: A.id, collection: 'teams' }, { capabilities: ['articles:create'] })
  foreign = await create('articles', { organisation: O.id, team: B.id, teams: [C.id], title: 'in B, C and O' })
  own = await create('articles', { team: A.id, title: 'in A' })
})
afterAll(() => app?.stop())

describe('a duplicate into a scope where the user does not hold create', () => {
  it('is refused as the same document is on a plain create', async () => {
    const before = await count()
    const direct = await rest(app, 'POST', '/articles', {
      body: { organisation: O.id, team: A.id, title: 'direct' },
      token: creator.token,
    })
    expect(direct.status).toBe(403)
    for (const body of [{}, { title: 'copy' }, { team: A.id }, { teams: [A.id] }, { team: A.id, teams: [A.id] }]) {
      const response = await duplicate(foreign.id, body)
      expect(response.status, JSON.stringify(body)).toBe(403)
      expect(message(response), JSON.stringify(body)).toBe(outside)
    }
    expect(await count()).toBe(before)
  })

  it('is refused over GraphQL too', async () => {
    const before = await count()
    const answer = await graphql(
      app,
      `mutation { duplicateArticle(id: ${JSON.stringify(foreign.id)}, data: { team: ${JSON.stringify(A.id)} }) { id } }`,
      creator.token,
    )
    expect(answer.errors?.[0]?.message).toBe(outside)
    expect(await count()).toBe(before)
  })

  it('is refused when the body moves a copy of an own document out of the own scope', async () => {
    const response = await duplicate(own.id, { organisation: O.id })
    expect(response.status).toBe(403)
    expect((await duplicate(own.id, { team: B.id })).status).toBe(403)
  })
})

describe('a duplicate that stays where the user holds create', () => {
  it('copies an own document, with and without changes', async () => {
    for (const body of [{}, { title: 'copy' }, { teams: [A.id] }]) {
      const response = await duplicate(own.id, body)
      expect(response.status, JSON.stringify(body)).toBe(200)
    }
  })

  it('copies a foreign document when the body replaces every scope with an own one', async () => {
    const response = await duplicate(foreign.id, { organisation: null, team: A.id, teams: [] })
    expect(response.status).toBe(200)
    const stored = (await app.payload.findByID({ id: response.json.doc.id, collection: 'articles', depth: 0 })) as Doc
    expect([stored.team, stored.teams ?? [], stored.organisation ?? null]).toEqual([A.id, [], null])
  })
})
