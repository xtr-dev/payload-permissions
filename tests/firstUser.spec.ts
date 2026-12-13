import { afterEach, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { rest, severalInstances, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * `firstUserRole` exists so that a new installation has an administrator. The
 * create-first-user screen of the admin panel shows the Roles and Capabilities fields,
 * so whoever registers there can pick something else, and must still end up with the
 * role.
 *
 * Every test starts an app of its own on an empty database, with `users` (the admin
 * panel's collection) and `customers` as user collections.
 */
let app: TestApp | undefined
let counter = 0

const start = async () => {
  app = await startApp(`first-user-${++counter}`, {
    options: { firstUserRole: 'admin', userCollections: ['users', 'customers'] },
  })
  const { docs } = await app.payload.find({ collection: 'roles', pagination: false })
  const roles = Object.fromEntries(docs.map((role) => [role.key, role.id])) as Record<string, ID>
  return { app, roles }
}
afterEach(async () => {
  await app?.stop()
  app = undefined
})

const account = { email: 'first@example.com', password: 'test-password' }
const onlyUser = async (running: TestApp, collection = 'users') => {
  const { docs } = await running.payload.find({ collection, depth: 0 })
  expect(docs).toHaveLength(1)
  return docs[0] as Doc
}
/** Registers through the route the create-first-user screen of the admin panel posts to. */
const register = (running: TestApp, extra: object, collection = 'users') =>
  rest(running, 'POST', `/${collection}/first-register`, { body: { ...account, ...extra } })

describe.skipIf(!severalInstances)('the first user of the admin panel\'s collection', () => {
  it('gets the first-user role when the form leaves roles empty', async () => {
    const { app, roles } = await start()
    expect((await register(app, {})).status).toBe(200)
    expect((await onlyUser(app)).roles).toEqual([roles.admin])
  })

  it('gets the first-user role in addition to another role picked on the form', async () => {
    const { app, roles } = await start()
    expect((await register(app, { roles: [roles.editor] })).status).toBe(200)
    const user = await onlyUser(app)
    expect([...user.roles].map(String).sort()).toEqual([roles.admin, roles.editor].map(String).sort())
    // The account is an administrator: it can open the roles and edit one.
    const login = await rest(app, 'POST', '/users/login', { body: account })
    const edited = await rest(app, 'PATCH', `/roles/${roles.editor}`, { body: { label: 'Editors' }, token: login.json.token })
    expect(edited.status).toBe(200)
  })

  it('does not get the role twice when the form picked it', async () => {
    const { app, roles } = await start()
    expect((await register(app, { roles: [roles.admin] })).status).toBe(200)
    expect((await onlyUser(app)).roles).toEqual([roles.admin])
  })

  it('gets the role next to capabilities picked on the form, which are kept', async () => {
    const { app, roles } = await start()
    expect((await register(app, { capabilities: ['posts:read'] })).status).toBe(200)
    const user = await onlyUser(app)
    expect(user.roles).toEqual([roles.admin])
    expect(user.capabilities).toEqual(['posts:read'])
  })

  it('is the only one: the second user gets the default role, or what was given', async () => {
    const { app, roles } = await start()
    await register(app, {})
    const second = await app.payload.create({ collection: 'users', data: { email: 'second@example.com', password: 'test-password' } })
    const third = await app.payload.create({ collection: 'users', data: { email: 'third@example.com', password: 'test-password', roles: [roles.editor] } })
    const read = async (id: ID) => (await app.payload.findByID({ id, collection: 'users', depth: 0 })).roles
    expect(await read(second.id)).toEqual([roles.member])
    expect(await read(third.id)).toEqual([roles.editor])
  })

  it('gets the role when server code creates it without roles', async () => {
    const { app, roles } = await start()
    await app.payload.create({ collection: 'users', data: account })
    expect((await onlyUser(app)).roles).toEqual([roles.admin])
    // An empty list is "without roles" too.
    await app.payload.delete({ collection: 'users', where: { id: { exists: true } } })
    await app.payload.create({ collection: 'users', data: { ...account, roles: [] } })
    expect((await onlyUser(app)).roles).toEqual([roles.admin])
  })

  it('keeps exactly the roles that server code names for it', async () => {
    // A seed script that creates a demo account first must not make it an administrator.
    const { app, roles } = await start()
    await app.payload.create({ collection: 'users', data: { ...account, roles: [roles.viewer] } })
    expect((await onlyUser(app)).roles).toEqual([roles.viewer])
  })

  it('is not the first user of another user collection, who gets the default role and cannot bring roles', async () => {
    const { app, roles } = await start()
    expect((await register(app, {}, 'customers')).status).toBe(200)
    expect((await onlyUser(app, 'customers')).roles).toEqual([roles.member])
    // Roles on the form of another collection's first registration stay refused.
    await app.payload.delete({ collection: 'customers', where: { id: { exists: true } } })
    expect((await register(app, { roles: [roles.editor] }, 'customers')).status).toBe(403)
    expect((await app.payload.count({ collection: 'customers' })).totalDocs).toBe(0)
    // The admin collection is still empty, so its first user is still to come.
    expect((await register(app, { roles: [roles.editor] })).status).toBe(200)
    expect((await onlyUser(app)).roles).toHaveLength(2)
  })
})
