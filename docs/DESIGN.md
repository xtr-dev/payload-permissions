# Design

This document describes how `@xtr-dev/payload-permissions` decides whether a user may do something, where it keeps the data it decides from, and what it leaves to the host application. The README shows how to use the plugin; this page explains why it works the way it does.

## Terms

| Term | Meaning |
|---|---|
| Capability | A string the code checks, such as `posts:update` or `reports:export`. The set is fixed in code by `definePermissions`. |
| Wildcard | The capability `*`. A grant that contains it satisfies every check within the grant's scope. |
| Role | A document in the roles collection: a key, a label and a list of capabilities. Roles are data, edited in the admin panel. |
| Grant | Roles and capabilities given to one user within one scope. |
| Scope | Where a grant holds: everywhere (global), or one document. |
| Scope type | A name the host gives to a collection whose documents other documents belong to, such as `team` for the `teams` collection. |

## Data model

The plugin adds two collections and three fields.

**Roles collection** (slug `roles` by default)

| Field | Type | Notes |
|---|---|---|
| `key` | text, unique | Stable identifier that code and options refer to. |
| `label`, `description` | text | For the admin panel. |
| `capabilities` | text, many values | Stored as text, not as a select. See "Capabilities are stored as text". |
| `system` | checkbox, read-only | Set for roles declared in `systemRoles`. Display only: the guards compare the key with the options, not this flag. |

**Fields on each auth collection** the host names in `userCollections`

| Field | Type | Notes |
|---|---|---|
| `roles` | relationship to roles, many | Global roles. |
| `capabilities` | text, many values | Capabilities granted directly, globally. |
| `permissions` | json, virtual | The user's effective capabilities, computed on read. See "The effective set on the user document". |

**Grants collection** (slug `permission-grants` by default), one document per user and scope

| Field | Type | Notes |
|---|---|---|
| `user` | relationship to the auth collections (polymorphic) | Who holds the grant. |
| `scope` | relationship to every scope collection and every collection with document grants (polymorphic) | The one document the grant holds in. Required. |
| `roles` | relationship to roles, many | |
| `capabilities` | text, many values | |

A global grant is the `roles` and `capabilities` fields on the user. A scoped grant is a document in the grants collection. Both become the same thing in memory, `{ scope, capabilities }`, and every check runs over that one list. There is no second mechanism for document-level access: a grant on a single post is a grant whose scope is that post.

### Why scoped grants are a collection and not an array on the user

| Question | Array on the user | Grants collection (chosen) |
|---|---|---|
| Who holds X in team T | Query into array rows on every user document. Works, but on SQL the polymorphic scope sits in a relationship table keyed to array rows. | A query on the grants collection by `scope`, then users by id. |
| Managing the members of one team | Open each user in turn. | A join field on the team lists its grants, and a team manager can be given access to exactly those documents. |
| Access for a team manager | Field-level access on one array inside the user document. A manager of team A would need update access to the user document itself. | Collection access with a `Where` on `scope`. The user document stays out of it. |
| Deleting a team or a user | Rewrite every user that mentions the team. | Delete the grants with that scope or user. |
| Many grants per user | Every read of the user loads all rows. | Loaded once per request, only when a check needs them. |
| Reading a user's grants | Already on `req.user`, no query. | One query per request, on first use. |

The array wins only on the last line. The plugin accepts that query for the other five.

### A host that already has memberships

A host with its own user-to-team collection does not have to copy it into grants. `grantResolvers` takes functions that return grants for a user from any source:

```ts
grantResolvers: [
  {
    grantsFor: async ({ payload, user }) => {
      const { docs } = await payload.find({ collection: 'memberships', where: { user: { equals: user.id } }, depth: 0, pagination: false })
      return docs.map((m) => ({ scope: { team: m.team }, roles: [m.role] }))
    },
  },
]
```

Resolver grants are merged with stored grants before any check. A resolver may also implement `holders`, which `usersWhere` calls to find users by scope and capability. Without it, `usersWhere` reports only the holders it finds in the plugin's own storage. Setting `grants: false` removes the grants collection altogether for hosts that resolve everything themselves.

### Capabilities are stored as text

A select field would give the admin panel its picker for free. On Postgres, Payload stores a select's options as an enum type, so every capability added or removed in code would be a schema migration, and a role could never hold a string the code no longer lists. The plugin stores text and validates on write:

