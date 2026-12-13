import type { Config } from 'payload'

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
  // The plugin keeps its own locks on read-only workflows and combines them with these.
  workflowsPlugin({
    access: {
      'automation-steps': perms.crud('automation-steps'),
      'automation-triggers': perms.crud('automation-triggers'),
      'workflow-runs': perms.crud('workflow-runs'),
      workflows: perms.crud('workflows'),
    },
    runAs: { allowSystem: ({ req }) => perms.has(req, 'workflows:run-as-system') },
  }),
  billingPlugin({
    collections: {
      invoices: { access: perms.crud('invoices') },
      payments: { access: perms.crud('payments') },
      refunds: { access: perms.crud('refunds') },
    },
  }),
  mailingPlugin({
    collections: {
      emails: { access: perms.crud('emails') },
      templates: { access: perms.crud('email-templates') },
    },
  }),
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
 * The same two siblings with a capability per operation instead. They have no option
 * for that, so the plugin replaces the access of the collections it is told to
 * (`enforce`), which also replaces the sibling's own rule for customers and recipients.
 * It must come after the sibling in `plugins`.
 */
export const enforced = ['coupons', 'categories'] as const

export const plugins: NonNullable<Config['plugins']> = [
  ...perOperation,
  ...oneAdminCheck,
  permissionsPlugin(perms, {
    enforce: enforced,
    systemRoles: [{ capabilities: ['*'], key: 'admin', protected: true }],
  }),
]
