/**
 * The TypeScript code blocks of README.md, in the order they appear there, so that the
 * type-check covers them. tests/recipes.spec.ts builds the configs and runs the grants.
 * The blocks of the pages in docs/ are in docs.ts, and the two React blocks in
 * client.tsx. When a block changes in the README, change it here too.
 */
import type { CollectionConfig, Config, Payload, PayloadRequest } from 'payload'

import { definePermissions, permissionsPlugin } from '../../src/index.js'

// --- Quick start (the example under the introduction is a shorter form of it) --------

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

export const quickStart: Pick<Config, 'collections' | 'plugins'> = {
  collections: [{ slug: 'users', auth: true, fields: [] }, Posts],
  plugins: [
    permissionsPlugin(perms, {
      systemRoles: [
        // `protected` stops anybody from taking `*` away from this role.
        { key: 'admin', label: 'Administrator', capabilities: ['*'], protected: true },
        { key: 'editor', label: 'Editor', capabilities: ['posts:read', 'posts:create', 'posts:update'] },
      ],
      // The first user created in the admin panel's user collection gets this role.
      firstUserRole: 'admin',
    }),
  ],
}

// --- Checking a capability ---------------------------------------------------------

export const postsWithOpenRead: CollectionConfig['access'] = {
  ...perms.crud('posts'),
  // Everyone may read posts, logged in or not.
  read: () => true,
}

export const exportReport = async (req: PayloadRequest): Promise<Response> => {
  if (!(await perms.has(req, 'reports:export'))) {
    return Response.json({ message: 'Not allowed' }, { status: 403 })
  }
  // @ts-expect-error 'reports:exprt' is not a capability
  await perms.has(req, 'reports:exprt')
  return Response.json({ rows: [] })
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
  },
})

export const scopedConfig: Pick<Config, 'collections' | 'plugins'> = {
  collections: [
    {
      slug: 'users',
      auth: true,
      fields: [
        {
          name: 'teams',
          type: 'relationship',
          // Whoever may write this field decides who is in a team, and so who holds
          // what the team holds.
          access: {
            create: scoped.canField('permissions:manage-grants'),
            update: scoped.canField('permissions:manage-grants'),
          },
          hasMany: true,
          relationTo: 'teams',
        },
      ],
    },
    { slug: 'teams', access: scoped.crud('teams'), fields: [{ name: 'name', type: 'text' }] },
    { slug: 'workspaces', fields: [{ name: 'name', type: 'text' }] },
    {
      slug: 'documents',
      access: scoped.crud('documents'),
      fields: [
        { name: 'title', type: 'text' },
        { name: 'workspace', type: 'relationship', relationTo: 'workspaces' },
      ],
    },
    {
      slug: 'posts',
      access: scoped.crud('posts'),
      fields: [
        { name: 'title', type: 'text' },
        { name: 'team', type: 'relationship', relationTo: 'teams' },
      ],
    },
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
  await scoped.has(req, 'posts:update') // everywhere
  await scoped.has(req, 'posts:update', { scope: { team: teamID } }) // everywhere, or in that team
  await scoped.has(req, 'posts:update', { doc: post }) // everywhere, or in a scope the post is in
  await scoped.has(req, 'posts:read', { anyScope: true }) // everywhere, or in any scope at all
  // Without a request: in a job, a script or a server component.
  await scoped.has({ payload: req.payload, user: req.user }, 'posts:update')
  // The users to notify about a post of one team.
  return req.payload.find({
    collection: 'users',
    where: await scoped.usersWhere(req.payload, 'posts:update', { scope: { team: teamID } }),
  })
}

// --- Combining rules ---------------------------------------------------------------

export const combined: CollectionConfig['access'] = {
  // Anybody reads published posts. Holders of posts:read read the rest, within their scopes.
  read: scoped.anyOf(() => ({ status: { equals: 'published' } }), scoped.can('posts:read')),
  // Both must hold: the capability, and the post is not locked.
  update: scoped.allOf(scoped.can('posts:update'), () => ({ locked: { not_equals: true } })),
}

// --- Admin panel and client-side checks (the two React blocks are in client.tsx) -----

export const adminPanel: Pick<CollectionConfig, 'access' | 'admin'> = {
  access: {
    ...scoped.crud('posts'),
    // Who may open the admin panel at all (set this on the admin user collection).
    admin: scoped.adminAccess('posts:read', { anyScope: true }),
  },
  // Hides the collection from the navigation. It does not protect anything.
  admin: { hidden: scoped.hidden('posts:read') },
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
