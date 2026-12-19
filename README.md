# Payload Permissions

<p align="center">
  <img src="https://raw.githubusercontent.com/xtr-dev/payload-permissions/main/.github/assets/logo.svg" width="96" height="96" alt="">
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@xtr-dev/payload-permissions"><img src="https://img.shields.io/npm/v/@xtr-dev/payload-permissions" alt="npm version"></a>
  <a href="https://github.com/xtr-dev/payload-permissions/actions/workflows/ci.yml"><img src="https://github.com/xtr-dev/payload-permissions/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://payloadcms.com"><img src="https://img.shields.io/npm/dependency-version/@xtr-dev/payload-permissions/peer/payload" alt="Payload peer dependency range"></a>
  <a href="https://github.com/xtr-dev/payload-permissions/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@xtr-dev/payload-permissions" alt="License"></a>
  <a href="https://plugins.xtr.dev/permissions/"><img src="https://img.shields.io/badge/docs-plugins.xtr.dev-informational" alt="Documentation"></a>
</p>

A [Payload](https://payloadcms.com) 3 plugin for access control with roles that are edited in the admin panel. You define in code the capabilities that can be checked, such as `posts:update` or `reports:export`. A role is a document with a list of capabilities, and a user holds roles everywhere or, through a grant, within one team, workspace or single document.

It is for applications where a `role` select field on the user is no longer enough: roles have to change without a deploy, rights differ per team, or a document is shared with one person. If every user of a tenant may do the same things, [`@payloadcms/plugin-multi-tenant`](https://payloadcms.com/docs/plugins/multi-tenant) alone is simpler.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-permissions/main/.github/assets/screenshots/role-capability-picker.png" width="820" alt="The Editor role in the Payload admin panel. Its Capabilities field holds five posts capabilities, and the open picker lists the other capabilities the code defines, starting with the wildcard and the two built-in ones."></p>

The plugin adds:

- A `roles` collection. A role has a key, a label and a list of capabilities.
- A `roles` and a `capabilities` field on your user collection, for what a user holds everywhere, and a computed `permissions` field.
- A `permission-grants` collection, when your definition says what a grant can be limited to. A grant gives a user, or a group such as a team, roles and capabilities within one document, called the grant's scope: a team, a workspace or a single post.
- Helpers that turn this data into Payload access functions. For a user who holds a capability only in some scopes, the access function returns a query constraint (a Payload `Where`), so a list shows the documents of those scopes.
- `GET /api/permissions/me` and a React provider, for showing or hiding interface elements in the browser.

It sets `access` on none of your collections unless you ask it to, and it has no deny rules, no inheritance between scopes and no expiry dates on grants. [Limits and caveats](#limits-and-caveats) has the full list.

```ts
import { definePermissions, permissionsPlugin } from '@xtr-dev/payload-permissions'

export const perms = definePermissions({
  collections: { posts: ['read', 'create', 'update', 'delete'] },
  custom: ['reports:export'],
})

// In a collection config: each operation checks its own capability, such as posts:update.
access: perms.crud('posts'),

// In `plugins` of the Payload config. `*` is the wildcard: a holder passes every check.
permissionsPlugin(perms, {
  systemRoles: [{ key: 'admin', label: 'Administrator', capabilities: ['*'], protected: true }],
  firstUserRole: 'admin',
})

// In an endpoint, a hook or a job. A string that is not a capability does not compile.
if (await perms.has(req, 'reports:export')) {
  // ...
}
```

## Contents

- [Install](#install)
- [More documentation](#more-documentation)
- [What to know before adopting it](#what-to-know-before-adopting-it)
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
- [Development](#development)
- [License](#license)

## Install

```bash
pnpm add @xtr-dev/payload-permissions
```

The package needs:

| | |
|---|---|
| Payload | `^3.67.0` (peer dependency). 3.67.0 is the first version in which a query on the versions of a document runs the hooks of its collection, and the plugin's check on queries is such a hook. On an older Payload the plugin stops the start of the application with an error that names both versions. CI runs the tests on 3.67.0 and on 3.96.0 |
| `@payloadcms/ui` and React | `^3.67.0` and `^18.2.0 \|\| ^19.0.0`, both optional peer dependencies. Only the capability picker of the admin panel and the React provider use them, and a Payload application with an admin panel has both |
| Node.js | `^22.23.5`, `^24.22.3` or `>=26.13.1`, which is what Payload 3.94 to 3.96 need. Payload 3.67 to 3.93 run on older Node.js versions themselves: a project on such a Payload and on Node.js 20 satisfies Payload, and still gets an engines warning from the plugin on install (an error with `engine-strict`). CI runs on Node.js 22. The package is ESM only |
| Database | SQLite, Postgres or MongoDB, with Payload's own adapters. CI runs the test suite on all three: SQLite, Postgres 16 and MongoDB 7 as a replica set |
| Your Payload config | An auth collection. The plugin adds its fields to the admin panel's user collection (`admin.user`, `users` by default) unless you name others in [`userCollections`](#plugin-options) |

The plugin reads no environment variables.

## More documentation

The `docs` folder is not in the npm package. The links go to GitHub.

- [Scopes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md): what a grant reaches, nested folders, the three kinds of group membership, write checks, grant resolvers.
- [Guards](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md): who may change roles and grants, public sign-up, `superAdmin`, the audit hook, messages and status codes.
- [Recipes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md): the other xtr.dev plugins, `enforce`, `@payloadcms/plugin-multi-tenant`.
- [Actions of your own](https://github.com/xtr-dev/payload-permissions/blob/main/docs/actions.md): a `publish` capability on a collection with drafts, and the routes to a published document that an access function does not see.
- [Reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md): `definePermissions`, the permissions object, entry points, exports, the snapshot.
- [Design](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md), for maintainers and reviewers: the data model and why it is this way, the check as a table, the threat model.

## What to know before adopting it

- The plugin guards only what you tell it to. A collection without `access` stays open to every logged-in user, as in any Payload application. Put `perms.crud(slug)` or your own functions on each collection, global and custom endpoint. On a collection that has `perms.crud(slug)`, an operation whose action you did not declare is refused to everyone except a user who holds `*` everywhere.
- Queries are checked on every collection, also the ones you did not list. A `where` or a `sort` that goes through a relationship or a join into a collection the user does not read in full answers `400`. That includes queries your application already makes with `overrideAccess: false` for users who read only some documents of the related collection. Such a query got an answer before the plugin was added and is refused after.

  Search your code for filters such as `where[author.email]` before you deploy. The rule and the ways around it are under [Limits and caveats](#limits-and-caveats).
- Local API calls skip the checks unless you pass `overrideAccess: false`. That is Payload's default, and the plugin keeps to it: server code that overrides access can read and write everything and can give any role to any user. The few rules that still apply to it are listed under [Guards](#guards).
- Visitors who can create their own account must not choose their own roles. If you have a sign-up endpoint or a second user collection such as `customers`, read [Public sign-up](#public-sign-up) before you deploy.
- The plugin does not guard who is in a group. A grant can be held by a group, such as a team, and then counts for every member. Whoever may edit the field that says who is in a team can give themselves what the team holds. See [Groups as holders](#groups-as-holders).
- After a role changes, other servers can keep using the old version for up to 5 seconds. A change to a user's own roles or grants applies on that user's next request. See [Caching](#caching).

## Quick start

These steps add the plugin to a new Payload application: the blank template of `create-payload-app`, on SQLite. They end with one user who is refused and then, after you give them a role, allowed. The paths in the steps are those of that template.

1. Create the application, unless you have one:

   ```bash
   npx create-payload-app@latest -n your-app -t blank --db sqlite \
     --db-connection-string file:./your-app.db --use-pnpm --no-git --no-agent
   ```

2. Install the package in the application:

   ```bash
   cd your-app
   pnpm add @xtr-dev/payload-permissions
   ```

3. In `src/permissions.ts`, define the capabilities. Each collection you list gets one capability per action, named `<slug>:<action>`.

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

4. In `src/collections/Posts.ts`, add a collection that uses them.

   ```ts
   // src/collections/Posts.ts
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

5. Add the collection and the plugin to `src/payload.config.ts`. The template's config already has `buildConfig` and the `Users` and `Media` collections. Add the lines that mention `Posts`, `perms` and `permissionsPlugin`:

   ```ts
   // src/payload.config.ts
   import { permissionsPlugin } from '@xtr-dev/payload-permissions'

   import { Posts } from './collections/Posts'
   import { perms } from './permissions'

   export default buildConfig({
     // ...
     collections: [Users, Media, Posts],
     plugins: [
       permissionsPlugin(perms, {
         systemRoles: [
           // `protected` stops anyone from taking `*` away from this role.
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

6. Regenerate the import map and the types. The import map is needed because capability lists are edited with a picker, which is a custom component of the admin panel.

   ```bash
   pnpm payload generate:importmap
   pnpm payload generate:types
   ```

7. Update the database. The plugin adds the `roles` collection and three fields on `users`: `roles`, `capabilities` and the computed `permissions`, which is not stored. On SQLite that is the tables `roles`, `roles_texts`, `users_rels` and `users_texts`.

   In development the SQLite and Postgres adapters apply the change when the application starts, and MongoDB needs no migration. Where you deploy with migrations, create and run one: `pnpm payload migrate:create add_permissions`, then `pnpm payload migrate`.

8. Start the application with `pnpm dev`, open `http://localhost:3000/admin` and create the first user. Because of `firstUserRole`, this user gets the Administrator role. The form also shows a **Roles** and a **Capabilities** field.

   Leave them empty. The Administrator role is added whatever they contain, and the **Roles** list stays on "Loading..." on this screen, because the admin panel loads its options only for a logged-in user. The panel now has a **Roles** collection with the two roles, and every user has a **Roles** and a **Capabilities** field.

9. In the admin panel, create a post, and create a second user, `writer@example.com`, without a role.

10. Ask for the posts as the second user. Log in over REST, with the password you gave that user, and send the `token` field of the response in the second request. The commands assume the port of `pnpm dev`, 3000:

    ```bash
    curl -X POST http://localhost:3000/api/users/login \
      -H 'Content-Type: application/json' -d '{"email":"writer@example.com","password":"<password>"}'
    curl -i http://localhost:3000/api/posts -H 'Authorization: JWT <token>'
    ```

    The answer is `403` with `You are not allowed to perform this action.`, which is Payload's text for a refused operation.

11. As the first user, open the second user in the admin panel, pick **Editor** under **Roles** and save. The same `curl` now returns the post, with status `200`. The role applies from the user's next request, and they do not have to log in again.

    Operations the Editor role does not cover are still refused:

    | Request as the second user | Result |
    |---|---|
    | `DELETE /api/posts/<id>` | `403` |
    | `PATCH /api/posts/<id>` with `{ "title": "Hello again", "published": true }` | `200`. The title changes and `published` stays as it was: Payload drops a field the user may not write and reports no error |
    | `PATCH /api/users/<own id>` with `{ "roles": [<id of the Administrator role>] }` | `403` with `You cannot grant what you do not hold yourself: "permissions:manage-grants".` |

    If the last request answers `423` instead, the second user is still open in the admin panel from step 11. Payload locks a document while somebody edits it. Leave that page and send the request again.

    `roles` takes the ids of role documents, not their keys. The id of a role is in the address of its page in the admin panel, and in the answer of `GET /api/roles?where[key][equals]=admin`.

The second user can also open the admin panel, because Payload lets every user of the admin panel's user collection in. [Admin panel and client-side checks](#admin-panel-and-client-side-checks) shows how to limit that with a capability.

## Capabilities and roles

A **capability** is a string that code checks. The set is fixed by `definePermissions`: `<slug>:<action>` for every collection and action you list, the strings under `custom`, and three that always exist: the wildcard and the two built-in capabilities.

| Capability | What it is for |
|---|---|
| `*` | The wildcard. It passes every check where it is held: everywhere when the user holds it through the `roles` or `capabilities` field, and within one scope when it comes from a grant for that scope. A user who holds it everywhere is called a super user |
| `permissions:manage-roles` | Create, change and delete roles |
| `permissions:manage-grants` | Change the `roles` and `capabilities` of users, and write grants. Held through a grant, it lets its holder write grants in that one scope |

You choose the action names. `read`, `create`, `update` and `delete` are the ones `perms.crud` checks for the operation of the same name, and any other name, such as `publish`, is a capability you check yourself. [Actions of your own](https://github.com/xtr-dev/payload-permissions/blob/main/docs/actions.md) shows how for publishing on a collection with drafts.

Only the collections you list get capabilities. For a global, declare a capability under `custom` and use `perms.can` in the global's `access`.

A **role** is a document in the `roles` collection. Users who hold `permissions:manage-roles` edit roles in the admin panel, and a change needs no deploy. A user holds roles through the `roles` field on the user document.

The `capabilities` field next to it gives the user capabilities outside any role, called direct capabilities. Both fields count everywhere.

Three options decide which roles exist and who gets one:

- `systemRoles` lists roles that must exist. A role in the list that does not exist yet is created when Payload starts. After that, edits made in the admin panel are kept, a system role cannot be deleted, and its key cannot change.

  With `codeOwned: true`, the capabilities are written from the option every time Payload starts and cannot be edited. With `protected: true`, the role must list `*` and keeps it.
- `firstUserRole` names the role for the user created while the admin panel's user collection is empty. That user gets it in addition to any roles picked on the create-first-user screen, so the first account is an administrator whatever the form said. The one exception is server code: a Local API call outside a request that names roles itself, such as a seed script, gets exactly those roles.
- `defaultRole` names the role for every other user who is created without a role, in every user collection.

`firstUserRole` and `defaultRole` must each be a key in `systemRoles`.

## Checking a capability

| Helper | Use it for | Returns |
|---|---|---|
| `perms.crud(slug)` | The `access` of a collection | An access function for each of `create`, `read`, `update`, `delete` and `readVersions`. A declared action checks its capability. An action the collection does not declare is refused to everyone except a super user |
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

A misspelled capability, such as `perms.has(req, 'reports:exprt')`, does not compile.

`perms.crud(slug)` sets all of `create`, `read`, `update`, `delete` and `readVersions`, whatever the collection declares. An operation whose action is in the declaration checks the capability of that name, and `readVersions` checks `<slug>:read`. An operation whose action is not declared is refused for everyone except a super user: a user who holds `*` everywhere, or one for whom the [`superAdmin`](#plugin-options) option returns `true`.

`*` held in a grant for one scope does not open it, and neither does any role, because there is no capability to hold. Local API calls that override access are not checked, as always.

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

- **Create.** Payload treats a `Where` returned from create access as allowed. `perms.can('<slug>:create')` therefore returns a boolean. To guard create with another capability, use `perms.canCreate(capability)`.
- **Versions.** Payload leaves `readVersions` open to every logged-in user unless the collection sets it. Use `perms.canReadVersions('<slug>:read')`. `perms.can` would compare version ids with document ids there.

The other helpers (`adminAccess`, `hidden`, `usersWhere`, `snapshot`, `isSuperUser`) are in the [reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md#the-permissions-object).

## Scoped grants

A role on the user counts everywhere. A **grant** counts in one **scope**, and a scope is always one document: a team, a workspace, or a single post. Grants are documents in the `permission-grants` collection, each with a `holder`, a `scope`, and `roles` and `capabilities`.

The collection is added when `definePermissions` has an entry under `scopes` or a collection with `documentGrants`. The definition below has both.

The examples from here on use a second definition, `scoped`, in place of the quick start's `perms`. An application has one permissions object and passes it to one `permissionsPlugin` call, so in your code this is still `perms` in `src/permissions.ts`.

If you try them in the quick start's application, start with a new database file. The `posts` collection below has other fields than the quick start's. With the old file, the SQLite adapter stops at start to ask in the terminal whether a column was renamed, and the first request waits until you answer.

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
    workspaces: ['read', 'update'],
  },
})
```

- `scopes` names the collections whose documents a grant can be limited to. Each gets a name, the scope type, so that code can write `{ team: id }`.
- `scopedBy` says which relationship field puts a document in a scope. A post whose `team` field is team 7 is in the scope "team 7". The field must be a relationship to the scope's collection alone.

  A collection with `scopedBy` also gets hooks that check every create and every move to another scope, whether its `access` comes from `perms.crud` or from functions of your own. If users without any capability create documents in the collection, or a hook of yours fills the scope field, turn the hooks off with `scopeWriteChecks: false` and decide in the collection's own access who may write where. See [Creating and moving documents](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#creating-and-moving-documents).
- `documentGrants: true` allows a grant whose scope is one post. `creatorCapabilities` gives such a grant to the logged-in user who creates a post.
- `groups` names the collections whose documents can hold a grant for their members. [Groups as holders](#groups-as-holders) explains it.
- A collection under `scopes` or `groups` gets capabilities only when it is also listed under `collections`, as `teams` and `workspaces` are here.

The collections use the access helpers as before:

```ts
export const Teams: CollectionConfig = {
  slug: 'teams',
  access: scoped.crud('teams'),
  admin: { useAsTitle: 'name' },
  fields: [{ name: 'name', type: 'text', required: true }],
}

export const Workspaces: CollectionConfig = {
  slug: 'workspaces',
  access: scoped.crud('workspaces'),
  admin: { useAsTitle: 'name' },
  fields: [{ name: 'name', type: 'text', required: true }],
}

export const Documents: CollectionConfig = {
  slug: 'documents',
  access: scoped.crud('documents'),
  admin: { useAsTitle: 'title' },
  fields: [
    { name: 'title', type: 'text', required: true },
    // The `scopedBy` field: it puts the document in a workspace.
    { name: 'workspace', type: 'relationship', relationTo: 'workspaces' },
  ],
}

export const TeamPosts: CollectionConfig = {
  slug: 'posts',
  access: scoped.crud('posts'),
  admin: { useAsTitle: 'title' },
  fields: [
    { name: 'title', type: 'text', required: true },
    // The `scopedBy` field: it puts the post in a team.
    { name: 'team', type: 'relationship', relationTo: 'teams' },
  ],
}
```

`teams` and `workspaces` declare only `read` and `update`, so `scoped.crud` refuses create and delete of both to everyone except a super user. That is on purpose: deleting a team or a workspace also deletes the grants that have it as holder or scope. Declare `create` and `delete` when you want to give those operations to a role. A scope or group collection that you leave without `access` stays open to every logged-in user, like any Payload collection.

### Rights within a team

A grant is a document, and there are three ways to create one:

- In the admin panel, under **Permission Grants**.
- Over REST or GraphQL: `POST /api/permission-grants` with the `data` of the examples below as the JSON body.
- With `payload.create` in server code, such as a seed script, a hook or an endpoint. The examples in this README do this. As everywhere in Payload, such a call is not checked unless it passes `overrideAccess: false` and a `user`.

This grant makes one user an editor of one team. `roles` takes ids of role documents, and `capabilities` takes strings. Here `editorRoleID` is the id of the quick start's Editor role, which `payload.find({ collection: 'roles', where: { key: { equals: 'editor' } } })` returns.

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

With that grant, and no role on the user document, the user's requests get these results:

| Request | Result |
|---|---|
| `GET /api/posts` | The posts whose `team` is that team. The read access returns the `Where` `{ team: { in: [teamID] } }`, and Payload applies it to the query |
| `GET /api/posts/<id>` of another team's post | `404`, as for any document a `Where` leaves out |
| `PATCH` of another team's post | `403` |
| `POST /api/posts` with `team` set to that team | Created |
| `POST /api/posts` without a `team`, or with another team | `403` |
| `PATCH` that sets `team` to another team | `403`. A user who holds a capability only in some scopes (a scoped holder) cannot move a document into a scope where they do not hold the capability |
| `GET /api/teams/<id>` of that team | The team, because the grant contains `teams:read`. A grant in a scope also reaches the scope document itself |

A user with no grant and no role gets `403` on the list.

A grant reaches the documents that carry its scope in a `scopedBy` field, and the scope document itself. Nothing is inherited: a grant in an organisation does not reach the teams of that organisation or their posts. [docs/scopes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#what-a-grant-reaches) shows how to make a grant reach further, with nested folders as the example.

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

A group says who holds a grant, and a scope says where it counts. `teams` is both in the definition above: here a team holds a grant on a workspace, and under [Rights within a team](#rights-within-a-team) a user holds a grant in a team.

Being a member of a team gives no rights in that team's own scope until a grant says so. A member cannot even read the team document. To let the members of a team read it, give the team a grant on itself: `holder` and `scope` both `{ relationTo: 'teams', value: teamID }`, with `capabilities: ['teams:read']`.

One of three options on the group declaration says who the members are: `userField` (a relationship field on the user that lists the user's groups), `membersField` (a relationship field on the group that lists its users) or `groupsOf` (your own function). Membership is read on every request, so a user who leaves a team loses what the team holds on their next request. [docs/scopes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#who-is-in-a-group) compares the three.

> [!WARNING]
> Putting a user in a group gives that user everything the group holds. The plugin refuses a write that adds a group to a user, or a user to a group, unless the writer could write the group's grants for that user: they need `permissions:manage-grants` in the scope of each grant, and what it contains. A group that holds no grant yet asks nothing, and a grant it gets later reaches everybody in it. So put access on the field yourself that says who may edit membership at all.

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

Over REST, GraphQL and the Local API with `overrideAccess: false`, a user can write a grant for a scope only when they hold `permissions:manage-grants` in that scope or everywhere. The grant may contain only what the writer holds there. A team lead who holds `permissions:manage-grants` through a grant for their team can therefore write grants for that team and for no other scope, and cannot change anyone's `roles` field. An attempt to give more gets `403` with `You cannot grant what you do not hold yourself:` and the capabilities that are missing.

A user can read their own grants. Grants are deleted with their holder and with their scope document.

<p align="center"><img src="https://raw.githubusercontent.com/xtr-dev/payload-permissions/main/.github/assets/screenshots/grant-edit.png" width="820" alt="A grant in the Payload admin panel: the holder is the user lead@example.com, the scope is the team Web, the role is Editor, and the capabilities are permissions:manage-grants and teams:read."></p>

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

`canField` looks at the document being read or written. If that document lacks its `scopedBy` field, for instance because the request selected other fields, a scoped holder is refused.

If your application already stores who belongs to which team, a grant resolver reads that data and no grant documents are needed. See [Memberships you already store](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#memberships-you-already-store).

## Combining rules

An access rule is often "this capability, or the document is public". Three combinators join access functions and handle the cases where one of them returns a `Where`:

```ts
access: {
  // Anyone reads published posts. Holders of posts:read read the rest, within their scopes.
  read: scoped.anyOf(() => ({ status: { equals: 'published' } }), scoped.can('posts:read')),
  // Both must be true: the user holds the capability, and the post is not locked.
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

Hiding an element protects nothing: the server still has to check. Each example in this section has the server-side rule next to the display rule.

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

`hidden` reads the `permissions` field that the plugin adds to the user. The field is computed when one user document is read and is not stored. It contains the user's effective capabilities: everything the user holds through roles, the `capabilities` field and grants.

Payload calls `admin.hidden` with only the user and expects an answer at once, so the capabilities have to be on the user document. A user can read their own `permissions` field, and users who hold `permissions:manage-grants` everywhere can read anyone's.

In your own React code, a server component makes the check and passes a snapshot of the user's capabilities to the provider. The two files below are a page of the quick start's application, in `src/app/(frontend)/reports/`. `Report` stands for a component of your own.

```tsx
// src/app/(frontend)/reports/page.tsx (server component)
import config from '@payload-config'
import { PermissionsProvider } from '@xtr-dev/payload-permissions/client'
import { headers } from 'next/headers'
import { getPayload } from 'payload'

import { perms } from '../../../permissions'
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
// src/app/(frontend)/reports/Toolbar.tsx
'use client'

import type { InferCapability } from '@xtr-dev/payload-permissions'

import { usePermissions } from '@xtr-dev/payload-permissions/client'

// A type import, unlike in page.tsx, so that the server code stays out of the browser bundle.
import type { perms } from '../../../permissions'

type Capability = InferCapability<typeof perms>

export const Toolbar = () => {
  const { has } = usePermissions<Capability>()
  // Display only. The endpoint behind the button checks `perms.has` again.
  return has('reports:export') ? <button type="button">Export</button> : null
}
```

Without `initial`, the provider fetches `GET /api/permissions/me`, which the plugin adds, and `has` returns `false` until the answer is in. `has` in the browser takes `{ scope: { team: id } }`, `{ document: { collection, id } }` and `{ anyScope: true }`. An id can be a number or a string: `7` and `'7'` name the same document. `has` does not work out which scopes a document is in.

## Guards

These rules stop a user from giving themselves, or anyone else, more than they hold. They apply to REST, GraphQL and Local API calls with `overrideAccess: false`.

- A user can create, change or delete a role only with `permissions:manage-roles`, and cannot add to a role a capability they do not hold themselves.
- The `roles` and `capabilities` fields on a user can be written only by users who hold `permissions:manage-grants` everywhere, on create as well as on update, and only with what the writer holds. A user without that capability who adds a role or a capability gets `403`. The message names `permissions:manage-grants` and not what the role contains. One who sends the fields without adding anything gets no error: Payload drops the two fields and saves the rest.
- A grant can be written only as described under [Who may write grants](#who-may-write-grants).
- A document cannot be created in, or moved into, a scope where the writer lacks the create or update capability of its collection.
- A duplicate is a create of everything the copy contains, and restoring a role or a grant from Payload's trash is a create too.

Taking away is not restricted in the same way: a user who may edit a role, or another user's roles, can remove a capability they do not hold themselves.

Four rules also apply to server code that overrides access. The first three keep an installation from locking its administrators out, and the fourth keeps stored capabilities to the ones the code defines:

- A system role cannot be deleted or moved to the trash, and its key cannot change.
- A role declared `protected` keeps `*`, so one edit cannot lock every administrator out.
- The capabilities of a role declared `codeOwned` cannot be changed.
- A capability the code does not define cannot be stored. One that is already stored and was later removed from the code grants nothing, and a warning is logged that names the role, user or grant it is on.

The rule under [Public sign-up](#public-sign-up) is a fifth: it applies to every create of a user that carries a REST or GraphQL request, whether or not access is overridden.

[docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md) has every rule with its status code and message, the `superAdmin` option for getting back in when the stored roles lock everyone out, the `onChange` hook for an audit log, and how to translate the messages.

## Public sign-up

Read this if visitors can create their own account, in any user collection.

> [!WARNING]
> Never pass data from a request body into `roles` or `capabilities` of a user. Pick the fields a visitor may set (`email`, `password`) and pass only those to `payload.create`.

A create of a user that arrives with a request, over REST or GraphQL, can carry `roles` or `capabilities` only when the user of that request may give them. Without a logged-in user the client gets `403` with `Roles and capabilities cannot be set without being logged in.` A logged-in user needs `permissions:manage-grants` everywhere and must hold what they give, as for any other write to a user. The rule does not depend on access control: it covers Payload's `first-register` route, which exists on every auth collection and creates the first account with access overridden, and your own endpoint when it calls `payload.create({ req, overrideAccess: true })`. The one exception is the first user of the admin panel's collection.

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

Each server keeps the roles in memory and reloads them when its copy is older than `roleCacheTtlMs`, 5000 milliseconds by default. After a role is edited on one server, the other servers can keep using the old version for at most that long, plus the requests already running. `roleCacheTtlMs: 0` loads the roles on every request of a logged-in user.

The server that made the edit drops its copy at once. It does so before the edit is committed, so on a database with transactions another request on that server can load the old roles in that moment and keep them for one more `roleCacheTtlMs`.

The copy is used for checks only. Whether a user may write a role, the `roles` and `capabilities` of a user, or a grant is decided from the roles as the database has them, on every server. A capability that was taken from a role elsewhere a second ago can therefore not be passed on or kept by granting it.

Nothing else is kept between requests. A user's own roles, group memberships and grants are read per request, so revoking them takes effect on the user's next request on every server.

A request without a logged-in user adds no queries. A request with one reads what the user holds once, however many checks it makes: one query for the grants of the user and their groups, plus one query for each group type declared with `membersField`, plus the roles query when the copy has expired. Your `superAdmin`, `groupsOf` and `grantsFor` functions are called once in that read. A request that logs in with a cookie, a token or an API key pays this even when it makes no check, because the user's `permissions` field is computed when Payload authenticates them.

On Payload before 3.90 that happens in a request of Payload's own, and the first check of the real request reads once more. A request that checks `permissions:manage-roles` or `permissions:manage-grants`, or that writes roles or grants, makes the roles query as well, and nothing else a second time. Without a grants collection there is no grants query.

The grants query returns every grant of the user and of their groups, and each is looked at on every request. With a few dozen grants that is not measurable. With 2,000 grants on one user it took 150 to 185 ms per request in a test on a laptop. If your users collect grants in such numbers, for instance one per shared document, prefer a group or a grant on a scope that holds the documents.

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
| `superAdmin` | `({ user, payload, req? }) => boolean \| Promise<boolean>` | none | Users for whom it returns `true` pass every check, whatever is stored. See [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#superadmin-a-way-back-in) |
| `grantResolvers` | `GrantResolver[]` | `[]` | Sources of grants other than the grants collection. See [docs/scopes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#memberships-you-already-store) |
| `grants` | `{ slug?, overrides? } \| false` | `{ slug: 'permission-grants' }` | The grants collection. `false` adds none |
| `roles` | `{ slug?, overrides? }` | `{ slug: 'roles' }` | The roles collection. `overrides` receives the collection config and returns the one to register |
| `userFields` | `{ roles?, capabilities?, effective? }` | `roles`, `capabilities`, `permissions` | Names of the three fields added to each user collection |
| `roleCacheTtlMs` | `number` | `5000` | How long, in milliseconds, a server keeps its copy of the roles. See [Caching](#caching) |
| `endpoint` | `{ path? } \| false` | `{ path: '/permissions/me' }` | The endpoint the React provider reads. `false` adds none |
| `admin` | `{ capabilityPicker?, group? }` | `{ capabilityPicker: true }` | `capabilityPicker: false` shows capability lists as plain text inputs, and no import map entry is needed. List views then show a capability list as JSON. `group` is the navigation group of the roles and grants collections |
| `onChange` | `(event) => void \| Promise<void>` | none | Called after a role, a user's roles or capabilities, or a grant changed. See [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#an-audit-log) |
| `onUnknownCapability` | `({ capabilities, payload, source }) => void` | logs a warning | Called when a role, a user, a grant or a grant resolver names a capability the code does not define. `source` says which one |
| `messages` | `Partial<PermissionMessages>` | English texts | The texts of the errors users can see. See [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#messages) |

Changing a slug, a field name or `userCollections` changes the database schema. So does adding a scope type, a group type or a collection with `documentGrants`: the first one adds the grants collection, and each further one adds a column to its relationships table. Postgres and SQLite then need a new migration. Adding or removing a capability changes no schema, because capability lists are stored as text.

### What the plugin adds

| Added | Where | Notes |
|---|---|---|
| `roles` collection | Your config | Fields `key`, `label`, `description`, `capabilities`, `system`. Every logged-in user of a user collection can read keys and labels, which the role picker needs. `capabilities` is readable only with `permissions:manage-roles` or `permissions:manage-grants` |
| `permission-grants` collection | Your config, when a scope type or a collection with `documentGrants` is declared | Fields `title`, `holder`, `scope`, `roles`, `capabilities` |
| `roles`, `capabilities`, `permissions` fields | Each user collection | `permissions` is computed and not stored |
| `GET /api/permissions/me` | Your config's endpoints | The effective capabilities of the user who asks. Without a login it answers `200` with empty lists |
| Hooks | The user collections, the scope and group collections, and collections with `scopedBy` or `creatorCapabilities` | The guards, the default roles, and the removal of grants with their holder or scope |

[docs/reference.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md) has the options of `definePermissions`, every helper of the permissions object, the three entry points and their exports, and the snapshot format.

## Limits and caveats

- No inheritance between scopes, and no parent relation between scope types. A grant in an organisation does not reach its teams.
- No deny rules. Capabilities only add.
- No conditions on a grant other than its scope, such as an expiry date or "own documents only". For the second, write a `Where` and combine it with [`anyOf`](#combining-rules).
- No roles for a group that count everywhere. A grant held by a group always has a scope.
- Who may edit group membership is yours to decide. The plugin only refuses a write that gives a user more than the writer holds. See [Groups as holders](#groups-as-holders).
- A query cannot sort or filter by what the user may not read. A `sort` or a `where` on a field the user may not read answers `400`. So does one that goes through a relationship or a join into another collection, such as `sort=post.title` or `where[post.title][like]=plan`, unless the user reads all of that collection. A user who reads only some posts can still filter by the relationship itself (`where[post][equals]=<id>`, `where[post][in]=<id>,<id>`), and can read the posts first and filter by the ids that come back.

  The plugin never adds a condition to a query: it answers the query as sent or refuses it. The rule is applied to the collections of the config and to the ones Payload adds, in the spellings Payload accepts, such as `post__title` and `AND`. Two things are outside it: a query on the versions of a global, which no hook sees, and server code that overrides access.
- A query the plugin cannot read is refused. Under access control the plugin answers only queries in a form it has judged, for every user. An operator value that is an object, a path that ends at a group or an array, a field with `hidden: true` or `virtual: true`, and more than 20 steps through relationships in one query all answer `400`. Server code that overrides access is not affected. [docs/DESIGN.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md#queries) lists the forms that are answered and those that are refused.
- Join fields list only what the reader reads. For a user who reads part of a joined collection, the plugin checks the list of a join field after the read, and reads it again itself where Payload reads it without access control: a read with `draft=true` of a collection with drafts on SQLite and Postgres. That costs such a user one more read per joined collection, and for a draft read one more per join field of the collection that is read. See [Join fields in what a read returns](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md#join-fields-in-what-a-read-returns).
- `req.user` holds related documents only as the user reads them. Payload reads the user of a request, of a login and of a refreshed token without access control and fills in the documents it relates to, two levels deep unless `auth.depth` says otherwise. The plugin replaces those with what the user gets reading their own document under access control: in `req.user`, in what `payload.auth` returns, in what the admin panel sends to the browser and in the answers of login, refresh-token and reset-password. A relationship to a document the user may not read is its id, and a join field lists what the user reads. A field with `virtual` set has the value the user gets, or none.

  Code that reads a field of a related document from `req.user`, such as `req.user.organisation.plan`, must allow for the id, or read the document itself with the Local API. For a user who does not read all of what their user document relates to, this costs one read of their own document on every authenticated request. `auth: { depth: 0 }` on the user collection keeps it small. See [The user document that Payload hands out](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md#the-user-document-that-payload-hands-out).
- The order of plugins matters for hooks that write queries. The check on queries must be the last `beforeOperation` hook of a collection, and when Payload starts the plugin moves it there, behind the hooks of plugins listed after it. A `where` or a `sort` that another hook writes is therefore judged as if the user had sent it. A hook that is added after Payload has started runs behind the check, and the plugin logs a warning that names the collection.
- Bulk updates on MongoDB can answer `500` and be sent again. On Payload 3.90.0 and later, a bulk update whose filter goes through a relationship now and then fails with MongoDB's `NoSuchTransaction`. Payload does this without the plugin as well, and nothing is written by a request that fails.
- Old versions keep the scope they had. Somebody who could read a document while it was in their team can still read its versions from that time after it has moved to another team.
- Document locks. Over REST, GraphQL and the Local API with access control, a document of a guarded collection can be locked only by a user who may update it, and the lock must name it as one `{ relationTo, value }` object. The admin panel does not go through that rule: it writes its locks straight to the database, so anybody who can open a document there holds its lock while they have it open. Payload lets every logged-in user read the locks and delete them.

  The panel's form-state action takes the lock of the document it is called with, also for a logged-in caller who cannot open that document. A user who may update their own account can lock it, and a change to it by somebody else then answers `423` until the lock is deleted or runs out.
- Trashed documents keep their grants. Moving a user, a group or a scope document to Payload's trash runs no delete hook, so their grants stay until the document is deleted for good. A user in the trash cannot log in. A role or a grant in the trash gives nothing, and neither does a group that lists its members in a `membersField`.

  A group whose members are listed on the user (`userField`) keeps giving its grants while it is in the trash. Taking a user or a `membersField` group out of the trash is judged as giving back what they hold. A user who holds only the default role counts as holding it, so only somebody with `*` can take such a user out of the trash.
- Two writes at the same moment. Each write is checked against what is stored when the check runs. A user who saves a document's scope list as they read it, while an administrator takes a scope out, puts that scope back. Nobody gains a right, and the administrator's change is lost.
- No localized scope fields. A `scopedBy` field, a group's `userField` and a group's `membersField` cannot have `localized: true`. The config is refused when it is built.
- At most 20 foreign scopes in one update. An update whose data names more than 20 scopes where the user does not hold the update capability is refused, also when the document is in all of them already.
- Checks are not transactions. A write is checked against what is stored at that moment. Two requests that arrive together can both pass a check that only one of them would pass after the other, such as two `first-register` calls on an empty collection, which Payload itself lets through.
- A document cannot be left without a scope by a scoped holder. An update that empties every `scopedBy` field needs the update capability everywhere. Removing one scope of several is allowed, also one where the user holds nothing.
- No push between servers when a role changes. The delay is at most `roleCacheTtlMs`. See [Caching](#caching).
- Payload 3.67.0 with MongoDB stores computed values in block rows. A field with `virtual: 'favorite.secret'` inside a block row has its value written into the stored document on that version and database. A reader who may not read `secret` then gets the stored value, also in `req.user`. This is Payload, with or without the plugin, and Payload 3.96.0 does not do it. On the older version, keep such fields out of block rows or put field read access on the computed field itself.
- No capabilities for collections or globals you did not list.
- No migration from an existing role field. Give your users roles in a script of your own.
- A hook of yours that sets a `scopedBy` field after validation, in `beforeChange` for instance, runs after the plugin's checks. Check with `perms.has` in such a hook.
- `usersWhere` leaves out some holders: users who pass only because of `superAdmin`, and members and holders that only a function of yours knows. [Finding the users who hold a capability](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#finding-the-users-who-hold-a-capability) has the two functions that add them.
- The browser check does not evaluate documents. `has` from `usePermissions` knows the capabilities per scope and not which scopes a document is in.
- The capability picker and the error texts are in English. The error texts can be replaced through `messages`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The **Capabilities** field is a free-text input without the list of capabilities, and the server log has `getFromImportMap: PayloadComponent not found in importMap` | The import map lacks the picker. Run `pnpm payload generate:importmap`. To keep the text input on purpose, set `admin: { capabilityPicker: false }` |
| `payload-permissions: this permissions object is not in use. Add permissionsPlugin(perms) to the plugins of the Payload config.` | A helper ran on a permissions object that no plugin call received. Pass the same object to `permissionsPlugin` that your collections use |
| `permissionsPlugin: the collection "…" (…) is not in the config.` when the config is built | A collection named in `definePermissions`, `userCollections` or `enforce` does not exist yet when the plugin runs. If another plugin adds it, list `permissionsPlugin` after that plugin |
| `perms.crud: "…" is not declared in definePermissions.` | Add the collection under `collections` |
| `permissionsPlugin: the field "…" of "…" (…) must be a relationship to "…" alone.` | A `scopedBy` field, a group's `userField` or a group's `membersField` points at several collections or is not a relationship. The checks compare ids, so the field must point at one collection |
| A user holds a role and still gets `403`, and is in an auth collection other than the admin panel's | Only users of the collections in `userCollections` hold anything. Add the collection to that option |
| A user holds a role and still gets `403`, and the log has `payload-permissions: role "…" names capabilities the code does not define` | The role lists a capability that `definePermissions` no longer has. Declare it again, or remove it from the role |
| A user holds a capability through a grant and `perms.has` returns `false` | Without options, `has` asks whether the user holds the capability everywhere. Pass `{ scope }`, `{ doc }` or `{ anyScope: true }`. See [Checks with a scope](#checks-with-a-scope) |
| A user with a grant in a team gets `403` on create | The new document must be in a scope where the user holds `<slug>:create`: send the `scopedBy` field with that team. Without the field the message is `You can only put this document in a scope where you hold this capability: "<slug>:create".` With another team in the field it is Payload's own `You are not allowed to perform this action.` |
| `perms.has({ payload, user }, …)` returns `false` in a script for a user who holds the capability | With more than one user collection, the user object needs its `collection` property, such as `collection: 'users'`. `req.user` and the user from `payload.auth` have it. Add it to a user document you loaded yourself |
| `hidden` hides a collection from a user who logs in with an API key or through an authentication strategy of your own | The user of the request has no `permissions` field. The plugin puts it on the user that the auth strategies return, from its `onInit`. It is missing when Payload was started with `disableOnInit: true` (users who log in with a token still have it then), and on a user object your own code builds. Add it there: `user.permissions = await perms.snapshot({ payload, user })` |
| `The following path cannot be queried: post.title` | The query sorts or filters by a field of a related document, and the user does not read all of the related collection. Or it names a field the user may not read, or it has a form the plugin does not answer. See [Limits and caveats](#limits-and-caveats) |
| `deletedAt must be a date and time in ISO 8601 form, or null to take the document out of the trash.` | A write to a role, a grant, a user or a document of a collection named in the definition sent `deletedAt` as something other than a full date and time such as `2026-12-14T09:30:00.000Z`. `0`, `""`, `false` and `"2020"` are refused |
| A role change shows on one server and not on another | The other server still uses its copy of the roles, for at most `roleCacheTtlMs`. See [Caching](#caching) |
| `Roles and capabilities cannot be set without being logged in.` | See [Public sign-up](#public-sign-up) |

## Development

`pnpm install`, then `pnpm dev` for the dev app on SQLite: a small publishing tool with four scope types, a team as group, nested folders and a shared post. Its seed creates four accounts with the password `test`, described in [`dev/seed.ts`](https://github.com/xtr-dev/payload-permissions/blob/main/dev/seed.ts). `pnpm test`, `pnpm lint` and `pnpm typecheck` run the checks, and [CONTRIBUTING.md](https://github.com/xtr-dev/payload-permissions/blob/main/CONTRIBUTING.md) has the commands for Postgres and MongoDB. Report bugs in the [issue tracker](https://github.com/xtr-dev/payload-permissions/issues).

## License

MIT
