import type { CollectionAfterReadHook, CollectionConfig, Field } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, graphql, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * Payload reads the user of a request, of a login and of a refreshed token with access
 * control switched off, and fills in the documents it relates to the same way. Every
 * user document that leaves Payload must hold of other documents what the user gets
 * when it reads its own document under access control at the same depth, and no more.
 *
 * The users of this app carry every kind of field that can hold another document. The
 * reader reads the posts of team A and may not read the field `internalNotes` of any
 * post. It points every such field at a post of team B, which it cannot read, and where
 * the field takes several values also at a post of team A.
 */
const HIDDEN_TITLE = 'hidden-post-title'
const HIDDEN_FIELD = 'not-for-readers'
const HIDDEN_FILE = 'hidden-file-alt'
const HIDDEN_SIBLING = 'hidden-by-its-sibling'
const HIDDEN_CARD = 'hidden-card-label'
const HIDDEN_SECRET = 'card-secret-nobody-reads'
const MARKERS = [HIDDEN_TITLE, HIDDEN_FIELD, HIDDEN_FILE, HIDDEN_SIBLING, HIDDEN_CARD, HIDDEN_SECRET]

/** The fields that can hold another document, as they are added to the users. */
const relationFields = (): Field[] => [
  { name: 'favorite', type: 'relationship', relationTo: 'posts' },
  { name: 'favorites', type: 'relationship', hasMany: true, relationTo: 'posts' },
  { name: 'pinned', type: 'relationship', relationTo: ['posts', 'media'] },
  { name: 'pins', type: 'relationship', hasMany: true, relationTo: ['posts', 'media'] },
  { name: 'translated', type: 'relationship', localized: true, relationTo: 'posts' },
  { name: 'avatar', type: 'upload', relationTo: 'media' },
  { name: 'gallery', type: 'upload', hasMany: true, relationTo: 'media' },
  {
    name: 'profile',
    type: 'group',
    fields: [
      { name: 'favorite', type: 'relationship', relationTo: 'posts' },
      { name: 'cardLabel', type: 'text', virtual: 'card.label' },
    ],
  },
  {
    type: 'tabs',
    tabs: [
      { name: 'named', fields: [{ name: 'favorite', type: 'relationship', relationTo: 'posts' }] },
      { fields: [{ name: 'inUnnamedTab', type: 'relationship', relationTo: 'posts' }], label: 'Unnamed' },
    ],
  },
  { type: 'row', fields: [{ name: 'inRow', type: 'relationship', relationTo: 'posts' }] },
  {
    name: 'shelf',
    type: 'array',
    fields: [
      { name: 'post', type: 'relationship', relationTo: 'posts' },
      { name: 'cardLabel', type: 'text', virtual: 'card.label' },
      { name: 'inner', type: 'array', fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }] },
    ],
  },
  {
    name: 'layout',
    type: 'blocks',
    blocks: [
      { slug: 'feature', fields: [{ name: 'post', type: 'relationship', relationTo: 'posts' }] },
      { slug: 'picture', fields: [{ name: 'file', type: 'upload', relationTo: 'media' }] },
    ],
  },
  { name: 'story', type: 'richText' },
  { name: 'written', type: 'join', collection: 'posts', on: 'author' },
  ...computedFields(),
]

/**
 * Fields whose value is not stored with the user. Payload computes the first ones from
 * a related document when the user is read, and a hook of the host computes the last.
 */
const computedFields = (): Field[] => [
  { name: 'card', type: 'relationship', relationTo: 'cards' },
  { name: 'cards', type: 'relationship', hasMany: true, relationTo: 'cards' },
  // A field of a card the reader cannot read, and one that nobody may read of any card.
  { name: 'cardLabel', type: 'text', virtual: 'card.label' },
  { name: 'cardSecret', type: 'text', virtual: 'card.secret' },
  { name: 'cardsLabels', type: 'text', hasMany: true, virtual: 'cards.label' },
  { name: 'cardsSecrets', type: 'text', hasMany: true, virtual: 'cards.secret' },
  // A collection the reader reads all of, with a field that is readable by its sibling.
  { name: 'pub', type: 'relationship', relationTo: 'pubs' },
  { name: 'pubSecret', type: 'text', virtual: 'pub.secret' },
  {
    name: 'cardByHook',
    type: 'text',
    hooks: {
      afterRead: [
        async ({ overrideAccess, req, siblingData }) => {
          const id = (siblingData?.card as { id?: unknown } | undefined)?.id ?? siblingData?.card
          if (id === undefined || id === null) {
            return null
          }
          const card = await req.payload.findByID({ id: id as number, collection: 'cards', depth: 0, disableErrors: true, overrideAccess, req })
          return (card as { label?: string } | null)?.label ?? null
        },
      ],
    },
    virtual: true,
  },
  // A field of the host with the name and the shape of the `hasAPIKey` that Payload adds
  // to a collection with API keys. The users here have no API keys, so it is a computed
  // field like any other. `fillKeyFlag` fills it.
  { name: 'hasAPIKey', type: 'checkbox', virtual: true },
]

