// Runs with the old version installed: stores roles, users with roles and capabilities of
// their own, team memberships and grants of every kind, and records them as the old
// version reads them, together with what that version lets each user see and do.
import { snapshotOf } from './shared.mjs'

export const COLLECTIONS = ['roles', 'permission-grants', 'users']

/** The user as a request by that user carries it, for access-controlled Local API calls. */
const asUser = async (payload, id) => ({ ...(await payload.findByID({ id, collection: 'users', depth: 0 })), collection: 'users' })

/** Whether the user may run the operation; a refusal is `false`, any other error is thrown. */
const allowed = async (operation) => {
  try {
    await operation()
    return true
  } catch (error) {
    if (error?.status === 403 || error?.status === 404) {
      return false
    }
    throw error
  }
}

/**
 * What the installed version of the plugin decides for each seeded user: the snapshot of
 * their capabilities, the posts and pages they can read, and the posts they may update.
 * Nobody must gain or lose access by an upgrade. The update writes the title a post
 * already has, so asking changes nothing.
 */
export const decisionsOf = async (payload, userIds) => {
  const decisions = {}
  const { docs: posts } = await payload.find({ collection: 'posts', depth: 0, limit: 100, sort: 'title' })
  for (const [name, id] of Object.entries(userIds)) {
    const user = await asUser(payload, id)
    // The titles the user reads, or `refused` when the whole read is refused, which is
    // not the same as a read that is allowed and finds nothing.
    const titles = async (collection) => {
      let found = 'refused'
      await allowed(async () => {
        found = (await payload.find({ collection, depth: 0, limit: 100, overrideAccess: false, sort: 'title', user })).docs.map((doc) => doc.title)
      })
      return found
    }
    const mayUpdate = []
    for (const post of posts) {
      if (await allowed(() => payload.update({ id: post.id, collection: 'posts', data: { title: post.title }, overrideAccess: false, user }))) {
        mayUpdate.push(post.title)
      }
    }
    decisions[name] = {
      mayCreatePost: await allowed(async () => {
        const created = await payload.create({ collection: 'posts', data: { title: 'Probe' }, overrideAccess: false, user })
        await payload.delete({ id: created.id, collection: 'posts' })
      }),
      mayUpdate,
      pages: await titles('pages'),
      posts: await titles('posts'),
      snapshot: JSON.parse(JSON.stringify(user.permissions ?? null)),
    }
  }
  return decisions
}

export default async ({ payload, state }) => {
  const create = (collection, data) => payload.create({ collection, data })
  const roleId = async (key) => (await payload.find({ collection: 'roles', where: { key: { equals: key } } })).docs[0].id

  const web = await create('teams', { name: 'Web' })
  const print = await create('teams', { name: 'Print' })
  // A role made by hand, next to the three the plugin creates at startup.
  const reviewer = await create('roles', { capabilities: ['posts:read', 'pages:read'], description: 'Reads everything', key: 'reviewer', label: 'Reviewer' })

  // The first user gets the admin role. The others: an editor everywhere, a member of the
  // Web team, a reviewer with a capability of their own, and a guest with nothing but the
  // default role.
  const admin = await create('users', { email: 'admin@example.com', name: 'Admin', password: 'upgrade-test-password' })
  const editor = await create('users', { email: 'editor@example.com', password: 'upgrade-test-password', roles: [await roleId('editor')] })
  const writer = await create('users', { email: 'writer@example.com', password: 'upgrade-test-password', teams: [web.id] })
  const lead = await create('users', { capabilities: ['reports:export'], email: 'lead@example.com', password: 'upgrade-test-password', roles: [reviewer.id] })
  const guest = await create('users', { email: 'guest@example.com', password: 'upgrade-test-password' })

  await create('posts', { title: 'Launch notes', published: true, team: web.id })
  await create('posts', { title: 'Print run', team: print.id })
  const shared = await create('posts', { title: 'Shared draft' })
  await create('pages', { title: 'Home' })

  // Grants: a user holds a role and a capability within a team, a team holds capabilities
  // within another team (its members get them), and a user holds capabilities on one post.
  const grant = (holder, scope, data) => create('permission-grants', { holder, scope, ...data })
  await grant({ relationTo: 'users', value: lead.id }, { relationTo: 'teams', value: web.id }, { capabilities: ['permissions:manage-grants'], roles: [await roleId('editor')] })
  await grant({ relationTo: 'teams', value: web.id }, { relationTo: 'teams', value: print.id }, { capabilities: ['posts:read'] })
  await grant({ relationTo: 'users', value: guest.id }, { relationTo: 'posts', value: shared.id }, { capabilities: ['posts:read', 'posts:update'] })

  state.userIds = { admin: admin.id, editor: editor.id, guest: guest.id, lead: lead.id, writer: writer.id }
  state.ids = { print: print.id, shared: shared.id, web: web.id }
  state.snapshot = await snapshotOf(payload, COLLECTIONS)
  state.decisions = await decisionsOf(payload, state.userIds)
  if (!state.decisions.admin.snapshot) {
    throw new Error('The old version put no permissions snapshot on the user document that findByID returns')
  }
  // The seed is only worth something when the users differ in what they may do.
  const expected = {
    admin: ['Launch notes', 'Print run', 'Shared draft'],
    editor: ['Launch notes', 'Print run', 'Shared draft'],
    guest: ['Shared draft'],
    lead: ['Launch notes', 'Print run', 'Shared draft'],
    writer: ['Print run'],
  }
  for (const [name, posts] of Object.entries(expected)) {
    if (JSON.stringify(state.decisions[name].posts) !== JSON.stringify(posts)) {
      throw new Error(`With the old version ${name} reads the posts ${JSON.stringify(state.decisions[name].posts)}, and the seed expects ${JSON.stringify(posts)}`)
    }
  }
  console.log(`Seeded ${COLLECTIONS.map((collection) => `${state.snapshot[collection].length} ${collection}`).join(', ')}`)
}
