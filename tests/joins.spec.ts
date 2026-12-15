import type { CollectionConfig } from 'payload'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, graphql, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A join field lists the documents of another collection that point at a document.
 * The list must hold only documents its reader can read, and its page, its count and
 * its "there is more" must not say anything about the others.
 *
 * `posts` keeps drafts, and a read with `draft=true` takes the documents from their
 * versions. The SQL adapters then read the joins without the query Payload prepared
 * for them, so without the plugin's check such a list holds every joined document.
 *
 * The post "top" has five posts below it: three in team A, which the reader reads, and
 * two in team B. They are created in turns, so that the hidden ones would take places
 * on a page of the list. `notes` is readable where `public` is set, by a rule the host
 * wrote. A topic has `mentions`, a join over two collections: remarks, which every
 * logged-in user reads, and notes.
 */
let app: TestApp
let reader: Actor, admin: Actor
let top: Doc, lonely: Doc
const open: Record<string, ID> = {}
const hidden: Record<string, ID> = {}
const notes: Record<string, ID> = {}
let topic: Doc, remark: Doc
/** Queries rewritten by the hook of a plugin that is listed after the permissions plugin. */
const REWRITE = 'rewrite-me'

beforeAll(async () => {
  app = await startApp('joins', {
    collections: (collections) => [
      ...collections.map((collection): CollectionConfig => {
        if (collection.slug === 'posts') {
          return {
            ...collection,
            fields: [
              ...collection.fields,
              { name: 'parent', type: 'relationship', relationTo: 'posts' },
              { name: 'children', type: 'join', collection: 'posts', on: 'parent' },
              { name: 'notes', type: 'join', collection: 'notes', on: 'post' },
              { name: 'stickers', type: 'join', collection: 'stickers', on: 'post' },
              { name: 'author', type: 'relationship', relationTo: 'users' },
            ],
            versions: { drafts: true },
          }
        }
        if (collection.slug === 'users') {
          // "My posts": a join on the collection of users, and a user that Payload
          // reads with the documents of its lists in it.
          return {
            ...collection,
            // API keys are on because Payload then adds a computed field of its own to
            // the users, which must not make the plugin read every user a second time.
            auth: { ...(typeof collection.auth === 'object' ? collection.auth : {}), depth: 1, useAPIKey: true },
            fields: [...collection.fields, { name: 'written', type: 'join', collection: 'posts', on: 'author' }],
          }
        }
        return collection
      }),
      {
        slug: 'notes',
        access: { read: ({ req }) => (req.user ? { public: { equals: true } } : false) },
        fields: [
          { name: 'text', type: 'text' },
          { name: 'public', type: 'checkbox' },
          { name: 'post', type: 'relationship', relationTo: 'posts' },
          { name: 'topic', type: 'relationship', relationTo: 'topics' },
        ],
        // Payload 3.67.0 fails on a draft read with a join into a collection that
        // keeps no versions, on the SQL adapters.
        versions: { maxPerDoc: 2 },
      },
      // Ids of another type than those of posts, in a collection every user reads.
      {
        slug: 'stickers',
        access: { read: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'id', type: 'text' },
          { name: 'post', type: 'relationship', relationTo: 'posts' },
          { name: 'rows', type: 'array', fields: [{ name: 'word', type: 'text' }] },
        ],
        versions: { maxPerDoc: 2 },
      },
      // A join over two collections: `remarks` is readable by everybody who is logged in.
      {
        slug: 'remarks',
        access: { read: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'text', type: 'text' },
          { name: 'topic', type: 'relationship', relationTo: 'topics' },
        ],
        versions: { maxPerDoc: 2 },
      },
      {
        slug: 'topics',
        access: { read: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'name', type: 'text' },
          { name: 'mentions', type: 'join', collection: ['remarks', 'notes'], on: 'topic' },
        ],
        versions: { drafts: true },
      },
    ],
    plugins: [
      (config) => ({
        ...config,
        collections: (config.collections ?? []).map((collection) => ({
          ...collection,
          hooks: {
            ...collection.hooks,
            beforeOperation: [
              ...(collection.hooks?.beforeOperation ?? []),
              // Stands for the hook of another plugin that writes a query of its own.
              ({ args }) =>
                (args as { where?: { text?: { equals?: unknown } } })?.where?.text?.equals === REWRITE ? { ...args, sort: 'post.title' } : args,
            ],
          },
        })),
      }),
    ],
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
  const teamA = await create('teams', { name: 'A' })
  const teamB = await create('teams', { name: 'B' })
  top = await create('posts', { _status: 'published', team: teamA.id, title: 'top' })
  lonely = await create('posts', { _status: 'published', team: teamA.id, title: 'lonely' })
  const below = (title: string, team: Doc, parent: Doc = top) => create('posts', { _status: 'published', parent: parent.id, team: team.id, title })
  hidden.x = (await below('hidden x', teamB)).id
  open.a = (await below('open a', teamA)).id
  hidden.y = (await below('hidden y', teamB)).id
  open.b = (await below('open b', teamA)).id
  open.c = (await below('open c', teamA)).id
  await below('hidden z', teamB, lonely)
  for (const [index, post] of [hidden.x, open.a, hidden.y, open.b, open.c].entries()) {
    await create('stickers', { id: `sticker-${index}`, post, rows: [{ word: 'one' }, { word: 'two' }] })
  }
  notes.h1 = (await create('notes', { post: top.id, public: false, text: 'hidden one' })).id
  notes.p1 = (await create('notes', { post: top.id, public: true, text: 'public one' })).id
  notes.h2 = (await create('notes', { post: top.id, public: false, text: 'hidden two' })).id
  notes.p2 = (await create('notes', { post: top.id, public: true, text: 'public two' })).id
  topic = await create('topics', { _status: 'published', name: 'topic' })
  remark = await create('remarks', { text: 'remark', topic: topic.id })
  for (const name of ['h1', 'p1', 'h2', 'p2']) {
    await app.payload.update({ id: notes[name], collection: 'notes', data: { topic: topic.id } } as never)
  }
  admin = await createActor(app, { roles: ['admin'] })
  reader = await createActor(app, { capabilities: ['teams:read'] })
  await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
  for (const id of [hidden.x, open.a, hidden.y, open.b]) {
    await app.payload.update({ id, collection: 'posts', data: { author: reader.id, internalNotes: 'not for readers' } } as never)
  }
}, 300_000)
afterAll(() => app?.stop())