- A write that adds a capability the code does not define is refused.
- A stored capability the code no longer defines is ignored by checks, kept in the database, and reported once per role-cache load through `onUnknownCapability` (the default logs a warning).

The admin panel gets its picker from a field component in the `./admin` entry.

## Scopes

A scope is always one document: `{ collection, id }`. The host gives collections a scope-type name so code can say `{ team: id }`:

```ts
definePermissions({
  scopes: { organisation: { collection: 'organisations' }, team: { collection: 'teams' } },
  collections: {
    posts: { actions: ['read', 'create', 'update', 'delete'], scopedBy: { team: 'team', organisation: 'organisation' }, documentGrants: true },
    teams: { actions: ['read', 'update'] },
    pages: ['read', 'update'],
  },
  custom: ['reports:export'],
})
```

How a document maps to scopes:

| Declaration | A grant in scope S covers the document when |
|---|---|
| `scopedBy: { team: 'team' }` | the document's `team` field holds S (S is a team). Fields with many values count if any value is S. |
| the collection is itself a scope type (`teams`) | the document is S. Nothing to declare. |
| `documentGrants: true` | the document is S. This is the "owner or collaborator on this one document" case. `creatorCapabilities` gives the creating user such a grant. |

A wildcard in a scoped grant means every capability within that scope and nothing outside it.

### Hierarchy

Version 1 has no parent relation between scope types. A grant in an organisation does not reach the teams of that organisation by itself. A host that needs this declares both scopes on the collection (`scopedBy: { team: 'team', organisation: 'organisation' }`) and fills the `organisation` field from the team in a hook.

The design leaves room for it: a scope type could take `parent: { organisation: 'organisation' }`, and the `Where` builder would add `{ 'team.organisation': { in: [...] } }` next to the direct constraint. The stored data would not change.

## The check

`effective(user)` is computed once per request:

```
global  = capabilities of user.roles  ∪  user.capabilities  ∪  global resolver grants
scoped  = for each scoped grant: scope → capabilities of its roles ∪ its capabilities
```

`decide(capability, collection)`:

| # | Condition | Result |
|---|---|---|
| 1 | No user | `false` |
| 2 | `superAdmin` returns true | `true` |
| 3 | `global` contains `*` or the capability | `true` |
| 4 | The collection has a scope mapping and the user holds the capability (or `*`) in at least one scope that the mapping can reach | a `Where` (below) |
| 5 | Otherwise | `false` |

The `Where` for row 4 is an `or` over the mapping: `{ team: { in: [...] } }` for each `scopedBy` entry with held scopes, and `{ id: { in: [...] } }` for held scopes that are documents of the collection itself. One branch is returned bare; none is row 5.

Which collection applies: the `collection` option when given, otherwise the collection in the capability's own name (`posts:update` → `posts`). A custom capability used as collection access without a `collection` option has no mapping, so only global holders pass.

### Operations

| Operation | What Payload passes | What the check does |
|---|---|---|
| read, delete | no data | The table above. Payload applies the `Where`. |
| update | incoming `data` | The table above, and if `data` sets a scope field, every new value must be a scope where the user holds the capability. A scoped holder cannot move a document into a scope they have no rights in. |
| create | incoming `data` | Payload treats a `Where` from create access as "allowed", so the check never returns one. A scoped holder is allowed when the data names at least one scope and holds the capability in every scope it names. |

`perms.crud(slug)` wires the right form to each operation. `perms.can(cap)` uses the create form when `cap` is the declared `<slug>:create`, and `perms.canCreate(cap)` forces it for other capabilities.

As a second check, the plugin adds a `beforeValidate` hook to the first scope field of every declared collection that lists the `create` action. It runs only when access control is not overridden, and refuses a create by a non-global holder unless at least one scope on the document is one where they hold `<slug>:create`. It exists for collections whose create access was not built with `perms.crud`: a hand-written function, or `perms.can` with another capability, cannot be used to put a document into a scope the user has no rights in.

Both checks see the data as the client sent it, with field defaults applied. A host hook that sets or changes a scope field later in the operation runs after them and has to make its own check with `perms.has`.

### Fields

`perms.canField(cap)` returns a boolean, as Payload requires. A global holder passes. A scoped holder passes when the document at hand (`doc` on read and update, `data` on create) is in a scope where they hold the capability. If the scope field is missing from the document, for example because the request selected other fields, the check fails closed.

