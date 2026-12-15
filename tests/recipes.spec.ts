import type { Access, SanitizedCollectionConfig } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { BasePayload, buildConfig } from 'payload'
import { describe, expect, it } from 'vitest'

import {
  grantInTeam,
  letMembersReadTheirTeam,
  quickStart,
  scoped,
  scopedConfig,
  sharePost,
  shareWorkspace,
} from './recipes/readme.js'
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
    // The host's own config function guards writes to categories and keeps the ecommerce
    // plugin's rule for reading them, which `enforce` would have replaced.
    expect(await refusesAnonymous(collection('categories').access.create)).toBe(true)
    expect(collection('categories').access.read).not.toBe(collection('coupons').access.read)
    expect(collection('categories').access.read.constructor.name).not.toBe('AsyncFunction')
  })
})

describe('the examples of the README', () => {
  it('build, and the grants give a team lead the team, a team member the workspace and a user the post', async () => {
    await buildConfig({
      ...quickStart,
      db: testDatabaseAdapter({ name: 'readme-quick' }),
      secret: 'test-secret-key',
      typescript: { autoGenerate: false },
    })
    const payload = await new BasePayload().init({
      config: await buildConfig({
        ...scopedConfig,
        db: testDatabaseAdapter({ name: 'readme-scoped' }),
        secret: 'test-secret-key',
        typescript: { autoGenerate: false },
      }),
    })
    try {
      const create = (collection: string, data: object) =>
        payload.create({ collection, data }) as Promise<{ id: number | string } & Record<string, unknown>>
      const team = await create('teams', { name: 'Web' })
      const workspace = await create('workspaces', { name: 'Handbook' })
      const other = await create('workspaces', { name: 'Finance' })
      await create('documents', { title: 'Welcome', workspace: workspace.id })
      await create('documents', { title: 'Budget', workspace: other.id })
      const post = await create('posts', { title: 'Draft', team: team.id })
      await create('posts', { title: 'Other' })
      const member = await create('users', { email: 'member@example.com', password: 'test-password', teams: [team.id] })
      const guest = await create('users', { email: 'guest@example.com', password: 'test-password' })
      const lead = await create('users', { email: 'lead@example.com', password: 'test-password' })
      const otherTeam = await create('teams', { name: 'Print' })
      const foreign = await create('posts', { title: 'Foreign', team: otherTeam.id })
      const { docs: [editorRole] } = await payload.find({ collection: 'roles', where: { key: { equals: 'editor' } } })
      await grantInTeam(payload, lead.id, team.id, editorRole.id)
      await sharePost(payload, guest.id, post.id)
      await shareWorkspace(payload, team.id, workspace.id)

      const as = async (user: { id: number | string }) => ({
        overrideAccess: false,
        user: { ...(await payload.findByID({ id: user.id, collection: 'users', depth: 0 })), collection: 'users' },
      })
      const titles = async (collection: string, user: { id: number | string }) =>
        (await payload.find({ collection, ...(await as(user)) })).docs.map((doc) => doc.title)
      expect(await titles('documents', member)).toEqual(['Welcome'])
      // "Groups as holders": a member reads the team only after the team holds a grant on itself.
      await expect(payload.findByID({ id: team.id, collection: 'teams', ...(await as(member)) })).rejects.toThrow(/not allowed/i)
      await letMembersReadTheirTeam(payload, team.id)
      expect((await payload.findByID({ id: team.id, collection: 'teams', ...(await as(member)) })).name).toBe('Web')
      await expect(payload.findByID({ id: otherTeam.id, collection: 'teams', ...(await as(member)) })).rejects.toThrow(/not found|not allowed/i)
      // The scoped example declares only read and update on teams and workspaces.
      await expect(payload.create({ collection: 'workspaces', data: { name: 'Mine' }, ...(await as(member)) })).rejects.toThrow(/not allowed/i)
      await expect(payload.delete({ id: team.id, collection: 'teams', ...(await as(lead)) })).rejects.toThrow(/not allowed/i)
      expect(await titles('posts', guest)).toEqual(['Draft'])
      await expect(titles('documents', guest)).rejects.toThrow(/not allowed/i)
      await expect(titles('posts', member)).rejects.toThrow(/not allowed/i)
      // The table under "Rights within a team" in the README.
      expect(await titles('posts', lead)).toEqual(['Draft'])
      await expect(payload.findByID({ id: foreign.id, collection: 'posts', ...(await as(lead)) })).rejects.toThrow(/not found/i)
      await expect(payload.update({ id: foreign.id, collection: 'posts', data: { title: 'x' }, ...(await as(lead)) })).rejects.toThrow(/not allowed/i)
      const created = await payload.create({ collection: 'posts', data: { team: team.id, title: 'Mine' }, ...(await as(lead)) })
      expect(created.title).toBe('Mine')
      await expect(payload.create({ collection: 'posts', data: { title: 'Nowhere' }, ...(await as(lead)) })).rejects.toThrow(/where you hold this capability: "posts:create"/)
      await expect(payload.create({ collection: 'posts', data: { team: otherTeam.id, title: 'Elsewhere' }, ...(await as(lead)) })).rejects.toThrow(/not allowed/i)
      await expect(payload.update({ id: post.id, collection: 'posts', data: { team: otherTeam.id }, ...(await as(lead)) })).rejects.toThrow(/not allowed|where you hold/i)
      expect((await payload.findByID({ id: team.id, collection: 'teams', ...(await as(lead)) })).name).toBe('Web')
      expect(await scoped.has({ payload, user: (await as(guest)).user }, 'posts:read', { doc: post })).toBe(true)
      expect(await scoped.has({ payload, user: (await as(guest)).user }, 'posts:update', { doc: post })).toBe(false)
    } finally {
      await payload.db.destroy?.()
    }
  })
})
