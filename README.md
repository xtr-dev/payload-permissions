# Payload Permissions

Capabilities, roles and scoped grants for Payload CMS 3, on SQLite, Postgres and MongoDB.

You list in code what can be checked (`posts:update`, `reports:export`), and TypeScript rejects any other string. Which user may do what is data: roles are documents that an administrator edits in the admin panel, and a grant gives a user or a team some of those roles within one team, workspace or single document. The plugin turns that data into Payload access functions, which return a query constraint for a user who holds a capability only in some scopes.

It is for applications where a `role` select field on the user has stopped being enough: roles that change without a deploy, rights that differ per team, or documents shared with one person. If every user of a tenant may do the same things, [`@payloadcms/plugin-multi-tenant`](https://payloadcms.com/docs/plugins/multi-tenant) alone is simpler.

Status: not released yet. The API can still change before version 1.

- [Install](#install)
- [Quick start](#quick-start)
- [Scopes: rights within a team, a workspace or one document](#scopes-rights-within-a-team-a-workspace-or-one-document)
- [Checks in your own code](#checks-in-your-own-code)
- [Combining rules](#combining-rules)
- [Admin panel and browser](#admin-panel-and-browser)
- [Roles, guards and the audit hook](#roles-guards-and-the-audit-hook)
- [Public sign-up](#public-sign-up)
- [Caching](#caching)
- [With the other xtr.dev plugins](#with-the-other-xtrdev-plugins)
- [What the plugin does not do](#what-the-plugin-does-not-do)

## Install

```sh
pnpm add @xtr-dev/payload-permissions
```

It needs Payload 3.41 or later. Earlier versions cannot empty a text field with many values on SQLite and Postgres, so a capability list could not be cleared there.

The admin panel shows capability lists with a picker, which is a custom component. Regenerate the import map after adding the plugin (`payload generate:importmap`), or set `admin: { capabilityPicker: false }` to keep the plain text input.

## Quick start

Define the capabilities once and export the result. Every collection listed gets one capability per action, named `<slug>:<action>`.

```ts
// permissions.ts
import { definePermissions } from '@xtr-dev/payload-permissions'

export const perms = definePermissions({
  collections: {
    posts: ['read', 'create', 'update', 'delete', 'publish'],
  },
  custom: ['reports:export'],
})
```

Use it in the collections and add the plugin:

```ts
// payload.config.ts
import { permissionsPlugin } from '@xtr-dev/payload-permissions'

const Posts: CollectionConfig = {
  slug: 'posts',
  access: perms.crud('posts'),
  fields: [
    { name: 'title', type: 'text' },
    {
      name: 'published',
      type: 'checkbox',
      // Field access is separate from collection access: only publishers may change this.
      access: { update: perms.canField('posts:publish') },
    },
  ],
}

export default buildConfig({
  collections: [Posts, { slug: 'users', auth: true, fields: [] }],
  plugins: [
    permissionsPlugin(perms, {
      systemRoles: [
        { capabilities: ['*'], key: 'admin', label: 'Administrator', protected: true },
        { capabilities: ['posts:read', 'posts:create', 'posts:update'], key: 'editor', label: 'Editor' },
      ],
      firstUserRole: 'admin',
    }),
  ],
  // ...
})
```

The plugin adds a `roles` collection and creates the two roles at start-up. It adds a `roles` and a `capabilities` field to the `users` collection, and a computed `permissions` field that [the admin panel uses](#admin-panel-and-browser). The first user created gets the administrator role, whose `*` passes every check. Give another user the editor role in the admin panel and they can read, create and update posts. A delete gets `403`, and a change to `published` is dropped from their update, which is how Payload treats a field the user may not write.

The plugin sets `access` on no collection unless you ask it to with the `enforce` option. A collection without access functions stays open to every logged-in user, as in any Payload application.

A check in your own endpoint:

```ts
export const exportReport = async (req: PayloadRequest): Promise<Response> => {
  if (!(await perms.has(req, 'reports:export'))) {
    return Response.json({ message: 'Not allowed' }, { status: 403 })
  }
  return Response.json({ rows: [] })
}
```

`perms.has(req, 'reports:exprt')` does not compile.

## Scopes: rights within a team, a workspace or one document

A role on the user holds everywhere. A grant holds in one scope, and a scope is always one document: a team, a workspace, or a single post. Grants are documents in the `permission-grants` collection, each with a `holder`, a `scope`, and roles and capabilities.

```ts
export const scoped = definePermissions({
  scopes: {
    team: { collection: 'teams' },
    workspace: { collection: 'workspaces' },
  },
  groups: {
    // A user's teams are listed in the `teams` field on the user.
    team: { collection: 'teams', userField: 'teams' },
  },
  collections: {
    documents: { actions: ['read', 'create', 'update', 'delete'], scopedBy: { workspace: 'workspace' } },
    posts: {
      actions: ['read', 'create', 'update', 'delete'],
      scopedBy: { team: 'team' },
      documentGrants: true,
      creatorCapabilities: ['posts:read', 'posts:update'],
    },
    teams: ['read', 'update'],
  },
})
```

- `scopes` names the collections whose documents a grant can be limited to.
- `scopedBy` says which relationship field puts a document in a scope. The field must point at the scope's collection alone. A post whose `team` field holds team 7 is in the scope "team 7". A field with many values puts the document in each of them, and a list of field names (`scopedBy: { folder: ['folder', 'ancestors'] }`) counts all of them.
- `documentGrants: true` allows a grant whose scope is one post. `creatorCapabilities` gives such a grant to whoever creates a post.
- `groups` names the collections whose documents can hold a grant for their members. A group says who holds a grant, and a scope says where. `teams` is both here: a team can hold a grant on a workspace, and a user can hold a grant in a team.

Sharing is then one document:

```ts
// Share a workspace with a team: every member may read and update its documents.
await payload.create({
  collection: 'permission-grants',
  data: {
    capabilities: ['documents:read', 'documents:update'],
    holder: { relationTo: 'teams', value: teamID },
    scope: { relationTo: 'workspaces', value: workspaceID },
  },
})
// Share one post with one user.
await payload.create({
  collection: 'permission-grants',
  data: {
    capabilities: ['posts:read'],
    holder: { relationTo: 'users', value: userID },
    scope: { relationTo: 'posts', value: postID },
  },
})
```

With `access: scoped.crud('documents')` on the collection, a member of that team who lists documents gets the ones in the shared workspace, because the read access returns `{ workspace: { in: [workspaceID] } }` for them. Somebody with no grant gets `403`. The same member cannot create a document in another workspace or move one there: the plugin compares the scope fields in the incoming data with the scopes where the user holds the capability.

### What a grant reaches

A grant reaches the documents that carry its scope in a `scopedBy` field, and the scope document itself. Nothing is inherited. A grant in an organisation does not cover the teams of that organisation or their posts. If it should cover posts, give posts an `organisation` field, declare `scopedBy: { team: 'team', organisation: 'organisation' }`, and keep the field filled.

Nested folders work the same way: store the folders above a document in a relationship field with many values and list it in `scopedBy`. [docs/DESIGN.md](docs/DESIGN.md#sharing-a-container-or-one-document) describes that recipe and what it costs, and `dev/fixture.ts` has it running.

### Who is in a group

One of three options on a group declaration says who its members are:

| Option | Membership is |
|---|---|
| `userField` | A relationship field on the user that lists the user's groups. |
| `membersField` | A relationship field on the group that lists its users. Costs one extra query per request that makes a check. |
| `groupsOf` | Your own function that returns the ids of the user's groups. |

Membership is read on every request, so a user who leaves a team loses what the team holds on their next request.

The plugin does not guard the membership field. Whoever may write it can put a user in a group and so give them everything the group holds. Put access on it yourself:

```ts
{
  name: 'teams',
  type: 'relationship',
  access: {
    create: scoped.canField('permissions:manage-grants'),
    update: scoped.canField('permissions:manage-grants'),
  },
  hasMany: true,
  relationTo: 'teams',
}
```

### Who may write grants

`permissions:manage-grants` is a built-in capability. Held on a role, it lets a user edit the roles and capabilities on user documents. Held in a grant, it lets its holder write grants in that one scope, so the lead of a team can manage the team and nothing else. In both cases a user can hand out only what they hold themselves.

### Memberships you already store

If your application already has a memberships collection, a grant resolver reads it and nothing has to be copied:

```ts
permissionsPlugin(perms, {
  grantResolvers: [
    {
      grantsFor: async ({ payload, req, user }) => {
        const { docs } = await payload.find({
          collection: 'memberships',
          depth: 0,
          pagination: false,
          req,
          where: { user: { equals: user.id } },
        })
        return docs.map((membership) => ({ roles: [membership.role], scope: { project: membership.project } }))
      },
    },
  ],
  grants: false, // no grants collection: everything comes from the resolver
})
```

## Checks in your own code

| Helper | Returns | Use it for |
|---|---|---|
| `perms.crud(slug)` | An access function for each of `create`, `read`, `update`, `delete` that the collection declares, and `readVersions` when it declares `read` | `access` of a collection |
| `perms.can(capability)` | A Payload `Access`: `true`, `false`, or a `Where` for a scoped holder | One operation, a global, a custom capability |
| `perms.canReadVersions(capability)` | A Payload `Access` whose `Where` is written for the versions of a collection | `readVersions`, when you do not use `crud` |
| `perms.canCreate(capability)` | A Payload `Access` that never returns a `Where` | Create access guarded by a capability other than `<slug>:create` |
| `perms.canField(capability)` | A Payload `FieldAccess` (boolean) | `access` of a field |
| `perms.adminAccess(capability, { anyScope })` | A boolean function | `access.admin` on the user collection |
| `perms.has(ctx, capability, options)` | `Promise<boolean>` | Endpoints, hooks, jobs, server components |
| `perms.isSuperUser(ctx)` | `Promise<boolean>` | "Holds everything": `*` globally, or the `superAdmin` option |
| `perms.usersWhere(payload, capability, { scope })` | A `Where` on the user collection | Finding the users who hold a capability |
| `perms.snapshot(ctx)` | The user's effective capabilities as plain data | Passing them to the browser |

Create access needs its own form because Payload treats a `Where` returned from create access as permission. `perms.crud` and `perms.can('<slug>:create')` use that form by themselves.

Versions need their own form too. Payload leaves `readVersions` open to every logged-in user unless the collection sets it, and a `Where` for documents does not fit the versions collection. `perms.crud` sets it. If you write `access` by hand on a collection with versions, add `readVersions: perms.canReadVersions('<slug>:read')`.

`ctx` is a `PayloadRequest` or `{ payload, user }`, so a job or a server component does not have to build a request:

```ts
await scoped.has(req, 'posts:update') // everywhere
await scoped.has(req, 'posts:update', { scope: { team: teamID } }) // everywhere, or in that team
await scoped.has(req, 'posts:update', { doc: post }) // everywhere, or in a scope the post is in
await scoped.has(req, 'posts:read', { anyScope: true }) // everywhere, or in any scope at all
// Without a request: in a job, a script or a server component.
await scoped.has({ payload, user }, 'posts:update')

// The users to notify about a post of one team.
const editors = await payload.find({
  collection: 'users',
  where: await scoped.usersWhere(payload, 'posts:update', { scope: { team: teamID } }),
})
```

`canField` judges the document being read or written. If that document lacks the scope field, for instance because the request selected other fields, a scoped holder is refused.

## Combining rules

An access rule is often "this capability, or the document is public". Three combinators join access functions and get the `Where` cases right:

```ts
access: {
  // Anybody reads published posts; holders of posts:read read the rest, within their scopes.
  read: scoped.anyOf(() => ({ status: { equals: 'published' } }), scoped.can('posts:read')),
  // Both must hold: the capability, and the post is not locked.
  update: scoped.allOf(scoped.can('posts:update'), () => ({ locked: { not_equals: true } })),
}
```

| Combinator | Result |
|---|---|
| `anyOf` | `true` if any input is `true`. Otherwise the `Where` results joined with `or`, or `false` when there are none. |
| `allOf` | `false` if any input is `false`. Otherwise the `Where` results joined with `and`, or `true` when all inputs are `true`. With no inputs it is `false`. |
| `firstOf` | The result of the first input that is not `false`. Later inputs are not called. |

They are also exported from the package for use without a `perms` object.

## Admin panel and browser

Hiding something is never a check. Each example here has the server-side rule next to the display rule.

```ts
{
  slug: 'posts',
  access: {
    ...scoped.crud('posts'), // the check
  },
  // Hides the collection from the navigation. It does not protect anything.
  admin: { hidden: scoped.hidden('posts:read') },
}
```

`access.admin` on the user collection decides who may open the admin panel: `admin: scoped.adminAccess('posts:read', { anyScope: true })`.

`hidden` works because the plugin adds a virtual `permissions` field to the user, holding the effective capabilities. Payload calls `admin.hidden` with only the user and expects an answer at once, so the capabilities have to be on the user document. A user can read their own `permissions` field, and holders of `permissions:manage-grants` can read anyone's.

In your own React code, a server component makes the real check and passes a snapshot to the provider:

```tsx
// page.tsx (server component)
import { PermissionsProvider } from '@xtr-dev/payload-permissions/client'

export default async function Page() {
  const payload = await getPayload({ config })
  const { user } = await payload.auth({ headers: await headers() })
  // The server-side check. This decides what the page may contain.
  const mayExport = await perms.has({ payload, user }, 'reports:export')
  const snapshot = await perms.snapshot({ payload, user })

  return (
    <PermissionsProvider initial={snapshot}>
      {mayExport ? <Report /> : null}
      <Toolbar />
    </PermissionsProvider>
  )
}
```

```tsx
// Toolbar.tsx
'use client'

import type { InferCapability } from '@xtr-dev/payload-permissions'
import { usePermissions } from '@xtr-dev/payload-permissions/client'

type Capability = InferCapability<typeof perms>

export const Toolbar = () => {
  const { has } = usePermissions<Capability>()
  // Display only. The endpoint behind the button checks `perms.has` again.
  return has('reports:export') ? <button type="button">Export</button> : null
}
```

Without `initial`, the provider fetches `GET /api/permissions/me`, which the plugin adds. `has` in the browser takes `{ scope: { team: id } }` and `{ anyScope: true }`. It does not work out which scopes a document is in.

## Roles, guards and the audit hook

`systemRoles` are created at start-up when they are missing. After that they belong to the administrators: an edited role is not overwritten, unless it is declared `codeOwned: true`, in which case its capabilities are set from code on every start and cannot be edited. `defaultRole` names the role for users created without one.

These rules hold for REST, GraphQL and Local API calls with `overrideAccess: false`:

- A system role cannot be deleted, and its key cannot change.
- A role declared `protected` keeps `*`, so one edit cannot lock every administrator out.
- A user cannot add to a role, a user or a grant a capability they do not hold themselves. A team lead cannot hand out more than they hold in that team.
- The `roles` and `capabilities` fields on a user can be written only by global holders of `permissions:manage-grants`, on create as well as on update.
- A request without a logged-in user cannot create an account that carries roles or capabilities, except the first user of the admin panel. [Public sign-up](#public-sign-up) explains the rule and how to give new accounts a role.
- A capability the code does not define cannot be stored. One that is already stored and was later removed from the code grants nothing, and is reported through `onUnknownCapability`.

The rules about system roles and about capabilities the code does not define also hold for Local API calls that override access, and the rule about requests without a logged-in user holds for any code that handles such a REST or GraphQL request. The other rules do not: server code that overrides access is trusted.

Taking a capability away is not restricted. A manager can remove what they do not hold themselves.

`superAdmin` is a way in that does not depend on stored data, for the day the roles are in a state nobody can fix from the admin panel. Judge the `user` it receives and not `req.user`, which can be somebody else who is reading that user's document:

```ts
permissionsPlugin(perms, {
  superAdmin: ({ user }) => user.email === process.env.ROOT_EMAIL,
})
```

`onChange` is called after a role, a user's roles or capabilities, or a grant changed, with the document before and after and the request. Storing the record is up to you:

```ts
permissionsPlugin(perms, {
  onChange: async ({ after, before, kind, operation, req }) => {
    await req.payload.create({
      collection: 'audit-log',
      data: { actor: req.user?.id, after, before, kind, operation },
      req,
    })
  },
})
```

The error texts are English. `messages` replaces any of them with a function that receives the request, which is where a translation goes.

## Public sign-up

Read this if visitors can create their own account in a user collection, such as `customers`.

### What is refused

The plugin refuses a create when all of these are true:

1. It arrives over REST or GraphQL.
2. Nobody is logged in.
3. Its data has a non-empty `roles` or `capabilities`.
4. The collection is a user collection other than the admin panel's (`config.admin.user`).

The client gets status `403` with the message `Roles and capabilities cannot be set without being logged in.` Replace the text with `messages.anonymousGrant`.

The rule also applies when your own endpoint calls `payload.create({ req, overrideAccess: true })`. Payload has a `first-register` route on every auth collection. While the collection is empty, that route creates the account with access overridden and with the data as the visitor sent it. To the plugin, your endpoint and that route look the same: a request, no user, access overridden. Without the rule, the first visitor of an empty `customers` collection could give themselves `*`.

### Giving new accounts a role

Do not send the role with the data. Use one of two ways.

`defaultRole` gives the role to every user created without one, in every user collection:

```ts
permissionsPlugin(perms, {
  defaultRole: 'customer',
  systemRoles: [
    { capabilities: ['*'], key: 'admin', protected: true },
    { capabilities: ['posts:read'], key: 'customer' },
  ],
  userCollections: ['users', 'customers'],
})
```

A hook on the collection sets the role on the server, when the role depends on the collection or on something else you can check there:

```ts
/** Gives every account that signs up by itself the customer role, whatever the request said. */
const giveCustomerRole: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
  if (operation === 'create' && !req.user) {
    const { docs } = await req.payload.find({
      collection: 'roles',
      depth: 0,
      limit: 1,
      req,
      where: { key: { equals: 'customer' } },
    })
    // Assign, do not add to what is there: `data` can hold what the client sent.
    data.roles = docs.map((role) => role.id)
    data.capabilities = []
  }
  return data
}

const signUp: Endpoint = {
  handler: async (req) => {
    const body = (await req.json?.()) as { email?: string; password?: string }
    const customer = await req.payload.create({
      collection: 'customers',
      // Only the fields a visitor may choose. Never spread the request body in here.
      data: { email: body.email, password: body.password },
      overrideAccess: true,
      req,
    })
    return Response.json({ id: customer.id }, { status: 201 })
  },
  method: 'post',
  path: '/sign-up',
}

const Customers: CollectionConfig = {
  slug: 'customers',
  auth: true,
  endpoints: [signUp],
  fields: [],
  hooks: { beforeChange: [giveCustomerRole] },
}
```

The hook works because the plugin looks at `roles` and `capabilities` when Payload validates the fields, which is before the collection's hooks run. A collection `beforeValidate` hook works the same way. Do not set the role in a `beforeValidate` hook of another field: Payload runs the field hooks of a document side by side, so the plugin's check may or may not see the value.

### Request data and `roles`

Never pass data from a request body into `roles` or `capabilities`. The plugin catches it only when the create carries the request. If your endpoint calls `payload.create` without `req`, Payload treats the call as server code outside any request, and the plugin does too: whatever the endpoint puts in `roles` is stored. The hook above still protects such an endpoint, because it replaces both fields.

### What the rule leaves alone

- Local API calls outside a request, such as a seed script or a job, can create accounts with any role.
- A logged-in user who holds `permissions:manage-grants` can create an account with the roles and capabilities they hold themselves.
- The first user of the admin panel's own collection can still be registered with roles.
- A create with empty `roles` and `capabilities` passes.

## Caching

Roles are kept in memory per Payload instance and reloaded when the copy is older than `roleCacheTtlMs` (5000 by default). A role edited on one server is therefore honoured in its old form by the other servers for at most that long. `roleCacheTtlMs: 0` reloads the roles on every request that makes a check.

Nothing else is cached between requests. A user's own roles, group memberships and grants are read per request, so revoking them takes effect on the user's next request.

A request that makes no check costs nothing. A request that makes checks costs one query for the grants, however many checks it makes, plus one query for each group type declared with `membersField`.

## With the other xtr.dev plugins

Declare the collections a plugin adds and pass access to the plugin's own option. Four of them take an access function per operation:

```ts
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
```

`@xtr-dev/payload-ecommerce` and `@xtr-dev/payload-notifications` take one `isAdmin` function. A custom capability fits it, and the plugin's own rules for customers and recipients stay in place:

```ts
payloadEcommerce({ isAdmin: ({ req }) => perms.has(req, 'shop:manage') }),
notificationsPlugin({
  channels: [{ id: 'general', name: 'General' }],
  isAdmin: ({ req }) => perms.has(req, 'notifications:manage'),
}),
```

For a capability per operation on a collection whose plugin has no option for it, `enforce` replaces the collection's `create`, `read`, `update` and `delete` access with the declared capabilities. List `permissionsPlugin` after the plugin that adds the collection. This removes the other plugin's own rule on that collection, such as "a customer reads their own orders", so use it for back-office collections.

```ts
permissionsPlugin(perms, { enforce: ['coupons', 'categories'] })
```

Two things stay outside the plugin's reach in every case. Endpoints of another plugin make their own checks, and some call the Local API with access overridden. Field access that another plugin sets on its own fields stays as that plugin wrote it.

With `@payloadcms/plugin-multi-tenant`, write collection access with `perms.crud` and let multi-tenant wrap it. [docs/DESIGN.md](docs/DESIGN.md#with-payloadcmsplugin-multi-tenant) has the details and says when to use which.

## What the plugin does not do

- No inheritance between scopes, and no parent relation between scope types.
- No deny rules. Capabilities only add.
- No conditions on a grant other than its scope, such as an expiry date.
- No capabilities for collections or globals you did not list. For a global, use a custom capability with `perms.can`.
- No push invalidation between servers. The role cache bound is the time-to-live.
- No migration from an existing role field.
- It does not put access on your collections, apart from those named in `enforce`.

[docs/DESIGN.md](docs/DESIGN.md) explains the data model, the check, the guards and the threat model, including what the plugin leaves to the host application.

## Development

`pnpm dev` starts a Payload application with four scope types, a team as group, nested folders and a shared post. Its seed creates four accounts with the password `test`, described in `dev/seed.ts`. [CONTRIBUTING.md](CONTRIBUTING.md) has the commands for the tests on each database.

## Licence

MIT
