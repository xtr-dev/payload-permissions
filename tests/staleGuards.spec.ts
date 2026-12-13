import type { Payload } from 'payload'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, severalInstances, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * The rules about who may write roles, a user's roles and capabilities, and grants must
 * not decide from an instance's copy of the roles. A role edited on another server is
 * unknown to this one until the copy expires, and a write that the old roles allow would
 * store what the new roles forbid, for good.
 *
 * Every test here edits a role on a second instance, as an administrator on another
 * server would, and then writes through the first one, whose copy is still the old one
 * (the TTL is a minute). Each write must be judged by the roles as they are stored.
 */
describe.skipIf(!severalInstances)('guards on permission data, after a role changed on another instance', () => {
  let app: TestApp
  let other: Payload
  let counter = 0

  beforeAll(async () => {
    app = await startApp('stale-guards', { options: { defaultRole: undefined, roleCacheTtlMs: 60_000 } })
    other = await app.secondInstance()
  })
  afterAll(() => app?.stop())

  const role = (capabilities: string[]) => {
    const key = `role-${++counter}`
    return app.payload.create({ collection: 'roles', data: { capabilities, key, label: key } }) as Promise<Doc>
  }
  /** Puts the roles in the first instance's memory, as any earlier request would have. */
  const warm = async (actor: Actor) => {
    await app.perms.has({ payload: app.payload, user: actor.user }, 'posts:read')
  }
  /** The edit an administrator makes on another server. */
  const editElsewhere = (id: ID, capabilities: string[]) =>
    other.update({ id, collection: 'roles', data: { capabilities } })
  const stored = (collection: string, id: ID) => app.payload.findByID({ id, collection, depth: 0 }) as Promise<Doc>

  it('refuses a capability on the writer\'s own user that their role has just lost', async () => {
    const shrinks = await role(['permissions:manage-grants', 'posts:delete'])
    const manager = await createActor(app, { roles: [shrinks.key] })
    await warm(manager)
    await editElsewhere(shrinks.id, ['permissions:manage-grants'])
    const kept = await rest(app, 'PATCH', `/users/${manager.id}`, { body: { capabilities: ['posts:delete'] }, token: manager.token })
    expect(kept.status).toBe(403)
    expect((await stored('users', manager.id)).capabilities ?? []).toEqual([])
  })

  it('refuses a role that has just gained a capability the writer does not hold', async () => {
    const grows = await role(['posts:read'])
    const manager = await createActor(app, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    const target = await createActor(app)
    await warm(manager)
    await editElsewhere(grows.id, ['posts:read', 'posts:delete'])
    for (const user of [manager, target]) {
      const assigned = await rest(app, 'PATCH', `/users/${user.id}`, { body: { roles: [grows.id] }, token: manager.token })
      expect(assigned.status).toBe(403)
      expect((await stored('users', user.id)).roles ?? []).toEqual([])
    }
  })

  it('refuses a write to a user\'s roles by somebody whose role has just lost permissions:manage-grants', async () => {
    const shrinks = await role(['permissions:manage-grants', 'posts:read'])
    const reader = await role(['posts:read'])
    const former = await createActor(app, { roles: [shrinks.key] })
    const target = await createActor(app, { roles: [reader.key] })
    await warm(former)
    await editElsewhere(shrinks.id, ['posts:read'])
    // Giving: the role contains nothing the writer lacks, so only the lost capability stands in the way.
    const given = await rest(app, 'PATCH', `/users/${former.id}`, { body: { roles: [shrinks.id, reader.id] }, token: former.token })
    expect((await stored('users', former.id)).roles).toEqual([shrinks.id])
    expect([200, 403]).toContain(given.status)
    // Taking away is open to those who manage grants, and this user no longer does.
    await rest(app, 'PATCH', `/users/${target.id}`, { body: { roles: [] }, token: former.token })
    expect((await stored('users', target.id)).roles).toEqual([reader.id])
  })

  it('refuses a capability added to a role that the writer\'s own role has just lost', async () => {
    const shrinks = await role(['permissions:manage-roles', 'posts:delete'])
    const edited = await role(['posts:read'])
    const manager = await createActor(app, { roles: [shrinks.key] })
    await warm(manager)
    await editElsewhere(shrinks.id, ['permissions:manage-roles'])
    const added = await rest(app, 'PATCH', `/roles/${edited.id}`, { body: { capabilities: ['posts:read', 'posts:delete'] }, token: manager.token })
    expect(added.status).toBe(403)
    const created = await rest(app, 'POST', '/roles', { body: { capabilities: ['posts:delete'], key: 'smuggled', label: 'Smuggled' }, token: manager.token })
    expect(created.status).toBe(403)
    expect((await stored('roles', edited.id)).capabilities).toEqual(['posts:read'])
  })

  it('refuses every write to roles by somebody whose role has just lost permissions:manage-roles', async () => {
    const shrinks = await role(['permissions:manage-roles', 'posts:read'])
    const victim = await role(['posts:read'])
    const former = await createActor(app, { roles: [shrinks.key] })
    await warm(former)
    await editElsewhere(shrinks.id, ['posts:read'])
    expect((await rest(app, 'PATCH', `/roles/${victim.id}`, { body: { capabilities: [] }, token: former.token })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/roles/${victim.id}`, { token: former.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/roles', { body: { capabilities: [], key: 'late', label: 'Late' }, token: former.token })).status).toBe(403)
    expect((await stored('roles', victim.id)).capabilities).toEqual(['posts:read'])
  })

  it('refuses a grant that contains what the writer\'s role has just lost, or a role that has just grown', async () => {
    const shrinks = await role(['permissions:manage-grants', 'posts:delete'])
    const grows = await role(['posts:read'])
    const manager = await createActor(app, { capabilities: ['posts:read'], roles: [shrinks.key] })
    const target = await createActor(app)
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'Global manager' } })) as Doc
    await warm(manager)
    await editElsewhere(shrinks.id, ['permissions:manage-grants'])
    await editElsewhere(grows.id, ['posts:read', 'posts:publish'])
    const body = (extra: object) => ({
      holder: { relationTo: 'users', value: target.id },
      scope: { relationTo: 'teams', value: team.id },
      ...extra,
    })
    expect((await rest(app, 'POST', '/permission-grants', { body: body({ capabilities: ['posts:delete'] }), token: manager.token })).status).toBe(403)
    expect((await rest(app, 'POST', '/permission-grants', { body: body({ roles: [grows.id] }), token: manager.token })).status).toBe(403)
    // What the writer still holds can be granted.
    expect((await rest(app, 'POST', '/permission-grants', { body: body({ capabilities: ['posts:read'] }), token: manager.token })).status).toBe(201)
  })

  it('refuses the same in a scope, to somebody who manages grants only there', async () => {
    const leadRole = await role(['permissions:manage-grants', 'posts:read', 'posts:delete'])
    const grows = await role(['posts:read'])
    const team = (await app.payload.create({ collection: 'teams', data: { name: 'Scoped manager' } })) as Doc
    const lead = await createActor(app)
    const target = await createActor(app)
    await grant(app, lead, { id: team.id, collection: 'teams' }, { roles: [leadRole.key] })
    const existing = await grant(app, target, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    await warm(lead)
    await editElsewhere(leadRole.id, ['permissions:manage-grants', 'posts:read'])
    await editElsewhere(grows.id, ['posts:read', 'posts:publish'])
    const patch = (data: object) => rest(app, 'PATCH', `/permission-grants/${existing.id}`, { body: data, token: lead.token })
    expect((await patch({ capabilities: ['posts:read', 'posts:delete'] })).status).toBe(403)
    expect((await patch({ roles: [grows.id] })).status).toBe(403)
    expect((await stored('permission-grants', existing.id)).capabilities).toEqual(['posts:read'])

    // The lead's role loses the right to manage grants altogether.
    await editElsewhere(leadRole.id, ['posts:read'])
    expect((await patch({ capabilities: [] })).status).toBe(403)
    expect((await rest(app, 'DELETE', `/permission-grants/${existing.id}`, { token: lead.token })).status).not.toBe(200)
    expect((await stored('permission-grants', existing.id)).capabilities).toEqual(['posts:read'])
  })

  it('keeps answering ordinary checks from the copy', async () => {
    const reporter = await role(['reports:export'])
    const holder = await createActor(app, { roles: [reporter.key] })
    await warm(holder)
    await editElsewhere(reporter.id, [])
    const find = vi.spyOn(app.payload, 'find')
    // Stale for up to the TTL, as documented, and without a roles query.
    expect(await app.perms.has({ payload: app.payload, user: holder.user }, 'reports:export')).toBe(true)
    expect(find.mock.calls.filter(([args]) => args.collection === 'roles')).toHaveLength(0)
    find.mockRestore()
  })
})
