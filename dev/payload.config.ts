import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import sharp from 'sharp'
import { fileURLToPath } from 'url'

import { permissionsPlugin } from '../src/index.js'
import { createFixture } from './fixture.js'
import { seed } from './seed.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

// Payload's CLI looks for the admin folder below this directory, which is the
// repository root unless told otherwise.
if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

/** The one permissions object of the dev app. Pages import it for their server-side checks. */
export const { collections, perms, pluginOptions } = createFixture()

export default buildConfig({
  admin: {
    importMap: { baseDir: path.resolve(dirname) },
    user: 'users',
  },
  collections,
  db: sqliteAdapter({ client: { url: process.env.DATABASE_URI ?? `file:${path.resolve(dirname, 'dev.db')}` } }),
  editor: lexicalEditor(),
  onInit: seed,
  plugins: [permissionsPlugin(perms, { ...pluginOptions, firstUserRole: 'admin' })],
  secret: process.env.PAYLOAD_SECRET ?? 'dev-secret-not-for-production',
  sharp,
  typescript: { autoGenerate: false },
})
