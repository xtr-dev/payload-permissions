/**
 * The TypeScript code blocks of README.md, in the order they appear there, so that the
 * type-check covers them. tests/recipes.spec.ts builds the configs and runs the grants.
 * The blocks of the pages in docs/ are in docs.ts, and the two React blocks in
 * reports/. When a block changes in the README, change it here too:
 * tests/docBlocks.spec.ts fails when a block is not here whole and in order.
 *
 * A line that ends in `// not in the block` is code the copy needs around a fragment to
 * be compiled. The comparison leaves those lines out.
 */
import type { CollectionConfig, Config, Field, Payload, PayloadRequest } from 'payload'

import { definePermissions, permissionsPlugin } from '../../src/index.js'

// --- The example under the introduction ----------------------------------------------

/** The four fragments of the introduction's example, each where its comment says it goes. */
export const introduction = () => { // not in the block
  const perms = definePermissions({
    collections: { posts: ['read', 'create', 'update', 'delete'] },
    custom: ['reports:export'],
  })

  const collection: Pick<CollectionConfig, 'access'> = { // not in the block
    // In a collection config: each operation checks its own capability, such as posts:update.
    access: perms.crud('posts'),
  } // not in the block

  const plugins = [ // not in the block
    // In `plugins` of the Payload config. `*` is the wildcard: a holder passes every check.
    permissionsPlugin(perms, {
      systemRoles: [{ key: 'admin', label: 'Administrator', capabilities: ['*'], protected: true }],
      firstUserRole: 'admin',
    }),
  ] // not in the block

  const endpoint = async (req: PayloadRequest): Promise<void> => { // not in the block
    // In an endpoint, a hook or a job. A string that is not a capability does not compile.
    if (await perms.has(req, 'reports:export')) {
      // ...
    }
  }

  return { collection, endpoint, plugins }
}

// --- Quick start -------------------------------------------------------------------

export const perms = definePermissions({
  collections: {
    // posts:read, posts:create, posts:update, posts:delete and posts:publish.
    posts: ['read', 'create', 'update', 'delete', 'publish'],
  },
  // Capabilities that belong to no collection.
  custom: ['reports:export'],
})

export const Posts: CollectionConfig = {
  slug: 'posts',
  // create, read, update and delete each check their own capability.
  access: perms.crud('posts'),
  admin: { useAsTitle: 'title' },
  fields: [
    { name: 'title', type: 'text', required: true },
    {
      name: 'published',
      type: 'checkbox',
      // Field access is separate from collection access: only holders of posts:publish set this field.
      access: { create: perms.canField('posts:publish'), update: perms.canField('posts:publish') },
    },
  ],
}

// Stand-ins for the two collections of the blank template, which step 5's config lists.
const Users: CollectionConfig = { slug: 'users', auth: true, fields: [] }
const Media: CollectionConfig = { slug: 'media', fields: [], upload: true }

/** Stands in for Payload's `buildConfig`, which wants a database and a secret as well. */
const buildConfig = (config: Pick<Config, 'collections' | 'plugins'>) => config

/** Step 5: the parts of `buildConfig({ ... })` that the step shows. */
export const quickStart = buildConfig({
  collections: [Users, Media, Posts],
  plugins: [
    permissionsPlugin(perms, {
      systemRoles: [
        // `protected` stops anyone from taking `*` away from this role.
        { key: 'admin', label: 'Administrator', capabilities: ['*'], protected: true },
        { key: 'editor', label: 'Editor', capabilities: ['posts:read', 'posts:create', 'posts:update'] },
      ],
      // The first user created in the admin panel's user collection gets this role.
      firstUserRole: 'admin',
    }),
  ],
})

// --- Checking a capability ---------------------------------------------------------

export const exportReport = async (req: PayloadRequest): Promise<Response> => {
  if (!(await perms.has(req, 'reports:export'))) {
    return Response.json({ message: 'Not allowed' }, { status: 403 })
  }
  return Response.json({ rows: [] })
}

/** The sentence under the block: a misspelled capability does not compile. */
export const misspelled = async (req: PayloadRequest): Promise<boolean> =>
  // @ts-expect-error 'reports:exprt' is not a capability
  perms.has(req, 'reports:exprt')

export const postsWithOpenRead: Pick<CollectionConfig, 'access'> = {
  access: {
    ...perms.crud('posts'),
    // Everyone may read posts, logged in or not.
    read: () => true,
  },
}

// --- Scoped grants -----------------------------------------------------------------

export const scoped = definePermissions({
  scopes: {
    team: { collection: 'teams' },
    workspace: { collection: 'workspaces' },
  },
  groups: {
    // A user's teams are listed in the `teams` field on the user.
    team: { collection: 'teams', userField: 'teams' },
  },
  collections: {
    documents: { actions: ['read', 'create', 'update', 'delete'], scopedBy: { workspace: 'workspace' } },
    posts: {
      actions: ['read', 'create', 'update', 'delete'],
      scopedBy: { team: 'team' },
      documentGrants: true,
      creatorCapabilities: ['posts:read', 'posts:update'],
    },
    teams: ['read', 'update'],
    workspaces: ['read', 'update'],
  },
})

export const Teams: CollectionConfig = {
  slug: 'teams',
  access: scoped.crud('teams'),
  admin: { useAsTitle: 'name' },
  fields: [{ name: 'name', type: 'text', required: true }],
}

export const Workspaces: CollectionConfig = {
  slug: 'workspaces',
  access: scoped.crud('workspaces'),
  admin: { useAsTitle: 'name' },
  fields: [{ name: 'name', type: 'text', required: true }],
}

