import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

/**
 * `perms.crud(slug)` closes the operations whose action the collection does not declare.
 *
 * The app declares `teams: ['read', 'update']` and `pages: ['read', 'update']`. `teams`
 * is a scope type and a group type, so deleting a team deletes the grants it holds:
 * somebody who could delete any team could take a workspace away from its members.
 */
let app: TestApp
let admin: Actor, root: Actor, outsider: Actor, member: Actor, lead: Actor, pageEditor: Actor
let team: Doc, workspace: Doc

beforeAll(async () => {
  app = await startApp('undeclared', {
    options: {
      // No default role: the outsider holds no role, no capability and no grant.
      defaultRole: undefined,
      superAdmin: ({ user }) => user.name === 'root',
    },
  })
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  team = await create('teams', { name: 'Web' })
  workspace = await create('workspaces', { name: 'Handbook' })
  await create('documents', { title: 'Welcome', workspace: workspace.id })
  await create('pages', { title: 'Home' })
  admin = await createActor(app, { roles: ['admin'] })
  root = await createActor(app)
  await app.payload.update({ id: root.id, collection: 'users', data: { name: 'root' } })
  outsider = await createActor(app)
  member = await createActor(app, { teams: [team.id] })
  lead = await createActor(app)
  pageEditor = await createActor(app, { capabilities: ['pages:read', 'pages:update'] })
  // The team shares the workspace with its members.
  await grant(app, { id: team.id, collection: 'teams' }, { id: workspace.id, collection: 'workspaces' }, {
    capabilities: ['documents:read'],
  })
  // The wildcard within one team: every capability there, and nothing that is not one.
  await grant(app, lead, { id: team.id, collection: 'teams' }, { capabilities: ['*'] })
})
afterAll(() => app?.stop())

const grantsOfTeam = async () =>
  (
    await app.payload.count({
      collection: 'permission-grants',
      where: { 'holder.relationTo': { equals: 'teams' } },
    })
  ).totalDocs

describe('an action that the collection does not declare', () => {
  it('is refused to a user with no role and no grant, and the member keeps access', async () => {
    const created = await rest(app, 'POST', '/teams', { body: { name: 'Mine' }, token: outsider.token })
    expect(created.status).toBe(403)
    const deleted = await rest(app, 'DELETE', `/teams/${team.id}`, { token: outsider.token })
    expect(deleted.status).toBe(403)
    expect((await app.payload.count({ collection: 'teams' })).totalDocs).toBe(1)
    expect(await grantsOfTeam()).toBe(1)
    const documents = await rest(app, 'GET', '/documents', { token: member.token })
    expect(documents.status).toBe(200)
    expect(documents.json.totalDocs).toBe(1)
  })

  it('is refused without a login and to a holder of the declared actions', async () => {
    expect((await rest(app, 'POST', '/teams', { body: { name: 'Anonymous' } })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/teams/${team.id}`)).status).toBe(403)
    const holder = await createActor(app, { capabilities: ['teams:read', 'teams:update'] })
    expect((await rest(app, 'PATCH', `/teams/${team.id}`, { body: { name: 'Web' }, token: holder.token })).status).toBe(200)
    expect((await rest(app, 'POST', '/teams', { body: { name: 'Extra' }, token: holder.token })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/teams/${team.id}`, { token: holder.token })).status).toBe(403)
  })

  it('is refused to a holder of the wildcard in a scope, who keeps the declared actions there', async () => {
    expect((await rest(app, 'GET', `/teams/${team.id}`, { token: lead.token })).status).toBe(200)
    expect((await rest(app, 'PATCH', `/teams/${team.id}`, { body: { name: 'Web' }, token: lead.token })).status).toBe(200)
    expect((await rest(app, 'DELETE', `/teams/${team.id}`, { token: lead.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/teams', { body: { name: 'Second' }, token: lead.token })).status).toBe(403)
  })

  it('is refused through the Local API when access is not overridden', async () => {
    const asOutsider = { overrideAccess: false, user: outsider.user } as const
    await expect(app.payload.create({ collection: 'teams', data: { name: 'Local' }, ...asOutsider })).rejects.toThrow(/not allowed/i)
    await expect(app.payload.delete({ id: team.id, collection: 'teams', ...asOutsider })).rejects.toThrow(/not allowed/i)
  })

  it('passes for a holder of the wildcard everywhere and for a super user of the superAdmin option', async () => {
    for (const actor of [admin, root]) {
      const created = await rest(app, 'POST', '/teams', { body: { name: 'Temporary' }, token: actor.token })
      expect(created.status).toBe(201)
      expect((await rest(app, 'DELETE', `/teams/${created.json.doc.id}`, { token: actor.token })).status).toBe(200)
    }
  })

  it('passes for the Local API with access overridden, and the plugin still removes the grants of a deleted team', async () => {
    const temporary = (await app.payload.create({ collection: 'teams', data: { name: 'Short-lived' } })) as Doc
    await grant(app, { id: temporary.id, collection: 'teams' }, { id: workspace.id, collection: 'workspaces' }, {
      capabilities: ['documents:read'],
    })
    expect(await grantsOfTeam()).toBe(2)
    // An administrator's delete over REST runs the same clean-up, with access overridden.
    expect((await rest(app, 'DELETE', `/teams/${temporary.id}`, { token: admin.token })).status).toBe(200)
    expect(await grantsOfTeam()).toBe(1)
  })
})

describe('enforce', () => {
  it('closes the undeclared actions of the collections it names', async () => {
    const { docs } = await app.payload.find({ collection: 'pages' })
    expect((await rest(app, 'PATCH', `/pages/${docs[0].id}`, { body: { title: 'Home' }, token: pageEditor.token })).status).toBe(200)
    expect((await rest(app, 'POST', '/pages', { body: { title: 'New' }, token: pageEditor.token })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/pages/${docs[0].id}`, { token: pageEditor.token })).status).toBe(403)
    const created = await rest(app, 'POST', '/pages', { body: { title: 'By admin' }, token: admin.token })
    expect(created.status).toBe(201)
    expect((await rest(app, 'DELETE', `/pages/${created.json.doc.id}`, { token: admin.token })).status).toBe(200)
  })
})
