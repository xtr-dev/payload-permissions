import type { Payload } from 'payload'

/**
 * Fills an empty database with one of everything the dev app demonstrates. All accounts
 * have the password `test`.
 *
 * - `admin@example.com` holds the administrator role (the wildcard).
 * - `lead@example.com` manages grants in the team "Web" and holds the editor role there.
 * - `writer@example.com` is a member of "Web". The team holds a grant on the workspace
 *   "Handbook", so the writer can read and update the documents in it.
 * - `guest@example.com` holds one grant, on the single post "Shared draft".
 */
export const seed = async (payload: Payload): Promise<void> => {
  const { totalDocs } = await payload.count({ collection: 'users' })
  if (totalDocs > 0) {
    return
  }
  const create = (collection: string, data: Record<string, unknown>) => payload.create({ collection, data })
  const role = async (key: string) =>
    (await payload.find({ collection: 'roles', where: { key: { equals: key } } })).docs[0].id

  const organisation = await create('organisations', { name: 'Example Ltd' })
  const web = await create('teams', { name: 'Web', budget: 1000 })
  await create('teams', { name: 'Print', budget: 500 })
  const handbook = await create('workspaces', { name: 'Handbook' })
  const policies = await create('folders', { name: 'Policies' })
  const travel = await create('folders', { name: 'Travel', parent: policies.id })

  await create('users', { email: 'admin@example.com', password: 'test' })
  const lead = await create('users', { email: 'lead@example.com', password: 'test' })
  await create('users', { email: 'writer@example.com', password: 'test', teams: [web.id] })
  const guest = await create('users', { email: 'guest@example.com', password: 'test' })

  await create('posts', { title: 'Launch notes', internalNotes: 'Hold until Friday', organisation: organisation.id, team: web.id })
  const shared = await create('posts', { title: 'Shared draft' })
  await create('documents', { title: 'Welcome', workspace: handbook.id })
  await create('documents', { title: 'Expenses', folder: travel.id })
  await create('pages', { title: 'Home' })

  const grant = (holder: { relationTo: string; value: number | string }, scope: { relationTo: string; value: number | string }, data: Record<string, unknown>) =>
    create('permission-grants', { holder, scope, ...data })
  await grant({ relationTo: 'users', value: lead.id }, { relationTo: 'teams', value: web.id }, {
    capabilities: ['permissions:manage-grants', 'teams:read'],
    roles: [await role('editor')],
  })
  await grant({ relationTo: 'teams', value: web.id }, { relationTo: 'workspaces', value: handbook.id }, {
    capabilities: ['documents:read', 'documents:update'],
  })
  await grant({ relationTo: 'users', value: guest.id }, { relationTo: 'posts', value: shared.id }, {
    capabilities: ['posts:read', 'posts:update'],
  })
}
