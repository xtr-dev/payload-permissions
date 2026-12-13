/**
 * The code block of docs/recipes.md "With `@payloadcms/plugin-multi-tenant`".
 * tests/multiTenant.spec.ts builds a config from it and checks what each user reads.
 * When the block changes in the page, change it here too.
 */
import type { CollectionConfig, Plugin } from 'payload'

import { multiTenantPlugin } from '@payloadcms/plugin-multi-tenant'

import { definePermissions, permissionsPlugin } from '../../src/index.js'

export const perms = definePermissions({
  scopes: { tenant: { collection: 'tenants' } },
  collections: {
    // `tenant` is the field that the multi-tenant plugin adds to the collection.
    pages: { actions: ['read', 'create', 'update', 'delete'], scopedBy: { tenant: 'tenant' } },
  },
})

export const Pages: CollectionConfig = {
  slug: 'pages',
  // Multi-tenant wraps these functions, so its tenant rule and the capability both apply.
  access: perms.crud('pages'),
  fields: [{ name: 'title', type: 'text' }],
}

// `plugins` of the Payload config.
export const tenantPlugins: Plugin[] = [
  // First, because it adds the `tenant` field that `scopedBy` names.
  multiTenantPlugin({
    collections: { pages: {} },
    userHasAccessToAllTenants: (user) => perms.userIsSuperUser(user),
  }),
  permissionsPlugin(perms, {
    systemRoles: [
      { capabilities: ['*'], key: 'admin', protected: true },
      { capabilities: ['pages:read'], key: 'reader' },
    ],
  }),
]
