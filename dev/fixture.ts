import type { CollectionConfig } from 'payload'

import type { PermissionsPluginOptions } from '../src/index.js'

import { definePermissions } from '../src/index.js'

/**
 * The permission model of the dev app, which the test suite runs against as well. It is
 * a function because a permissions object is bound to one plugin call: each test file
 * that needs other plugin options builds its own.
 *
 * The app is a small publishing tool:
 * - `organisations` and `teams` are scope types. A post belongs to a team and to an
 *   organisation, and can also be shared one by one (`documentGrants`).
 * - `workspaces` and `folders` are containers. A document sits in a workspace and in a
 *   folder; `ancestors` lists the folders above its own, so that a grant on a folder
 *   reaches the documents in the folders below it.
 * - `teams` is also a group type: a grant held by a team is held by its members.
 */
export const createFixture = () => {
  const perms = definePermissions({
    collections: {
      documents: {
        actions: ['read', 'create', 'update', 'delete'],
        scopedBy: { folder: ['folder', 'ancestors'], workspace: 'workspace' },
      },
      pages: ['read', 'update'],
      posts: {
        actions: ['read', 'create', 'update', 'delete', 'publish'],
        creatorCapabilities: ['posts:read', 'posts:update'],
        documentGrants: true,
        scopedBy: { organisation: 'organisation', team: 'team' },
      },
      teams: ['read', 'update'],
    },
    custom: ['reports:export', 'admin:access'],
    groups: { team: { collection: 'teams', userField: 'teams' } },
    scopes: {
      folder: { collection: 'folders' },
      organisation: { collection: 'organisations' },
      team: { collection: 'teams' },
      workspace: { collection: 'workspaces' },
    },
  })

  const collections: CollectionConfig[] = [
    {
      slug: 'users',
      admin: { useAsTitle: 'email' },
      auth: true,
      fields: [
        { name: 'name', type: 'text' },
        // Membership of the group type `team`. Who may change it decides who receives
        // what the teams hold, so only grant managers may.
        {
          name: 'teams',
          type: 'relationship',
          access: {
            create: perms.canField('permissions:manage-grants'),
            update: perms.canField('permissions:manage-grants'),
          },
          hasMany: true,
          relationTo: 'teams',
        },
      ],
    },
    // A second auth collection that the plugin is not told about: its users hold nothing.
    { slug: 'customers', auth: true, fields: [] },
    { slug: 'organisations', fields: [{ name: 'name', type: 'text' }] },
    {
      slug: 'teams',
      access: perms.crud('teams'),
      admin: { hidden: perms.hidden('teams:read'), useAsTitle: 'name' },
      fields: [
        { name: 'name', type: 'text' },
        { name: 'budget', type: 'number', access: { read: perms.canField('teams:update') } },
      ],
    },
    { slug: 'workspaces', fields: [{ name: 'name', type: 'text' }] },
    {
      slug: 'folders',
      fields: [
        { name: 'name', type: 'text' },
        { name: 'parent', type: 'relationship', relationTo: 'folders' },
      ],
    },
    {
      slug: 'posts',
      access: perms.crud('posts'),
      admin: { hidden: perms.hidden('posts:read'), useAsTitle: 'title' },
      fields: [
        { name: 'title', type: 'text' },
        { name: 'team', type: 'relationship', relationTo: 'teams' },
        { name: 'organisation', type: 'relationship', relationTo: 'organisations' },
        // Readable and writable only by those who may update the post it is on.
        {
          name: 'internalNotes',
          type: 'text',
          access: {
            create: perms.canField('posts:update'),
            read: perms.canField('posts:update'),
            update: perms.canField('posts:update'),
          },
        },
        // A custom action of the collection, checked on the document at hand.
        {
          name: 'published',
          type: 'checkbox',
          access: { create: perms.canField('posts:publish'), update: perms.canField('posts:publish') },
        },
      ],
    },
    {
      slug: 'documents',
      access: perms.crud('documents'),
      fields: [
        { name: 'title', type: 'text' },
        { name: 'workspace', type: 'relationship', relationTo: 'workspaces' },
        { name: 'folder', type: 'relationship', relationTo: 'folders' },
        // Filled from `folder` on every write, never by the client: the folders above
        // the document's own. A grant on any of them covers the document.
        {
          name: 'ancestors',
          type: 'relationship',
          access: { create: () => false, update: () => false },
          hasMany: true,
          hooks: {
            beforeChange: [
              async ({ data, originalDoc, req }) => {
                const ancestors: Array<number | string> = []
                let current: unknown = data?.folder ?? originalDoc?.folder
                // The depth limit ends the walk if folders were ever made to form a loop.
                for (let depth = 0; current && depth < 20; depth++) {
                  const folder = await req.payload.findByID({
                    id: typeof current === 'object' ? (current as { id: number | string }).id : (current as number | string),
                    collection: 'folders',
                    depth: 0,
                    disableErrors: true,
                    req,
                  })
                  current = folder?.parent
                  if (current) {
                    ancestors.push(typeof current === 'object' ? (current as { id: number | string }).id : (current as number | string))
                  }
                }
                return ancestors
              },
            ],
          },
          relationTo: 'folders',
        },
      ],
    },
    // Set by `enforce` in the plugin options, not here.
    { slug: 'pages', fields: [{ name: 'title', type: 'text' }] },
    // Readable by every logged-in user, with a relationship to a post: what a reader of
    // a comment sees of the post is decided by the post's own access.
    {
      slug: 'comments',
      access: { read: ({ req }) => Boolean(req.user) },
      fields: [
        { name: 'text', type: 'text' },
        { name: 'post', type: 'relationship', relationTo: 'posts' },
      ],
    },
  ]

  const pluginOptions = {
    defaultRole: 'member',
    enforce: ['pages'],
    systemRoles: [
      { capabilities: ['*'], key: 'admin', label: 'Administrator', protected: true },
      {
        capabilities: ['posts:read', 'posts:create', 'posts:update', 'posts:delete', 'posts:publish'],
        key: 'editor',
        label: 'Editor',
      },
      { capabilities: ['posts:read'], codeOwned: true, key: 'viewer', label: 'Viewer' },
      { capabilities: [], key: 'member', label: 'Member' },
    ],
  } satisfies PermissionsPluginOptions<Capability, Scope>

  type Capability = (typeof perms.capabilities)[number] | '*'
  type Scope = 'folder' | 'organisation' | 'team' | 'workspace'

  return { collections, perms, pluginOptions }
}