/**
 * A hook of the user collection that fills `hasAPIKey` from the user's card when a read
 * has no user, which is how Payload reads the user of a request.
 */
const fillKeyFlag: CollectionAfterReadHook = async ({ doc, req }) => {
  const id = (doc?.card as { id?: unknown } | undefined)?.id ?? doc?.card
  if (id !== undefined && id !== null && !req.user) {
    const card = await req.payload.findByID({ id: id as number, collection: 'cards', depth: 0, disableErrors: true, overrideAccess: true })
    doc.hasAPIKey = (card as { label?: string } | null)?.label ?? null
  }
  return doc
}

/** The names of the computed fields at the top of a user document. */
const COMPUTED_NAMES = ['cardLabel', 'cardSecret', 'cardsLabels', 'cardsSecrets', 'pubSecret', 'cardByHook', 'hasAPIKey']

/** The names of those fields at the top of a user document. */
const RELATION_NAMES = [
  'favorite',
  'favorites',
  'pinned',
  'pins',
  'translated',
  'avatar',
  'gallery',
  'profile',
  'named',
  'inUnnamedTab',
  'inRow',
  'shelf',
  'layout',
  'story',
  'written',
  'pub',
  'card',
  'cards',
]

const only = (doc: Record<string, unknown>, names: string[]) => Object.fromEntries(names.filter((name) => name in doc).map((name) => [name, doc[name]]))

