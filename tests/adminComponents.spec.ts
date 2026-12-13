import type { CollectionConfig, Config, Field } from 'payload'

import { describe, expect, it } from 'vitest'

import { definePermissions, permissionsPlugin } from '../src/index.js'

/**
 * Which admin panel components the plugin puts on its three capability lists: the one on
 * a role, the one on a user and the one on a grant. The components themselves need the
 * admin panel around them and are looked at in a browser. This checks that each list
 * names them, because a list without the cell shows as JSON in list views.
 */

const perms = definePermissions({
  collections: { posts: ['read'] },
  scopes: { team: { collection: 'teams' } },
})

const build = (admin?: { capabilityPicker?: boolean }) => {
  const incoming: Config = {
    collections: [
      { slug: 'users', auth: true, fields: [] },
      { slug: 'teams', fields: [] },
      { slug: 'posts', fields: [] },
    ],
  } as unknown as Config
  const config = permissionsPlugin(perms, {
    admin,
    systemRoles: [{ capabilities: ['*'], key: 'admin', protected: true }],
  })(incoming)
  const capabilities = (slug: string): Field | undefined =>
    (config.collections as CollectionConfig[])
      .find((collection) => collection.slug === slug)
      ?.fields.find((field) => 'name' in field && field.name === 'capabilities')
  return ['roles', 'users', 'permission-grants'].map((slug) => capabilities(slug)?.admin?.components)
}

describe('the admin panel components of the capability lists', () => {
  it('each list has the picker as its field and a cell for list views', () => {
    for (const components of build()) {
      expect(components?.Cell).toBe('@xtr-dev/payload-permissions/admin#CapabilitiesCell')
      expect(components?.Field).toMatchObject({ path: '@xtr-dev/payload-permissions/admin#CapabilitiesField' })
    }
  })

  it('capabilityPicker: false leaves both out, so that no import map entry is needed', () => {
    for (const components of build({ capabilityPicker: false })) {
      expect(components).toBeUndefined()
    }
  })
})
