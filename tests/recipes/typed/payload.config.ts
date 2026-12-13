/**
 * The config from which payload-types.ts in this folder is generated: the application of
 * docs/guards.md "Public sign-up", with a `customers` collection next to `users`.
 */
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import path from 'path'
import { buildConfig } from 'payload'
import { fileURLToPath } from 'url'

import { definePermissions, permissionsPlugin } from '../../../src/index.js'
import { Customers } from './signUp.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

const perms = definePermissions({ collections: { posts: ['read'] } })

export default buildConfig({
  collections: [
    { slug: 'users', auth: true, fields: [] },
    Customers,
    { slug: 'posts', access: perms.crud('posts'), fields: [{ name: 'title', type: 'text' }] },
  ],
  db: sqliteAdapter({ client: { url: 'file:./recipes-typed.db' } }),
  plugins: [
    permissionsPlugin(perms, {
      defaultRole: 'customer',
      systemRoles: [
        { capabilities: ['*'], key: 'admin', protected: true },
        { capabilities: ['posts:read'], key: 'customer' },
      ],
      userCollections: ['users', 'customers'],
    }),
  ],
  secret: 'not-used-the-config-is-only-read-for-its-types',
  typescript: { outputFile: path.resolve(dirname, 'payload-types.ts') },
})