const strings = (list: unknown[]) => list.map(String).sort()
const idsIn = (join: { docs?: unknown[] } | undefined) =>
  (join?.docs ?? []).map((entry: any) => String(entry?.value?.id ?? entry?.value ?? entry?.id ?? entry))

/**
 * A post as each way of reading one document gives it. Older Payload versions give a
 * read by id with `draft=true` no lists of joins at all, and such an answer is left out.
 */
const reads = async (draft: boolean, query: string, actor: Actor, id: ID = top.id, depth = 0): Promise<Array<[string, Doc]>> => {
  const drafts = draft ? '&draft=true' : ''
  const one = (await rest(app, 'GET', `/posts/${id}?depth=${depth}${drafts}${query}`, { token: actor.token })).json as Doc
  const list = (await rest(app, 'GET', `/posts?depth=${depth}&limit=50${drafts}${query}`, { token: actor.token })).json.docs as Doc[]
  const listed = list.find((doc) => doc.id === id) as Doc
  expect(listed.children).toBeDefined()
  return [['in a list', listed], ...(one.children === undefined && draft ? [] : [['by id', one] as [string, Doc]])]
}

describe.each([false, true])('the list of a join field, read with draft=%s', (draft) => {
  it('holds the joined documents the reader reads and no others', async () => {
    for (const [label, post] of await reads(draft, '', reader)) {
      expect(strings(idsIn(post.children)), label).toEqual(strings(Object.values(open)))
      expect(post.children.hasNextPage, label).toBe(false)
      expect(strings(idsIn(post.notes)), label).toEqual(strings([notes.p1, notes.p2]))
    }
    const local = await app.payload.find({ collection: 'posts', depth: 0, draft, overrideAccess: false, user: reader.user, where: { id: { equals: top.id } } } as never)
    expect(strings(idsIn((local.docs[0] as Doc).children))).toEqual(strings(Object.values(open)))
    const one = (await app.payload.findByID({ id: top.id, collection: 'posts', depth: 0, draft, overrideAccess: false, user: reader.user } as never)) as Doc
    if (one.children !== undefined || !draft) {
      expect(strings(idsIn(one.children))).toEqual(strings(Object.values(open)))
      expect(strings(idsIn(one.notes))).toEqual(strings([notes.p1, notes.p2]))
    }
  })

  it('holds no hidden document of a join over several collections', async ({ skip }) => {
    const read = (query: string) => rest(app, 'GET', `/topics/${topic.id}?depth=0&draft=${draft}${query}`, { token: reader.token })
    const answer = await read('')
    // Payload 3.67.0 fails on a draft read of such a join on the SQL adapters, and
    // MongoDB gives a draft no such list.
    if (draft && (answer.status !== 200 || answer.json.mentions === undefined)) {
      skip()
      return
    }
    const listed = (join: { docs: Doc[] }, slug: string) => strings(join.docs.filter((entry) => entry.relationTo === slug).map((entry) => entry.value))
    expect(listed(answer.json.mentions, 'notes')).toEqual(strings([notes.p1, notes.p2]))
    // Payload asks the rule of `notes` of the remarks as well, which no remark
    // meets. Where the plugin reads the list, each collection has its own rule.
    expect(listed(answer.json.mentions, 'remarks')).toEqual(draft ? [String(remark.id)] : [])
    if (draft) {
      const paged = (await read('&joins[mentions][limit]=2&joins[mentions][count]=true&joins[mentions][sort]=text')).json.mentions
      expect(paged.totalDocs).toBe(3)
      expect(paged.hasNextPage).toBe(true)
      expect(paged.docs).toEqual([
        { relationTo: 'notes', value: notes.p1 },
        { relationTo: 'notes', value: notes.p2 },
      ])
    }
  })

  it('counts and pages over those documents only', async () => {
    for (const [label, post] of await reads(draft, '&joins[children][count]=true&joins[children][limit]=3&joins[notes][count]=true&joins[notes][limit]=1', reader)) {
      expect(post.children.totalDocs, label).toBe(3)
      expect(idsIn(post.children), label).toHaveLength(3)
      // Two hidden posts are below "top" as well, and they do not make a next page.
      expect(post.children.hasNextPage, label).toBe(false)
      expect(post.notes.totalDocs, label).toBe(2)
      expect(idsIn(post.notes), label).toHaveLength(1)
      expect(post.notes.hasNextPage, label).toBe(true)
    }
    for (const [label, post] of await reads(draft, '&joins[children][limit]=2&joins[children][sort]=title', reader)) {
      expect(idsIn(post.children), label).toEqual([String(open.a), String(open.b)])
      expect(post.children.hasNextPage, label).toBe(true)
    }
    for (const [label, post] of await reads(draft, '&joins[children][where][title][like]=hidden', reader)) {
      expect(idsIn(post.children), label).toEqual([])
    }
    for (const [label, post] of await reads(draft, '&joins[children][where][title][equals]=open b', reader)) {
      expect(idsIn(post.children), label).toEqual([String(open.b)])
    }
  })

  it('is empty for a document whose joined documents are all hidden', async () => {
    for (const [label, post] of await reads(draft, '&joins[children][count]=true', reader, lonely.id)) {
      expect(post.children.docs, label).toEqual([])
      expect(post.children.hasNextPage, label).toBe(false)
      expect(post.children.totalDocs, label).toBe(0)
    }
  })

  it('shows documents in place of ids where the depth asks for them, and only readable ones', async () => {
    for (const [label, post] of await reads(draft, '&joins[children][sort]=title', reader, top.id, 1)) {
      expect((post.children.docs as Doc[]).map((doc) => doc.title), label).toEqual(['open a', 'open b', 'open c'])
      expect(strings((post.notes.docs as Doc[]).map((doc) => doc.text)), label).toEqual(['public one', 'public two'])
    }
  })

  it('holds every joined document for a user who reads all of the collection', async () => {
    for (const [label, post] of await reads(draft, '', admin)) {
      expect(strings(idsIn(post.children)), label).toEqual(strings([...Object.values(open), hidden.x, hidden.y]))
      // The rule of `notes` is the host's, and it holds for an administrator too.
      expect(strings(idsIn(post.notes)), label).toEqual(strings([notes.p1, notes.p2]))
    }
  })

  it('is read by a query of its own over GraphQL, under the same access', async () => {
    const answer = await graphql(app, `{ Post(id: ${JSON.stringify(top.id)}, draft: ${draft}) { children { docs { id title } } } }`, reader.token)
    expect(strings((answer.data?.Post?.children?.docs ?? []).map((doc: Doc) => doc.title))).toEqual(['open a', 'open b', 'open c'])
  })
})

