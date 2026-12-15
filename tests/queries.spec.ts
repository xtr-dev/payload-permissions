import type { CollectionConfig, Field } from 'payload'

import { handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, graphql, message, rest, routeRequestsTo, startApp } from './helpers/app.js'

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
        if (collection.slug === 'posts') {
          // A join over two collections: what refers to a post.
          const mentions: Field = { name: 'mentions', type: 'join', collection: ['comments', 'digests'], on: 'post' }
          // A relationship to the collection itself, and a field whose values the SQL
          // adapters keep in a table of their own.
          const parent: Field = { name: 'parent', type: 'relationship', relationTo: 'posts' }
          const labels: Field = { name: 'labels', type: 'text', hasMany: true }
          return { ...collection, fields: [...collection.fields, mentions, parent, labels] }
        }
        if (collection.slug === 'comments') {
          return {
            ...collection,
            fields: [
              ...collection.fields,
              { name: 'refs', type: 'array', fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }] },
              {
                name: 'layout',
                type: 'blocks',
                blocks: [{ slug: 'ref', fields: [{ name: 'bpost', type: 'relationship', relationTo: 'posts' }] }],
              },
            ],
            versions: true,
          }
        }
        return collection
      }),
      {
        slug: 'digests',
        access: { read: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'text', type: 'text' },
          { name: 'posts', type: 'relationship', hasMany: true, relationTo: 'posts' },
          { name: 'post', type: 'relationship', relationTo: 'posts' },
        ],
      },
    ],
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
  teamA = await create('teams', { name: 'A', budget: 100 })
  teamB = await create('teams', { name: 'B', budget: 900 })
  const zebra = await create('posts', { internalNotes: 'zebra-notes', labels: ['kiwi'], team: teamB.id, title: 'zebra secret' })
  const alpha = await create('posts', { internalNotes: 'alpha-notes', parent: zebra.id, team: teamA.id, title: 'alpha visible' })
  const mango = await create('posts', { team: teamB.id, title: 'mango secret' })
  await create('comments', { post: alpha.id, text: 'on-alpha' })
  await create('comments', { post: zebra.id, text: 'on-zebra' })
  await create('comments', { post: mango.id, text: 'on-mango' })
  await create('digests', { post: alpha.id, posts: [alpha.id, zebra.id], text: 'alpha-and-zebra' })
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
    unqueryable(await get('/comments/versions?sort=version.post.title', reader), 'versions')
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
  it('is refused for a user who does not read all of the related collection', async () => {
    const queries = [
      'where[post.title][like]=zebra',
      'where[post.title][like]=alpha',
      'where[post.title][like]=nothing-like-this',
      `where[post.team][equals]=${teamB.id}`,
      'where[or][0][post.title][like]=zebra&where[or][1][post.title][like]=mango',
      'where[and][0][post.title][like]=secret&where[and][1][text][like]=on-',
    ]
    for (const query of queries) {
      unqueryable(await get(`/comments?${query}`, reader), query)
      unqueryable(await get(`/comments/count?${query}`, reader), `count ${query}`)
    }
    const gql = await graphql(app, '{ Comments(where: { post__title: { like: "zebra" } }) { docs { text } } }', reader.token)
    // The GraphQL schema has no filter through a relationship to offer.
    expect(gql.errors).toBeDefined()
    expect(gql.data?.Comments?.docs ?? []).toEqual([])
    await expect(
      app.payload.find({ collection: 'comments', overrideAccess: false, user: reader.user, where: { 'post.title': { like: 'zebra' } } }),
    ).rejects.toThrow(/cannot be queried/)
    unqueryable(await get('/comments/versions?where[version.post.title][like]=zebra', reader), 'versions')
  })

  it('can be asked in two reads: the related documents first, then by their ids', async () => {
    const posts = await get('/posts?depth=0&where[title][like]=visible', reader)
    const found = (posts.json.docs as Doc[]).map((post) => post.id)
    expect(found).toHaveLength(1)
    expect(texts(await get(`/comments?where[post][in]=${found.join(',')}`, reader))).toEqual(['on-alpha'])
    expect(texts(await get(`/comments?where[post][equals]=${found[0]}`, reader))).toEqual(['on-alpha'])
    // A post the reader cannot read is not found by the first read.
    expect((await get('/posts?depth=0&where[title][like]=zebra', reader)).json.docs).toEqual([])
  })

  it('is refused through a relationship of a collection to itself, next to a condition on the same field', async () => {
    // "alpha visible" is the reader's, and its parent "zebra secret" has the label
    // "kiwi". The SQL adapters answer both conditions from one join of the table
    // of labels, so the second one would be asked of the parent.
    for (const query of [
      'where[or][0][parent.labels][equals]=zzzz&where[or][1][labels][equals]=kiwi',
      'where[or][0][parent.labels][like]=zzzz&where[or][1][labels][like]=k',
      'where[or][0][labels][equals]=kiwi&where[or][1][parent__labels][equals]=zzzz',
      'where[parent.labels][equals]=kiwi',
      'where[parent.parent.labels][equals]=kiwi',
    ]) {
      unqueryable(await get(`/posts?depth=0&${query}`, reader), query)
    }
    const own = await get('/posts?depth=0&where[labels][equals]=kiwi', reader)
    expect(own.status).toBe(200)
    expect(own.json.docs).toEqual([])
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

  it('is judged in every collection of a join over several, and cannot go through a relationship there', async () => {
    const alpha = (await app.payload.find({ collection: 'posts', where: { title: { equals: 'alpha visible' } } })).docs[0] as Doc
    // `exists`, because older SQLite adapters write a `like` in such a join in a way SQLite cannot read.
    const own = await get(`/posts/${alpha.id}?depth=0&joins[mentions][where][text][exists]=true`, reader)
    expect(own.status).toBe(200)
    expect((own.json.mentions.docs as Doc[]).map((row) => row.relationTo).sort()).toEqual(['comments', 'digests'])
    // One query serves all collections of such a join, so the read constraint of the
    // collection behind a relationship has no place to go.
    for (const query of ['joins[mentions][where][post.title][like]=alpha', 'joins[mentions][where][post__title][like]=alpha', 'joins[mentions][sort]=post.title']) {
      unqueryable(await get(`/posts/${alpha.id}?depth=0&${query}`, reader), query)
    }
    // A field that only one of the collections has is not a field of the join.
    unqueryable(await get(`/posts/${alpha.id}?depth=0&joins[mentions][where][posts][exists]=true`, reader), 'a field of one collection')
    // Older Payload versions follow a relationship in the query of such a join, and
    // newer ones refuse it for everybody. A sort on a field of the joined documents is
    // answered on all of them.
    const sorted = await get(`/posts/${alpha.id}?depth=0&joins[mentions][sort]=-text&joins[mentions][where][text][exists]=true`, admin)
    expect(sorted.status).toBe(200)
    expect(sorted.json.mentions.docs).toHaveLength(2)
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
    // Only one shape of a lock's document is understood. A list of one, which the
    // database stores as the plain object, an object with more in it and a bare id
    // are refused whatever they point at.
    const shapes: unknown[] = [
      [{ relationTo: 'roles', value: role.id }],
      [{ relationTo: 'organisations', value: 1 }],
      { relationTo: 'roles', value: { id: role.id } },
      { relationTo: 'roles', value: [role.id] },
      { relationTo: 'roles', value: role.id, extra: true },
      { relationTo: ['roles'], value: role.id },
      { value: role.id },
      String(role.id),
    ]
    for (const document of shapes) {
      const response = await rest(app, 'POST', '/payload-locked-documents', {
        body: { document, user: { relationTo: 'users', value: low.id } },
        token: low.token,
      })
      expect(response.status, JSON.stringify(document)).toBeGreaterThanOrEqual(400)
    }
    expect((await app.payload.count({ collection: 'payload-locked-documents' })).totalDocs).toBe(0)
    // A form with the data in `_payload`, which is how the admin panel sends a write.
    const byForm = async (document: unknown) => {
      const form = new FormData()
      form.set('_payload', JSON.stringify({ document, user: { relationTo: 'users', value: low.id } }))
      routeRequestsTo(app.payload)
      const response = await handleEndpoints({
        config: app.config,
        request: new Request('http://localhost:3000/api/payload-locked-documents', { body: form, headers: { Authorization: `JWT ${low.token}` }, method: 'POST' }),
      })
      return response.status
    }
    const listByForm = await byForm([{ relationTo: 'roles', value: role.id }])
    // Payload 3.67.0 does not read such a form for a collection without uploads: the
    // create has no data and fails in Payload before any field hook, whatever the
    // form holds.
    if (listByForm === 500) {
      expect(await byForm({ relationTo: 'posts', value: post.id })).toBe(500)
    } else {
      expect(listByForm).toBe(403)
    }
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

/**
 * Payload reads more than one spelling of a query: `__` for a dot in a path, and `AND`
 * or `Or` for `and` and `or`, which is also what GraphQL sends. The guard judges the
 * query in one plain form and hands that form on, so no spelling gets past it.
 */
describe('another spelling of the same query', () => {
  it('is refused for a sort through a relationship or on a field the user may not read', async () => {
    for (const sort of ['post__title', '-post__title', 'text,post__title', 'post__team__name', 'post__internalNotes']) {
      unqueryable(await get(`/comments?sort=${sort}`, reader), sort)
    }
    unqueryable(await get('/users?sort=roles__key', low), 'users by the key of their roles')
    unqueryable(await get('/teams?sort=posts__title', reader), 'a join')
    const gql = await graphql(app, '{ Comments(sort: "post__title") { docs { text } } }', reader.token)
    expect(gql.errors?.[0]?.message).toMatch(/cannot be queried/)
    for (const sort of ['post__title', ['-createdAt', 'post__title']]) {
      await expect(
        app.payload.find({ collection: 'comments', overrideAccess: false, sort, user: reader.user }),
        JSON.stringify(sort),
      ).rejects.toThrow(/cannot be queried/)
    }
    for (const sort of ['version__post__title', 'parent.post.title', 'parent__post__title']) {
      unqueryable(await get(`/comments/versions?sort=${sort}`, reader), `versions ${sort}`)
    }
    expect(texts(await get('/comments?sort=post__title', admin))).toEqual(['on-alpha', 'on-mango', 'on-zebra'])
  })

  it('is refused for a filter through a relationship in every spelling', async () => {
    const spellings = [
      'where[post__title][like]=zebra',
      'where[OR][0][post.title][like]=zebra',
      'where[AND][0][post.title][like]=zebra',
      'where[Or][0][post.title][like]=zebra',
      'where[And][0][post__title][like]=zebra',
      'where[and][0][OR][0][post.title][like]=zebra',
    ]
    for (const query of spellings) {
      unqueryable(await get(`/comments?${query}`, reader), query)
      unqueryable(await get(`/comments/count?${query}`, reader), `count ${query}`)
      expect(texts(await get(`/comments?${query}`, admin)), query).toEqual(['on-zebra'])
      await rest(app, 'PATCH', `/comments?${query}`, { body: { text: 'changed' }, token: reader.token })
      await rest(app, 'DELETE', `/comments?${query}`, { token: reader.token })
      expect((await app.payload.count({ collection: 'comments', where: { text: { equals: 'on-zebra' } } })).totalDocs, query).toBe(1)
    }
    const gql = await graphql(app, '{ Comments(where: { OR: [{ post__title: { like: "zebra" } }] }) { docs { text } } }', reader.token)
    // The GraphQL schema has no filter through a relationship to offer.
    expect(gql.errors).toBeDefined()
    expect(gql.data?.Comments?.docs ?? []).toEqual([])
    await expect(
      app.payload.find({
        collection: 'comments',
        overrideAccess: false,
        user: reader.user,
        where: { OR: [{ post__title: { like: 'zebra' } }] } as never,
      }),
    ).rejects.toThrow(/cannot be queried/)
  })

  it('is refused on a field the user may not read', async () => {
    unqueryable(await get('/users?where[OR][0][roles.key][equals]=admin', low), 'users by the key of their roles')
    unqueryable(await get('/users?where[roles__key][equals]=admin', low), 'the same with underscores')
    unqueryable(await get('/teams?where[OR][0][budget][greater_than]=500', reader), 'teams by their budget')
    unqueryable(await get('/comments?where[And][0][post__internalNotes][like]=zebra', reader), 'the notes of a post')
    const gql = await graphql(app, '{ Roles(where: { AND: [{ capabilities: { in: ["*"] } }] }) { docs { key } } }', low.token)
    expect(gql.errors?.[0]?.message).toMatch(/cannot be queried/)
  })
})

describe('a relationship in the rows of an array or of blocks', () => {
  it('is several values: a filter through it is refused for a user who reads part of the related collection', async () => {
    const posts = (await app.payload.find({ collection: 'posts', sort: 'title' })).docs as Doc[]
    const alpha = posts.find((post) => post.title === 'alpha visible') as Doc
    const zebra = posts.find((post) => post.title === 'zebra secret') as Doc
    await app.payload.create({
      collection: 'comments',
      data: { layout: [{ blockType: 'ref', bpost: alpha.id }, { blockType: 'ref', bpost: zebra.id }], refs: [{ post: alpha.id }, { post: zebra.id }], text: 'rows' },
    } as never)
    for (const query of ['where[refs.post.title][like]=zebra', 'where[layout.bpost.title][like]=zebra', 'where[refs__post__title][like]=zebra', 'sort=refs.post.title', 'sort=layout__bpost__title']) {
      unqueryable(await get(`/comments?${query}`, reader), query)
    }
    expect(texts(await get('/comments?where[refs.post.title][like]=zebra', admin))).toEqual(['rows'])
    expect(texts(await get('/comments?where[layout.bpost.title][like]=zebra', admin))).toEqual(['rows'])
    // The id of the related post is in the comment itself.
    expect(texts(await get(`/comments?where[refs.post][equals]=${zebra.id}`, reader))).toEqual(['rows'])
  })
})

describe('a query the guard does not know how to read', () => {
  it('is refused, whoever sends it under access control', async () => {
    const refused = [
      'where[nothing][equals]=1',
      'where[post.nothing][equals]=1',
      'where[text.more][equals]=1',
      'where[post..title][like]=a',
      'where[Text][like]=a',
      'where[text][matches]=a',
      'where[text][like][title][like]=a',
      'where[text]=a',
      'where[and][text][like]=a',
      'where[and][0][text][like]=a&where[AND][0][text][like]=b',
      'sort=nothing',
      'sort=text.more',
      'sort=refs',
      'sort=hash',
    ]
    for (const query of refused) {
      unqueryable(await get(`/comments?${query}`, admin), query)
    }
    unqueryable(await get('/users?sort=hash', admin), 'the password hash')
    unqueryable(await get('/users?where[salt][like]=a', admin), 'the salt')
    // Server code that overrides access is not judged.
    await app.payload.find({ collection: 'comments', where: { text: { like: 'a' } }, sort: 'text' })
  })

  it('is answered for the shapes a client sends', async () => {
    const answered = [
      'where[text][like]=on-',
      'where[text][in]=on-alpha,on-zebra',
      'where[text][in][0]=on-alpha',
      'where[id][exists]=true',
      'where[createdAt][greater_than]=2020-01-01T00:00:00.000Z',
      'where[or][0][and][0][text][like]=on-',
      'where[post][exists]=true',
      'where[post.id][exists]=true',
      'where[refs.id][exists]=false',
      'where[layout.blockType][equals]=ref',
      'sort=-createdAt',
      'sort=text,-id',
      'sort[0]=text&sort[1]=-id',
      'sort=post',
      'sort=refs.post',
      'sort=',
    ]
    for (const query of answered) {
      expect((await get(`/comments?${query}`, reader)).status, query).toBe(200)
    }
  })
})

describe('a filter with many conditions through a relationship', () => {
  const or = (length: number, path = 'post.title') =>
    Array.from({ length }, (_, index) => `where[or][${index}][${path}][like]=${index === 0 ? 'alpha' : `none${index}`}`).join('&')

  it('is answered up to 20 steps into related collections, and refused beyond', async () => {
    // Every step is a join for the SQL adapters, and SQLite fails beyond 64 tables.
    const most = await get(`/comments?${or(20)}`, admin)
    expect(most.status).toBe(200)
    expect(texts(most)).toEqual(['on-alpha'])
    unqueryable(await get(`/comments?${or(21)}`, admin), '21 conditions through one relationship')
    unqueryable(await get(`/comments?${or(200)}`, admin), '200 conditions')
    expect((await get(`/comments?${or(10, 'post.team.name')}`, admin)).status).toBe(200)
    unqueryable(await get(`/comments?${or(11, 'post.team.name')}`, admin), '11 conditions through two relationships')
    // Conditions on the comments themselves take no step.
    expect((await get(`/comments?${or(60, 'text')}`, admin)).status).toBe(200)
  })

  it('is refused at the first condition for a user who reads part of the related collection', async () => {
    unqueryable(await get(`/comments?${or(1)}`, reader), 'one condition')
    unqueryable(await get(`/comments?${or(20)}`, reader), '20 conditions')
  })
})

describe('the values of one field, read with findDistinct', () => {
  type Distinct = (args: object) => Promise<{ values: unknown[] }>

  it('are refused for a relationship field of a related document', async ({ skip }) => {
    const findDistinct = (app.payload as unknown as { findDistinct?: Distinct }).findDistinct?.bind(app.payload)
    if (!findDistinct) {
      skip()
      return
    }
    // The MongoDB adapter answers such a path with the stored related documents.
    for (const field of ['post.team', 'post__team', 'post.parent', 'post.team.id']) {
      await expect(findDistinct({ collection: 'comments', field, overrideAccess: false, user: admin.user }), field).rejects.toThrow(/cannot be queried/)
    }
    const direct = await findDistinct({ collection: 'comments', field: 'post', overrideAccess: false, user: admin.user })
    expect(direct.values.length).toBeGreaterThan(0)
    const title = await findDistinct({ collection: 'comments', field: 'post.title', overrideAccess: false, user: admin.user })
    expect(title.values.length).toBeGreaterThan(0)
    await expect(findDistinct({ collection: 'comments', field: 'post.title', overrideAccess: false, user: reader.user })).rejects.toThrow(/cannot be queried/)
  })
})

describe('the joins parameter of a request', () => {
  it('is read as Payload reads it when it asks nothing, and refused for a join that does not exist', async () => {
    // `?joins=false` reaches the operation as five empty queries named "0" to "4".
    for (const actor of [admin, reader]) {
      const list = await get('/teams?depth=0&joins=false', actor)
      expect(list.status).toBe(200)
      expect(list.json.docs.length).toBeGreaterThan(0)
    }
    expect((await get('/teams?depth=0&joins[nothing]=false', reader)).status).toBe(200)
    expect((await get('/teams?depth=0&joins[posts]=false', reader)).json.docs[0].posts).toBeUndefined()
    unqueryable(await get('/teams?depth=0&joins[nothing][limit]=1', reader), 'a limit for a join that does not exist')
    unqueryable(await get('/teams?depth=0&joins[nothing][where][title][like]=a', admin), 'a filter for a join that does not exist')
  })
})
