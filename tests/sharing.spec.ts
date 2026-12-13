import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, ids, rest, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

let app: TestApp
let admin: Actor
/** In team T, which holds a grant on workspace W1. */
let teamMember: Actor
/** In team U, which holds nothing. */
let otherMember: Actor
let nobody: Actor
/** Holds read, create and update on folder R, the parent of folder C. */
let folderUser: Actor
/** Manages grants on workspace W1 and may read documents there. */
let workspaceManager: Actor
let teamT: Doc, teamU: Doc, w1: Doc, w2: Doc, folderR: Doc, folderC: Doc, folderX: Doc
let dW1: Doc, dW2: Doc, dR: Doc, dC: Doc, dX: Doc
let postT: Doc, postU: Doc

const refused = [403, 404]
const list = async (actor: Actor, collection: string) => {
  const response = await rest(app, 'GET', `/${collection}?limit=100`, { token: actor.token })
  return response.status === 200 ? ids(response.json.docs) : response.status
}

beforeAll(async () => {
  app = await startApp('sharing')
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  teamT = await create('teams', { name: 'T' })
  teamU = await create('teams', { name: 'U' })
  w1 = await create('workspaces', { name: 'W1' })
  w2 = await create('workspaces', { name: 'W2' })
  folderR = await create('folders', { name: 'R' })
  folderC = await create('folders', { name: 'C', parent: folderR.id })
  folderX = await create('folders', { name: 'X' })
  dW1 = await create('documents', { title: 'in W1', workspace: w1.id })
  dW2 = await create('documents', { title: 'in W2', workspace: w2.id })
  dR = await create('documents', { folder: folderR.id, title: 'in R' })
  dC = await create('documents', { folder: folderC.id, title: 'in C' })
  dX = await create('documents', { folder: folderX.id, title: 'in X' })
  postT = await create('posts', { team: teamT.id, title: 'of T' })
  postU = await create('posts', { team: teamU.id, title: 'of U' })
  admin = await createActor(app, { roles: ['admin'] })
  teamMember = await createActor(app, { teams: [teamT.id] })
  otherMember = await createActor(app, { teams: [teamU.id] })
  nobody = await createActor(app)
  folderUser = await createActor(app)
  workspaceManager = await createActor(app)
  // Sharing a workspace with a team: the team is the holder, the workspace the scope.
  await grant(app, { id: teamT.id, collection: 'teams' }, { id: w1.id, collection: 'workspaces' }, { capabilities: ['documents:read', 'documents:update'] })
  await grant(app, folderUser, { id: folderR.id, collection: 'folders' }, { capabilities: ['documents:read', 'documents:create', 'documents:update'] })
  await grant(app, workspaceManager, { id: w1.id, collection: 'workspaces' }, { capabilities: ['permissions:manage-grants', 'documents:read'] })
})
afterAll(() => app?.stop())

describe('a container shared with a group', () => {
  it('opens to the members of the group and to nobody else', async () => {
    expect(await list(teamMember, 'documents')).toEqual(ids([dW1]))
    expect(await list(otherMember, 'documents')).toBe(403)
    expect(await list(nobody, 'documents')).toBe(403)
    expect((await rest(app, 'PATCH', `/documents/${dW1.id}`, { body: { title: 'in W1' }, token: teamMember.token })).status).toBe(200)
    expect(refused).toContain((await rest(app, 'PATCH', `/documents/${dW2.id}`, { body: { title: 'x' }, token: teamMember.token })).status)
    expect(refused).toContain((await rest(app, 'DELETE', `/documents/${dW1.id}`, { token: teamMember.token })).status)
    expect(refused).toContain((await rest(app, 'GET', `/documents/${dW1.id}`, { token: otherMember.token })).status)
  })

  it('closes on the next request of somebody who left the group, and opens for somebody who joined', async () => {
    await app.payload.update({ id: teamMember.id, collection: 'users', data: { teams: [] } })
    expect(await list(teamMember, 'documents')).toBe(403)
    expect(refused).toContain((await rest(app, 'GET', `/documents/${dW1.id}`, { token: teamMember.token })).status)
    await app.payload.update({ id: teamMember.id, collection: 'users', data: { teams: [teamT.id] } })
    expect(await list(teamMember, 'documents')).toEqual(ids([dW1]))
  })

  it('cannot be joined by the user themselves', async () => {
    await rest(app, 'PATCH', `/users/${nobody.id}`, { body: { teams: [teamT.id] }, token: nobody.token })
    expect(await list(nobody, 'documents')).toBe(403)
    const stored = await app.payload.findByID({ id: nobody.id, collection: 'users', depth: 0 })
    expect(stored.teams ?? []).toEqual([])
  })

  it('counts the members among the holders in that scope', async () => {
    const where = await app.perms.usersWhere(app.payload, 'documents:read', { scope: { workspace: w1.id } })
    const { docs } = await app.payload.find({ collection: 'users', pagination: false, where })
    expect(ids(docs)).toEqual(ids([admin, teamMember, workspaceManager]))
    const elsewhere = await app.perms.usersWhere(app.payload, 'documents:read', { scope: { workspace: w2.id } })
    expect(ids((await app.payload.find({ collection: 'users', pagination: false, where: elsewhere })).docs)).toEqual(ids([admin]))
  })

  it('can be granted to a group by a manager of the scope, within what the manager holds', async () => {
    const body = (capabilities: string[], scope: Doc = w1) => ({
      capabilities,
      holder: { relationTo: 'teams', value: teamU.id },
      scope: { relationTo: 'workspaces', value: scope.id },
    })
    const refusedGrants = [body(['documents:update']), body(['*']), body(['documents:read'], w2)]
    for (const attempt of refusedGrants) {
      expect((await rest(app, 'POST', '/permission-grants', { body: attempt, token: workspaceManager.token })).status).toBe(403)
    }
    // A member of a group that holds a grant does not thereby manage grants.
    expect((await rest(app, 'POST', '/permission-grants', { body: body(['documents:read']), token: teamMember.token })).status).toBe(403)
    expect(await list(otherMember, 'documents')).toBe(403)
    const given = await rest(app, 'POST', '/permission-grants', { body: body(['documents:read']), token: workspaceManager.token })
    expect(given.status).toBe(201)
    expect(await list(otherMember, 'documents')).toEqual(ids([dW1]))
    await app.payload.delete({ id: given.json.doc.id, collection: 'permission-grants' })
    expect(await list(otherMember, 'documents')).toBe(403)
  })
})

