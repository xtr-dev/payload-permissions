// How the host of the upgrade test adds the plugin to its Payload config. Both the old
// version and the build load this file, so it uses only what both export.
//
// The host is a small publishing tool: a post belongs to a team, teams are a scope type
// and a group type (a grant held by a team is held by its members), posts can be shared
// one by one, and pages are closed to everyone without a capability.
import { definePermissions, permissionsPlugin } from '@xtr-dev/payload-permissions'

export default () => {
  const perms = definePermissions({
    collections: {
      pages: ['read', 'update'],
      posts: {
        actions: ['read', 'create', 'update', 'delete', 'publish'],
        creatorCapabilities: ['posts:read', 'posts:update'],
        documentGrants: true,
        scopedBy: { team: 'team' },
      },
    },
    custom: ['reports:export'],
    groups: { team: { collection: 'teams', userField: 'teams' } },
    scopes: { team: { collection: 'teams' } },
  })

  return {
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [
          { name: 'name', type: 'text' },
          // Membership of the group type `team`.
          { name: 'teams', type: 'relationship', hasMany: true, relationTo: 'teams' },
        ],
      },
      { slug: 'teams', fields: [{ name: 'name', type: 'text' }] },
      {
        slug: 'posts',
        access: perms.crud('posts'),
        fields: [
          { name: 'title', type: 'text' },
          { name: 'team', type: 'relationship', relationTo: 'teams' },
          // Only holders of posts:publish on the post set this field.
          { name: 'published', type: 'checkbox', access: { create: perms.canField('posts:publish'), update: perms.canField('posts:publish') } },
        ],
      },
      { slug: 'pages', fields: [{ name: 'title', type: 'text' }] },
    ],
    plugins: [
      permissionsPlugin(perms, {
        defaultRole: 'member',
        enforce: ['pages'],
        firstUserRole: 'admin',
        systemRoles: [
          { capabilities: ['*'], key: 'admin', label: 'Administrator', protected: true },
          { capabilities: ['posts:read', 'posts:create', 'posts:update', 'posts:delete', 'posts:publish'], key: 'editor', label: 'Editor' },
          { capabilities: [], key: 'member', label: 'Member' },
        ],
      }),
    ],
  }
}