/** A document as it crosses the API: dates as text, no `undefined`. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe.each([
  ['the default depth', undefined],
  ['depth 1', 1],
  ['depth 0', 0],
])('the user document that Payload hands out, with auth.depth at %s', (_label, authDepth) => {
  let app: TestApp
  let reader: Actor, admin: Actor
  let openPost: Doc, hiddenPost: Doc, openFile: Doc, hiddenFile: Doc

  beforeAll(async () => {
    app = await startApp(`user-document-${authDepth ?? 'default'}`, {
      collections: (collections) => [
        ...collections.map((collection): CollectionConfig => {
          if (collection.slug === 'posts') {
            return {
              ...collection,
              fields: [
                ...collection.fields,
                // Never filled in with the user: a user document that is read inside a read of the same user, and that has a
                // computed field, makes Payload's refresh-token wait for itself and never answer.
                { name: 'author', type: 'relationship', maxDepth: 0, relationTo: 'users' },
                { name: 'parent', type: 'relationship', relationTo: 'posts' },
                // A join in a document that the user document relates to.
                { name: 'children', type: 'join', collection: 'posts', on: 'parent' },
                // A computed field in a document that a relationship or a join of the user holds.
                { name: 'parentNotes', type: 'text', virtual: 'parent.internalNotes' },
                { name: 'parentTitle', type: 'text', virtual: 'parent.title' },
              ],
            }
          }
          if (collection.slug === 'users') {
            return {
              ...collection,
              auth: { ...(typeof collection.auth === 'object' ? collection.auth : {}), ...(authDepth === undefined ? {} : { depth: authDepth }) },
              fields: [...collection.fields, ...relationFields()],
              hooks: { ...collection.hooks, afterRead: [...(collection.hooks?.afterRead ?? []), fillKeyFlag] },
            }
          }
          return collection
        }),
        {
          slug: 'media',
          // A file is readable where it is marked public, by a rule the host wrote.
          access: { read: ({ req }) => (req.user ? { public: { equals: true } } : false) },
          fields: [
            { name: 'alt', type: 'text' },
            { name: 'public', type: 'checkbox' },
          ],
          upload: { disableLocalStorage: true },
        },
        {
          slug: 'cards',
          access: { read: ({ req }) => (req.user ? { public: { equals: true } } : false) },
          fields: [
            { name: 'label', type: 'text' },
            { name: 'public', type: 'checkbox' },
            { name: 'secret', type: 'text', access: { read: () => false } },
          ],
        },
        {
          slug: 'pubs',
          access: { read: ({ req }) => Boolean(req.user) },
          fields: [
            { name: 'open', type: 'checkbox' },
            // Readable where the sibling field says so: the same user reads it in one document and not in another.
            { name: 'secret', type: 'text', access: { read: ({ siblingData }) => siblingData?.open === true } },
          ],
        },
      ],
      extra: {
        editor: lexicalEditor(),
        localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'nl'] },
      },
    })
    const create = (collection: string, data: object, more: object = {}) => app.payload.create({ collection, data, ...more } as never) as Promise<Doc>
    const teamA = await create('teams', { name: 'A' })
    const teamB = await create('teams', { name: 'B' })
    admin = await createActor(app, { roles: ['admin'] })
    reader = await createActor(app, { capabilities: ['teams:read'] })
    await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    hiddenPost = await create('posts', { author: reader.id, internalNotes: HIDDEN_FIELD, team: teamB.id, title: HIDDEN_TITLE })
    // The open post is below a hidden one, so its computed fields stand for fields of a post the reader cannot read.
    const hiddenParent = await create('posts', { internalNotes: HIDDEN_FIELD, team: teamB.id, title: HIDDEN_TITLE })
    openPost = await create('posts', { author: reader.id, internalNotes: HIDDEN_FIELD, parent: hiddenParent.id, team: teamA.id, title: 'open post' })
    const hiddenCard = await create('cards', { label: HIDDEN_CARD, public: false, secret: HIDDEN_SECRET })
    const openCard = await create('cards', { label: 'open card', public: true, secret: HIDDEN_SECRET })
    const closedPub = await create('pubs', { open: false, secret: HIDDEN_SIBLING })
    // Below the open post: one post the reader reads and one it does not.
    await create('posts', { internalNotes: HIDDEN_FIELD, parent: openPost.id, team: teamA.id, title: 'open child' })
    await create('posts', { internalNotes: HIDDEN_FIELD, parent: openPost.id, team: teamB.id, title: HIDDEN_TITLE })
    const file = (name: string) => ({ file: { name, data: Buffer.from('plain text'), mimetype: 'text/plain', size: 10 } })
    openFile = await create('media', { alt: 'open file', public: true }, file('open.txt'))
    hiddenFile = await create('media', { alt: HIDDEN_FILE, public: false }, file('hidden.txt'))
    const node = (relationTo: string, value: ID) => ({ type: 'relationship', format: '', relationTo, value, version: 2 })
    const data = {
      avatar: hiddenFile.id,
      favorite: hiddenPost.id,
      favorites: [hiddenPost.id, openPost.id],
      gallery: [hiddenFile.id, openFile.id],
      inRow: hiddenPost.id,
      inUnnamedTab: hiddenPost.id,
      layout: [
        { blockType: 'feature', post: hiddenPost.id },
        { blockType: 'picture', file: hiddenFile.id },
        { blockType: 'feature', post: openPost.id },
      ],
      named: { favorite: hiddenPost.id },
      pinned: { relationTo: 'media', value: hiddenFile.id },
      pub: closedPub.id,
      card: hiddenCard.id,
      cards: [hiddenCard.id, openCard.id],
      pins: [
        { relationTo: 'posts', value: hiddenPost.id },
        { relationTo: 'media', value: openFile.id },
        { relationTo: 'posts', value: openPost.id },
      ],
      profile: { favorite: hiddenPost.id },
      shelf: [{ inner: [{ post: hiddenPost.id }, { post: openPost.id }], post: hiddenPost.id }, { post: openPost.id }],
      story: {
        root: {
          type: 'root',
          children: [node('posts', hiddenPost.id), node('posts', openPost.id)],
          direction: null,
          format: '',
          indent: 0,
          version: 1,
        },
      },
      translated: hiddenPost.id,
    }
    await app.payload.update({ id: reader.id, collection: 'users', data, locale: 'en' } as never)
    await app.payload.update({ id: reader.id, collection: 'users', data: { translated: openPost.id }, locale: 'nl' } as never)
    await app.payload.update({ id: admin.id, collection: 'users', data, locale: 'en' } as never)
  }, 300_000)
  afterAll(() => app?.stop())

  /** What the user gets when it reads its own document under access control. */
  const own = async (actor: Actor, more: Record<string, unknown> = {}): Promise<Doc> =>
    plain(
      (await app.payload.findByID({
        id: actor.id,
        collection: 'users',
        depth: authDepth,
        overrideAccess: false,
        user: actor.user,
        ...more,
      } as never)) as Doc,
    )

  /** Checks one user document that Payload handed out against the user's own reading. */
  const expectOwn = (handed: any, reading: Doc, where: string) => {
    expect(handed, where).toBeTruthy()
    const text = JSON.stringify(handed)
    for (const marker of MARKERS) {
      expect(text.includes(marker), `${where} holds ${marker}: ${text.slice(Math.max(0, text.indexOf(marker) - 200), text.indexOf(marker) + 60)}`).toBe(false)
    }
    expect(only(plain(handed), RELATION_NAMES), where).toEqual(only(reading, RELATION_NAMES))
    // A computed field has the value of the user's own reading, where null and absent both mean none.
    const computed = (doc: Record<string, unknown>) => Object.fromEntries(COMPUTED_NAMES.map((name) => [name, doc[name] ?? null]))
    expect(computed(plain(handed)), where).toEqual(computed(reading))
  }

  const login = () => rest(app, 'POST', '/users/login', { body: { email: reader.user.email, password: 'test-password' } })

  it('holds the fixture that the test is about: the reader cannot read what its fields point at', async () => {
    expect((await rest(app, 'GET', `/posts/${hiddenPost.id}`, { token: reader.token })).status).toBe(404)
    expect((await rest(app, 'GET', `/media/${hiddenFile.id}`, { token: reader.token })).status).toBe(404)
    const open = (await rest(app, 'GET', `/posts/${openPost.id}`, { token: reader.token })).json
    expect(open.title).toBe('open post')
    expect('internalNotes' in open).toBe(false)
    const reading = await own(reader)
    expect(Object.keys(only(reading, RELATION_NAMES)).sort()).toEqual([...RELATION_NAMES].sort())
    // The reader gets a computed value only for the card it can read.
    expect(Object.fromEntries(COMPUTED_NAMES.map((name) => [name, reading[name] ?? null]).filter(([, value]) => value !== null && (value as unknown[]).length !== 0))).toEqual({
      cardsLabels: ['open card'],
    })
    // Ids stay where the user cannot read the document.
    expect(reading.favorite).toEqual(hiddenPost.id)
  })

  it('from payload.auth', async () => {
    const { user } = await app.payload.auth({ headers: new Headers({ Authorization: `JWT ${reader.token}` }) })
    expectOwn(user, await own(reader), 'payload.auth')
    // An access function finds the id of every relationship, readable or not.
    const handed = user as any
    const id = (value: any) => value?.id ?? value
    expect(id(handed.favorite)).toEqual(hiddenPost.id)
    expect(handed.favorites.map(id)).toEqual([hiddenPost.id, openPost.id])
    expect(id(handed.pinned.value)).toEqual(hiddenFile.id)
    expect(id(handed.profile.favorite)).toEqual(hiddenPost.id)
    expect(handed.shelf.map((row: any) => id(row.post))).toEqual([hiddenPost.id, openPost.id])
    expect(handed.layout.map((row: any) => id(row.post ?? row.file))).toEqual([hiddenPost.id, hiddenFile.id, openPost.id])
    // And the fields of the user itself that the plugin's checks go by.
    expect(handed.collection).toBe('users')
    expect(handed.email).toBe(reader.user.email)
  })

  it('from payload.auth with a locale, with every locale and with a select in the request', async () => {
    for (const query of ['locale=nl', 'locale=all', 'locale=nl&fallback-locale=none', 'depth=0', 'select[favorite]=true', 'populate[posts][title]=true']) {
      const headers = new Headers({ Authorization: `JWT ${reader.token}` })
      const request = new Request(`http://localhost:3000/api/users?${query}`, { headers })
      const { user } = await app.payload.auth({ headers, req: request as never })
      const text = JSON.stringify(user)
      for (const marker of MARKERS) {
        expect(text.includes(marker), `${query}: ${marker}`).toBe(false)
      }
    }
  })

  it('from a login', async () => {
    const answer = await login()
    expect(answer.status).toBe(200)
    expectOwn(answer.json.user, await own(reader, { depth: undefined }), 'REST login')
    const shallow = await rest(app, 'POST', '/users/login?depth=0', { body: { email: reader.user.email, password: 'test-password' } })
    expectOwn(shallow.json.user, await own(reader, { depth: 0 }), 'REST login at depth 0')
    const local = await app.payload.login({ collection: 'users', data: { email: reader.user.email, password: 'test-password' }, depth: 1 } as never)
    expectOwn(local.user, await own(reader, { depth: 1 }), 'Local API login')
    expect(local.user?.collection).toBe('users')
  })

  it('from a refreshed token', async () => {
    const { token } = (await login()).json
    const answer = await rest(app, 'POST', '/users/refresh-token', { token })
    expect(answer.status).toBe(200)
    expectOwn(answer.json.user, await own(reader), 'REST refresh')
  })

  it('from /me', async () => {
    const answer = await rest(app, 'GET', '/users/me', { token: reader.token })
    expectOwn(answer.json.user, await own(reader), '/me')
  })

  it('over GraphQL', async () => {
    const post = 'id title internalNotes children { docs { id title internalNotes } }'
    const fields = `user { favorite { ${post} } favorites { ${post} } profile { favorite { ${post} } } shelf { post { ${post} } } avatar { id alt } written { docs { ${post} } } }`
    const hiddenIn = (answer: unknown) => MARKERS.filter((marker) => JSON.stringify(answer).includes(marker))
    const loggedIn = await graphql(app, `mutation { loginUser(email: "${reader.user.email}", password: "test-password") { token ${fields} } }`)
    expect(hiddenIn(loggedIn)).toEqual([])
    expect(loggedIn.data?.loginUser?.token).toBeTruthy()
    const me = await graphql(app, `query { meUser { ${fields} } }`, reader.token)
    expect(hiddenIn(me)).toEqual([])
    expect(me.data?.meUser?.user?.favorites?.map((entry: Doc) => entry.title)).toEqual(['open post'])
    const refreshed = await graphql(app, `mutation { refreshTokenUser { user { id } } }`, loggedIn.data.loginUser.token)
    expect(hiddenIn(refreshed)).toEqual([])
  })

  it('stays whole for a user that reads everything', async () => {
    const { user } = await app.payload.auth({ headers: new Headers({ Authorization: `JWT ${admin.token}` }) })
    const reading = await own(admin)
    expect(only(plain(user as any), RELATION_NAMES)).toEqual(only(reading, RELATION_NAMES))
    if (authDepth !== 0) {
      expect((user as any).favorite.title).toBe(HIDDEN_TITLE)
      expect((user as any).favorite.internalNotes).toBe(HIDDEN_FIELD)
    }
  })

  it('leaves the request as the client sent it', async () => {
    // A request with every parameter that a read inside the strategy could overwrite.
    const answer = await rest(app, 'GET', `/users/${reader.id}?depth=0&locale=nl&fallback-locale=none&select[translated]=true&select[favorite]=true`, { token: reader.token })
    expect(answer.status).toBe(200)
    // depth: ids, not documents. select: only the chosen fields. locale: the Dutch value.
    expect(answer.json.translated).toEqual(openPost.id)
    expect(answer.json.favorite).toEqual(hiddenPost.id)
    // Auth collections answer with the name of the collection beside the selected fields.
    expect(Object.keys(answer.json).filter((key) => key !== 'collection').sort()).toEqual(['favorite', 'id', 'translated'])
    // fallback-locale: a user with a value in English only. Without a fallback there
    // is no Dutch value, and with the default fallback the English one is given.
    const other = await createActor(app, { capabilities: ['teams:read'] })
    await app.payload.update({ id: other.id, collection: 'users', data: { favorite: hiddenPost.id, translated: openPost.id }, locale: 'en' } as never)
    const bare = await rest(app, 'GET', `/users/${other.id}?depth=0&locale=nl&fallback-locale=none`, { token: other.token })
    expect(bare.status).toBe(200)
    expect(bare.json.translated ?? null).toBeNull()
    const fallen = await rest(app, 'GET', `/users/${other.id}?depth=0&locale=nl`, { token: other.token })
    expect(fallen.json.translated).toEqual(openPost.id)
    const populated = await rest(app, 'GET', `/users/${reader.id}?depth=1&locale=nl&populate[posts][title]=true&select[translated]=true`, { token: reader.token })
    expect(populated.json.translated).toEqual({ id: openPost.id, title: 'open post' })
  })

  // The last test: a new password ends the sessions that the tokens above belong to.
  it('from a password that is set again', async () => {
    const token = await app.payload.forgotPassword({ collection: 'users', data: { email: reader.user.email as string }, disableEmail: true })
    const answer = await rest(app, 'POST', '/users/reset-password', { body: { password: 'test-password', token } })
    expect(answer.status).toBe(200)
    expectOwn(answer.json.user, await own(reader, { depth: undefined }), 'REST reset-password')
  })
})
