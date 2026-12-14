import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { definePermissions } from '../src/index.js'
import { createActor, grant, message, rest, startCustom } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * Taking a document out of the trash can give somebody what they did not hold a
 * moment ago. A user in the trash cannot log in, so the grants made to them and their
 * place in a group give them nothing until they are restored. A group that lists its
 * members in a `membersField` gives them nothing while it is in the trash. Both
 * restores are judged like giving those things anew.
 *
 * `squads`, `users` and `notes` have the trash turned on here, and every logged-in
 * user may update a squad and a user, so only the plugin's rules decide.
 */
const model = () =>
  definePermissions({
    collections: { notes: { actions: ['read', 'update', 'delete'], scopedBy: { organisation: 'organisation' } } },
    groups: { squad: { collection: 'squads', membersField: 'members' } },
    scopes: { organisation: { collection: 'organisations' } },
  })
const cannotManage = 'You cannot grant what you do not hold yourself: "permissions:manage-grants".'

let app: TestApp<ReturnType<typeof model>>
let organisation: Doc
let outsider: Actor, holder: Actor

const restore = (actor: Actor, collection: string, id: ID) =>
  rest(app, 'PATCH', `/${collection}/${id}?trash=true`, { body: { deletedAt: null }, token: actor.token })
const trashed = async (collection: string, id: ID): Promise<boolean> =>
  Boolean(((await app.payload.findByID({ id, collection, depth: 0, trash: true } as never)) as Doc).deletedAt)
const scopesOf = async (actor: Actor) => (await rest(app, 'GET', '/permissions/me', { token: actor.token })).json?.scopes

beforeAll(async () => {
  const perms = model()
  app = await startCustom('restores', perms, [
    { slug: 'users', auth: true, fields: [], trash: true },
    { slug: 'organisations', fields: [{ name: 'name', type: 'text' }] },
    {
      slug: 'squads',
      access: { update: ({ req }) => Boolean(req.user) },
      fields: [
        { name: 'name', type: 'text' },
        { name: 'members', type: 'relationship', hasMany: true, relationTo: 'users' },
      ],
      trash: true,
    },
    {
      slug: 'notes',
      access: perms.crud('notes'),
      fields: [
        { name: 'title', type: 'text' },
        { name: 'organisation', type: 'relationship', relationTo: 'organisations' },
      ],
      trash: true,
    },
  ])
  organisation = (await app.payload.create({ collection: 'organisations', data: { name: 'O' } } as never)) as Doc
  outsider = await createActor(app)
  holder = await createActor(app)
  await grant(app, holder, { id: organisation.id, collection: 'organisations' }, {
    capabilities: ['permissions:manage-grants', 'notes:read', 'notes:update', 'notes:delete'],
  })
})
afterAll(() => app?.stop())

describe('a group in the trash that lists its members', () => {
  it('is restored only by somebody who may give its members what it holds', async () => {
    const member = await createActor(app)
    const squad = (await app.payload.create({ collection: 'squads', data: { members: [member.id], name: 'S' } } as never)) as Doc
    await grant(app, { id: squad.id, collection: 'squads' }, { id: organisation.id, collection: 'organisations' }, {
      capabilities: ['notes:update'],
    })
    expect(Object.keys(await scopesOf(member))).toHaveLength(1)
    await app.payload.update({ id: squad.id, collection: 'squads', data: { deletedAt: new Date().toISOString() } } as never)
    expect(await scopesOf(member)).toEqual({})

    const refused = await restore(outsider, 'squads', squad.id)
    expect(refused.status).toBe(403)
    expect(message(refused)).toBe(cannotManage)
    expect(await trashed('squads', squad.id)).toBe(true)
    expect(await scopesOf(member)).toEqual({})
    // A write that leaves the group in the trash gives nothing and is the host's.
    expect((await rest(app, 'PATCH', `/squads/${squad.id}?trash=true`, { body: { name: 'renamed' }, token: outsider.token })).status).toBe(200)

    expect((await restore(holder, 'squads', squad.id)).status).toBe(200)
    expect(Object.keys(await scopesOf(member))).toHaveLength(1)
  })
})

describe('a user in the trash who holds something without a role', () => {
  it('is restored only by somebody who may give them their grants', async () => {
    const target = await createActor(app)
    await grant(app, target, { id: organisation.id, collection: 'organisations' }, { capabilities: ['notes:update'] })
    await app.payload.update({ id: target.id, collection: 'users', data: { deletedAt: new Date().toISOString() } } as never)

    const refused = await restore(outsider, 'users', target.id)
    expect(refused.status).toBe(403)
    expect(message(refused)).toBe(cannotManage)
    expect(await trashed('users', target.id)).toBe(true)
    expect((await restore(holder, 'users', target.id)).status).toBe(200)
    expect(await trashed('users', target.id)).toBe(false)
  })

  it('is restored only by somebody who may give them what their groups hold', async () => {
    const target = await createActor(app)
    const squad = (await app.payload.create({ collection: 'squads', data: { members: [target.id], name: 'T' } } as never)) as Doc
    await grant(app, { id: squad.id, collection: 'squads' }, { id: organisation.id, collection: 'organisations' }, {
      capabilities: ['notes:update'],
    })
    await app.payload.update({ id: target.id, collection: 'users', data: { deletedAt: new Date().toISOString() } } as never)

    expect((await restore(outsider, 'users', target.id)).status).toBe(403)
    expect(await trashed('users', target.id)).toBe(true)
    expect((await restore(holder, 'users', target.id)).status).toBe(200)
  })

  it('is restored by anybody the host lets update users when they hold nothing', async () => {
    const target = await createActor(app)
    await app.payload.update({ id: target.id, collection: 'users', data: { deletedAt: new Date().toISOString() } } as never)
    expect((await restore(outsider, 'users', target.id)).status).toBe(200)
  })
})

describe('the trash of a collection that the definition names', () => {
  it('takes a whole date and time or null, and nothing else', async () => {
    const note = (await app.payload.create({ collection: 'notes', data: { organisation: organisation.id, title: 'kept' } } as never)) as Doc
    for (const value of ['', ' ', false, true, 'soon', 0, '0', '2020', [], {}]) {
      const response = await rest(app, 'PATCH', `/notes/${note.id}`, { body: { deletedAt: value }, token: holder.token })
      expect(response.status, JSON.stringify(value)).toBe(400)
      expect(message(response), JSON.stringify(value)).toBe('deletedAt must be a date and time in ISO 8601 form, or null to take the document out of the trash.')
    }
    // The table can still be read, and the note is where it was.
    const list = await rest(app, 'GET', '/notes', { token: holder.token })
    expect(list.status).toBe(200)
    expect(list.json.docs).toHaveLength(1)
    const moved = await rest(app, 'PATCH', `/notes/${note.id}`, { body: { deletedAt: new Date().toISOString() }, token: holder.token })
    expect(moved.status).toBe(200)
    expect(await trashed('notes', note.id)).toBe(true)
    expect((await restore(holder, 'notes', note.id)).status).toBe(200)
  })
})
