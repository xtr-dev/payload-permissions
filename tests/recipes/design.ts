/**
 * The TypeScript code blocks of docs/DESIGN.md, in the order they appear there, so that
 * the type-check covers them. When a block changes in the page, change it here too.
 */
import type { PayloadRequest } from 'payload'

import { definePermissions, permissionsPlugin } from '../../src/index.js'
import { scoped } from './readme.js'

// --- Grants from the host's own data -----------------------------------------------

export const fromMemberships = permissionsPlugin(scoped, {
  grantResolvers: [
    {
      grantsFor: async ({ payload, user }) => {
        const { docs } = await payload.find({ collection: 'memberships', where: { user: { equals: user.id } }, depth: 0, pagination: false })
        return docs.map((m) => ({ scope: { team: m.team }, roles: [m.role] }))
      },
    },
  ],
})

// --- Groups as holders -------------------------------------------------------------

export const withGroup = () =>
  definePermissions({
    scopes: { workspace: { collection: 'workspaces' } },
    groups: { team: { collection: 'teams', userField: 'teams' } },
    collections: { documents: { actions: ['read', 'update'], scopedBy: { workspace: 'workspace' } } },
  })

// --- How a document maps to scopes -------------------------------------------------

const perms = definePermissions({
  scopes: { organisation: { collection: 'organisations' }, team: { collection: 'teams' } },
  collections: {
    posts: { actions: ['read', 'create', 'update', 'delete'], scopedBy: { team: 'team', organisation: 'organisation' }, documentGrants: true },
    teams: { actions: ['read', 'update'] },
    pages: ['read', 'update'],
  },
  custom: ['reports:export'],
})

// --- Checks in code ----------------------------------------------------------------

export const checks = async (ctx: PayloadRequest, id: number | string, doc: Record<string, unknown>) => {
  await perms.has(ctx, 'reports:export')                          // globally
  await perms.has(ctx, 'reports:export', { scope: { team: id } }) // globally, or in that team
  await perms.has(ctx, 'posts:update', { doc, collection: 'posts' }) // globally, or in a scope the document maps to
  await perms.has(ctx, 'posts:read', { anyScope: true })          // globally, or in any scope at all
}
