import type { CollectionConfig } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig } from 'payload'
import { describe, expect, it } from 'vitest'

import { definePermissions, permissionsPlugin } from '../src/index.js'

/**
 * A localised relationship field holds a value per locale, so a document could be in
 * one team in English and in another in Dutch. The rules for scopes and groups read one
 * value, and what a holder reads and writes would depend on the locale of the request.
 * The plugin refuses such a field when the config is built.
 */
const localization = { defaultLocale: 'en', locales: ['en', 'nl'] }
const base: CollectionConfig[] = [
  { slug: 'users', auth: true, fields: [] },
  { slug: 'teams', fields: [{ name: 'name', type: 'text' }] },
]
const build = (perms: ReturnType<typeof definePermissions>, collections: CollectionConfig[]) =>
  buildConfig({
    collections,
    db: testDatabaseAdapter({ name: 'localized' }),
    localization,
    plugins: [permissionsPlugin(perms)],
    secret: 'test-secret-key',
    typescript: { autoGenerate: false },
  })

describe('a localised field in the permission model', () => {
  it('is refused as a scope field', async () => {
    const perms = definePermissions({
      collections: { notes: { actions: ['read', 'update'], scopedBy: { team: 'team' } } },
      scopes: { team: { collection: 'teams' } },
    })
    await expect(
      build(perms as never, [
        ...base,
        { slug: 'notes', fields: [{ name: 'team', type: 'relationship', localized: true, relationTo: 'teams' }] },
      ]),
    ).rejects.toThrow('permissionsPlugin: the field "team" of "notes" (scopedBy team) cannot be localized.')
  })

  it('is refused as the membership field of a group, on the user and on the group', async () => {
    const onUser = definePermissions({
      groups: { team: { collection: 'teams', userField: 'teams' } },
      scopes: { team: { collection: 'teams' } },
    })
    await expect(
      build(onUser as never, [
        {
          slug: 'users',
          auth: true,
          fields: [{ name: 'teams', type: 'relationship', hasMany: true, localized: true, relationTo: 'teams' }],
        },
        base[1],
      ]),
    ).rejects.toThrow('permissionsPlugin: the field "teams" of "users" (userField of a group) cannot be localized.')
    const onGroup = definePermissions({
      groups: { team: { collection: 'teams', membersField: 'members' } },
      scopes: { team: { collection: 'teams' } },
    })
    await expect(
      build(onGroup as never, [
        base[0],
        {
          slug: 'teams',
          fields: [{ name: 'members', type: 'relationship', hasMany: true, localized: true, relationTo: 'users' }],
        },
      ]),
    ).rejects.toThrow('permissionsPlugin: the field "members" of "teams" (membersField of a group) cannot be localized.')
  })

  it('is accepted next to a scope field that is not localised', async () => {
    const perms = definePermissions({
      collections: { notes: { actions: ['read', 'update'], scopedBy: { team: 'team' } } },
      scopes: { team: { collection: 'teams' } },
    })
    await expect(
      build(perms as never, [
        ...base,
        {
          slug: 'notes',
          fields: [
            { name: 'title', type: 'text', localized: true },
            { name: 'team', type: 'relationship', relationTo: 'teams' },
          ],
        },
      ]),
    ).resolves.toBeDefined()
  })
})