### Imperative checks

```ts
await perms.has(ctx, 'reports:export')                          // globally
await perms.has(ctx, 'reports:export', { scope: { team: id } }) // globally, or in that team
await perms.has(ctx, 'posts:update', { doc, collection: 'posts' }) // globally, or in a scope the document maps to
await perms.has(ctx, 'posts:read', { anyScope: true })          // globally, or in any scope at all
```

`ctx` is a `PayloadRequest` or `{ payload, user }`. Both are first-class: the second form does not build a request.

### Combinators

Each input yields `false`, `true` or a `Where` (written `W`).

`anyOf`: the user needs one of them.

| Inputs | Result |
|---|---|
| any `true` | `true` |
| no `true`, no `W` | `false` |
| no `true`, one `W` | that `W` |
| no `true`, several `W` | `{ or: [W1, W2, ...] }` |

`allOf`: the user needs all of them.

| Inputs | Result |
|---|---|
| any `false` | `false` |
| all `true` | `true` |
| no `false`, one `W` | that `W` |
| no `false`, several `W` | `{ and: [W1, W2, ...] }` |

`firstOf`: the first input that is not `false` decides, and later inputs are not called. Use it when an early rule should win outright, and `anyOf` when two `Where` results should both count.

`anyOf` calls every input until one returns `true`. `allOf` stops at the first `false`.

## The effective set on the user document

Payload's `admin.hidden` receives only the user and must answer synchronously, so a capability check there needs the capabilities on the user document. The plugin adds a virtual `permissions` field to each auth collection:

```json
{ "superUser": false, "global": ["posts:read"], "scopes": { "teams": { "7": ["posts:update"] } } }
```

