import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, ids, rest, severalInstances, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

let app: TestApp
let admin: Actor
/** Holds the editor role in team A. */
let scopedEditor: Actor
/** Holds `posts:read` in organisation O2. */
let orgReader: Actor
/** Holds `posts:read` and `posts:update` on the single post pB. */
let collaborator: Actor
/** Holds `permissions:manage-grants`, `posts:read` and `teams:read` in team A. */
let teamManager: Actor
/** Holds the wildcard in team A. */
let teamOwner: Actor
let outsider: Actor
let teamA: Doc, teamB: Doc, orgO1: Doc, orgO2: Doc
let pA: Doc, pB: Doc, pNone: Doc
const roleID: Record<string, number | string> = {}

const refused = [403, 404]
const asUser = (actor: Actor) => ({ overrideAccess: false, user: actor.user }) as const
const context = (actor: Actor) => ({ payload: app.payload, user: actor.user })
const stored = (collection: string, doc: Doc) => app.payload.findByID({ id: doc.id, collection, depth: 0 })
const exists = async (collection: string, doc: Doc) =>
  (await app.payload.count({ collection, where: { id: { equals: doc.id } } })).totalDocs === 1

beforeAll(async () => {
  app = await startApp('scopes')
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  ;[teamA, teamB] = await Promise.all([create('teams', { budget: 100, name: 'A' }), create('teams', { budget: 200, name: 'B' })])
  ;[orgO1, orgO2] = await Promise.all([create('organisations', { name: 'O1' }), create('organisations', { name: 'O2' })])
  pA = await create('posts', { internalNotes: 'notes A', organisation: orgO1.id, team: teamA.id, title: 'A' })
  pB = await create('posts', { internalNotes: 'notes B', organisation: orgO2.id, team: teamB.id, title: 'B' })
  pNone = await create('posts', { internalNotes: 'notes none', title: 'None' })
  admin = await createActor(app, { roles: ['admin'] })
  scopedEditor = await createActor(app)
  orgReader = await createActor(app)
  collaborator = await createActor(app)
  teamManager = await createActor(app)
  teamOwner = await createActor(app)
  outsider = await createActor(app)
  await grant(app, scopedEditor, { id: teamA.id, collection: 'teams' }, { roles: ['editor'] })
  await grant(app, orgReader, { id: orgO2.id, collection: 'organisations' }, { capabilities: ['posts:read'] })
  await grant(app, collaborator, { id: pB.id, collection: 'posts' }, { capabilities: ['posts:read', 'posts:update'] })
  await grant(app, teamManager, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants', 'posts:read', 'teams:read'] })
  await grant(app, teamOwner, { id: teamA.id, collection: 'teams' }, { capabilities: ['*'] })
  const { docs } = await app.payload.find({ collection: 'roles' })
  for (const role of docs) {
    roleID[role.key as string] = role.id
  }
})
afterAll(() => app?.stop())

describe('reading within a scope', () => {
  it('lists only the documents of the scopes where the capability is held', async () => {
    const list = async (actor: Actor) => ids((await rest(app, 'GET', '/posts?limit=100', { token: actor.token })).json.docs)
    expect(await list(scopedEditor)).toEqual(ids([pA]))
    expect(await list(orgReader)).toEqual(ids([pB]))
    expect(await list(collaborator)).toEqual(ids([pB]))
    expect(await list(teamOwner)).toEqual(ids([pA]))
    expect(await list(admin)).toEqual(ids([pA, pB, pNone]))
    expect((await rest(app, 'GET', '/posts', { token: outsider.token })).status).toBe(403)
  })

  it('refuses a document outside the scope by id, also through the local API', async () => {
    expect(refused).toContain((await rest(app, 'GET', `/posts/${pB.id}`, { token: scopedEditor.token })).status)
    expect(refused).toContain((await rest(app, 'GET', `/posts/${pNone.id}`, { token: scopedEditor.token })).status)
    expect(refused).toContain((await rest(app, 'GET', `/posts/${pA.id}`, { token: orgReader.token })).status)
    await expect(app.payload.findByID({ id: pB.id, collection: 'posts', ...asUser(scopedEditor) })).rejects.toThrow()
    const local = await app.payload.find({ collection: 'posts', ...asUser(scopedEditor) })
    expect(ids(local.docs)).toEqual(ids([pA]))
  })

  it('cannot be widened by a query', async () => {
    const response = await rest(app, 'GET', `/posts?where[or][0][id][equals]=${pB.id}&where[or][1][title][exists]=true`, { token: scopedEditor.token })
    expect(ids(response.json.docs)).toEqual(ids([pA]))
  })
})

describe('writing within a scope', () => {
  it('updates inside and refuses outside', async () => {
    expect((await rest(app, 'PATCH', `/posts/${pA.id}`, { body: { title: 'A2' }, token: scopedEditor.token })).status).toBe(200)
    expect(refused).toContain((await rest(app, 'PATCH', `/posts/${pB.id}`, { body: { title: 'hacked' }, token: scopedEditor.token })).status)
    await app.payload.update({ collection: 'posts', data: { title: 'hacked' }, where: { id: { exists: true } }, ...asUser(scopedEditor) })
    await rest(app, 'PATCH', '/posts?where[title][exists]=true', { body: { title: 'hacked again' }, token: orgReader.token })
    expect((await stored('posts', pB)).title).toBe('B')
    expect((await stored('posts', pNone)).title).toBe('None')
    await app.payload.update({ id: pA.id, collection: 'posts', data: { title: 'A' } })
  })

  it('refuses to move a document into a scope where the capability is not held', async () => {
    for (const body of [{ team: teamB.id }, { organisation: orgO2.id }, { team: teamB.id, title: 'moved' }]) {
      expect(refused).toContain((await rest(app, 'PATCH', `/posts/${pA.id}`, { body, token: scopedEditor.token })).status)
    }
    await rest(app, 'PATCH', '/posts?where[title][exists]=true', { body: { team: teamB.id }, token: scopedEditor.token })
    await expect(app.payload.update({ id: pA.id, collection: 'posts', data: { team: teamB.id }, ...asUser(scopedEditor) })).rejects.toThrow()
    const after = await stored('posts', pA)
    expect(after.team).toEqual(teamA.id)
    expect(after.organisation).toEqual(orgO1.id)
  })

  it('deletes inside and refuses outside', async () => {
    const mine = (await app.payload.create({ collection: 'posts', data: { team: teamA.id, title: 'Disposable' } })) as Doc
    expect((await rest(app, 'DELETE', `/posts/${mine.id}`, { token: scopedEditor.token })).status).toBe(200)
    expect(refused).toContain((await rest(app, 'DELETE', `/posts/${pB.id}`, { token: scopedEditor.token })).status)
    await rest(app, 'DELETE', '/posts?where[title][exists]=true', { token: orgReader.token })
    await rest(app, 'DELETE', `/posts?where[id][equals]=${pB.id}`, { token: scopedEditor.token })
    // A collaborator on pB may read and update it, and holds no delete.
    expect(refused).toContain((await rest(app, 'DELETE', `/posts/${pB.id}`, { token: collaborator.token })).status)
    expect(await exists('posts', pB)).toBe(true)
    // A refused delete must not cost the collaborator their grant on the document.
    expect((await app.payload.count({ collection: 'permission-grants', where: { and: [{ 'scope.relationTo': { equals: 'posts' } }, { 'scope.value': { equals: pB.id } }] } })).totalDocs).toBe(1)
    expect(await exists('posts', pNone)).toBe(true)
    expect(await exists('posts', pA)).toBe(true)
  })

  it('creates in a held scope and refuses a forged, a missing and a mixed scope', async () => {
    const created = await rest(app, 'POST', '/posts', { body: { team: teamA.id, title: 'New in A' }, token: scopedEditor.token })
    expect(created.status).toBe(201)
    const attempts = [
      { team: teamB.id, title: 'forged' },
      { title: 'no scope' },
      { team: null, title: 'null scope' },
      { organisation: orgO2.id, team: teamA.id, title: 'mixed' },
      { organisation: orgO2.id, title: 'other type' },
    ]
    for (const body of attempts) {
      expect((await rest(app, 'POST', '/posts', { body, token: scopedEditor.token })).status).toBe(403)
      await expect(app.payload.create({ collection: 'posts', data: body, ...asUser(scopedEditor) })).rejects.toThrow()
    }
    // A reader in a scope holds no create there.
    expect((await rest(app, 'POST', '/posts', { body: { organisation: orgO2.id, title: 'reader' }, token: orgReader.token })).status).toBe(403)
    const { totalDocs } = await app.payload.count({ collection: 'posts', where: { title: { in: [...attempts.map((body) => body.title), 'reader'] } } })
    expect(totalDocs).toBe(0)
    await app.payload.delete({ id: created.json.doc.id, collection: 'posts' })
  })
})

describe('the hooks on the scope fields', () => {
  it.skipIf(!severalInstances)('refuse a create and a move outside the scope when the collection\'s own access lets them through', async () => {
    const lax = await startApp('scopes-lax', {
      // A mistake a host can make: update access on the create operation. Payload reads
      // the `Where` that a scoped holder gets from it as consent.
      collections: (collections) =>
        collections.map((collection) =>
          collection.slug === 'posts'
            ? {
                ...collection,
                access: {
                  ...collection.access,
                  create: collection.access?.update,
                  // And a hand-written rule that knows nothing of scopes.
                  update: ({ req }) => Boolean(req.user),
                },
              }
            : collection,
        ),
    })
    try {
      const [a, b] = await Promise.all(['A', 'B'].map((name) => lax.payload.create({ collection: 'teams', data: { name } })))
      const user = await createActor(lax)
      await grant(lax, user, { id: a.id, collection: 'teams' }, { roles: ['editor'] })
      expect((await rest(lax, 'POST', '/posts', { body: { team: a.id, title: 'ok' }, token: user.token })).status).toBe(201)
      for (const body of [{ team: b.id, title: 'x' }, { title: 'x' }]) {
        expect((await rest(lax, 'POST', '/posts', { body, token: user.token })).status).toBe(403)
      }
      // Without a scope in the data, the misplaced update access has nothing to object
      // to; the refusal comes from the hook.
      const fromHook = await rest(lax, 'POST', '/posts', { body: { title: 'x' }, token: user.token })
      expect(fromHook.json.errors[0].message).toMatch(/posts:create/)
      expect((await lax.payload.count({ collection: 'posts' })).totalDocs).toBe(1)
      const { docs } = await lax.payload.find({ collection: 'posts' })
      for (const path of [`/posts/${docs[0].id}`, `/posts?where[id][in]=${docs[0].id}`]) {
        const moved = await rest(lax, 'PATCH', path, { body: { team: b.id }, token: user.token })
        expect(JSON.stringify(moved.json)).toMatch(/posts:update/)
      }
      expect((await lax.payload.findByID({ id: docs[0].id, collection: 'posts', depth: 0 })).team).toEqual(a.id)
      // Keeping the scope, or naming the one it already has, is not a move.
      expect((await rest(lax, 'PATCH', `/posts/${docs[0].id}`, { body: { team: a.id, title: 'renamed' }, token: user.token })).status).toBe(200)
      // Server code that overrides access is not held to a scope.
      await lax.payload.update({ id: docs[0].id, collection: 'posts', data: { team: b.id } })
      await lax.payload.create({ collection: 'posts', data: { team: b.id, title: 'system' } })
    } finally {
      await lax.stop()
    }
  })
})

describe('fields within a scope', () => {
  it('shows a gated field only on documents where the capability is held', async () => {
    const read = async (actor: Actor, doc: Doc) => (await rest(app, 'GET', `/posts/${doc.id}`, { token: actor.token })).json
    expect((await read(scopedEditor, pA)).internalNotes).toBe('notes A')
    expect((await read(collaborator, pB)).internalNotes).toBe('notes B')
    // A reader holds `posts:read` there, and the field asks for `posts:update`.
    const forReader = await read(orgReader, pB)
    expect(forReader.title).toBe('B')
    expect(forReader).not.toHaveProperty('internalNotes')
  })

  it('writes a gated field only where the capability is held', async () => {
    // The editor role in team A includes `posts:publish`; the collaborator on pB has no publish.
    await rest(app, 'PATCH', `/posts/${pA.id}`, { body: { published: true }, token: scopedEditor.token })
    await rest(app, 'PATCH', `/posts/${pB.id}`, { body: { published: true, title: 'B' }, token: collaborator.token })
    expect((await stored('posts', pA)).published).toBe(true)
    expect((await stored('posts', pB)).published ?? false).toBe(false)
    const created = await rest(app, 'POST', '/posts', { body: { internalNotes: 'mine', team: teamA.id, title: 'With notes' }, token: scopedEditor.token })
    expect((await stored('posts', created.json.doc)).internalNotes).toBe('mine')
    await app.payload.delete({ id: created.json.doc.id, collection: 'posts' })
  })
})

describe('grants on a single document', () => {
  it('cover that document and no other', async () => {
    expect((await rest(app, 'PATCH', `/posts/${pB.id}`, { body: { title: 'B' }, token: collaborator.token })).status).toBe(200)
    expect(refused).toContain((await rest(app, 'GET', `/posts/${pA.id}`, { token: collaborator.token })).status)
    expect(refused).toContain((await rest(app, 'PATCH', `/posts/${pA.id}`, { body: { title: 'x' }, token: collaborator.token })).status)
    expect((await rest(app, 'POST', '/posts', { body: { title: 'x' }, token: collaborator.token })).status).toBe(403)
  })

  it('are given to the creator when the collection says so', async () => {
    const author = await createActor(app, { capabilities: ['posts:create'] })
    const created = await rest(app, 'POST', '/posts', { body: { internalNotes: 'too early', title: 'Own' }, token: author.token })
    expect(created.status).toBe(201)
    const own = created.json.doc as Doc
    // While creating, the author holds `posts:create` only, so the gated field is dropped.
    expect((await stored('posts', own)).internalNotes ?? null).toBeNull()
    await rest(app, 'PATCH', `/posts/${own.id}`, { body: { internalNotes: 'draft' }, token: author.token })
    expect(ids((await rest(app, 'GET', '/posts', { token: author.token })).json.docs)).toEqual(ids([own]))
    expect((await rest(app, 'PATCH', `/posts/${own.id}`, { body: { title: 'Own 2' }, token: author.token })).status).toBe(200)
    expect((await rest(app, 'GET', `/posts/${own.id}`, { token: author.token })).json.internalNotes).toBe('draft')
    expect(refused).toContain((await rest(app, 'DELETE', `/posts/${own.id}`, { token: author.token })).status)
    // Deleting the document removes the grants on it.
    await app.payload.delete({ id: own.id, collection: 'posts' })
    const left = await app.payload.count({ collection: 'permission-grants', where: { 'holder.value': { equals: author.id } } })
    expect(left.totalDocs).toBe(0)
  })
})

describe('a collection that is a scope type', () => {
  it('is covered by a grant in its own documents', async () => {
    const list = await rest(app, 'GET', '/teams', { token: teamManager.token })
    expect(ids(list.json.docs)).toEqual(ids([teamA]))
    // `budget` asks for `teams:update`, which the manager does not hold and the owner does.
    expect(list.json.docs[0]).not.toHaveProperty('budget')
    expect((await rest(app, 'GET', `/teams/${teamA.id}`, { token: teamOwner.token })).json.budget).toBe(100)
    expect(refused).toContain((await rest(app, 'GET', `/teams/${teamB.id}`, { token: teamOwner.token })).status)
    expect(refused).toContain((await rest(app, 'PATCH', `/teams/${teamA.id}`, { body: { name: 'x' }, token: teamManager.token })).status)
    expect((await rest(app, 'PATCH', `/teams/${teamA.id}`, { body: { name: 'A' }, token: teamOwner.token })).status).toBe(200)
  })
})

describe('perms.has with a scope', () => {
  it('passes in the scope and fails outside it', async () => {
    const { perms } = app
    expect(await perms.has(context(scopedEditor), 'posts:update')).toBe(false)
    expect(await perms.has(context(scopedEditor), 'posts:update', { scope: { team: teamA.id } })).toBe(true)
    expect(await perms.has(context(scopedEditor), 'posts:update', { scope: { team: teamB.id } })).toBe(false)
    expect(await perms.has(context(scopedEditor), 'posts:update', { scope: { organisation: teamA.id } })).toBe(false)
    expect(await perms.has(context(scopedEditor), 'posts:update', { anyScope: true })).toBe(true)
    expect(await perms.has(context(scopedEditor), 'reports:export', { anyScope: true })).toBe(false)
    expect(await perms.has(context(outsider), 'posts:update', { anyScope: true })).toBe(false)
    // A custom capability within a scope: the wildcard in team A covers it there only.
    expect(await perms.has(context(teamOwner), 'reports:export', { scope: { team: teamA.id } })).toBe(true)
    expect(await perms.has(context(teamOwner), 'reports:export', { scope: { team: teamB.id } })).toBe(false)
    expect(await perms.has(context(teamOwner), 'reports:export')).toBe(false)
    expect(await perms.isSuperUser(context(teamOwner))).toBe(false)
  })

  it('judges a document by the scopes it is in', async () => {
    const { perms } = app
    expect(await perms.has(context(scopedEditor), 'posts:update', { doc: pA })).toBe(true)
    expect(await perms.has(context(scopedEditor), 'posts:update', { doc: pB })).toBe(false)
    expect(await perms.has(context(scopedEditor), 'posts:update', { doc: pNone })).toBe(false)
    expect(await perms.has(context(collaborator), 'posts:update', { doc: pB })).toBe(true)
    expect(await perms.has(context(collaborator), 'posts:delete', { doc: pB })).toBe(false)
    // The same id in another collection is another document.
    expect(await perms.has(context(collaborator), 'posts:update', { collection: 'documents', doc: { id: pB.id } })).toBe(false)
    expect(await perms.has(context(scopedEditor), 'reports:export', { collection: 'posts', doc: pA })).toBe(false)
    expect(await perms.has(context(teamOwner), 'reports:export', { collection: 'posts', doc: pA })).toBe(true)
  })

  it('reports scoped capabilities to the client and keeps them out of the global list', async () => {
    const mine = (await rest(app, 'GET', '/permissions/me', { token: scopedEditor.token })).json
    expect(mine.global).toEqual([])
    expect(mine.superUser).toBe(false)
    expect(mine.scopes.teams[String(teamA.id)]).toEqual(expect.arrayContaining(['posts:read', 'posts:update']))
    expect(mine.scopeTypes.team).toBe('teams')
    expect(app.perms.hidden('posts:read')({ user: await app.payload.findByID({ id: scopedEditor.id, collection: 'users' }) })).toBe(false)
    expect(app.perms.hidden('posts:read')({ user: await app.payload.findByID({ id: outsider.id, collection: 'users' }) })).toBe(true)
  })
})

describe('perms.usersWhere with a scope', () => {
  it('finds the holders in that scope besides the global ones', async () => {
    const find = async (where: Awaited<ReturnType<typeof app.perms.usersWhere>>) =>
      ids((await app.payload.find({ collection: 'users', pagination: false, where })).docs)
    const inA = await find(await app.perms.usersWhere(app.payload, 'posts:read', { scope: { team: teamA.id } }))
    expect(inA).toEqual(ids([admin, scopedEditor, teamManager, teamOwner]))
    const inB = await find(await app.perms.usersWhere(app.payload, 'posts:read', { scope: { team: teamB.id } }))
    expect(inB).toEqual(ids([admin]))
    const everywhere = await find(await app.perms.usersWhere(app.payload, 'posts:read'))
    expect(everywhere).toEqual(ids([admin]))
  })
})

describe('managing grants within a scope', () => {
  const body = (holder: Actor, team: Doc, what: object) => ({
    holder: { relationTo: 'users', value: holder.id },
    scope: { relationTo: 'teams', value: team.id },
    ...what,
  })

  it('lets a manager grant in their scope what they hold there', async () => {
    const created = await rest(app, 'POST', '/permission-grants', { body: body(outsider, teamA, { capabilities: ['posts:read'] }), token: teamManager.token })
    expect(created.status).toBe(201)
    expect(await app.perms.has(context(outsider), 'posts:read', { scope: { team: teamA.id } })).toBe(true)
    expect((await rest(app, 'DELETE', `/permission-grants/${created.json.doc.id}`, { token: teamManager.token })).status).toBe(200)
    expect(await app.perms.has(context(outsider), 'posts:read', { scope: { team: teamA.id } })).toBe(false)
  })

  it('refuses what the manager does not hold there, another scope, and anything global', async () => {
    const attempts = [
      body(outsider, teamA, { capabilities: ['posts:update'] }),
      body(outsider, teamA, { capabilities: ['*'] }),
      body(outsider, teamA, { roles: [roleID.editor] }),
      body(outsider, teamA, { roles: [roleID.admin] }),
      body(teamManager, teamA, { capabilities: ['*'] }),
      body(outsider, teamB, { capabilities: ['posts:read'] }),
      { ...body(outsider, teamA, { capabilities: ['posts:read'] }), scope: { relationTo: 'organisations', value: orgO1.id } },
      { ...body(outsider, teamA, { capabilities: ['posts:read'] }), scope: { relationTo: 'posts', value: pA.id } },
    ]
    for (const attempt of attempts) {
      const response = await rest(app, 'POST', '/permission-grants', { body: attempt, token: teamManager.token })
      expect(response.status).toBe(403)
      await expect(app.payload.create({ collection: 'permission-grants', data: attempt, ...asUser(teamManager) })).rejects.toThrow()
    }
    // The global fields on a user are closed to a scoped manager: no field write, no escalation.
    await rest(app, 'PATCH', `/users/${outsider.id}`, { body: { capabilities: ['posts:read'] }, token: teamManager.token })
    await rest(app, 'PATCH', `/users/${teamManager.id}`, { body: { roles: [roleID.viewer] }, token: teamManager.token })
    expect((await stored('users', outsider)).capabilities ?? []).toEqual([])
    expect((await stored('users', teamManager)).roles).toEqual([roleID.member])
    expect((await app.payload.count({ collection: 'permission-grants', where: { 'holder.value': { equals: outsider.id } } })).totalDocs).toBe(0)
    expect((await rest(app, 'GET', '/permissions/me', { token: teamManager.token })).json.global).toEqual([])
  })

  it('refuses to turn an existing grant into more, or to move it', async () => {
    const own = await app.payload.find({ collection: 'permission-grants', where: { 'holder.value': { equals: teamManager.id } } })
    const grantID = own.docs[0].id
    for (const change of [
      { capabilities: ['permissions:manage-grants', 'posts:read', 'teams:read', 'posts:delete'] },
      { roles: [roleID.editor] },
      { scope: { relationTo: 'teams', value: teamB.id } },
    ]) {
      expect((await rest(app, 'PATCH', `/permission-grants/${grantID}`, { body: change, token: teamManager.token })).status).toBe(403)
    }
    const after = await app.payload.findByID({ id: grantID, collection: 'permission-grants', depth: 0 })
    expect(after.capabilities).toEqual(['permissions:manage-grants', 'posts:read', 'teams:read'])
    expect(after.scope).toEqual({ relationTo: 'teams', value: teamA.id })
  })

  it('shows a manager the grants of their scope, a user their own, and nobody the rest', async () => {
    const inB = await grant(app, outsider, { id: teamB.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const list = async (actor: Actor) => (await rest(app, 'GET', '/permission-grants?limit=100&depth=0', { token: actor.token })).json.docs as Doc[]
    const managed = await list(teamManager)
    expect(managed.length).toBeGreaterThanOrEqual(3)
    expect(managed.every((doc) => doc.scope.relationTo === 'teams' && String(doc.scope.value) === String(teamA.id))).toBe(true)
    expect((await list(outsider)).map((doc) => String(doc.id))).toEqual([String(inB.id)])
    expect((await list(scopedEditor)).every((doc) => String(doc.holder.value) === String(scopedEditor.id))).toBe(true)
    // Not theirs to change or delete: it is in team B.
    expect(refused).toContain((await rest(app, 'DELETE', `/permission-grants/${inB.id}`, { token: teamManager.token })).status)
    expect(refused).toContain((await rest(app, 'PATCH', `/permission-grants/${inB.id}`, { body: { capabilities: [] }, token: teamManager.token })).status)
    expect(refused).toContain((await rest(app, 'DELETE', `/permission-grants/${inB.id}`, { token: outsider.token })).status)
    expect(await exists('permission-grants', inB as Doc)).toBe(true)
    await app.payload.delete({ id: inB.id, collection: 'permission-grants' })
  })

  it('lets the holder of the wildcard in a scope grant anything there and nothing elsewhere', async () => {
    const given = await rest(app, 'POST', '/permission-grants', { body: body(outsider, teamA, { capabilities: ['*'], roles: [roleID.admin] }), token: teamOwner.token })
    expect(given.status).toBe(201)
    expect((await rest(app, 'POST', '/permission-grants', { body: body(outsider, teamB, { capabilities: ['posts:read'] }), token: teamOwner.token })).status).toBe(403)
    // The administrator role inside team A is the wildcard inside team A, not outside it.
    expect(await app.perms.isSuperUser(context(outsider))).toBe(false)
    expect((await rest(app, 'GET', '/posts', { token: outsider.token })).json.docs.map((doc: Doc) => doc.title)).toEqual(['A'])
    expect((await rest(app, 'PATCH', `/users/${outsider.id}`, { body: { capabilities: ['posts:read'] }, token: outsider.token })).status).toBe(403)
    await app.payload.delete({ id: given.json.doc.id, collection: 'permission-grants' })
  })

  it('refuses a user without the capability altogether', async () => {
    expect((await rest(app, 'POST', '/permission-grants', { body: body(scopedEditor, teamA, { capabilities: ['posts:read'] }), token: scopedEditor.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/permission-grants', { body: body(outsider, teamA, { capabilities: [] }), token: outsider.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/permission-grants', { body: body(outsider, teamA, { capabilities: [] }) })).status).toBe(403)
  })
})

describe('cleaning up', () => {
  it('deletes the grants of a deleted scope and of a deleted user', async () => {
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'Temporary' } })) as Doc
    const user = await createActor(app)
    await grant(app, user, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    await grant(app, user, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const count = async () => (await app.payload.count({ collection: 'permission-grants', where: { 'holder.value': { equals: user.id } } })).totalDocs
    expect(await count()).toBe(2)
    await app.payload.delete({ id: team.id, collection: 'teams' })
    expect(await count()).toBe(1)
    await app.payload.delete({ id: user.id, collection: 'users' })
    expect(await count()).toBe(0)
  })
})
