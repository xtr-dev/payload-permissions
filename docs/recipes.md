# Recipes: using the plugin with other plugins

How to put capabilities on collections that another plugin adds. The examples assume a permissions object named `perms`, made with `definePermissions` as in the [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#quick-start).

## Contents

- [Declare the collections first](#declare-the-collections-first)
- [Plugins with an access option per collection](#plugins-with-an-access-option-per-collection)
- [Plugins with one `isAdmin` function](#plugins-with-one-isadmin-function)
- [Collections without an access option](#collections-without-an-access-option)
- [What stays outside the plugin's reach](#what-stays-outside-the-plugins-reach)
- [With `@payloadcms/plugin-multi-tenant`](#with-payloadcmsplugin-multi-tenant)

## Declare the collections first

Nothing is generated from another plugin. List every collection you want capabilities for, with the actions to guard, by the slug the other plugin gives it:

```ts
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
```

Declaring a collection only creates its capabilities. They guard nothing until you pass `perms.crud(slug)` to an access option or name the collection in `enforce`, as the next sections show. `perms.crud(slug)` returns access functions for `create`, `read`, `update`, `delete` and `readVersions`, and refuses an operation whose action is not declared to everyone except a super user. `workflow-runs` declares `read` and `delete` here, so no user creates or updates a run over the API, while the automation plugin itself still writes runs with access overridden.

## Plugins with an access option per collection

Four of the xtr.dev plugins take an access function per operation. Pass `perms.crud(slug)`:

```ts
// @xtr-dev/payload-automation. It keeps its own locks on read-only workflows and combines them with these.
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
```

## Plugins with one `isAdmin` function

`@xtr-dev/payload-ecommerce` and `@xtr-dev/payload-notifications` take one `isAdmin` function for everything. A custom capability fits it, and the rules those plugins build from it stay in place: a customer reads their own orders, a recipient their own notifications.

```ts
payloadEcommerce({ isAdmin: ({ req }) => perms.has(req, 'shop:manage') }),
notificationsPlugin({
  channels: [{ id: 'general', name: 'General' }],
  isAdmin: ({ req }) => perms.has(req, 'notifications:manage'),
}),
```

## Collections without an access option

For a capability per operation on a collection whose plugin has no option for it, `enforce` puts `perms.crud(slug)` on the collection:

```ts
permissionsPlugin(perms, {
  enforce: ['coupons'],
  systemRoles: [{ capabilities: ['*'], key: 'admin', protected: true }],
})
```

- List `permissionsPlugin` after the plugin that adds the collection. Otherwise the config fails to build with `the collection "<slug>" (listed in enforce) is not in the config`.
- `create`, `read`, `update`, `delete` and `readVersions` are all replaced, whether the action is declared or not. An undeclared one is refused to everyone except a super user. Other keys of the collection's access, such as `admin` and `unlock`, keep what they had.
- The other plugin's own rules for those operations are gone. On a collection such as `orders` that would remove "a customer reads their own orders", so use `enforce` only for collections that staff alone read and write.
- A collection in `enforce` must be declared in `definePermissions` with at least one action.

To keep the other plugin's rule for one operation, leave the collection out of `enforce` and set its access in a config function of your own, listed after that plugin. This one guards writes to the ecommerce plugin's `categories` with capabilities and leaves reading them as that plugin set it:

```ts
const guardCategoryWrites: Plugin = (config) => ({
  ...config,
  collections: config.collections?.map((collection) =>
    collection.slug === 'categories'
      ? { ...collection, access: { ...perms.crud('categories'), read: collection.access?.read } }
      : collection,
  ),
})
```

## What stays outside the plugin's reach

- Endpoints of another plugin make their own checks, and some call the Local API with access overridden.
- Field access that another plugin sets on its own fields stays as that plugin wrote it.

The six plugin calls on this page are compiled against the published packages and built into one config by `tests/recipes.spec.ts`. The versions are in the `devDependencies` of [`package.json`](https://github.com/xtr-dev/payload-permissions/blob/main/package.json).

## With `@payloadcms/plugin-multi-tenant`

The two plugins answer different questions. Multi-tenant decides which tenant's data a user may touch at all, and this plugin decides what they may do.

- Write collection access with `perms.crud(slug)`. Multi-tenant wraps the access functions a collection already has and adds its tenant constraint, so both apply. If you use `enforce`, list this plugin before multi-tenant in `plugins`, so that the wrapper sees the access this plugin set.
- For roles per tenant, declare `scopes: { tenant: { collection: 'tenants' } }` and `scopedBy: { tenant: 'tenant' }` on the tenant's collections. Then either store grants in the grants collection, or add a `roles` field to each row of multi-tenant's `tenants` array on the user and read it in a [grant resolver](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#memberships-you-already-store).
- Multi-tenant's `userHasAccessToAllTenants` option is synchronous and receives only the user. `(user) => perms.userIsSuperUser(user)` fits it: it reads the `permissions` field the plugin puts on the user of every request, whether it came with a cookie, a token or an API key.

Choose multi-tenant alone when every user of a tenant may do the same things. Choose this plugin alone when scopes are not tenants (teams, projects, single documents) or a document belongs to several. Use both when you need tenant isolation with its tenant selector in the admin panel, and different rights per user inside a tenant.

This combination was worked out by reading version 3.96.0 of `@payloadcms/plugin-multi-tenant`. No test in this repository runs the two plugins together.
