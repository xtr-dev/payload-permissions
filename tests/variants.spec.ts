import type { Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { BasePayload, buildConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { definePermissions, permissionsPlugin } from '../src/index.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

const stop = async (payload: Payload | undefined) => {
  const closable = payload as unknown as { destroy?: () => Promise<void> } | undefined
  await (closable?.destroy ? closable.destroy() : payload?.db.destroy?.())
}
const ids = (docs: Array<{ id: ID }>) => docs.map((doc) => String(doc.id)).sort()

describe('groups whose members are listed on the group, or come from a function', () => {
  // `crews` list their members in a field of their own. `clubs` have no stored
  // membership: the host decides it, here from the user's name.
  const clubOf = (user: Record<string, unknown>, clubs: Doc[]) =>
    clubs.filter((club) => typeof user.name === 'string' && user.name.endsWith(`@${club.name}`)).map((club) => club.id)
  let clubs: Doc[] = []

  const perms = definePermissions({
    collections: { notes: { actions: ['read', 'update'], scopedBy: { project: 'project' } } },
    groups: {
      club: {
        collection: 'clubs',
        groupsOf: ({ user }) => clubOf(user, clubs),
        membersOf: async ({ groupIDs, payload }) => {
          const { docs } = await payload.find({ collection: 'users', pagination: false })
          return docs.filter((user) => clubOf(user, clubs).some((id) => groupIDs.includes(id))).map((user) => user.id)
        },
      },
      crew: { collection: 'crews', membersField: 'members' },
    },
    scopes: { project: { collection: 'projects' } },
  })

  let payload: Payload
  let project: Doc, other: Doc, crew: Doc, club: Doc
  let crewMember: Doc, clubMember: Doc, outsider: Doc
  let note: Doc

  beforeAll(async () => {
    const config = await buildConfig({
      collections: [
        { slug: 'users', auth: true, fields: [{ name: 'name', type: 'text' }] },
        { slug: 'projects', fields: [{ name: 'name', type: 'text' }] },
        {
          slug: 'crews',
          fields: [
            { name: 'name', type: 'text' },
            { name: 'members', type: 'relationship', hasMany: true, relationTo: 'users' },
          ],
        },
        { slug: 'clubs', fields: [{ name: 'name', type: 'text' }] },
        {
          slug: 'notes',
          access: perms.crud('notes'),
          fields: [
            { name: 'text', type: 'text' },
            { name: 'project', type: 'relationship', relationTo: 'projects' },
          ],
        },
      ],
      db: testDatabaseAdapter({ name: 'variants-groups' }),
      plugins: [permissionsPlugin(perms)],
      secret: 'test-secret-key',
      typescript: { autoGenerate: false },
    })
    payload = await new BasePayload().init({ config })
    const create = (collection: string, data: object) => payload.create({ collection, data }) as Promise<Doc>
    const user = (name: string) => create('users', { name, email: `${name.replace('@', '.')}@example.com`, password: 'test-password' })
    project = await create('projects', { name: 'P' })
    other = await create('projects', { name: 'Q' })
    crewMember = await user('crew-member')
    outsider = await user('outsider')
    club = await create('clubs', { name: 'chess' })
    clubs = [club]
    clubMember = await user('player@chess')
    crew = await create('crews', { name: 'C', members: [crewMember.id] })
    note = await create('notes', { project: project.id, text: 'hello' })
    await create('notes', { project: other.id, text: 'elsewhere' })
    const share = (holder: Doc, collection: string, capabilities: string[]) =>
      create('permission-grants', {
        capabilities,
        holder: { relationTo: collection, value: holder.id },
        scope: { relationTo: 'projects', value: project.id },
      })
    await share(crew, 'crews', ['notes:read'])
    await share(club, 'clubs', ['notes:read', 'notes:update'])
  })
  afterAll(() => stop(payload))

  const read = (user: Doc) =>
    payload.find({ collection: 'notes', overrideAccess: false, user: { ...user, collection: 'users' } })

  it('gives the members what the group holds and others nothing', async () => {
    expect(ids((await read(crewMember)).docs)).toEqual(ids([note]))
    expect(ids((await read(clubMember)).docs)).toEqual(ids([note]))
    await expect(read(outsider)).rejects.toThrow(/not allowed/i)
    const context = (user: Doc) => ({ payload, user: { ...user, collection: 'users' } })
    expect(await perms.has(context(clubMember), 'notes:update', { scope: { project: project.id } })).toBe(true)
    expect(await perms.has(context(crewMember), 'notes:update', { scope: { project: project.id } })).toBe(false)
    expect(await perms.has(context(crewMember), 'notes:read', { scope: { project: other.id } })).toBe(false)
    expect(await perms.has(context(crewMember), 'notes:read')).toBe(false)
  })

  it('takes it away from somebody removed from the group', async () => {
    await payload.update({ id: crew.id, collection: 'crews', data: { members: [] } })
    await expect(read(crewMember)).rejects.toThrow(/not allowed/i)
    await payload.update({ id: crew.id, collection: 'crews', data: { members: [crewMember.id, outsider.id] } })
    expect(ids((await read(crewMember)).docs)).toEqual(ids([note]))
    expect(ids((await read(outsider)).docs)).toEqual(ids([note]))
    await payload.update({ id: crew.id, collection: 'crews', data: { members: [crewMember.id] } })
  })

  it('finds the members of both kinds of group among the holders in the scope', async () => {
    const where = await perms.usersWhere(payload, 'notes:read', { scope: { project: project.id } })
    expect(ids((await payload.find({ collection: 'users', pagination: false, where })).docs)).toEqual(ids([crewMember, clubMember]))
    const updaters = await perms.usersWhere(payload, 'notes:update', { scope: { project: project.id } })
    expect(ids((await payload.find({ collection: 'users', pagination: false, where: updaters })).docs)).toEqual(ids([clubMember]))
    const elsewhere = await perms.usersWhere(payload, 'notes:read', { scope: { project: other.id } })
    expect((await payload.find({ collection: 'users', pagination: false, where: elsewhere })).docs).toEqual([])
  })
})

describe('grants from the host\'s own memberships, without the grants collection', () => {
  const perms = definePermissions({
    collections: { notes: { actions: ['read', 'update'], scopedBy: { project: 'project' } } },
    custom: ['reports:export'],
    scopes: { project: { collection: 'projects' } },
  })

  let payload: Payload
  let project: Doc, other: Doc, member: Doc, lead: Doc, outsider: Doc, visitor: Doc, note: Doc

  beforeAll(async () => {
    const config = await buildConfig({
      collections: [
        { slug: 'users', auth: true, fields: [] },
        // A second kind of account that can hold roles and grants as well.
        { slug: 'visitors', auth: true, fields: [] },
        { slug: 'projects', fields: [{ name: 'name', type: 'text' }] },
        {
          slug: 'memberships',
          fields: [
            { name: 'user', type: 'relationship', relationTo: 'users', required: true },
            { name: 'project', type: 'relationship', relationTo: 'projects', required: true },
            { name: 'role', type: 'text', required: true },
          ],
        },
        {
          slug: 'notes',
          access: perms.crud('notes'),
          fields: [
            { name: 'text', type: 'text' },
            { name: 'project', type: 'relationship', relationTo: 'projects' },
          ],
        },
      ],
      db: testDatabaseAdapter({ name: 'variants-resolver' }),
      plugins: [
        permissionsPlugin(perms, {
          grantResolvers: [
            {
              grantsFor: async ({ payload: instance, user }) => {
                if (user.collection !== 'users') {
                  return []
                }
                const { docs } = await instance.find({ collection: 'memberships', depth: 0, pagination: false, where: { user: { equals: user.id } } })
                return [
                  ...docs.map((membership) => ({ roles: [membership.role as string], scope: { project: membership.project as ID } })),
                  // Grants a resolver gets wrong must not widen into global ones.
                  { capabilities: ['reports:export' as const], scope: { galaxy: 1 } as never },
                  { capabilities: ['reports:export' as const], scope: { collection: 'users', id: user.id } },
                ]
              },
              holders: async ({ payload: instance, roleKeys, scope }) => {
                if (!scope || scope.collection !== 'projects') {
                  return []
                }
                const { docs } = await instance.find({
                  collection: 'memberships',
                  depth: 0,
                  pagination: false,
                  where: { and: [{ project: { equals: scope.id } }, { role: { in: roleKeys } }] },
                })
                return docs.map((membership) => membership.user as ID)
              },
            },
          ],
          grants: false,
          systemRoles: [
            { capabilities: ['notes:read'], key: 'member' },
            { capabilities: ['notes:read', 'notes:update'], key: 'lead' },
          ],
          userCollections: ['users', 'visitors'],
        }),
      ],
      secret: 'test-secret-key',
      typescript: { autoGenerate: false },
    })
    payload = await new BasePayload().init({ config })
    const create = (collection: string, data: object) => payload.create({ collection, data }) as Promise<Doc>
    const user = (name: string, collection = 'users') => create(collection, { email: `${name}@example.com`, password: 'test-password' })
    project = await create('projects', { name: 'P' })
    other = await create('projects', { name: 'Q' })
    member = await user('member')
    lead = await user('lead')
    outsider = await user('outsider')
    visitor = await user('visitor', 'visitors')
    note = await create('notes', { project: project.id, text: 'hello' })
    await create('notes', { project: other.id, text: 'elsewhere' })
    await create('memberships', { project: project.id, role: 'member', user: member.id })
    await create('memberships', { project: project.id, role: 'lead', user: lead.id })
  })
  afterAll(() => stop(payload))

  const as = (user: Doc, collection = 'users') => ({ overrideAccess: false, user: { ...user, collection } }) as const

  it('adds no grants collection', () => {
    expect(payload.config.collections.map((collection) => collection.slug)).not.toContain('permission-grants')
  })

  it('checks against the resolved grants, scope and all', async () => {
    expect(ids((await payload.find({ collection: 'notes', ...as(member) })).docs)).toEqual(ids([note]))
    await expect(payload.update({ id: note.id, collection: 'notes', data: { text: 'x' }, ...as(member) })).rejects.toThrow()
    await payload.update({ id: note.id, collection: 'notes', data: { text: 'hello' }, ...as(lead) })
    await expect(payload.update({ id: note.id, collection: 'notes', data: { project: other.id }, ...as(lead) })).rejects.toThrow()
    await expect(payload.find({ collection: 'notes', ...as(outsider) })).rejects.toThrow(/not allowed/i)
  })

  it('ignores a resolver grant with a scope it cannot place, and never makes it global', async () => {
    const snapshot = await perms.snapshot({ payload, user: { ...member, collection: 'users' } })
    expect(snapshot.global).toEqual([])
    expect(Object.keys(snapshot.scopes)).toEqual(['projects'])
    expect(await perms.has({ payload, user: { ...member, collection: 'users' } }, 'reports:export', { anyScope: true })).toBe(false)
  })

  it('keeps the users of two collections apart, also when their ids are equal', async () => {
    // On the SQL adapters the first visitor and the first user share an id.
    await payload.create({ collection: 'memberships', data: { project: other.id, role: 'lead', user: outsider.id } })
    await expect(payload.find({ collection: 'notes', ...as(visitor, 'visitors') })).rejects.toThrow(/not allowed/i)
    const visitorWithRole = await payload.update({
      id: visitor.id,
      collection: 'visitors',
      data: { capabilities: ['notes:read'] },
    })
    expect((await payload.find({ collection: 'notes', ...as(visitorWithRole as Doc, 'visitors') })).totalDocs).toBe(2)
    // With two user collections, a user object that does not say which it is from holds nothing.
    expect(await perms.has({ payload, user: { id: visitor.id, capabilities: ['notes:read'] } }, 'notes:read')).toBe(false)
    const where = await perms.usersWhere(payload, 'notes:read', { collection: 'visitors' })
    expect(ids((await payload.find({ collection: 'visitors', where })).docs)).toEqual(ids([visitor]))
  })

  it('asks the resolver who holds a capability in a scope', async () => {
    const where = await perms.usersWhere(payload, 'notes:update', { scope: { project: project.id } })
    expect(ids((await payload.find({ collection: 'users', pagination: false, where })).docs)).toEqual(ids([lead]))
  })
})
