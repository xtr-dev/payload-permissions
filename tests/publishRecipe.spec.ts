import { createLocalReq, docAccessOperation } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, message, rest, startCustom } from './helpers/app.js'
import { Articles, perms } from './recipes/publish.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * The recipe of docs/recipes.md for a capability of the host's own on a collection with
 * drafts: a holder of `articles:update` without `articles:publish` saves drafts and
 * cannot change the published article by any route.
 */
const refusal = 'You can save this article as a draft. Publishing it needs articles:publish.'

let app: TestApp<typeof perms>
let writer: Actor, publisher: Actor
let team: Doc, article: Doc

const published = async (): Promise<Doc> => (await app.payload.findByID({ id: article.id, collection: 'articles', depth: 0 } as never)) as Doc

beforeAll(async () => {
  app = await startCustom('publish-recipe', perms, [
    { slug: 'users', auth: true, fields: [] },
    { slug: 'teams', fields: [{ name: 'name', type: 'text' }] },
    Articles,
  ])
  team = (await app.payload.create({ collection: 'teams', data: { name: 'Desk' } } as never)) as Doc
  article = (await app.payload.create({
    collection: 'articles',
    data: { _status: 'published', team: team.id, title: 'Published title' },
  } as never)) as Doc
  writer = await createActor(app)
  publisher = await createActor(app)
  const scope = { id: team.id, collection: 'teams' }
  await grant(app, writer, scope, { capabilities: ['articles:read', 'articles:update'] })
  await grant(app, publisher, scope, { capabilities: ['articles:read', 'articles:update', 'articles:publish'] })
})
afterAll(() => app?.stop())

describe('a holder of update without publish', () => {
  it('saves a draft, and the published article stays as it was', async () => {
    const response = await rest(app, 'PATCH', `/articles/${article.id}?draft=true`, { body: { title: 'Draft title' }, token: writer.token })
    expect(response.status).toBe(200)
    expect((await published()).title).toBe('Published title')
  })

  it('is told that it may update and may not publish, the way the admin panel asks', async () => {
    // The admin panel runs this operation for a document with the data of its form, and
    // once more with `_status: 'published'` for the Publish button. The REST endpoint
    // for it hands the body on as data only on newer Payload versions.
    const access = async (who: Actor, data: Record<string, unknown>) => {
      const req = await createLocalReq({ user: who.user as never }, app.payload)
      const result = await docAccessOperation({ id: article.id, collection: app.payload.collections.articles as never, data, req } as never)
      return (result as { update?: { permission?: boolean } }).update?.permission
    }
    expect(await access(writer, { title: 'Draft title' })).toBe(true)
    expect(await access(writer, { _status: 'published' })).not.toBe(true)
    expect(await access(publisher, { _status: 'published' })).toBe(true)
  })

  it.each([
    ['publishing', '', { _status: 'published', title: 'Mine' }],
    ['a save that is not a draft save', '', { title: 'Mine' }],
    ['unpublishing', '', { _status: 'draft' }],
    ['publishing in a draft save', '?draft=true', { _status: 'published', title: 'Mine' }],
  ])('is refused %s', async (_name, query, body) => {
    const response = await rest(app, 'PATCH', `/articles/${article.id}${query}`, { body, token: writer.token })
    expect(response.status).toBe(403)
    expect((await published()).title).toBe('Published title')
    expect((await published())._status).toBe('published')
  })

  it('is refused an update of many articles, with the reason', async () => {
    const response = await rest(app, 'PATCH', `/articles?where[id][equals]=${article.id}`, { body: { title: 'Mine' }, token: writer.token })
    expect(response.status).toBe(403)
    expect(message(response)).toBe(refusal)
    expect((await published()).title).toBe('Published title')
  })

  it('is refused the restore of a version, over REST and through the Local API', async () => {
    const { docs } = await app.payload.findVersions({ collection: 'articles', depth: 0, limit: 1, sort: '-createdAt' } as never)
    const version = docs[0] as Doc
    const response = await rest(app, 'POST', `/articles/versions/${version.id}`, { token: writer.token })
    expect(response.status).toBe(403)
    expect(message(response)).toBe(refusal)
    await expect(
      app.payload.restoreVersion({ id: version.id, collection: 'articles', overrideAccess: false, user: writer.user } as never),
    ).rejects.toThrow(refusal)
    expect((await published()).title).toBe('Published title')
  })
})

describe('everybody else', () => {
  it('a holder of publish publishes, and server code is not checked', async () => {
    const response = await rest(app, 'PATCH', `/articles/${article.id}`, { body: { _status: 'published', title: 'By the publisher' }, token: publisher.token })
    expect(response.status).toBe(200)
    expect((await published()).title).toBe('By the publisher')
    await app.payload.update({ id: article.id, collection: 'articles', data: { title: 'Published title' } } as never)
    expect((await published()).title).toBe('Published title')
  })

  it('a user who holds nothing gets the refusal of the access function', async () => {
    const outsider = await createActor(app)
    const response = await rest(app, 'PATCH', `/articles/${article.id}`, { body: { title: 'Mine' }, token: outsider.token })
    expect([403, 404]).toContain(response.status)
    expect(message(response)).not.toBe(refusal)
  })
})
