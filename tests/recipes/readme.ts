/**
 * The code blocks of README.md, in the order they appear there, so that the type-check
 * covers them. tests/recipes.spec.ts builds the config. When a block changes in the
 * README, change it here too.
 */
import type { CollectionConfig, Config, Payload, PayloadRequest } from 'payload'

import { definePermissions, type InferCapability, permissionsPlugin } from '../../src/index.js'

// --- Quick start -------------------------------------------------------------------

export const perms = definePermissions({
  collections: {
    posts: ['read', 'create', 'update', 'delete', 'publish'],
  },
  custom: ['reports:export'],
})

const Posts: CollectionConfig = {
  slug: 'posts',
  access: perms.crud('posts'),
  fields: [
    { name: 'title', type: 'text' },
    {
      name: 'published',
      type: 'checkbox',
      // Field access is separate from collection access: only publishers may change this.
      access: { update: perms.canField('posts:publish') },
    },
  ],
}

export const quickStart: Pick<Config, 'collections' | 'plugins'> = {
  collections: [Posts, { slug: 'users', auth: true, fields: [] }],
  plugins: [
    permissionsPlugin(perms, {
      systemRoles: [
        { capabilities: ['*'], key: 'admin', label: 'Administrator', protected: true },
        { capabilities: ['posts:read', 'posts:create', 'posts:update'], key: 'editor', label: 'Editor' },
      ],
      firstUserRole: 'admin',
    }),
  ],
}

export const exportReport = async (req: PayloadRequest): Promise<Response> => {
  if (!(await perms.has(req, 'reports:export'))) {
    return Response.json({ message: 'Not allowed' }, { status: 403 })
  }
  // @ts-expect-error 'reports:exprt' is not a capability
  await perms.has(req, 'reports:exprt')
  return Response.json({ rows: [] })
}

// --- Scopes, groups and sharing ----------------------------------------------------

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
      systemRoles: [{ capabilities: ['*'], key: 'admin', protected: true }],
    }),
  ],
}

export const share = async (
  payload: Payload,
  ids: { post: number | string; team: number | string; user: number | string; workspace: number | string },
) => {
  // Share a workspace with a team: every member may read and update its documents.
  await payload.create({
    collection: 'permission-grants',
    data: {
      capabilities: ['documents:read', 'documents:update'],
      holder: { relationTo: 'teams', value: ids.team },
      scope: { relationTo: 'workspaces', value: ids.workspace },
    },
  })
  // Share one post with one user.
  await payload.create({
    collection: 'permission-grants',
    data: {
      capabilities: ['posts:read'],
      holder: { relationTo: 'users', value: ids.user },
      scope: { relationTo: 'posts', value: ids.post },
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
  // Anybody reads published posts; holders of posts:read read the rest, within their scopes.
  read: scoped.anyOf(() => ({ status: { equals: 'published' } }), scoped.can('posts:read')),
  // Both must hold: the capability, and the post is not locked.
  update: scoped.allOf(scoped.can('posts:update'), () => ({ locked: { not_equals: true } })),
}

// --- Admin panel -------------------------------------------------------------------

export const adminPanel: Pick<CollectionConfig, 'access' | 'admin'> = {
  access: {
    ...scoped.crud('posts'),
    // Who may open the admin panel at all (set this on the admin user collection).
    admin: scoped.adminAccess('posts:read', { anyScope: true }),
  },
  // Hides the collection from the navigation. It does not protect anything.
  admin: { hidden: scoped.hidden('posts:read') },
}

export type Capability = InferCapability<typeof scoped>
