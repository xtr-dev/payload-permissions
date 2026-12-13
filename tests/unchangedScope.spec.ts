import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

/**
 * An update whose data repeats a scope the document is already in does not move it.
 *
 * The admin panel sends the whole document on save, scope fields included, and a
 * document can be in a scope where its editor holds nothing: a post of team A that also
 * has an organisation, or a post that its creator holds through a grant on the document
 * itself. Such a save must pass, and only a scope the data adds must be one where the
 * user holds the capability.
 */
let app: TestApp
/** Holds `posts:read` and `posts:update` in team A, and nothing in any organisation. */
let inTeamA: Actor
/** Holds `posts:create` in team A. What they create they hold through `creatorCapabilities`. */
let creator: Actor
let teamA: Doc, teamB: Doc, orgO: Doc, orgP: Doc
let post: Doc, postOfB: Doc, own: Doc

const stored = (doc: Doc) => app.payload.findByID({ id: doc.id, collection: 'posts', depth: 0 }) as Promise<Doc>
const patch = (actor: Actor, doc: Doc, body: object) => rest(app, 'PATCH', `/posts/${doc.id}`, { body, token: actor.token })

beforeAll(async () => {
  app = await startApp('unchanged-scope')
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  teamA = await create('teams', { name: 'A' })
  teamB = await create('teams', { name: 'B' })
  orgO = await create('organisations', { name: 'O' })
  orgP = await create('organisations', { name: 'P' })
  post = await create('posts', { organisation: orgO.id, team: teamA.id, title: 'In A and O' })
  postOfB = await create('posts', { organisation: orgO.id, team: teamB.id, title: 'In B and O' })
  inTeamA = await createActor(app)
  creator = await createActor(app)
  await grant(app, inTeamA, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:update'] })
  await grant(app, creator, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:create'] })
  const created = await rest(app, 'POST', '/posts', { body: { team: teamA.id, title: 'Mine' }, token: creator.token })
  own = created.json.doc
})
afterAll(() => app?.stop())

describe('an update whose data names the scopes the document is already in', () => {
  it('passes for a holder in one of them', async () => {
    expect((await patch(inTeamA, post, { title: 'title only' })).status).toBe(200)
    const full = await patch(inTeamA, post, { organisation: orgO.id, team: teamA.id, title: 'whole document' })
    expect(full.status).toBe(200)
    expect((await stored(post)).title).toBe('whole document')
    // The same through the Local API, which is what a host's own code and the admin panel's server functions use.
    const local = await app.payload.update({
      id: post.id,
      collection: 'posts',
      data: { organisation: orgO.id, team: teamA.id, title: 'local' },
      overrideAccess: false,
      user: inTeamA.user,
    })
    expect(local.title).toBe('local')
  })

  it('passes for the holder of a grant on the document itself', async () => {
    expect((await patch(creator, own, { title: 'title only' })).status).toBe(200)
    const full = await patch(creator, own, { team: teamA.id, title: 'whole document' })
    expect(full.status).toBe(200)
    expect((await stored(own)).title).toBe('whole document')
  })

  it('still refuses a scope that the data adds, alone or next to the unchanged ones', async () => {
    for (const body of [
      { team: teamB.id },
      { organisation: orgP.id },
      { organisation: orgP.id, team: teamA.id, title: 'moved' },
      { organisation: orgO.id, team: teamB.id, title: 'moved' },
    ]) {
      const response = await patch(inTeamA, post, body)
      expect(response.status, JSON.stringify(body)).toBe(403)
    }
    expect((await patch(creator, own, { team: teamB.id })).status).toBe(403)
    const after = await stored(post)
    expect(String(after.team)).toBe(String(teamA.id))
    expect(String(after.organisation)).toBe(String(orgO.id))
    expect(String((await stored(own)).team)).toBe(String(teamA.id))
  })

  it('still refuses a document the user does not reach, whatever unchanged scopes the data repeats', async () => {
    const response = await patch(inTeamA, postOfB, { organisation: orgO.id, team: teamB.id, title: 'not mine' })
    expect([403, 404]).toContain(response.status)
    expect((await stored(postOfB)).title).toBe('In B and O')
  })

  it('lets a bulk update through for the documents that are already in the named scopes, and for no others', async () => {
    const second = (await app.payload.create({ collection: 'posts', data: { organisation: orgP.id, team: teamA.id, title: 'In A and P' } })) as Doc
    // Names an organisation where the user holds nothing. Only the post that is in it already may be written.
    const response = await rest(app, 'PATCH', `/posts?where[team][equals]=${teamA.id}`, {
      body: { internalNotes: 'bulk', organisation: orgO.id },
      token: inTeamA.token,
    })
    expect((await stored(post)).internalNotes).toBe('bulk')
    const untouched = await stored(second)
    expect(String(untouched.organisation)).toBe(String(orgP.id))
    expect(untouched.internalNotes ?? null).toBeNull()
    expect([200, 400]).toContain(response.status)
    // A bulk update that names a team where the user holds nothing moves nothing.
    await rest(app, 'PATCH', `/posts?where[team][equals]=${teamA.id}`, { body: { team: teamB.id }, token: inTeamA.token })
    expect(String((await stored(post)).team)).toBe(String(teamA.id))
    expect(String((await stored(second)).team)).toBe(String(teamA.id))
  })

  it('reports the document as readable and updatable to the admin panel', async () => {
    for (const [actor, doc] of [[inTeamA, post], [creator, own]] as const) {
      const access = await rest(app, 'POST', `/posts/access/${doc.id}`, { token: actor.token })
      expect(access.status).toBe(200)
      expect(access.json.update?.permission, JSON.stringify(access.json).slice(0, 200)).toBe(true)
      expect(access.json.read?.permission).toBe(true)
    }
    // A document out of reach stays so, whatever scopes it is in.
    const foreign = await rest(app, 'POST', `/posts/access/${postOfB.id}`, { token: inTeamA.token })
    expect(foreign.json.update?.permission ?? false).toBe(false)
    expect(foreign.json.read?.permission ?? false).toBe(false)
  })

  it('holds for a scope field with several values', async () => {
    const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
    const workspace = await create('workspaces', { name: 'W' })
    const above = await create('folders', { name: 'above' })
    const folder = await create('folders', { name: 'folder', parent: above.id })
    const elsewhere = await create('folders', { name: 'elsewhere' })
    // `ancestors` is a scope field with several values, filled by the collection: [above].
    const document = await create('documents', { folder: folder.id, title: 'doc', workspace: workspace.id })
    const inWorkspace = await createActor(app)
    await grant(app, inWorkspace, { id: workspace.id, collection: 'workspaces' }, { capabilities: ['documents:read', 'documents:update'] })
    const save = (body: object) => rest(app, 'PATCH', `/documents/${document.id}`, { body, token: inWorkspace.token })

    const whole = await save({ ancestors: [above.id], folder: folder.id, title: 'whole document', workspace: workspace.id })
    expect(whole.status).toBe(200)
    expect(whole.json.doc.title).toBe('whole document')
    // One value the document has and one it does not.
    expect((await save({ ancestors: [above.id, elsewhere.id], title: 'moved' })).status).toBe(403)
    expect((await save({ folder: elsewhere.id, title: 'moved' })).status).toBe(403)
    const after = (await app.payload.findByID({ id: document.id, collection: 'documents', depth: 0 })) as Doc
    expect(after.title).toBe('whole document')
    expect(String(after.folder)).toBe(String(folder.id))
  })

  it('answers the same from perms.has with the document', async () => {
    const context = { payload: app.payload, user: inTeamA.user }
    expect(await app.perms.has(context, 'posts:update', { doc: await stored(post) })).toBe(true)
    expect(await app.perms.has(context, 'posts:update', { doc: await stored(postOfB) })).toBe(false)
  })
})
