import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, severalInstances, startApp } from './helpers/app.js'

const TTL = 1500
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('roles across instances', () => {
  let app: TestApp
  let holder: Actor
  let roleID: number | string

  beforeAll(async () => {
    app = await startApp('cache', { options: { roleCacheTtlMs: TTL } })
    const role = await app.payload.create({ collection: 'roles', data: { capabilities: ['reports:export'], key: 'reporter', label: 'Reporter' } })
    roleID = role.id
    holder = await createActor(app, { roles: ['reporter'] })
  })
  afterAll(() => app?.stop())

  it.skipIf(!severalInstances)('stops honouring a capability removed from a role within the documented bound', async () => {
    const other = await app.secondInstance()
    const onFirst = () => app.perms.has({ payload: app.payload, user: holder.user }, 'reports:export')
    const onOther = () => app.perms.has({ payload: other, user: holder.user }, 'reports:export')
    // Both instances have the role in memory.
    expect(await onFirst()).toBe(true)
    expect(await onOther()).toBe(true)

    const revokedAt = Date.now()
    await app.payload.update({ id: roleID, collection: 'roles', data: { capabilities: [] } })
    // The instance that made the change knows at once.
    expect(await onFirst()).toBe(false)
    // The other one may still answer from its copy, for no longer than the TTL.
    while (Date.now() - revokedAt < TTL + 250) {
      await wait(100)
    }
    expect(await onOther()).toBe(false)

    // And the same in the other direction: a capability that was added arrives too.
    await app.payload.update({ id: roleID, collection: 'roles', data: { capabilities: ['reports:export'] } })
    await wait(TTL + 250)
    expect(await onOther()).toBe(true)
  })

  it.skipIf(!severalInstances)('applies a change to the user\'s own roles, capabilities and grants on the next request of every instance', async () => {
    const other = await app.secondInstance()
    const user = await createActor(app, { capabilities: ['pages:read'], roles: ['reporter'] })
    const team = await app.payload.create({ collection: 'teams', data: { name: 'Cached' } })
    const scoped = await grant(app, user, { id: team.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const fresh = async () => ({ payload: other, user: { ...(await other.findByID({ id: user.id, collection: 'users', depth: 0 })), collection: 'users' } })
    expect(await app.perms.has(await fresh(), 'reports:export')).toBe(true)
    expect(await app.perms.has(await fresh(), 'pages:read')).toBe(true)
    expect(await app.perms.has(await fresh(), 'posts:read', { scope: { team: team.id } })).toBe(true)

    await app.payload.update({ id: user.id, collection: 'users', data: { capabilities: [], roles: [] } })
    await app.payload.delete({ id: scoped.id, collection: 'permission-grants' })
    expect(await app.perms.has(await fresh(), 'reports:export')).toBe(false)
    expect(await app.perms.has(await fresh(), 'pages:read')).toBe(false)
    expect(await app.perms.has(await fresh(), 'posts:read', { scope: { team: team.id } })).toBe(false)
  })

  it('makes no query for a check once the request has its answer, and none for roles while they are fresh', async () => {
    const find = vi.spyOn(app.payload, 'find')
    const queried = (collection: string) => find.mock.calls.filter(([args]) => args.collection === collection).length
    await app.perms.has({ payload: app.payload, user: holder.user }, 'reports:export')
    find.mockClear()

    const request = { payload: app.payload, user: holder.user }
    for (let check = 0; check < 5; check++) {
      await app.perms.has(request, 'reports:export')
      await app.perms.has(request, 'posts:read', { anyScope: true })
      await app.perms.can('posts:read')({ req: request as never })
      await app.perms.snapshot(request)
    }
    expect(queried('permission-grants')).toBe(1)
    expect(queried('roles')).toBe(0)
    expect(find).toHaveBeenCalledTimes(1)

    // The next request loads its own grants and still uses the roles in memory.
    await app.perms.has({ payload: app.payload, user: holder.user }, 'reports:export')
    expect(queried('permission-grants')).toBe(2)
    expect(queried('roles')).toBe(0)
    find.mockRestore()
  })
})

describe('roleCacheTtlMs: 0', () => {
  it.skipIf(!severalInstances)('lets every request see a role change made on another instance', async () => {
    const app = await startApp('cache-zero', { options: { roleCacheTtlMs: 0 } })
    try {
      const other = await app.secondInstance()
      const role = await app.payload.create({ collection: 'roles', data: { capabilities: ['reports:export'], key: 'reporter', label: 'Reporter' } })
      const holder = await createActor(app, { roles: ['reporter'] })
      expect(await app.perms.has({ payload: other, user: holder.user }, 'reports:export')).toBe(true)
      await app.payload.update({ id: role.id, collection: 'roles', data: { capabilities: [] } })
      expect(await app.perms.has({ payload: other, user: holder.user }, 'reports:export')).toBe(false)
      // Within one request the answer still comes from the first load.
      const find = vi.spyOn(other, 'find')
      const request = { payload: other, user: holder.user }
      await app.perms.has(request, 'reports:export')
      await app.perms.has(request, 'posts:read')
      expect(find.mock.calls.filter(([args]) => args.collection === 'roles')).toHaveLength(1)
    } finally {
      await app.stop()
    }
  })
})
