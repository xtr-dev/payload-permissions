import type { CollectionConfig, Config, Payload } from 'payload'

import { multiTenantPlugin } from '@payloadcms/plugin-multi-tenant'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { BasePayload, buildConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { definePermissions, permissionsPlugin } from '../src/index.js'
import { severalInstances } from './helpers/app.js'
import { Pages, perms, tenantPlugins } from './recipes/multiTenant.js'

/**
 * The plugin next to `@payloadcms/plugin-multi-tenant`, as docs/recipes.md sets the two
 * up: multi-tenant listed first, `perms.crud` in the collection's own access, and the
 * tenant as a scope. A user then needs both to read a page: to be in the page's tenant,
 * which multi-tenant checks, and to hold `pages:read` there, which this plugin checks.
 */

type ID = number | string
type Doc = { id: ID } & Record<string, unknown>

/**
 * The collections of one config. Multi-tenant adds its fields to the collection objects it
 * is given, so each config built here gets objects of its own.
 */
const collections = (pages: CollectionConfig = Pages): CollectionConfig[] => [
  { slug: 'users', auth: true, fields: [] },
  { slug: 'tenants', fields: [{ name: 'name', type: 'text' }] },
  { ...pages, fields: [...pages.fields] },
]

const base = (name: string): Pick<Config, 'db' | 'secret' | 'typescript'> => ({
  db: testDatabaseAdapter({ name }),
  secret: 'test-secret-key',
  typescript: { autoGenerate: false },
})

/** Two tenants with one page each, and helpers to make users and read pages as them. */
const seed = async (payload: Payload) => {
  const create = (collection: string, data: object) => payload.create({ collection, data }) as Promise<Doc>
  const one = await create('tenants', { name: 'One' })
  const two = await create('tenants', { name: 'Two' })
  await create('pages', { tenant: one.id, title: 'Page of One' })
  await create('pages', { tenant: two.id, title: 'Page of Two' })
  const roleID = async (key: string) =>
    (await payload.find({ collection: 'roles', where: { key: { equals: key } } })).docs[0].id
  let count = 0
  /** Creates a user and returns it as a request would carry it, with the computed fields. */
  const user = async (data: object) => {
    const { id } = await create('users', { email: `user${++count}@example.com`, password: 'test-password', ...data })
    return { ...(await payload.findByID({ id, collection: 'users', depth: 0 })), collection: 'users' }
  }
  const grant = (holder: Doc, tenant: Doc) =>
    create('permission-grants', {
      capabilities: ['pages:read'],
      holder: { relationTo: 'users', value: holder.id },
      scope: { relationTo: 'tenants', value: tenant.id },
    })
  const titles = async (as: Doc) =>
    (await payload.find({ collection: 'pages', overrideAccess: false, sort: 'title', user: as })).docs.map(
      (page) => page.title,
    )
  return { grant, one, roleID, titles, two, user }
}

describe('with @payloadcms/plugin-multi-tenant, set up as in docs/recipes.md', () => {
  let payload: Payload
  let app: Awaited<ReturnType<typeof seed>>

  beforeAll(async () => {
    payload = await new BasePayload().init({
      config: await buildConfig({ ...base('multi-tenant'), collections: collections(), plugins: tenantPlugins }),
    })
    app = await seed(payload)
  }, 120_000)

  afterAll(async () => {
    await payload.db.destroy?.()
  })

  it('a member of a tenant with a grant in that tenant reads its pages', async () => {
    const member = await app.user({ tenants: [{ tenant: app.one.id }] })
    await app.grant(member, app.one)
    expect(await app.titles(member)).toEqual(['Page of One'])
  })

  it('a grant in a tenant the user is not a member of gives nothing', async () => {
    const member = await app.user({ tenants: [{ tenant: app.one.id }] })
    await app.grant(member, app.two)
    expect(await app.titles(member)).toEqual([])
  })

  it('a member of a tenant without the capability is refused', async () => {
    const member = await app.user({ tenants: [{ tenant: app.one.id }] })
    await expect(app.titles(member)).rejects.toThrow(/not allowed/i)
  })

  it('a role held everywhere counts only in the tenants the user is a member of', async () => {
    const reader = await app.user({ roles: [await app.roleID('reader')], tenants: [{ tenant: app.one.id }] })
    expect(await app.titles(reader)).toEqual(['Page of One'])
  })

  it('a super user reads every tenant through userHasAccessToAllTenants, without being a member', async () => {
    const admin = await app.user({ roles: [await app.roleID('admin')] })
    expect(await app.titles(admin)).toEqual(['Page of One', 'Page of Two'])
  })
})

describe('with @payloadcms/plugin-multi-tenant, set up in the two ways docs/recipes.md warns against', () => {
  it('this plugin listed first fails to build, because the tenant field is not there yet', async () => {
    await expect(
      buildConfig({
        ...base('multi-tenant-order'),
        collections: collections(),
        plugins: [...tenantPlugins].reverse(),
      }),
    ).rejects.toThrow('"pages" has no field "tenant" at its top level')
  })

  // A second Payload instance in this process, which the MongoDB adapter of older
  // Payload versions cannot hold.
  it.skipIf(!severalInstances)('enforce on a tenant collection replaces the tenant rule', async () => {
    const enforced = definePermissions({ collections: { pages: ['read'] } })
    const payload = await new BasePayload().init({
      config: await buildConfig({
        ...base('multi-tenant-enforce'),
        collections: collections({ slug: 'pages', fields: [{ name: 'title', type: 'text' }] }),
        plugins: [
          multiTenantPlugin({ collections: { pages: {} } }),
          permissionsPlugin(enforced, {
            enforce: ['pages'],
            systemRoles: [
              { capabilities: ['*'], key: 'admin', protected: true },
              { capabilities: ['pages:read'], key: 'reader' },
            ],
          }),
        ],
      }),
    })
    try {
      const app = await seed(payload)
      const reader = await app.user({ roles: [await app.roleID('reader')], tenants: [{ tenant: app.one.id }] })
      expect(await app.titles(reader)).toEqual(['Page of One', 'Page of Two'])
    } finally {
      await payload.db.destroy?.()
    }
  })
})
