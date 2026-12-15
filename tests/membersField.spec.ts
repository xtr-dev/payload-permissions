import { afterAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { definePermissions } from '../src/index.js'
import { createActor, grant, message, rest, startCustom } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * Membership of a group can be kept on the group document, in a `membersField` that
 * lists its users. Adding a user to that list gives them what the group holds, like
 * adding the group to a field on the user does (see `membership.spec.ts`), and is
 * judged the same way: the writer must manage grants in the scope of each grant of the
 * group and hold what it contains there.
 *
 * Every logged-in user may update `squads` here, so only the plugin's rule decides.
 */
const cannotManage = 'You cannot grant what you do not hold yourself: "permissions:manage-grants".'

describe('membership kept on the group document', () => {
  const model = () =>
    definePermissions({
      collections: { notes: { actions: ['read', 'update'], scopedBy: { organisation: 'organisation' } } },
      groups: { squad: { collection: 'squads', membersField: 'members' } },
      scopes: { organisation: { collection: 'organisations' } },
    })
  let other: TestApp<ReturnType<typeof model>>

  afterAll(() => other?.stop())

  it('asks the same of a write that adds a member', async () => {
    const perms = model()
    other = await startCustom('membership-members', perms, [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'organisations', fields: [{ name: 'name', type: 'text' }] },
      {
        slug: 'squads',
        access: { update: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'name', type: 'text' },
          { name: 'members', type: 'relationship', hasMany: true, relationTo: 'users' },
        ],
      },
      {
        slug: 'notes',
        access: perms.crud('notes'),
        fields: [{ name: 'organisation', type: 'relationship', relationTo: 'organisations' }],
      },
    ])
    const organisation = (await other.payload.create({ collection: 'organisations', data: { name: 'O' } } as never)) as Doc
    const squad = (await other.payload.create({ collection: 'squads', data: { name: 'S' } } as never)) as Doc
    const idle = (await other.payload.create({ collection: 'squads', data: { name: 'idle' } } as never)) as Doc
    await grant(other, { id: squad.id, collection: 'squads' }, { id: organisation.id, collection: 'organisations' }, {
      capabilities: ['notes:update'],
    })
    const outsider = await createActor(other)
    const holder = await createActor(other)
    await grant(other, holder, { id: organisation.id, collection: 'organisations' }, {
      capabilities: ['permissions:manage-grants', 'notes:update'],
    })
    const join = (actor: Actor, id: ID) =>
      rest(other, 'PATCH', `/squads/${id}`, { body: { members: [outsider.id] }, token: actor.token })

    const refused = await join(outsider, squad.id)
    expect(refused.status).toBe(403)
    expect(message(refused)).toBe(cannotManage)
    const stored = (await other.payload.findByID({ id: squad.id, collection: 'squads', depth: 0 })) as Doc
    expect(stored.members ?? []).toEqual([])
    const snapshot = await rest(other, 'GET', '/permissions/me', { token: outsider.token })
    expect(snapshot.json.scopes).toEqual({})

    // A group that holds nothing is the host's to guard.
    expect((await join(outsider, idle.id)).status).toBe(200)
    expect((await join(holder, squad.id)).status).toBe(200)
  })
})