export const Documents: CollectionConfig = {
  slug: 'documents',
  access: scoped.crud('documents'),
  admin: { useAsTitle: 'title' },
  fields: [
    { name: 'title', type: 'text', required: true },
    // The `scopedBy` field: it puts the document in a workspace.
    { name: 'workspace', type: 'relationship', relationTo: 'workspaces' },
  ],
}

export const TeamPosts: CollectionConfig = {
  slug: 'posts',
  access: scoped.crud('posts'),
  admin: { useAsTitle: 'title' },
  fields: [
    { name: 'title', type: 'text', required: true },
    // The `scopedBy` field: it puts the post in a team.
    { name: 'team', type: 'relationship', relationTo: 'teams' },
  ],
}

/** Groups as holders: the membership field on the user, with access of the host's own. */
const fieldsOfTheUser: Field[] = [
  {
    name: 'teams',
    type: 'relationship',
    access: {
      create: scoped.canField('permissions:manage-grants'),
      update: scoped.canField('permissions:manage-grants'),
    },
    hasMany: true,
    relationTo: 'teams',
  },
]
export const teamsField = fieldsOfTheUser[0]

export const scopedConfig: Pick<Config, 'collections' | 'plugins'> = {
  collections: [
    { slug: 'users', auth: true, fields: [teamsField] },
    Teams,
    Workspaces,
    Documents,
    TeamPosts,
  ],
  plugins: [
    permissionsPlugin(scoped, {
      systemRoles: [
        { capabilities: ['*'], key: 'admin', protected: true },
        { capabilities: ['posts:read', 'posts:create', 'posts:update'], key: 'editor', label: 'Editor' },
      ],
    }),
  ],
}

type ID = number | string

/** Rights within a team: one user becomes an editor of one team. */
export const grantInTeam = async (payload: Payload, userID: ID, teamID: ID, editorRoleID: ID) => {
  await payload.create({
    collection: 'permission-grants',
    data: {
      holder: { relationTo: 'users', value: userID },
      scope: { relationTo: 'teams', value: teamID },
      roles: [editorRoleID],
      capabilities: ['teams:read'],
    },
  })
}

/** Sharing one document. */
export const sharePost = async (payload: Payload, userID: ID, postID: ID) => {
  await payload.create({
    collection: 'permission-grants',
    data: {
      capabilities: ['posts:read'],
      holder: { relationTo: 'users', value: userID },
      scope: { relationTo: 'posts', value: postID },
    },
  })
}

/** Groups as holders: the members of a team may read the team document. */
export const letMembersReadTheirTeam = async (payload: Payload, teamID: ID) => {
  await payload.create({
    collection: 'permission-grants',
    data: {
      capabilities: ['teams:read'],
      holder: { relationTo: 'teams', value: teamID },
      scope: { relationTo: 'teams', value: teamID },
    },
  })
}

/** Groups as holders: a workspace shared with a team. */
export const shareWorkspace = async (payload: Payload, teamID: ID, workspaceID: ID) => {
  await payload.create({
    collection: 'permission-grants',
    data: {
      capabilities: ['documents:read', 'documents:update'],
      holder: { relationTo: 'teams', value: teamID },
      scope: { relationTo: 'workspaces', value: workspaceID },
    },
  })
}

export const checks = async (req: PayloadRequest, teamID: number | string, post: Record<string, unknown>) => {
  const { payload, user } = req
  await scoped.has(req, 'posts:update') // everywhere
  await scoped.has(req, 'posts:update', { scope: { team: teamID } }) // everywhere, or in that team
  await scoped.has(req, 'posts:update', { doc: post }) // everywhere, or in a scope the post is in
  await scoped.has(req, 'posts:read', { anyScope: true }) // everywhere, or in any scope at all
  // Without a request: in a job, a script or a server component.
  await scoped.has({ payload, user }, 'posts:update')

  // The users to notify about a post of one team.
  const editors = await payload.find({
    collection: 'users',
    where: await scoped.usersWhere(payload, 'posts:update', { scope: { team: teamID } }),
  })
  return editors
}

// --- Combining rules ---------------------------------------------------------------

export const combined: Pick<CollectionConfig, 'access'> = {
  access: {
    // Anyone reads published posts. Holders of posts:read read the rest, within their scopes.
    read: scoped.anyOf(() => ({ status: { equals: 'published' } }), scoped.can('posts:read')),
    // Both must be true: the user holds the capability, and the post is not locked.
    update: scoped.allOf(scoped.can('posts:update'), () => ({ locked: { not_equals: true } })),
  },
}

// --- Admin panel and client-side checks (the two React blocks are in client.tsx) -----

export const hiddenPosts: Array<Pick<CollectionConfig, 'access' | 'admin' | 'slug'>> = [
  {
    slug: 'posts',
    access: {
      ...scoped.crud('posts'), // the check
    },
    // Hides the collection from the navigation. It does not protect anything.
    admin: { hidden: scoped.hidden('posts:read') },
  },
]

/** `access.admin` on the admin panel's user collection decides who may open the panel. */
export const whoMayOpenThePanel: CollectionConfig['access'] = {
  admin: scoped.adminAccess('posts:read', { anyScope: true }),
}

// --- Public sign-up ----------------------------------------------------------------

export const signUpWithDefaultRole = permissionsPlugin(perms, {
  defaultRole: 'customer',
  systemRoles: [
    { capabilities: ['*'], key: 'admin', protected: true },
    { capabilities: ['posts:read'], key: 'customer' },
  ],
  userCollections: ['users', 'customers'],
})
