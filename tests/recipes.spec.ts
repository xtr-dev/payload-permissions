import type { Access, SanitizedCollectionConfig } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig } from 'payload'
import { describe, expect, it } from 'vitest'

import { enforced, perms, plugins } from './recipes/siblings.js'

describe('recipes for the sibling plugins', () => {
  it('build into one config in which the declared collections are guarded', async () => {
    const config = await buildConfig({
      collections: [
        { slug: 'users', auth: true, fields: [] },
        // The ecommerce plugin's products point at an upload collection of this name.
        { slug: 'media', fields: [], upload: true },
      ],
      db: testDatabaseAdapter({ name: 'recipes' }),
      // Several siblings have rich text fields.
      editor: lexicalEditor(),
      plugins,
      secret: 'test-secret-key',
      typescript: { autoGenerate: false },
    })
    const collection = (slug: string) =>
      config.collections.find((candidate) => candidate.slug === slug) as SanitizedCollectionConfig
    const refusesAnonymous = async (access: Access) => (await access({ req: { payload: {}, user: null } as never })) === false

    // Every collection that was declared exists: no capability guards a collection
    // that a sibling renamed or no longer adds.
    for (const slug of perms.collections.keys()) {
      expect(collection(slug), slug).toBeDefined()
    }
    // Options that take an access function per operation carry the function through.
    for (const slug of ['invoices', 'payments', 'refunds', 'emails', 'email-templates', 'feature-flags', 'workflow-runs']) {
      expect(await refusesAnonymous(collection(slug).access.read), slug).toBe(true)
    }
    for (const slug of ['workflows', 'automation-triggers', 'automation-steps']) {
      expect(await refusesAnonymous(collection(slug).access.update), slug).toBe(true)
    }
    // `enforce` replaced the sibling's own functions on the collections it names.
    for (const slug of enforced) {
      expect(collection(slug).access.update.constructor.name, slug).toBe('AsyncFunction')
      expect(await refusesAnonymous(collection(slug).access.delete), slug).toBe(true)
    }
  })
})
