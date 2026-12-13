# Payload Permissions

<p align="center">
  <img src="https://raw.githubusercontent.com/xtr-dev/payload-permissions/main/.github/assets/logo.svg" width="96" height="96" alt="">
</p>
<p align="center">
  <a href="https://github.com/xtr-dev/payload-permissions/actions/workflows/ci.yml"><img src="https://github.com/xtr-dev/payload-permissions/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://github.com/xtr-dev/payload-permissions/blob/main/LICENSE"><img src="https://img.shields.io/github/license/xtr-dev/payload-permissions" alt="License"></a>
</p>

A [Payload](https://payloadcms.com) 3 plugin for access control with roles that are edited in the admin panel. You list in code what can be checked, as capabilities such as `posts:update` or `reports:export`. Roles are documents that hold capabilities, and a user holds roles everywhere or, through a grant, within one team, workspace or single document.

It is for applications where a `role` select field on the user is no longer enough: roles have to change without a deploy, rights differ per team, or a document is shared with one person. If every user of a tenant may do the same things, [`@payloadcms/plugin-multi-tenant`](https://payloadcms.com/docs/plugins/multi-tenant) alone is simpler.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-permissions/main/.github/assets/screenshots/role-capability-picker.png" width="820" alt="The Editor role in the Payload admin panel. Its Capabilities field holds five posts capabilities, and the open picker lists the other capabilities the code defines, starting with the wildcard and the two built-in ones."></p>

The plugin adds:

- A `roles` collection. A role has a key, a label and a list of capabilities.
- A `roles` field and a `capabilities` field on your user collection, for what a user holds everywhere.
- A `permission-grants` collection, once you declare a scope. A grant gives a user, or a group such as a team, roles and capabilities within one document: a team, a workspace or a single post.
- Helpers that turn this data into Payload access functions. For a user who holds a capability only in some scopes, the access function returns a query constraint, so a list shows the documents of those scopes.
- `GET /api/permissions/me` and a React provider, for showing or hiding interface elements in the browser.

It sets `access` on none of your collections unless you ask it to, and it has no deny rules, no inheritance between scopes and no expiry dates on grants. [Limits and caveats](#limits-and-caveats) has the full list.

```ts
import { definePermissions, permissionsPlugin } from '@xtr-dev/payload-permissions'

export const perms = definePermissions({
  collections: { posts: ['read', 'create', 'update', 'delete'] },
  custom: ['reports:export'],
})

// In a collection config: each operation checks its own capability, such as posts:update.
access: perms.crud('posts')

// In `plugins` of the Payload config:
permissionsPlugin(perms, {
  systemRoles: [{ key: 'admin', label: 'Administrator', capabilities: ['*'], protected: true }],
  firstUserRole: 'admin',
})

// In an endpoint, a hook or a job. A string that is not a capability does not compile.
if (await perms.has(req, 'reports:export')) {
  // ...
}
```

**Pre-release:** the package is not on npm yet, and its options and exports can change before the first release, 0.1.0. [Quick start](#quick-start) shows how to install it from this repository today.

## What to know before adopting it

- **The plugin guards only what you tell it to.** A collection without `access` stays open to every logged-in user, as in any Payload application. Put `perms.crud(slug)` or your own functions on each collection, global and custom endpoint. On a collection that has `perms.crud(slug)`, an operation whose action you did not declare is closed to everyone except a super user.
- **Local API calls skip the checks unless you pass `overrideAccess: false`.** That is Payload's default, and the plugin keeps to it: server code that overrides access can read and write everything and can give any role to any user. The few rules that still apply to it are listed under [Guards](#guards).
- **Visitors who can create their own account must not choose their own roles.** If you have a sign-up endpoint or a second user collection such as `customers`, read [Public sign-up](#public-sign-up) before you deploy.
- **Group membership is yours to guard.** A grant can be held by a group, such as a team, and then counts for every member. Whoever may edit the field that says who is in a team can give themselves what the team holds. See [Groups as holders](#groups-as-holders).
- **A changed role can be honoured in its old form for up to 5 seconds** by other server instances. A change to a user's own roles or grants applies on that user's next request. See [Caching](#caching).

## Contents

- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Capabilities and roles](#capabilities-and-roles)
- [Checking a capability](#checking-a-capability)
- [Scoped grants](#scoped-grants)
- [Combining rules](#combining-rules)
- [Admin panel and client-side checks](#admin-panel-and-client-side-checks)
- [Guards](#guards)
- [Public sign-up](#public-sign-up)
- [Caching](#caching)
- [With other plugins](#with-other-plugins)
- [Reference](#reference)
- [Limits and caveats](#limits-and-caveats)
- [Troubleshooting](#troubleshooting)
- [More documentation](#more-documentation)
- [Development](#development)
- [License](#license)

## Requirements

| | |
|---|---|
| Payload | `^3.50.0` (peer dependency). From 3.50.0, restoring a version of a document runs the field hooks and field access of an update, which is where the plugin's write rules are. On earlier versions a restore wrote the old version unchecked, so a user could move a document into a scope where they hold nothing, or give a role back a capability. CI runs the tests on 3.50.0 and on 3.96.0 |
| `@payloadcms/ui` and React | `^3.50.0` and `^18.2.0 \|\| ^19.0.0`, both optional peer dependencies. Only the capability picker of the admin panel and the React provider use them, and a Payload application with an admin panel has both |
| Node.js | `^18.20.2 \|\| >=20.9.0`. The package is ESM only |
| Database | SQLite, Postgres or MongoDB, with Payload's own adapters. CI runs the test suite on all three: SQLite, Postgres 16 and MongoDB 7 as a replica set |
| Your Payload config | An auth collection. The plugin adds its fields to the admin panel's user collection (`admin.user`, `users` by default) unless you name others in [`userCollections`](#plugin-options) |

The plugin reads no environment variables.

## Quick start

These steps add the plugin to a new Payload application made with `create-payload-app` (the blank template, on SQLite). They end with one user who is refused and then, after you give them a role, allowed.

1. Install the package. Until the first release it is not on npm, so build a tarball from this repository and add that:

   ```bash
   git clone https://github.com/xtr-dev/payload-permissions.git
   cd payload-permissions
   pnpm install
   pnpm build
   pnpm pack   # writes xtr-dev-payload-permissions-0.0.0.tgz

   cd ../your-app
   pnpm add ../payload-permissions/xtr-dev-payload-permissions-0.0.0.tgz
   ```

   After the first release this becomes `pnpm add @xtr-dev/payload-permissions`.

2. Define the capabilities, in `src/permissions.ts`. Each collection you list gets one capability per action, named `<slug>:<action>`.

   ```ts
   import { definePermissions } from '@xtr-dev/payload-permissions'

   export const perms = definePermissions({
     collections: {
       // posts:read, posts:create, posts:update, posts:delete and posts:publish.
       posts: ['read', 'create', 'update', 'delete', 'publish'],
     },
     // Capabilities that belong to no collection.
     custom: ['reports:export'],
   })
   ```

3. Add a collection that uses them, in `src/collections/Posts.ts`.

   ```ts
   import type { CollectionConfig } from 'payload'

   import { perms } from '../permissions'

   export const Posts: CollectionConfig = {
     slug: 'posts',
     // create, read, update and delete each check their own capability.
     access: perms.crud('posts'),
     admin: { useAsTitle: 'title' },
     fields: [
       { name: 'title', type: 'text', required: true },
       {
         name: 'published',
         type: 'checkbox',
         // Field access is separate from collection access: only holders of posts:publish set this field.
         access: { create: perms.canField('posts:publish'), update: perms.canField('posts:publish') },
       },
     ],
   }
   ```

4. Add the collection and the plugin to `src/payload.config.ts`.

   ```ts
   import { permissionsPlugin } from '@xtr-dev/payload-permissions'

   import { Posts } from './collections/Posts'
   import { perms } from './permissions'

   export default buildConfig({
     // ...
     collections: [Users, Media, Posts],
     plugins: [
       permissionsPlugin(perms, {
         systemRoles: [
           // `protected` stops anybody from taking `*` away from this role.
           { key: 'admin', label: 'Administrator', capabilities: ['*'], protected: true },
           { key: 'editor', label: 'Editor', capabilities: ['posts:read', 'posts:create', 'posts:update'] },
         ],
         // The first user created in the admin panel's user collection gets this role.
         firstUserRole: 'admin',
       }),
     ],
   })
   ```

   `*` is the wildcard: a holder passes every check. The plugin creates the two roles when Payload starts, if they do not exist yet.

5. Regenerate the import map and the types. The import map is needed because capability lists are edited with a picker, which is a custom component of the admin panel.

   ```bash
   pnpm payload generate:importmap
   pnpm payload generate:types
   ```

   The plugin adds the `roles` collection and three fields on `users`. On SQLite that is the tables `roles`, `roles_texts`, `users_rels` and `users_texts`. In development the SQLite and Postgres adapters apply the change when the application starts, and MongoDB needs no migration. Where you deploy with migrations, create and run one: `pnpm payload migrate:create add_permissions`, then `pnpm payload migrate`.

6. Start the application with `pnpm dev`, open `http://localhost:3000/admin` and create the first user. Because of `firstUserRole`, this user gets the Administrator role. The form also shows a **Roles** and a **Capabilities** field. You can leave them empty or fill them in: the Administrator role is added either way. The **Roles** list stays on "Loading..." on this screen, because the admin panel loads its options only for a logged-in user. The panel now has a **Roles** collection with the two roles, and every user has a **Roles** and a **Capabilities** field.

7. In the admin panel, create a post, and create a second user, `writer@example.com`, without a role.

8. Ask for the posts as the second user. Log in over REST and send the token from the response:

   ```bash
   curl -X POST http://localhost:3000/api/users/login \
     -H 'Content-Type: application/json' -d '{"email":"writer@example.com","password":"..."}'
   curl -i http://localhost:3000/api/posts -H 'Authorization: JWT <token>'
   ```

   The answer is `403` with `You are not allowed to perform this action.`, which is Payload's text for a refused operation.

9. As the first user, open the second user in the admin panel, pick **Editor** under **Roles** and save. The same `curl` now returns the post, with status `200`. The role applies from the user's next request, and they do not have to log in again.

   What the editor role does not contain stays refused. `DELETE /api/posts/<id>` gets `403`. A `PATCH` that sends `{ "title": "Hello again", "published": true }` changes the title and leaves `published` as it was: Payload drops a field the user may not write and reports no error. A `PATCH /api/users/<own id>` with the Administrator role in `roles` gets `403` with `You cannot grant what you do not hold yourself: *.`

The second user can also open the admin panel, because Payload lets every user of the admin user collection in. [Admin panel and client-side checks](#admin-panel-and-client-side-checks) shows how to limit that with a capability.

## Capabilities and roles

A **capability** is a string that code checks. The set is fixed by `definePermissions`: `<slug>:<action>` for every collection and action you list, the strings under `custom`, and three that always exist.

| Capability | What it is for |
|---|---|
| `*` | The wildcard. A grant that contains it passes every check within the grant's scope: everywhere when it is on a role the user holds, or within one team when it is in a grant for that team |
| `permissions:manage-roles` | Create, change and delete roles |
| `permissions:manage-grants` | Change the `roles` and `capabilities` of users, and write scoped grants. Held in a grant, it lets its holder write grants in that one scope |

Action names are free. `read`, `create`, `update` and `delete` are the ones `perms.crud` checks for the operation of the same name, and any other name, such as `publish`, is a capability you check yourself. Only the collections you list get capabilities. For a global, declare a capability under `custom` and use `perms.can` in the global's `access`.

A **role** is a document in the `roles` collection. Administrators edit roles in the admin panel, and a change needs no deploy. A user holds roles through the `roles` field on the user document, and can hold single capabilities next to them through the `capabilities` field. Both count everywhere.

Three options decide which roles exist and who gets one:

- `systemRoles` lists roles that must exist. They are created when Payload starts and they are missing. After that an administrator's edits are kept, a system role cannot be deleted, and its key cannot change. With `codeOwned: true`, the capabilities are written from the option on every start and cannot be edited. With `protected: true`, the role must list `*` and keeps it.
- `firstUserRole` names the role for the user created while the admin panel's user collection is empty. That user gets it in addition to any roles picked on the create-first-user screen, so the first account is an administrator whatever the form said. The one exception is server code: a Local API call outside a request that names roles itself, such as a seed script, gets exactly those roles.
- `defaultRole` names the role for every other user who is created without a role, in every user collection.

Both names must be keys of `systemRoles`.

## Checking a capability

| Helper | Use it for | Returns |
|---|---|---|
| `perms.crud(slug)` | The `access` of a collection | An access function for each of `create`, `read`, `update`, `delete` and `readVersions`. A declared action checks its capability. An action the collection does not declare is refused, see below |
| `perms.can(capability)` | One operation, a global, a custom capability | A Payload `Access`: `true`, `false`, or a `Where` for a user who holds the capability in some scopes |
| `perms.canField(capability)` | The `access` of a field | A Payload `FieldAccess`, which is a boolean |
| `perms.has(ctx, capability, options?)` | Endpoints, hooks, jobs, server components | `Promise<boolean>` |

`ctx` is a `PayloadRequest` or `{ payload, user }`, so a job or a server component does not have to build a request. A check in an endpoint:

```ts
import type { PayloadRequest } from 'payload'

export const exportReport = async (req: PayloadRequest): Promise<Response> => {
  if (!(await perms.has(req, 'reports:export'))) {
    return Response.json({ message: 'Not allowed' }, { status: 403 })
  }
  return Response.json({ rows: [] })
}
```

`perms.has(req, 'reports:exprt')` does not compile.

`perms.crud(slug)` sets all of `create`, `read`, `update`, `delete` and `readVersions`, whatever the collection declares. An operation whose action is in the declaration checks the capability of that name, and `readVersions` checks `<slug>:read`. An operation whose action is not declared is refused for everyone except a super user: a user who holds `*` everywhere, or one the [`superAdmin`](#plugin-options) option accepts. `*` held in a grant for one scope does not open it, and neither does any role, because there is no capability to hold. Local API calls that override access are not checked, as always.

Without this rule a forgotten action would fall back to Payload's default, which lets every logged-in user through. To give one operation another rule, such as Payload's default, set it after the spread:

```ts
access: {
  ...perms.crud('posts'),
  // Everyone may read posts, logged in or not.
  read: () => true,
}
```

`perms.crud` does not set `admin` or `unlock`, the two keys Payload reads on auth collections only.

If you write a collection's `access` by hand instead of with `perms.crud`, two operations need their own helper:

- **Create.** Payload reads a `Where` returned from create access as permission. `perms.can('<slug>:create')` therefore returns a boolean. To guard create with another capability, use `perms.canCreate(capability)`.
- **Versions.** Payload leaves `readVersions` open to every logged-in user unless the collection sets it. Use `perms.canReadVersions('<slug>:read')`. `perms.can` would compare version ids with document ids there.

The other helpers (`adminAccess`, `hidden`, `usersWhere`, `snapshot`, `isSuperUser`) are in the [reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md#the-permissions-object).

## Scoped grants

A role on the user counts everywhere. A **grant** counts in one **scope**, and a scope is always one document: a team, a workspace, or a single post. Grants are documents in the `permission-grants` collection, each with a `holder`, a `scope`, and `roles` and `capabilities`. The collection is added as soon as `definePermissions` declares a scope.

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

- `scopes` names the collections whose documents a grant can be limited to. Each gets a name, the scope type, so that code can write `{ team: id }`.
- `scopedBy` says which relationship field puts a document in a scope. A post whose `team` field holds team 7 is in the scope "team 7". The field must be a relationship to the scope's collection alone.
- `documentGrants: true` allows a grant whose scope is one post. `creatorCapabilities` gives such a grant to the logged-in user who creates a post.
- `groups` names the collections whose documents can hold a grant for their members. [Groups as holders](#groups-as-holders) explains it.

Use the access helpers as before: `access: scoped.crud('posts')` on `posts`, and the same for `documents` and `teams`. `teams` declares only `read` and `update`, so `scoped.crud('teams')` refuses create and delete of teams to everyone except a super user. A scope or group collection that you do not declare and give `access`, such as `workspaces` here, stays open to every logged-in user.

### Rights within a team

This grant makes one user an editor of one team. `roles` takes ids of role documents, and `capabilities` takes strings.

```ts
await payload.create({
  collection: 'permission-grants',
  data: {
    holder: { relationTo: 'users', value: userID },
    scope: { relationTo: 'teams', value: teamID },
    roles: [editorRoleID],
    capabilities: ['teams:read'],
  },
})
```

With that grant and the Editor role of the quick start, the user's requests behave as follows:

| Request | Result |
|---|---|
| `GET /api/posts` | The posts whose `team` is that team. The read access returns `{ team: { in: [teamID] } }`, and Payload applies it to the query |
| `GET /api/posts/<id>` of another team's post | `404`, as for any document a query constraint leaves out |
| `PATCH` of another team's post | `403` |
| `POST /api/posts` with `team` set to that team | Created |
| `POST /api/posts` without a `team`, or with another team | `403` |
| `PATCH` that sets `team` to another team | `403`. A scoped holder cannot move a document into a scope where they do not hold the capability |
| `GET /api/teams/<id>` of that team | The team. A grant in a scope also covers the scope document itself |

A user with no grant and no role gets `403` on the list.

A grant reaches the documents that carry its scope in a `scopedBy` field, and the scope document itself. Nothing is inherited: a grant in an organisation does not cover the teams of that organisation or their posts. [docs/scopes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#what-a-grant-reaches) shows how to make a grant reach further, with nested folders as the example.

### Sharing one document

On a collection with `documentGrants`, the scope of a grant can be a single document:

```ts
await payload.create({
  collection: 'permission-grants',
  data: {
    capabilities: ['posts:read'],
    holder: { relationTo: 'users', value: userID },
    scope: { relationTo: 'posts', value: postID },
  },
})
```

That user's `GET /api/posts` now returns this post and no other.

### Groups as holders

The holder of a grant is a user or a **group**. A group is a document of a collection declared under `groups`, and every member of the group holds what the group holds. This grant shares a workspace with a team:

```ts
await payload.create({
  collection: 'permission-grants',
  data: {
    capabilities: ['documents:read', 'documents:update'],
    holder: { relationTo: 'teams', value: teamID },
    scope: { relationTo: 'workspaces', value: workspaceID },
  },
})
```

A group says who holds a grant, and a scope says where it counts. `teams` is both in this example: a team holds a grant on a workspace, and a user holds a grant in a team. Being a member of a team gives no rights in that team's own scope until a grant says so.

One of three options on the group declaration says who the members are: `userField` (a relationship field on the user that lists the user's groups), `membersField` (a relationship field on the group that lists its users) or `groupsOf` (your own function). Membership is read on every request, so a user who leaves a team loses what the team holds on their next request. [docs/scopes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#who-is-in-a-group) compares the three.

> [!WARNING]
> The plugin does not guard the membership field. Whoever may write it can put a user in a group, themselves included, and so give that user everything the group holds. Put access on the field yourself.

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

Over REST, GraphQL and the Local API with `overrideAccess: false`, a user can write a grant only for a scope where they hold `permissions:manage-grants`, in that scope or everywhere. The grant may contain only what the writer holds there. The lead of a team, given `permissions:manage-grants` in a grant for that team, can therefore manage the team and nothing else. An attempt to give more gets `403` with `You cannot grant what you do not hold yourself: <capabilities>.`

A user can read their own grants. Grants are deleted with their holder and with their scope document.

### Checks with a scope

`perms.has` without options passes only for a user who holds the capability everywhere. The options widen it:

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

If your application already stores who belongs to which team, a grant resolver reads that data and no grant documents are needed. See [Memberships you already store](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#memberships-you-already-store).

## Combining rules

An access rule is often "this capability, or the document is public". Three combinators join access functions and handle the cases where one of them returns a `Where`:

```ts
access: {
  // Anybody reads published posts. Holders of posts:read read the rest, within their scopes.
  read: scoped.anyOf(() => ({ status: { equals: 'published' } }), scoped.can('posts:read')),
  // Both must hold: the capability, and the post is not locked.
  update: scoped.allOf(scoped.can('posts:update'), () => ({ locked: { not_equals: true } })),
}
```

| Combinator | Result |
|---|---|
| `anyOf` | `true` if any input is `true`. Otherwise the `Where` results joined with `or`, or `false` when there are none |
| `allOf` | `false` if any input is `false`. Otherwise the `Where` results joined with `and`, or `true` when all inputs are `true`. With no inputs it is `false` |
| `firstOf` | The result of the first input that is not `false`. Later inputs are not called |

They are methods of the permissions object and also exports of the package, for use without one.

## Admin panel and client-side checks

Hiding something is never a check. Each example in this section has the server-side rule next to the display rule.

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

`access.admin` on the admin panel's user collection decides who may open the panel: `admin: scoped.adminAccess('posts:read', { anyScope: true })`.

`hidden` works because the plugin adds a third field to the user, `permissions`. It is computed when one user document is read, is not stored, and holds the user's effective capabilities. Payload calls `admin.hidden` with only the user and expects an answer at once, so the capabilities have to be on the user document. A user can read their own `permissions` field, and holders of `permissions:manage-grants` can read anyone's.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-permissions/main/.github/assets/screenshots/grant-edit.png" width="820" alt="A grant in the Payload admin panel: the holder is the user lead@example.com, the scope is the team Web, the role is Editor, and the capabilities are permissions:manage-grants and teams:read."></p>

In your own React code, a server component makes the real check and passes a snapshot of the user's capabilities to the provider:

```tsx
// page.tsx (server component)
import config from '@payload-config'
import { PermissionsProvider } from '@xtr-dev/payload-permissions/client'
import { headers } from 'next/headers'
import { getPayload } from 'payload'

import { perms } from '../permissions'
import { Report } from './Report'
import { Toolbar } from './Toolbar'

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

// A type import, so that the server code stays out of the browser bundle.
import type { perms } from '../permissions'

type Capability = InferCapability<typeof perms>

export const Toolbar = () => {
  const { has } = usePermissions<Capability>()
  // Display only. The endpoint behind the button checks `perms.has` again.
  return has('reports:export') ? <button type="button">Export</button> : null
}
```

Without `initial`, the provider fetches `GET /api/permissions/me`, which the plugin adds, and `has` returns `false` until the answer is in. `has` in the browser takes `{ scope: { team: id } }`, `{ document: { collection, id } }` and `{ anyScope: true }`. It does not work out which scopes a document is in.

## Guards

These rules stop a user from giving themselves, or anybody else, more than they hold. They apply to REST, GraphQL and Local API calls with `overrideAccess: false`.

- A user can change roles only with `permissions:manage-roles`, and cannot add to a role a capability they do not hold themselves.
- The `roles` and `capabilities` fields on a user can be written only by users who hold `permissions:manage-grants` everywhere, on create as well as on update, and only with what the writer holds.
- A grant can be written only as described under [Who may write grants](#who-may-write-grants).
- A document cannot be created in, or moved into, a scope where the writer lacks the create or update capability of its collection.

Taking away is not restricted in the same way: a user who may edit a role, or another user's roles, can remove a capability they do not hold themselves.

Four rules also apply to server code that overrides access, because they keep the installation usable:

- A system role cannot be deleted, and its key cannot change.
- A role declared `protected` keeps `*`, so one edit cannot lock every administrator out.
- The capabilities of a role declared `codeOwned` cannot be changed.
- A capability the code does not define cannot be stored. One that is already stored and was later removed from the code grants nothing, and a warning is logged that names the role, user or grant it is on.

The rule under [Public sign-up](#public-sign-up) is a fifth: it applies to every create that carries a request without a logged-in user, whether or not access is overridden.

[docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md) has every rule with its status code and message, the `superAdmin` option for getting back in when the stored roles lock everybody out, the `onChange` hook for an audit log, and how to translate the messages.

## Public sign-up

Read this if visitors can create their own account, in any user collection.

> [!WARNING]
> Never pass data from a request body into `roles` or `capabilities` of a user. Pick the fields a visitor may set (`email`, `password`) and pass only those to `payload.create`.

The plugin refuses, with `403` and `Roles and capabilities cannot be set without being logged in.`, a create that arrives over REST or GraphQL without a logged-in user and carries a non-empty `roles` or `capabilities`, in every user collection except the admin panel's. That covers Payload's `first-register` route, which exists on every auth collection and creates the first account with access overridden, and your own endpoint when it calls `payload.create({ req, overrideAccess: true })`.

It does not cover an endpoint that calls `payload.create` without `req`. Payload treats that as server code outside any request, and so does the plugin: whatever the endpoint puts in `roles` is stored.

To give new accounts a role, do not send it with the data. Set `defaultRole`, which gives the role to every user created without one:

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

When the role depends on the collection, set it in a hook on the server. [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#public-sign-up) has that hook, a sign-up endpoint, and the list of creates the rule leaves alone.

## Caching

Roles are kept in memory per Payload instance and reloaded when the copy is older than `roleCacheTtlMs`, 5000 by default. A role edited on one server is therefore honoured in its old form by the other servers for at most that long, plus the requests already running. `roleCacheTtlMs: 0` loads the roles on every request that makes a check.

The server that made the edit drops its copy at once. It does so before the edit is committed, so on a database with transactions another request on that server can load the old roles in that moment and keep them for one more `roleCacheTtlMs`.

The copy is used for checks only. Whether a user may write a role, the `roles` and `capabilities` of a user, or a grant is decided from the roles as the database has them, on every server. A capability that was taken from a role elsewhere a second ago can therefore not be passed on or kept by granting it.

Nothing else is kept between requests. A user's own roles, group memberships and grants are read per request, so revoking them takes effect on the user's next request on every server.

A request that makes no check costs nothing. A request that makes checks costs one query for the user's grants, however many checks it makes, plus one query for each group type declared with `membersField`, plus the roles query when the copy has expired. A request that checks `permissions:manage-roles` or `permissions:manage-grants`, or that writes roles or grants, always makes the roles query. Without a grants collection there is no grants query.

## With other plugins

For a collection that another plugin adds, declare it in `definePermissions` and pass `perms.crud(slug)` to that plugin's own access option:

```ts
billingPlugin({
  collections: {
    invoices: { access: perms.crud('invoices') },
    payments: { access: perms.crud('payments') },
    refunds: { access: perms.crud('refunds') },
  },
})
```

[docs/recipes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md) has the options for each of the six other xtr.dev plugins, the `enforce` option for collections whose plugin has no access option, and how the plugin combines with `@payloadcms/plugin-multi-tenant`.

Endpoints of another plugin make their own checks, and some call the Local API with access overridden. This plugin does not change that.

## Reference

### Plugin options

`permissionsPlugin(perms, options?)`. Every option is optional.

| Option | Type | Default | Description |
|---|---|---|---|
| `systemRoles` | `SystemRole[]`: `{ key, capabilities, label?, description?, protected?, codeOwned? }` | `[]` | Roles that must exist. See [Capabilities and roles](#capabilities-and-roles). `label` defaults to the key |
| `firstUserRole` | `string` | none | Key of the role the first user of the admin panel's user collection gets, in addition to roles sent with the create |
| `defaultRole` | `string` | none | Key of the role for a user created without a role |
| `userCollections` | `string[]` | `[admin.user]`, which is `['users']` unless your config sets it | The auth collections whose users can hold roles and grants. Users of other auth collections hold nothing |
| `enforce` | `string[]` | `[]` | Declared collections on which the plugin puts `perms.crud(slug)` itself, replacing `create`, `read`, `update`, `delete` and `readVersions`. See [docs/recipes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md#collections-without-an-access-option) |
| `superAdmin` | `({ user, payload, req? }) => boolean \| Promise<boolean>` | none | Users for whom it returns `true` pass every check, whatever is stored. See [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#a-way-back-in) |
| `grantResolvers` | `GrantResolver[]` | `[]` | Sources of grants other than the grants collection. See [docs/scopes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#memberships-you-already-store) |
| `grants` | `{ slug?, overrides? } \| false` | `{ slug: 'permission-grants' }` | The grants collection. `false` adds none |
| `roles` | `{ slug?, overrides? }` | `{ slug: 'roles' }` | The roles collection. `overrides` receives the collection config and returns the one to register |
| `userFields` | `{ roles?, capabilities?, effective? }` | `roles`, `capabilities`, `permissions` | Names of the three fields added to each user collection |
| `roleCacheTtlMs` | `number` | `5000` | See [Caching](#caching) |
| `endpoint` | `{ path? } \| false` | `{ path: '/permissions/me' }` | The endpoint the React provider reads. `false` adds none |
| `admin` | `{ capabilityPicker?, group? }` | `{ capabilityPicker: true }` | `capabilityPicker: false` shows capability lists as plain text inputs, and no import map entry is needed. List views then show a capability list as JSON. `group` is the navigation group of the roles and grants collections |
| `onChange` | `(event) => void \| Promise<void>` | none | Called after a role, a user's roles or capabilities, or a grant changed. See [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#an-audit-log) |
| `onUnknownCapability` | `({ capabilities, payload, source }) => void` | logs a warning | Called when a role, a user, a grant or a grant resolver names a capability the code does not define. `source` says which one |
| `messages` | `Partial<PermissionMessages>` | English texts | The texts of the errors users can see. See [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#messages) |

Changing a slug, a field name or `userCollections`, and declaring the first scope, changes the database schema, so Postgres and SQLite need a new migration. Adding or removing a capability does not: capability lists are stored as text.

### What the plugin adds

| Added | Where | Notes |
|---|---|---|
| `roles` collection | Your config | Fields `key`, `label`, `description`, `capabilities`, `system`. Every logged-in user of a user collection can read keys and labels, which the role picker needs. `capabilities` is readable only with `permissions:manage-roles` or `permissions:manage-grants` |
| `permission-grants` collection | Your config, when a scope or a `documentGrants` collection is declared | Fields `holder`, `scope`, `roles`, `capabilities` |
| `roles`, `capabilities`, `permissions` fields | Each user collection | `permissions` is computed and not stored |
| `GET /api/permissions/me` | Your config's endpoints | The requesting user's effective capabilities. Without a login it answers `200` with empty lists |
| Hooks | The user collections, the scope and group collections, and collections with `scopedBy` or `creatorCapabilities` | The guards, the default roles, and the removal of grants with their holder or scope |

[docs/reference.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md) has the options of `definePermissions`, every helper of the permissions object, the three entry points and their exports, and the snapshot format.

## Limits and caveats

- **No inheritance between scopes**, and no parent relation between scope types. A grant in an organisation does not reach its teams.
- **No deny rules.** Capabilities only add.
- **No conditions on a grant other than its scope**, such as an expiry date or "own documents only". For the second, write a `Where` and combine it with [`anyOf`](#combining-rules).
- **No roles for a group that count everywhere.** A grant held by a group always has a scope.
- **No guard on group membership.** See [Groups as holders](#groups-as-holders).
- **Trashed documents keep their grants.** Moving a user, a group or a scope document to Payload's trash runs no delete hook, so their grants stay until the document is deleted for good.
- **A holder who may update a document may take it out of a scope**, also out of every scope, after which only users who hold the capability everywhere reach it.
- **No push between servers when a role changes.** The bound is `roleCacheTtlMs`, see [Caching](#caching).
- **No capabilities for collections or globals you did not list**, and no migration from an existing role field.
- **Hooks of yours that set a scope field** run after the plugin's checks, which see the data as the client sent it. Check with `perms.has` in such a hook.
- **`usersWhere` leaves out** users who pass only because of `superAdmin`, members of groups declared with `groupsOf` unless the group also has `membersOf`, and holders that come from a grant resolver without `holders`.
- **The browser check does not evaluate documents.** `has` from `usePermissions` knows the capabilities per scope and not which scopes a document is in.
- **The capability picker and the error texts are in English.** The error texts can be replaced through `messages`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The **Capabilities** field is a free-text input without the list of capabilities, and the server log has `getFromImportMap: PayloadComponent not found in importMap` | The import map lacks the picker. Run `pnpm payload generate:importmap`. To keep the text input on purpose, set `admin: { capabilityPicker: false }` |
| `This permissions object is not in use: add permissionsPlugin(perms) to the plugins of the Payload config.` | A helper ran on a permissions object that no plugin call received. Pass the same object to `permissionsPlugin` that your collections use |
| `permissionsPlugin: the collection "…" (…) is not in the config.` at start-up | A collection named in `definePermissions`, `userCollections` or `enforce` does not exist yet when the plugin runs. If another plugin adds it, list `permissionsPlugin` after that plugin |
| `perms.crud: "…" is not declared in definePermissions.` | Add the collection under `collections` |
| `permissionsPlugin: the field "…" of "…" (…) must be a relationship to "…" alone.` | A `scopedBy` field, a group's `userField` or a group's `membersField` points at several collections or is not a relationship. The checks compare ids, so the field must point at one collection |
| A user holds a role and still gets `403` | The user is in an auth collection that is not in `userCollections`, or the role's capability is no longer defined in code (the log has `payload-permissions: role "…" holds capabilities the code does not define`), or the capability is held in a scope and the check asked for everywhere |
| A user with a grant in a team gets `403` on create | The data must name the scope: send the `scopedBy` field. The message is `You do not hold "<slug>:create" in the scope of this document.` when the collection's own access let the request through |
| `{ payload, user }` holds nothing in a script | With more than one user collection, the user object needs its `collection` property, such as `collection: 'users'`. `req.user` and the user from `payload.auth` have it. Add it to a user document you loaded yourself |
| `hidden` hides a collection from everybody | The user document has no `permissions` field, for example with a custom auth strategy that builds the user itself |
| A role change shows on one server and not on another | The role cache. See [Caching](#caching) |
| `Roles and capabilities cannot be set without being logged in.` | See [Public sign-up](#public-sign-up) |

## More documentation

The `docs` folder is not in the npm package. The links go to GitHub.

- [Scopes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md): what a grant reaches, nested folders, the three kinds of group membership, write checks, grant resolvers.
- [Guards](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md): who may change roles and grants, public sign-up, `superAdmin`, the audit hook, messages and status codes.
- [Recipes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md): the other xtr.dev plugins, `enforce`, `@payloadcms/plugin-multi-tenant`.
- [Reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md): `definePermissions`, the permissions object, entry points, exports, the snapshot.
- [Design](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md), for maintainers and reviewers: the data model and why it is this way, the check as a table, the threat model.

## Development

`pnpm install`, then `pnpm dev` for the dev app on SQLite: a small publishing tool with four scope types, a team as group, nested folders and a shared post. Its seed creates four accounts with the password `test`, described in [`dev/seed.ts`](https://github.com/xtr-dev/payload-permissions/blob/main/dev/seed.ts). `pnpm test`, `pnpm lint` and `pnpm typecheck` run the checks, and [CONTRIBUTING.md](https://github.com/xtr-dev/payload-permissions/blob/main/CONTRIBUTING.md) has the commands for Postgres and MongoDB. Report bugs in the [issue tracker](https://github.com/xtr-dev/payload-permissions/issues).

## License

MIT