describe('a collection that is both a group type and a scope type', () => {
  it('gives its members nothing in its own scope until a grant says so', async () => {
    // Membership says who the members are. What they may do in the team is a grant
    // whose holder and scope are both the team.
    expect(await list(teamMember, 'posts')).toBe(403)
    const forMembers = await grant(app, { id: teamT.id, collection: 'teams' }, { id: teamT.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    expect(await list(teamMember, 'posts')).toEqual(ids([postT]))
    expect(await list(otherMember, 'posts')).toBe(403)
    expect(refused).toContain((await rest(app, 'GET', `/posts/${postU.id}`, { token: teamMember.token })).status)
    await app.payload.delete({ id: forMembers.id, collection: 'permission-grants' })
  })

  it('takes the grants it holds along when it is deleted', async () => {
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'Short-lived' } })) as Doc
    const user = await createActor(app, { teams: [team.id] })
    await grant(app, { id: team.id, collection: 'teams' }, { id: w2.id, collection: 'workspaces' }, { capabilities: ['documents:read'] })
    expect(await list(user, 'documents')).toEqual(ids([dW2]))
    await app.payload.delete({ id: team.id, collection: 'teams' })
    expect(await list(user, 'documents')).toBe(403)
    const left = await app.payload.count({ collection: 'permission-grants', where: { 'scope.value': { equals: w2.id } } })
    expect(left.totalDocs).toBe(0)
  })
})

describe('folders inside folders', () => {
  it('lets a grant on a folder reach the documents in the folders below it', async () => {
    expect(await list(folderUser, 'documents')).toEqual(ids([dR, dC]))
    expect((await rest(app, 'PATCH', `/documents/${dC.id}`, { body: { title: 'in C' }, token: folderUser.token })).status).toBe(200)
    expect(refused).toContain((await rest(app, 'GET', `/documents/${dX.id}`, { token: folderUser.token })).status)
    expect(refused).toContain((await rest(app, 'PATCH', `/documents/${dX.id}`, { body: { title: 'x' }, token: folderUser.token })).status)
  })

  it('creates in the folder and below it, and nowhere else', async () => {
    const inR = await rest(app, 'POST', '/documents', { body: { folder: folderR.id, title: 'new in R' }, token: folderUser.token })
    const inC = await rest(app, 'POST', '/documents', { body: { folder: folderC.id, title: 'new in C' }, token: folderUser.token })
    expect([inR.status, inC.status]).toEqual([201, 201])
    const storedC = await app.payload.findByID({ id: inC.json.doc.id, collection: 'documents', depth: 0 })
    expect(storedC.ancestors).toEqual([folderR.id])
    const attempts = [
      { folder: folderX.id, title: 'forged' },
      { title: 'nowhere' },
      { folder: folderC.id, title: 'riding along', workspace: w2.id },
      // The list of folders above is the server's to fill: a client that names a held
      // folder there and another folder as its own gets nowhere.
      { ancestors: [folderR.id], folder: folderX.id, title: 'forged ancestors' },
    ]
    for (const body of attempts) {
      expect((await rest(app, 'POST', '/documents', { body, token: folderUser.token })).status).toBe(403)
    }
    expect((await app.payload.count({ collection: 'documents', where: { title: { in: attempts.map((body) => body.title) } } })).totalDocs).toBe(0)
  })

  it('refuses to move a document to a folder outside the grant', async () => {
    expect(refused).toContain((await rest(app, 'PATCH', `/documents/${dR.id}`, { body: { folder: folderX.id }, token: folderUser.token })).status)
    expect((await app.payload.findByID({ id: dR.id, collection: 'documents', depth: 0 })).folder).toEqual(folderR.id)
  })
})
