import type { CollectionConfig, Field } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, graphql, message, payloadMinor, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A query can tell its sender about documents and fields they cannot read: the order
 * of a list sorted by a field of a related document gives that field away one
 * comparison at a time, and a filter on it says which documents match.
 *
 * `comments` is readable by every logged-in user and points at a post. `digests` points
 * at several posts. `teams` has a join over its posts. The reader reads posts in team A
 * only, and every team.
 */
let app: TestApp
/**
 * Payload runs the hooks of a collection for a query on its versions from 3.67 on.
 * Before that the plugin does not see such a query.
 */
const versionQueriesSeen = payloadMinor >= 67
let teamA: Doc, teamB: Doc
let reader: Actor, low: Actor, admin: Actor

const texts = (response: { json: any }) => ((response.json?.docs ?? []) as Doc[]).map((doc) => doc.text ?? doc.name ?? doc.key)
const get = (path: string, actor: Actor) => rest(app, 'GET', path, { token: actor.token })
const unqueryable = (response: { json: any; status: number }, label: string) => {
  expect(response.status, label).toBe(400)
  expect(message(response), label).toMatch(/cannot be queried/)
}

beforeAll(async () => {
  app = await startApp('queries', {
    collections: (collections) => [
      ...collections.map((collection): CollectionConfig => {
        if (collection.slug === 'teams') {
          const join: Field = { name: 'posts', type: 'join', collection: 'posts', on: 'team' }
          return { ...collection, fields: [...collection.fields, join] }
        }
        if (collection.slug === 'users') {
          return { ...collection, access: { read: () => true } }
        }
        if (collection.slug === 'comments') {
          return { ...collection, versions: true }
        }
        return collection
      }),
      {
        slug: 'digests',
        access: { read: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'text', type: 'text' },
          { name: 'posts', type: 'relationship', hasMany: true, relationTo: 'posts' },
        ],
      },
    ],
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
  teamA = await create('teams', { name: 'A', budget: 100 })
  teamB = await create('teams', { name: 'B', budget: 900 })
  const alpha = await create('posts', { internalNotes: 'alpha-notes', team: teamA.id, title: 'alpha visible' })
  const zebra = await create('posts', { internalNotes: 'zebra-notes', team: teamB.id, title: 'zebra secret' })
  const mango = await create('posts', { team: teamB.id, title: 'mango secret' })
  await create('comments', { post: alpha.id, text: 'on-alpha' })
  await create('comments', { post: zebra.id, text: 'on-zebra' })
  await create('comments', { post: mango.id, text: 'on-mango' })
  await create('digests', { posts: [alpha.id, zebra.id], text: 'alpha-and-zebra' })
  await create('digests', { posts: [mango.id], text: 'mango-only' })
  admin = await createActor(app, { roles: ['admin'] })
  low = await createActor(app)
  reader = await createActor(app, { capabilities: ['teams:read'] })
  await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
})
afterAll(() => app?.stop())

describe('sorting by a field of a related document', () => {
  it('is refused when the user does not read all of the related collection', async () => {
    for (const actor of [reader, low]) {
      for (const sort of ['post.title', '-post.title', 'text,post.title', 'post.team.name']) {
        unqueryable(await get(`/comments?sort=${sort}`, actor), sort)
      }
    }
    unqueryable(await get('/digests?sort=posts.title', reader), 'a field with several values')
    unqueryable(await get('/teams?sort=posts.title', reader), 'a join')
    if (versionQueriesSeen) {
      unqueryable(await get('/comments/versions?sort=version.post.title', reader), 'versions')
    }
    const gql = await graphql(app, '{ Comments(sort: "post.title") { docs { text } } }', reader.token)
    expect(gql.errors?.[0]?.message).toMatch(/cannot be queried/)
    await expect(
      app.payload.find({ collection: 'comments', overrideAccess: false, sort: 'post.title', user: reader.user }),
    ).rejects.toThrow(/cannot be queried/)
    const bulk = await rest(app, 'PATCH', '/comments?sort=post.title&limit=1&where[text][like]=on-', {
      body: { text: 'changed' },
      token: reader.token,
    })
    expect(bulk.json?.docs ?? []).toHaveLength(0)
    expect((await app.payload.count({ collection: 'comments', where: { text: { equals: 'changed' } } })).totalDocs).toBe(0)
  })

  it('works for a user who reads all of it, for server code, and by the relationship itself', async () => {
    const sorted = await get('/comments?sort=post.title', admin)
    expect(sorted.status).toBe(200)
    expect(texts(sorted)).toEqual(['on-alpha', 'on-mango', 'on-zebra'])
    const local = await app.payload.find({ collection: 'comments', sort: '-post.title' })
    expect((local.docs as unknown as Doc[]).map((doc) => doc.text)).toEqual(['on-zebra', 'on-mango', 'on-alpha'])
    expect((await get('/comments?sort=post', reader)).status).toBe(200)
    expect((await get('/comments?sort=-text', reader)).status).toBe(200)
  })
})

describe('sorting by a field the user may not read', () => {
  it('is refused on roles, users and a field behind perms.canField', async () => {
    for (const sort of ['capabilities', '-capabilities']) {
      unqueryable(await get(`/roles?sort=${sort}`, low), `roles ${sort}`)
    }
    for (const sort of ['roles', '-roles', 'capabilities', 'roles.key', '-roles.capabilities']) {
      unqueryable(await get(`/users?sort=${sort}`, low), `users ${sort}`)
      unqueryable(await rest(app, 'GET', `/users?sort=${sort}`), `users ${sort}, visitor`)
    }
    unqueryable(await get('/teams?sort=-budget', reader), 'teams budget')
    unqueryable(await get('/comments?sort=post.internalNotes', reader), 'a hidden field of a related document')
    const gql = await graphql(app, '{ Roles(sort: "-capabilities") { docs { key } } }', low.token)
    expect(gql.errors?.[0]?.message).toMatch(/cannot be queried/)
    expect((await get('/roles?sort=key', low)).status).toBe(200)
    expect((await get('/roles?sort=-capabilities', admin)).status).toBe(200)
    expect((await get('/users?sort=roles', admin)).status).toBe(200)
  })
})

describe('filtering by a field of a related document', () => {
  it('matches only through related documents the user reads', async () => {
    const cases: Array<[string, string[]]> = [
      ['where[post.title][like]=zebra', []],
      ['where[post.title][like]=secret', []],
      ['where[post.title][like]=alpha', ['on-alpha']],
      ['where[post.title][like]=nothing-like-this', []],
      [`where[post.team][equals]=${teamB.id}`, []],
      ['where[or][0][post.title][like]=zebra&where[or][1][post.title][like]=mango', []],
      ['where[and][0][post.title][like]=secret&where[and][1][text][like]=on-', []],
    ]
    for (const [query, expected] of cases) {
      const list = await get(`/comments?${query}`, reader)
      expect(list.status, query).toBe(200)
      expect(texts(list), query).toEqual(expected)
      const count = await get(`/comments/count?${query}`, reader)
      expect(count.json.totalDocs, query).toBe(expected.length)
    }
    const gql = await graphql(app, '{ Comments(where: { post__title: { like: "zebra" } }) { docs { text } } }', reader.token)
    expect(gql.data?.Comments?.docs ?? []).toEqual([])
    const local = await app.payload.find({
      collection: 'comments',
      overrideAccess: false,
      user: reader.user,
      where: { 'post.title': { like: 'zebra' } },
    })
    expect(local.docs).toEqual([])
    if (versionQueriesSeen) {
      const versions = await get('/comments/versions?where[version.post.title][like]=zebra', reader)
      expect(versions.json?.docs ?? []).toEqual([])
    }
  })

  it('does not reach other documents through a bulk update or a bulk delete', async () => {
    const before = (await app.payload.count({ collection: 'comments' })).totalDocs
    await rest(app, 'PATCH', '/comments?where[post.title][like]=zebra', { body: { text: 'changed' }, token: reader.token })
    await rest(app, 'DELETE', '/comments?where[post.title][like]=zebra', { token: reader.token })
    expect((await app.payload.count({ collection: 'comments' })).totalDocs).toBe(before)
    expect((await app.payload.count({ collection: 'comments', where: { text: { equals: 'on-zebra' } } })).totalDocs).toBe(1)
  })

  it('is refused through a field with several values and through a join', async () => {
    unqueryable(await get('/digests?where[posts.title][like]=zebra', reader), 'several values')
    unqueryable(await get('/teams?where[posts.title][like]=zebra', reader), 'join')
    unqueryable(await get('/comments?where[post.title][like]=zebra', low), 'a user who reads none of the related collection')
    unqueryable(await get('/comments?where[post.internalNotes][like]=zebra', reader), 'a hidden field')
  })

  it('works for a user who reads all of the related collection, and for server code', async () => {
    expect(texts(await get('/comments?where[post.title][like]=zebra', admin))).toEqual(['on-zebra'])
    expect(texts(await get('/digests?where[posts.title][like]=mango', admin))).toEqual(['mango-only'])
    expect(texts(await get('/teams?where[posts.title][like]=zebra', admin))).toEqual(['B'])
    const local = await app.payload.find({ collection: 'comments', where: { 'post.title': { like: 'zebra' } } })
    expect(local.docs).toHaveLength(1)
  })
})

describe('the query of a join', () => {
  it('shows only the joined documents the user reads, whatever it sorts or filters by', async () => {
    for (const query of ['', '&joins[posts][sort]=title', '&joins[posts][where][title][like]=zebra', '&joins[posts][count]=true']) {
      const team = await get(`/teams/${teamB.id}?depth=1${query}`, reader)
      expect(team.status, query).toBe(200)
      expect(team.json.posts?.docs ?? [], query).toEqual([])
      expect(team.json.posts?.totalDocs ?? 0, query).toBe(0)
    }
    unqueryable(await get(`/teams/${teamB.id}?joins[posts][sort]=internalNotes`, reader), 'a hidden field of the joined collection')
  })
})

describe('locking a document for editing', () => {
  const lock = (actor: Actor, relationTo: string, value: ID) =>
    rest(app, 'POST', '/payload-locked-documents', {
      body: { document: { relationTo, value }, user: { relationTo: 'users', value: actor.id } },
      token: actor.token,
    })
  const refusal = 'You can only lock a document that you are allowed to update.'

  it('is refused for a user who may not update the document', async () => {
    const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: 'editor' } } })
    const role = docs[0] as Doc
    const post = (await app.payload.create({ collection: 'posts', data: { team: teamB.id, title: 'theirs' } } as never)) as Doc
    const held = (await grant(app, admin, { id: teamB.id, collection: 'teams' }, { capabilities: ['posts:read'] })) as Doc
    for (const [relationTo, value] of [['roles', role.id], ['posts', post.id], ['permission-grants', held.id]] as const) {
      const response = await lock(low, relationTo, value)
      expect(response.status, relationTo).toBe(403)
      expect(message(response), relationTo).toBe(refusal)
    }
    expect((await lock(reader, 'posts', post.id)).status).toBe(403)
    expect((await app.payload.count({ collection: 'payload-locked-documents' })).totalDocs).toBe(0)
    const gql = await graphql(
      app,
      `mutation { createPayloadLockedDocument(data: { document: { relationTo: roles, value: ${JSON.stringify(role.id)} }, user: { relationTo: users, value: ${JSON.stringify(low.id)} } }) { id } }`,
      low.token,
    )
    expect(gql.errors?.length).toBeGreaterThan(0)
    expect((await app.payload.count({ collection: 'payload-locked-documents' })).totalDocs).toBe(0)
    // The administrator is not kept out.
    expect((await rest(app, 'PATCH', `/roles/${role.id}`, { body: { description: 'edited' }, token: admin.token })).status).toBe(200)
    expect((await rest(app, 'PATCH', `/posts/${post.id}`, { body: { title: 'edited' }, token: admin.token })).status).toBe(200)
  })

  it('works for a user who may update it, and a lock cannot be moved to another document', async () => {
    const editor = await createActor(app)
    await grant(app, editor, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:update'] })
    const own = (await app.payload.create({ collection: 'posts', data: { team: teamA.id, title: 'ours' } } as never)) as Doc
    const foreign = (await app.payload.create({ collection: 'posts', data: { team: teamB.id, title: 'not ours' } } as never)) as Doc
    const made = await lock(editor, 'posts', own.id)
    expect(made.status).toBe(201)
    const moved = await rest(app, 'PATCH', `/payload-locked-documents/${made.json.doc.id}`, {
      body: { document: { relationTo: 'posts', value: foreign.id } },
      token: editor.token,
    })
    expect(moved.status).toBe(403)
    expect((await lock(admin, 'posts', foreign.id)).status).toBe(201)
    // Server code, which is how the admin panel takes its locks.
    await app.payload.create({
      collection: 'payload-locked-documents',
      data: { document: { relationTo: 'roles', value: (await app.payload.find({ collection: 'roles', limit: 1 })).docs[0].id }, user: { relationTo: 'users', value: low.id } },
    } as never)
  })
})
