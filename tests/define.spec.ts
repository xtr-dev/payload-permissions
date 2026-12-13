import { describe, expect, it } from 'vitest'

import type { InferCapability } from '../src/index.js'

import { definePermissions, snapshotHas } from '../src/index.js'

describe('definePermissions', () => {
  const perms = definePermissions({
    collections: {
      notes: { actions: ['read', 'archive'], scopedBy: { project: 'project' } },
      tags: ['read', 'create'],
    },
    custom: ['reports:export'],
    scopes: { project: { collection: 'projects' } },
  })

  it('lists exactly the declared capabilities and the two of the plugin', () => {
    expect([...perms.capabilities].sort()).toEqual(
      [
        'notes:archive',
        'notes:read',
        'permissions:manage-grants',
        'permissions:manage-roles',
        'reports:export',
        'tags:create',
        'tags:read',
      ].sort(),
    )
  })

  it('builds access for create, read, update, delete and readVersions, whatever is declared', () => {
    // An undeclared action gets a function that closes the operation: Payload's default
    // for an operation without one is every logged-in user.
    const operations = ['create', 'delete', 'read', 'readVersions', 'update']
    expect(Object.keys(perms.crud('tags')).sort()).toEqual(operations)
    expect(Object.keys(perms.crud('notes')).sort()).toEqual(operations)
  })

  it('accepts declared capabilities and rejects others at compile time', () => {
    type Capability = InferCapability<typeof perms>
    const valid: Capability[] = ['notes:archive', 'tags:create', 'reports:export', '*']
    expect(valid).toHaveLength(4)
    // @ts-expect-error `update` is not a declared action of tags
    perms.can('tags:update')
    // @ts-expect-error a typo in a custom capability
    perms.canField('reports:exprot')
    // @ts-expect-error a collection that was not declared has no capabilities
    perms.can('users:read')
    // @ts-expect-error crud takes declared collections only
    expect(() => perms.crud('users')).toThrow(/not declared/)
  })

  it.each([
    ['a scope type that is not declared', () => definePermissions({ collections: { a: { actions: ['read'], scopedBy: { x: 'x' } as never } } })],
    ['one collection as two scope types', () => definePermissions({ scopes: { a: { collection: 'c' }, b: { collection: 'c' } } })],
    ['a capability declared twice', () => definePermissions({ collections: { a: ['read'] }, custom: ['a:read'] })],
    ['the wildcard as a custom capability', () => definePermissions({ custom: ['*'] })],
    ['creator capabilities without document grants', () => definePermissions({ collections: { a: { actions: ['read'], creatorCapabilities: ['a:read'] } } })],
    ['creator capabilities of another collection', () => definePermissions({ collections: { a: { actions: ['read'], creatorCapabilities: ['b:read'], documentGrants: true } } })],
    ['a group without a membership rule', () => definePermissions({ groups: { team: { collection: 'teams' } } })],
    ['a group with two membership rules', () => definePermissions({ groups: { team: { collection: 'teams', membersField: 'm', userField: 'u' } } })],
    ['a scope type named like a document reference', () => definePermissions({ scopes: { collection: { collection: 'c' } } })],
  ])('refuses %s', (_name, define) => {
    expect(define).toThrow(/definePermissions/)
  })

  it('refuses to be used without the plugin', async () => {
    await expect(perms.has({ payload: {} as never, user: { id: 1 } }, 'tags:read')).rejects.toThrow(
      /permissionsPlugin/,
    )
  })
})

describe('snapshotHas', () => {
  const snapshot = {
    global: ['tags:read'],
    scopes: { posts: { '9': ['posts:update'] }, projects: { '4': ['notes:read'], '5': ['*'] } },
    scopeTypes: { project: 'projects' },
    superUser: false,
    user: { id: 1, collection: 'users' },
  }

  it('finds global, scoped and document capabilities', () => {
    expect(snapshotHas(snapshot, 'tags:read')).toBe(true)
    expect(snapshotHas(snapshot, 'notes:read', { scope: { project: 4 } })).toBe(true)
    expect(snapshotHas(snapshot, 'anything', { scope: { project: '5' } })).toBe(true)
    expect(snapshotHas(snapshot, 'posts:update', { document: { id: 9, collection: 'posts' } })).toBe(true)
    expect(snapshotHas(snapshot, 'notes:read', { anyScope: true })).toBe(true)
  })

  it('holds nothing outside the scope, without options, or for something that is not a snapshot', () => {
    expect(snapshotHas(snapshot, 'notes:read')).toBe(false)
    expect(snapshotHas(snapshot, 'notes:read', { scope: { project: 6 } })).toBe(false)
    expect(snapshotHas(snapshot, 'notes:read', { scope: { unknown: 4 } })).toBe(false)
    expect(snapshotHas(snapshot, 'posts:update', { document: { id: 9, collection: 'pages' } })).toBe(false)
    expect(snapshotHas(snapshot, 'tags:create', { anyScope: false })).toBe(false)
    expect(snapshotHas(undefined, 'tags:read')).toBe(false)
    expect(snapshotHas({ global: 'tags:read' }, 'tags:read')).toBe(false)
    expect(snapshotHas({}, 'tags:read', { anyScope: true })).toBe(false)
  })
})