describe('the hook of a plugin that is listed after the permissions plugin', () => {
  it('runs before the check on queries, so the query it writes is judged', async () => {
    const rewritten = await rest(app, 'GET', `/comments?where[text][equals]=${REWRITE}`, { token: reader.token })
    expect(rewritten.status).toBe(400)
    expect(JSON.stringify(rewritten.json)).toMatch(/cannot be queried/)
    expect((await rest(app, 'GET', '/comments?where[text][equals]=other', { token: reader.token })).status).toBe(200)
  })

  it('is reported once when it is added after Payload has started', async () => {
    const hooks = app.payload.collections.comments.config.hooks.beforeOperation
    const warn = vi.spyOn(app.payload.logger, 'warn').mockImplementation(() => undefined as never)
    const late = ({ args }: { args: unknown }) => args
    hooks.push(late as never)
    try {
      await rest(app, 'GET', '/comments?limit=1', { token: reader.token })
      await rest(app, 'GET', '/comments?limit=1', { token: reader.token })
      const reports = warn.mock.calls.filter((call) => /runs after the plugin's check on queries/.test(String(call[0])))
      expect(reports).toHaveLength(1)
      expect(String(reports[0][0])).toContain('"comments"')
    } finally {
      hooks.splice(hooks.indexOf(late as never), 1)
      warn.mockRestore()
    }
  })
})

describe('the join lists of the user of a request', () => {
  // Payload reads the user of a login, of a refreshed token and of a request from the
  // database with access control switched off, and the lists of its join fields with
  // it. The reader wrote two posts of team A and two of team B, which it cannot read.
  const mine = () => strings([open.a, open.b])
  /** The ids in the list, after a check that no entry carries a field the reader may not read. */
  const written = (user: any): string[] => {
    expect(user?.written?.docs, JSON.stringify(user).slice(0, 300)).toBeDefined()
    for (const entry of user.written.docs) {
      expect(entry === null || typeof entry !== 'object' || !('internalNotes' in entry), JSON.stringify(entry)).toBe(true)
    }
    return strings(idsIn(user.written))
  }
  const login = () => rest(app, 'POST', '/users/login', { body: { email: reader.user.email, password: 'test-password' } })

  it('are checked in the answer of a login', async () => {
    const answer = await login()
    expect(answer.status).toBe(200)
    expect(written(answer.json.user)).toEqual(mine())
    const local = await app.payload.login({ collection: 'users', data: { email: reader.user.email, password: 'test-password' } } as never)
    expect(written(local.user)).toEqual(mine())
  })

  it('are checked in the answer of a refreshed token', async () => {
    const { token } = (await login()).json
    const answer = await rest(app, 'POST', '/users/refresh-token', { token })
    expect(answer.status).toBe(200)
    expect(written(answer.json.user)).toEqual(mine())
  })

  it('are checked in the answer of /me', async () => {
    const answer = await rest(app, 'GET', '/users/me', { token: reader.token })
    expect(written(answer.json.user)).toEqual(mine())
  })

  it('are checked in the user that payload.auth returns', async () => {
    const { user } = await app.payload.auth({ headers: new Headers({ Authorization: `JWT ${reader.token}` }) })
    expect(written(user)).toEqual(mine())
  })

  it('are checked over GraphQL', async () => {
    const fields = 'user { written { docs { id } } }'
    const loggedIn = await graphql(app, `mutation { loginUser(email: "${reader.user.email}", password: "test-password") { token ${fields} } }`)
    expect(loggedIn.errors).toBeUndefined()
    expect(written(loggedIn.data.loginUser.user)).toEqual(mine())
    // The user of a refreshed token has no join fields in the GraphQL schema.
    const refreshed = await graphql(app, `mutation { refreshTokenUser { ${fields} } }`, loggedIn.data.loginUser.token)
    expect(refreshed.errors?.[0]?.message).toMatch(/Cannot query field "written"/)
    const me = await graphql(app, `query { meUser { ${fields} } }`, reader.token)
    expect(me.errors).toBeUndefined()
    expect(written(me.data.meUser.user)).toEqual(mine())
  })

  it('cost an administrator no second read of the user', async () => {
    // Everything in the administrator's user document is what the administrator reads
    // whole, so the plugin has no reason to read the document again.
    const findOne = vi.spyOn(app.payload.db, 'findOne')
    try {
      await app.payload.auth({ headers: new Headers({ Authorization: `JWT ${admin.token}` }) })
      expect(findOne.mock.calls.filter(([args]) => args.collection === 'users')).toHaveLength(1)
    } finally {
      findOne.mockRestore()
    }
  })

  it('stay whole for an administrator', async () => {
    await app.payload.update({ id: hidden.x, collection: 'posts', data: { author: admin.id } } as never)
    const { user } = await app.payload.auth({ headers: new Headers({ Authorization: `JWT ${admin.token}` }) })
    expect(strings(idsIn((user as any).written))).toEqual(strings([hidden.x]))
    await app.payload.update({ id: hidden.x, collection: 'posts', data: { author: reader.id } } as never)
  })
})

describe('a join sorted by a field behind another join', () => {
  // Payload's SQL adapters cannot sort by a field behind a join field. A join asked in
  // such an order lists values that are no ids of the joined collection (here the text
  // ids of stickers among the ids of posts), and a list of documents asked in it fails
  // or is empty. The check of the list must not ask the database for posts by those
  // values, and the plugin's own read of a list of drafts must not ask in that order.
  it.each(['stickers.id', '-stickers.id', 'stickers.rows.word'])('gives the reader what it gives an administrator, without the hidden posts: %s', async (sort) => {
    for (const draft of ['', '&draft=true']) {
      const ask = (actor: Actor) => rest(app, 'GET', `/posts?depth=0&where[id][equals]=${top.id}&joins[children][sort]=${sort}${draft}`, { token: actor.token })
      const [mine, whole] = [await ask(reader), await ask(admin)]
      expect(mine.status, `${sort}${draft}: ${JSON.stringify(mine.json).slice(0, 300)}`).toBe(200)
      const readable = Object.values(open).map(String)
      const [got, wanted] = [idsIn(mine.json.docs[0].children), idsIn(whole.json.docs[0].children).filter((id) => readable.includes(id))]
      // MongoDB answers such a sort, in an order that differs between a join and a list.
      expect(app.payload.db.name === 'mongoose' ? strings(got) : got, `${sort}${draft}`).toEqual(app.payload.db.name === 'mongoose' ? strings(wanted) : wanted)
    }
  })
})

describe('the order of a list that the admin panel keeps as a preference', () => {
  const preference = (actor: Actor, sort: string) =>
    app.payload.create({
      collection: 'payload-preferences',
      data: { key: 'collection-teams', user: { relationTo: 'users', value: actor.user.id }, value: { limit: 25, sort } },
      depth: 0,
      user: actor.user,
    } as never) as unknown as Promise<Doc>
  const stored = async (actor: Actor) =>
    (
      (await app.payload.find({
        collection: 'payload-preferences',
        depth: 0,
        where: { and: [{ key: { equals: 'collection-teams' } }, { 'user.value': { equals: actor.user.id } }] },
      })).docs[0] as Doc
    ).value
  /** The read of the list view: the Local API, as the user, in the stored order. */
  const list = (actor: Actor, sort: string) =>
    app.payload.find({ collection: 'teams', depth: 0, overrideAccess: false, sort, user: actor.user } as never)

  it('is dropped when it is an order the user may not ask for, so the list does not stay empty', async () => {
    // `budget` is a field of teams that the reader may not read.
    await expect(list(reader, 'budget')).rejects.toThrow(/cannot be queried/)
    await preference(reader, 'budget')
    expect((await list(reader, 'budget')).docs.length).toBeGreaterThan(0)
    expect(await stored(reader)).toEqual({ limit: 25 })
    // Without the preference the same query is refused as before.
    await expect(list(reader, 'budget')).rejects.toThrow(/cannot be queried/)
    expect((await rest(app, 'GET', '/teams?sort=budget', { token: reader.token })).status).toBe(400)
  })

  it('is dropped for a list read over REST too, which hands the order over as a list', async () => {
    await app.payload.delete({ collection: 'payload-preferences', where: { key: { equals: 'collection-teams' } } } as never)
    await preference(reader, '-budget')
    const answer = await rest(app, 'GET', '/teams?sort=-budget', { token: reader.token })
    expect(answer.status).toBe(200)
    expect(answer.json.docs.length).toBeGreaterThan(0)
    expect(await stored(reader)).toEqual({ limit: 25 })
    expect((await rest(app, 'GET', '/teams?sort=-budget', { token: reader.token })).status).toBe(400)
  })

  it('is kept when it is an order the user may ask for', async () => {
    await preference(admin, 'budget')
    expect((await list(admin, 'budget')).docs.length).toBeGreaterThan(0)
    expect(await stored(admin)).toEqual({ limit: 25, sort: 'budget' })
    // Another refused order than the stored one is refused.
    await app.payload.delete({ collection: 'payload-preferences', where: { key: { equals: 'collection-teams' } } } as never)
    await preference(reader, '-name')
    await expect(list(reader, 'budget')).rejects.toThrow(/cannot be queried/)
    expect(await stored(reader)).toEqual({ limit: 25, sort: '-name' })
  })
})
