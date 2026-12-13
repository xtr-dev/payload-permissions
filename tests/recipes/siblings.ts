import type { Config, Plugin } from 'payload'

import { workflowsPlugin } from '@xtr-dev/payload-automation/server'
import { billingPlugin } from '@xtr-dev/payload-billing'
import { payloadEcommerce } from '@xtr-dev/payload-ecommerce'
import { payloadFeatureFlags } from '@xtr-dev/payload-feature-flags'
import { mailingPlugin } from '@xtr-dev/payload-mailing'
import { notificationsPlugin } from '@xtr-dev/payload-notifications'

import { definePermissions, permissionsPlugin } from '../../src/index.js'

/**
 * The recipes of the README for the six sibling plugins, in one config. The file is
 * type-checked against the published siblings, and tests/recipes.spec.ts builds the
 * config and looks at the access functions that come out.
 *
 * Every collection a sibling adds is declared here, with the actions it should be
 * guarded for. Nothing is generated from the sibling.
 */
export const perms = definePermissions({
  collections: {
    'automation-steps': ['read', 'create', 'update', 'delete'],
    'automation-triggers': ['read', 'create', 'update', 'delete'],
    carts: ['read', 'create', 'update', 'delete'],
    categories: ['create', 'update', 'delete'],
    coupons: ['read', 'create', 'update', 'delete'],
    'email-templates': ['read', 'create', 'update', 'delete'],
    emails: ['read', 'create', 'update', 'delete'],
    'feature-flags': ['read', 'create', 'update', 'delete'],
    invoices: ['read', 'create', 'update', 'delete'],
    notifications: ['read', 'create', 'update', 'delete'],
    orders: ['read', 'create', 'update', 'delete'],
    payments: ['read', 'create', 'update', 'delete'],
    products: ['create', 'update', 'delete'],
    refunds: ['read', 'create', 'update', 'delete'],
    'workflow-runs': ['read', 'delete'],
    workflows: ['read', 'create', 'update', 'delete'],
  },
  custom: ['shop:manage', 'notifications:manage', 'workflows:run-as-system'],
})

/** Siblings that take an access function per operation: pass `perms.crud(slug)`. */
const perOperation = [
  // @xtr-dev/payload-automation. It keeps its own locks on read-only workflows and combines
  // them with these.
  workflowsPlugin({
    access: {
      'automation-steps': perms.crud('automation-steps'),
      'automation-triggers': perms.crud('automation-triggers'),
      'workflow-runs': perms.crud('workflow-runs'),
      workflows: perms.crud('workflows'),
    },
    runAs: { allowSystem: ({ req }) => perms.has(req, 'workflows:run-as-system') },
  }),
  // @xtr-dev/payload-billing
  billingPlugin({
    collections: {
      invoices: { access: perms.crud('invoices') },
      payments: { access: perms.crud('payments') },
      refunds: { access: perms.crud('refunds') },
    },
  }),
  // @xtr-dev/payload-mailing
  mailingPlugin({
    collections: {
      emails: { access: perms.crud('emails') },
      templates: { access: perms.crud('email-templates') },
    },
  }),
  // @xtr-dev/payload-feature-flags
  payloadFeatureFlags({ collectionOverrides: { access: perms.crud('feature-flags') } }),
]

/**
 * Siblings that take one `isAdmin` function for everything. A custom capability stands
 * in for "administrator of this plugin"; the rules the plugin builds from it (a customer
 * reads their own orders, a recipient their own notifications) stay as they are.
 */
const oneAdminCheck = [
  payloadEcommerce({ isAdmin: ({ req }) => perms.has(req, 'shop:manage') }),
  notificationsPlugin({
    channels: [{ id: 'general', name: 'General' }],
    isAdmin: ({ req }) => perms.has(req, 'notifications:manage'),
  }),
]

/**
 * A capability per operation on a collection of a sibling that has no option for it:
 * the plugin puts `perms.crud(slug)` on the collections it is told to (`enforce`),
 * which replaces every rule the sibling had for create, read, update, delete and
 * readVersions. It must come after the sibling in `plugins`.
 *
 * This is the list the `enforce` option below names, for the test that looks at the access
 * of those collections.
 */
export const enforced = ['coupons'] as const

/**
 * For a collection that should keep the sibling's rule for one operation, which
 * `enforce` cannot do. Writes to categories check capabilities, and reading them stays
 * as the ecommerce plugin set it.
 */
const guardCategoryWrites: Plugin = (config) => ({
  ...config,
  collections: config.collections?.map((collection) =>
    collection.slug === 'categories'
      ? { ...collection, access: { ...perms.crud('categories'), read: collection.access?.read } }
      : collection,
  ),
})

export const plugins: NonNullable<Config['plugins']> = [
  ...perOperation,
  ...oneAdminCheck,
  guardCategoryWrites,
  permissionsPlugin(perms, {
    enforce: ['coupons'],
    systemRoles: [{ capabilities: ['*'], key: 'admin', protected: true }],
  }),
]