- It is computed in a field hook on reads of a single document (`findByID`, login, the lookup Payload's JWT strategy does for every request). List reads leave it out, since computing it costs one grants query per user.
- Field access lets a user read their own and lets holders of `permissions:manage-grants` read anyone's.
- `perms.hidden(cap)` reads it. A user document without the field, for example from a custom auth strategy, hides the collection.

`hidden` controls navigation only. Every collection still needs its own `access`.

## Caching

| Data | Where it lives | Freshness |
|---|---|---|
| Roles | One in-memory copy per Payload instance | Reloaded when older than `roleCacheTtlMs` (default 5000). A role write on the same instance drops the copy at once. |
| The user's `roles` and `capabilities` | On `req.user`, which Payload loads for every request | Always current. |
| The user's scoped grants | Loaded on the first check of a request | Current as of that request. |
| The effective set | Memoised per request (or per `{ payload, user }` object) | Lives as long as the request. |

Cost: a request that makes no check pays nothing. A request that makes any number of checks pays one grants query, and one roles query if the roles copy has expired. With `grants: false` and no resolver, checks are query-free.

**The bound.** After a role is changed on one instance, every other instance stops honouring the old capabilities at most `roleCacheTtlMs` later, plus the duration of requests already in flight. `roleCacheTtlMs: 0` reloads roles on every request that makes a check, which makes the bound one request. Changes to a user's own roles, direct capabilities and scoped grants take effect on that user's next request on every instance, since none of them are cached across requests.

A version stamp was considered and dropped. Comparing a stamp costs the same one query as loading the roles, which are few, and a stamp built from `updatedAt` can miss a write when the instances' clocks differ.

## Guards

All guards run in hooks, so they hold for REST, GraphQL and the Local API with `overrideAccess: false`. Writes with `overrideAccess: true` (the Local API default) are trusted server code and skip the escalation checks; the structural guards on system roles apply to them too.

| Guard | Applies to |
|---|---|
| A system role cannot be deleted, and its key cannot change. | Every write. |
| A role declared `protected` keeps the wildcard. | Every write. |
| A role declared `codeOwned` takes its capabilities from the options at start-up, and a write that changes them is refused. | Every write except the plugin's own sync. |
| A write cannot add a capability the code does not define. | Every write. |
| A user cannot add to a role a capability they do not hold globally. | Access-controlled writes. |
| A user cannot give another user (or themselves) a role or direct capability containing something they do not hold globally. | Access-controlled writes. |
| The `roles` and `capabilities` fields on a user are writable, on create and on update, only by global holders of `permissions:manage-grants`, and readable only by them and by the user concerned. | Field access. |
| A scoped grant can be written only for a scope where the writer holds `permissions:manage-grants` (or globally), and may contain only what the writer holds in that scope or globally. | Access-controlled writes. |
| Nothing a scoped holder can write produces a global grant: global grants live on the user document, which the scoped form of `permissions:manage-grants` does not open. | By construction. |

Removing is not guarded: a manager may take away a capability they do not hold. Within one scope, two managers can remove each other.

`systemRoles` are created at start-up if missing. An existing role is left alone unless it is `codeOwned`. `defaultRole` is given to users created without roles. `firstUserRole` is given to the user created while the collection is empty.

`superAdmin({ user, payload, req })` is the way back in when the stored data locks everyone out. The plugin calls it once per request.

## Threat model

**The plugin defends against**

- A user acting without the capability, through REST, GraphQL or the Local API with `overrideAccess: false`.
- A scoped holder reading, updating or deleting outside their scopes, creating a document in a scope they do not hold, or moving a document into one.
- Reading a gated field directly, through GraphQL, or through population of a related document (`depth`).
- Escalation: granting what you do not hold, editing a role you hold to add capabilities, turning a scoped grant into a global one.
- Lockout by mistake: deleting or re-keying a system role, removing the wildcard from a protected role.
- Stale authority: a revoked capability stays usable for at most the documented bound.
- Typos: a capability string that does not exist fails to compile.
- Leaking the permission model: role capabilities and other users' grants are readable only by those who manage them.

**The plugin leaves to the host**

- Putting `access` on every collection, global and custom endpoint. A collection with no access function is open to any logged-in user, as in any Payload app. The plugin changes access only on the collections named in `enforce`.
- Code that calls the Local API with `overrideAccess: true`, including other plugins' endpoints that do so.
- Authentication, sessions, API keys and password policy.
- What `superAdmin` returns. If it trusts a field a user can edit, the user is a super admin.
- Host hooks that set or change a scope field after access control has run. The plugin's checks see the data the client sent.
- The admin panel: `hidden` and the client hook decide what is shown, never what is allowed.
- Rate limiting, audit storage (the plugin calls `onChange`; keeping the record is the host's) and database-level security.
- Globals. Version 1 has helpers that work in a global's `access`, but declares no capabilities for globals by itself; use custom capabilities.

## With `@payloadcms/plugin-multi-tenant`

Checked against version 3.96.0 of that package (its `types.d.ts`, `withTenantAccess.js` and `getUserTenantIDs.js`):

- It adds a tenant field to each listed collection and wraps the collection's existing access functions. The wrapper calls the original function, and for users who do not have access to all tenants it adds `{ tenant: { in: <the user's tenant ids> } }` with `and`.
- The user's tenants are an array field on the user (`tenants: [{ tenant }]`), and `rowFields` lets the host add fields to each row.
- `userHasAccessToAllTenants(user)` is synchronous and receives only the user.

The two plugins answer different questions. Multi-tenant answers "which tenant's data may this user touch at all"; this plugin answers "what may they do". They combine as follows:

- Write collection access with `perms.crud(slug)`. Multi-tenant wraps it, so both constraints apply. If you use `enforce`, list this plugin before multi-tenant in `plugins`, so that the wrapper sees the access this plugin set.
- For roles per tenant, declare `scopes: { tenant: { collection: 'tenants' } }` and `scopedBy: { tenant: 'tenant' }`, and either store grants in the grants collection or add a `roles` row field to the tenants array and read it in a grant resolver.
- `userHasAccessToAllTenants: (user) => perms.userIsSuperUser(user)` reads the `permissions` field on the user document.

Choose multi-tenant alone when every user of a tenant may do the same things. Choose this plugin alone when scopes are not tenants (teams, projects, single documents) or a document belongs to several. Use both when you need tenant isolation with its admin tenant selector and different rights per user inside a tenant.

## What version 1 does not do

- No parent relation between scope types (see Hierarchy).
- No deny rules. Capabilities only add.
- No conditions on grants other than scope (no expiry, no "own documents only"; write a `Where` and combine it with `anyOf`).
- No capabilities generated for collections or globals the host did not list.
- No migration tooling from other role systems.
- No push invalidation between instances; the bound is the TTL.
- No admin screen beyond Payload's own collection views and the capability picker.
- The client provider reports the capability set; it does not evaluate a document against `scopedBy`.
