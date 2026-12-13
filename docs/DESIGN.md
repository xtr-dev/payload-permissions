# Design

This document is for maintainers and reviewers of `@xtr-dev/payload-permissions`. It describes how the plugin decides whether a user may do something, where it keeps the data it decides from, why it is built this way, and what it leaves to the host application. To use the plugin, start with the [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md) and the pages on [scopes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md), [guards](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md), [recipes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md) and the [reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md).

## Terms

| Term | Meaning |
|---|---|
| Capability | A string the code checks, such as `posts:update` or `reports:export`. The set is fixed in code by `definePermissions`. |
| Wildcard | The capability `*`. A grant that contains it satisfies every check within the grant's scope. |
| Role | A document in the roles collection: a key, a label and a list of capabilities. Roles are data, edited in the admin panel. |
| Grant | Roles and capabilities given to one holder within one scope. |
| Holder | Who a grant is given to: a user, or a group. |
| Group | A document of a collection the host declares under `groups`, such as a team. Every member of the group holds the grants the group holds. |
| Scope | Where a grant holds: everywhere (global), or one document. |
| Scope type | A name the host gives to a collection whose documents other documents belong to, such as `team` for the `teams` collection. |

A group says who holds a grant, and a scope says where it holds. One collection can be both: a team can hold a grant on a workspace (the team is the holder), and a user can hold a grant in a team (the team is the scope). The two declarations are separate, and neither implies the other.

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

**Grants collection** (slug `permission-grants` by default), one document per holder and scope

| Field | Type | Notes |
|---|---|---|
| `holder` | relationship to the user collections and the group collections (polymorphic) | Who holds the grant. |
| `scope` | relationship to every scope collection and every collection with document grants (polymorphic) | The one document the grant holds in. Required. |
| `roles` | relationship to roles, many | |
| `capabilities` | text, many values | |

A global grant is the `roles` and `capabilities` fields on the user. A scoped grant is a document in the grants collection. A grant held by a group counts for each of its members. All of them become the same thing in memory, `{ scope, capabilities }`, and every check runs over that one list. There is no second mechanism for document-level access: a grant on a single post is a grant whose scope is that post.

### Why scoped grants are a collection and not an array on the user

| Question | Array on the user | Grants collection (chosen) |
|---|---|---|
| Who holds X in team T | Query into array rows on every user document. Works, but on SQL the polymorphic scope sits in a relationship table keyed to array rows. | A query on the grants collection by `scope`, then users by id. |
| Managing the members of one team | Open each user in turn. | A join field on the team lists its grants, and a team manager can be given access to exactly those documents. |
| Access for a team manager | Field-level access on one array inside the user document. A manager of team A would need update access to the user document itself. | Collection access with a `Where` on `scope`. The user document stays out of it. |
| Deleting a team or a user | Rewrite every user that mentions the team. | Delete the grants with that scope or holder. |
| A group as holder | Not possible: the array is on a user. | The `holder` field points at the group. |
| Many grants per user | Every read of the user loads all rows. | Loaded once per request, only when a check needs them. |
| Reading a user's grants | Already on `req.user`, no query. | One query per request, on first use. |

The array wins only on the last line. The plugin accepts that query for the other six.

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

### Groups as holders

```ts
definePermissions({
  scopes: { workspace: { collection: 'workspaces' } },
  groups: { team: { collection: 'teams', userField: 'teams' } },
  collections: { documents: { actions: ['read', 'update'], scopedBy: { workspace: 'workspace' } } },
})
```

A grant whose `holder` is a team gives every member of that team its roles and capabilities in the grant's scope. Exactly one of three options says who the members are:

| Option | Membership is | Cost per request that makes a check |
|---|---|---|
| `userField` | a relationship field on the user that lists the user's groups | None. The field is on `req.user`. |
| `membersField` | a relationship field on the group that lists its users | One query on the group collection. |
| `groupsOf` | a function that returns the user's group ids | Whatever the function does. It is called once. |

The grants of the user and of all their groups are then read in one query. Membership is read for every request and is not cached between requests, so a user removed from a group loses its grants on their next request, on every instance.

Rules that follow from the model:

- Granting to a group needs the same as granting to a user: `permissions:manage-grants` in the grant's scope (or globally), and every capability the grant contains. Who the holder is does not change what the writer needs.
- A grant held by a group is always scoped. A group cannot hold a global role, because global roles are fields on a user document.
- The plugin does not guard the membership itself. Whoever may edit the membership field (`teams` on the user, `members` on the team) can add a user to a group and so give them what the group holds. That field needs access rules from the host, as strict as the grants the groups hold. `perms.canField('permissions:manage-grants')` is one way to write them.
- Being a member of a group gives no rights over the group. Declare the collection under `scopes` as well, and grant in that scope, to let somebody manage a team.
- Deleting a group deletes the grants it holds. Deleting a user or a scope document does the same for theirs.
- `usersWhere` includes the members of groups that hold the capability, for `userField` and `membersField` groups. For `groupsOf` groups it needs the inverse function `membersOf`, and leaves those members out without it.
- Users can read their own grants. They cannot read the grants of their groups unless they manage grants in the scope; the capabilities still show in their effective set.

### Capabilities are stored as text

A select field would give the admin panel its picker for free. On Postgres, Payload stores a select's options as an enum type, so every capability added or removed in code would be a schema migration, and a role could never hold a string the code no longer lists. The plugin stores text and validates on write:

- A write that adds a capability the code does not define is refused.
- A stored capability the code no longer defines is ignored by checks, kept in the database, and reported through `onUnknownCapability` (the default logs a warning): for a role each time the roles are loaded, and for a user's own `capabilities`, the grants they hold and the grants a resolver returns for them on each request of that user that makes a check. `source` names the role, the user, the grant document or the resolver by its position in `grantResolvers`.

The admin panel gets its picker from a field component in the `./admin` entry. A cell component in the same entry shows the list in list views, where Payload's default cell would print the stored array as JSON.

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
| `scopedBy: { folder: ['folder', 'ancestors'] }` | any of the listed fields holds S. |
| `documentGrants: true` | the document is S. This is the "owner or collaborator on this one document" case. `creatorCapabilities` gives the creating user such a grant. |

A wildcard in a scoped grant means every capability within that scope and nothing outside it.

### A grant reaches only the documents that carry its scope

A grant in an organisation covers the documents whose own `organisation` field (declared in `scopedBy`) holds that organisation, and the organisation document itself. It does not reach the teams of the organisation, or the posts of those teams, because they belong to it. Version 1 has no parent relation between scope types and no inheritance.

A host that wants an organisation grant to cover a collection opts in for that collection: it declares `scopedBy: { organisation: 'organisation' }` there and keeps the field filled, for instance from the team in a hook. A collection without the field is out of reach of every organisation grant.

### Sharing a container or one document

The usual way to give access is to share something with a user or a team, and both cases are a grant:

- A workspace or folder is a scope type. `scopedBy: { workspace: 'workspace' }` puts documents in it, and a grant with the workspace as scope and a user or team as holder shares it.
- One document is shared by a grant whose scope is that document, on a collection with `documentGrants: true`.

Nested folders work without a parent relation when each document stores the folders above it. The dev app does this: `scopedBy: { folder: ['folder', 'ancestors'] }`, where `ancestors` is a relationship field with many values that a hook fills from the folder's parents and that no client may write. A grant on a folder then covers the documents in it and in the folders below it, in one indexed query. The cost is the host's: moving a folder means rewriting `ancestors` on the documents below it.

Creating inside a sub-folder is the one place this recipe needs more. The create check looks at what the client sent, and the client names only the direct folder, where the user may hold nothing. The host sets `scopeWriteChecks: false` on that collection and writes its own create access, which walks up from the named folder and asks `perms.has` for each one. `dev/fixture.ts` shows it.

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
| readVersions | no data | The same decision, with the `Where` written for the versions collection: a scope field `team` becomes `version.team`, and the document's own id becomes `parent`. Payload has no default for this operation, so without a function every logged-in user reads all versions. |
| update | incoming `data`, except for a bulk update on Payload 3.50.0 (see "Supported Payload versions") | The table above, and if `data` sets a scope field, every value it adds must be a scope where the user holds the capability. A scoped holder cannot move a document into a scope they have no rights in. The access function does not have the stored document, so it cannot tell an added value from a repeated one. For each value where the user does not hold the capability it adds `{ <field>: { in: [<id>] } }` to the `Where`: the write then reaches only documents that carry the value already. A save that repeats the document's scopes passes (the admin panel sends the whole document), a move finds no document and is refused, and a bulk update writes the documents that are in the named scope and skips the rest. |
| create | incoming `data` | Payload treats a `Where` from create access as "allowed", so the check never returns one. A scoped holder is allowed when the data names at least one scope and holds the capability in every scope it names. Data that names no scope is passed on to the second check below, when the user holds the capability in at least one scope. |

`perms.crud(slug)` wires the right form to each operation, and `readVersions` gets the versions form of `<slug>:read`. `perms.canReadVersions(cap)` is the versions form by itself. `perms.can(cap)` uses the create form when `cap` is the declared `<slug>:create`, and `perms.canCreate(cap)` forces it for other capabilities.

### Undeclared actions are closed

`perms.crud(slug)` returns a function for `create`, `read`, `update`, `delete` and `readVersions` whatever the collection declares. For an operation whose action is not in the declaration there is no capability to check, and the function is:

| User | Result |
|---|---|
| No user | `false` |
| A super user: `superAdmin` returns true, or `global` contains `*` | `true` |
| Anyone else, whatever they hold in a scope | `false` |

- **Why closed.** Payload's default for an operation without an access function is every logged-in user. With `teams: ['read', 'update']`, any user could create a team and delete another, and deleting a team deletes the grants it holds. A host that forgets an action must get a closed operation, not an open one.
- **Why a holder of `*` everywhere passes.** The wildcard is defined as passing every check, and the plugin's own name for such a user is super user (`isSuperUser`, `superUser` in the snapshot). An installation whose administrators hold `*` through a role must be able to create the first team from the admin panel without setting `superAdmin`.
- **Why `*` in a scope does not pass.** A scoped wildcard stands for every capability within that scope. An undeclared action is not a capability, so no grant can contain it, and no `Where` is ever returned for it. The lead of a team, who often holds `*` there, cannot delete the team unless `teams:delete` is declared and granted.
- **`readVersions`** follows `read`: with `read` undeclared it is closed in the same way, because versions hold the same data as the documents.
- **`admin` and `unlock`** are not set. Payload reads them only on auth collections, and they are not operations on a document: who may open the admin panel is `adminAccess`, and unlocking an account stays the host's rule.
- **`enforce`** is `perms.crud(slug)` spread over the collection's existing `access`, so it follows the same rule: all five keys are replaced, and the other plugin's rule for an undeclared action is gone, not kept.
- **The escape** is an access function of the host's own, set after the spread. `enforce` has none: a collection that should keep another plugin's rule for one operation is left out of `enforce`.
- **The plugin's own writes** (system roles at start, the grant of `creatorCapabilities`, deleting the grants of a deleted holder or scope document) run with access overridden and are not affected. Custom capabilities, other action names and `perms.has` are not affected either.

As a second check, the plugin adds `beforeValidate` hooks to every declared collection with scope fields. They run only when access control is not overridden, and do two things:

- On create, they refuse a non-global holder unless at least one scope on the document is one where they hold `<slug>:create`.
- On update, they refuse a value that adds a scope where the user does not hold `<slug>:update` (in that scope or globally).

**Create access without a scope in the data.** Payload asks create access in three situations where the data names no scope although the document will be in one:

| Situation | What create access receives |
|---|---|
| `GET /api/access`, from which the admin panel decides whether to show "Create New" | No data |
| `POST /api/<slug>/<id>/duplicate` | The overrides only, `{}` from the admin panel. The scope comes from the copied document |
| A create that relies on the `defaultValue` of a scope field | The data without the default. Payload fills it in later |

Refusing these would hide the button from every scoped creator and make a duplicate impossible for them. So for the declared `<slug>:create`, data that names no scope passes the access function when the user holds the capability in at least one scope, and the create check on the document decides. That check runs in the collection's `beforeValidate` hook, after Payload has filled in defaults and the values of a copied document, so it sees the scopes the document will be stored with. A document that ends up in no scope where the user holds the capability is refused with `403` and the `outsideScope` message.

Two details follow from where Payload makes its information available:

- A collection hook is not told whether access control is overridden; a field hook is. The scope field's hook therefore notes the data object of a create that overrides access, and the collection hook skips those. Payload passes both the same object. If a Payload version stopped doing that, trusted creates would be refused, which is the direction the tests notice.
- A collection declared with `scopeWriteChecks: false` has no second check, so its create access keeps refusing data without a scope. `GET /api/access` reports no `create` for a scoped holder there, and the host's own create access has to cover it.

The hook exists for two reasons. A collection whose access was not built with `perms.crud` (a hand-written function, or `perms.can` with another capability) cannot be used to put a document into a scope the user has no rights in. And the update access function does not see the incoming data on every route of every supported Payload version (a bulk update on 3.50.0 passes none), so the move check cannot live there alone. Restoring a version is an update too, and the hook is what judges it. `scopeWriteChecks: false` on a collection leaves the hook out, for a host whose own access decides who may write where.

The access function sees the data as the client sent it. The create check sees it with field defaults applied, and the update check sees each scope field's incoming value. A host hook that sets or changes a scope field later in the operation, in `beforeChange` for instance, runs after them and has to make its own check with `perms.has`.

### Fields

`perms.canField(cap)` returns a boolean, as Payload requires. A global holder passes. A scoped holder passes when the document at hand (`doc` on read and update, `data` on create) is in a scope where they hold the capability. If the scope field is missing from the document, for example because the request selected other fields, the check fails closed.

### Imperative checks

```ts
await perms.has(ctx, 'reports:export')                          // globally
await perms.has(ctx, 'reports:export', { scope: { team: id } }) // globally, or in that team
await perms.has(ctx, 'posts:update', { doc, collection: 'posts' }) // globally, or in a scope the document maps to
await perms.has(ctx, 'posts:read', { anyScope: true })          // globally, or in any scope at all
```

`ctx` is a `PayloadRequest` or `{ payload, user }`. The second form builds no request, so a job or a server component can use it as it is.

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
{
  "global": ["posts:read"],
  "scopes": { "teams": { "7": ["posts:update"] } },
  "scopeTypes": { "team": "teams" },
  "superUser": false,
  "user": { "collection": "users", "id": 12 }
}
```

- It is computed in a field hook on reads of a single document (`findByID`, login, the lookup Payload's JWT strategy does for every request). List reads leave it out, since computing it costs one grants query per user.
- Field access lets a user read their own and lets holders of `permissions:manage-grants` read anyone's.
- `perms.hidden(cap)` reads it. A user document without the field, for example from a custom auth strategy, hides the collection.

`hidden` controls navigation only. Every collection still needs its own `access`.

## Caching

| Data | Where it lives | Freshness |
|---|---|---|
| Roles | One in-memory copy per Payload instance | Reloaded when older than `roleCacheTtlMs` (default 5000). A role write on the same instance drops the copy. Inside a transaction a copy that is still fresh is used. One that has expired is not replaced there: the roles are read through the transaction for that check and the result is not kept, because it may contain writes that are rolled back later. |
| The user's `roles` and `capabilities` | On `req.user`, which Payload loads for every request | Always current. |
| The user's group memberships | Read on the first check of a request | Current as of that request. |
| The grants of the user and their groups | Loaded on the first check of a request | Current as of that request. |
| The effective set | Memoised per request (or per `{ payload, user }` object) | Lives as long as the request. |

Cost: a request that makes no check pays nothing. A request that makes any number of checks pays one grants query, one query per group type declared with `membersField`, and one roles query if the roles copy has expired. A request that checks `permissions:manage-roles` or `permissions:manage-grants`, or that writes a role, a user's roles or capabilities, or a grant, always pays the roles query (see "Writes are decided from the stored roles"). With `grants: false` and no resolver, other checks are query-free.

**The bound.** After a role is changed on one instance, every other instance stops honouring the old capabilities at most `roleCacheTtlMs` later, plus the duration of requests already in flight. `roleCacheTtlMs: 0` reloads roles on every request that makes a check, which makes the bound one request. Changes to a user's own roles, direct capabilities, group memberships and scoped grants take effect on that user's next request on every instance, since none of them are cached across requests.

### Writes are decided from the stored roles

The bound is acceptable for a check because a wrong answer ends with the copy. It is not acceptable for a write to the permission data: a write allowed from an old copy stores what the edited roles forbid, and stays stored after the copy has caught up. A manager whose role had just lost `posts:delete` on another instance could give that capability to themselves directly, and keep it.

So everything that decides such a write reads the roles from the database, once per request and through the request's transaction when there is one (`perms.storedRoles`), and never from the copy:

- every check of `permissions:manage-roles` and `permissions:manage-grants`, in the plugin's access functions and in a host's (`perms.can`, `canField`, `has`), which covers who may write roles, who may write the `roles` and `capabilities` fields of a user, and who may write or delete a grant;
- what the writer holds, when a guard compares it with what a role, a user or a grant would contain after the write;
- what the roles named in a user's `roles` field or in a grant contain.

The user's own `roles` and `capabilities` come from `req.user`, which Payload loads for the request, and the grants are read per request, so nothing in these decisions is older than the request. A request that has read the stored roles uses them for its other checks as well, and outside a transaction the read also replaces the instance's copy.

All other checks keep answering from the copy.

The same-instance case has one gap. Payload runs `afterChange` hooks before it commits, so the instance that wrote a role can reload its copy from another request before the commit lands and keep the old roles for one more TTL. The bound above still holds.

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
| A scoped grant can be written only for a scope where the writer holds `permissions:manage-grants` (or globally), and may contain only what the writer holds in that scope or globally. The holder can be a user or a group. The check covers everything the grant contains after the write, so a manager cannot edit a grant that holds more than they do. | Access-controlled writes. |
| A document cannot be created in, or moved into, a scope where the writer lacks the create or update capability of its collection. | Access-controlled writes, unless `scopeWriteChecks: false`. |
| Grants are deleted with their holder or their scope document, and only once that delete has happened. A refused delete leaves them. | Every delete. |
| A grant's scope must be one `{ relationTo, value }` in a scope collection. A list, a missing id or another collection is refused. Payload's validation accepts a list on such a field and the SQL adapters store its first entry. | Access-controlled writes. |
| A role is named by its id exactly as stored. An id in another spelling that the database would still resolve (`"01"`, an ObjectId in capitals) is refused, because it cannot be looked up to see what the role contains. | Access-controlled writes. |
| A capability list sent as one string is judged as a list of one. | Every write. |
| A create over REST or GraphQL without a logged-in user cannot carry non-empty roles or capabilities, in any user collection but the admin panel's. It gets `403` (`messages.anonymousGrant`). Payload's `first-register` route exists for every auth collection, and creates the first account with access control overridden and the visitor's data. A host endpoint that calls `payload.create({ req, overrideAccess: true })` looks the same and is refused too. The check is a field `beforeValidate` hook, so a role set later by a collection `beforeValidate` or `beforeChange` hook is stored. | Every create that carries such a request. |
| Nothing a scoped holder can write produces a global grant: global grants live on the user document, which the scoped form of `permissions:manage-grants` does not open. | By construction. |

Removing is not guarded: a manager may take away a capability they do not hold. Within one scope, two managers can remove each other.

The plugin also refuses a configuration it cannot check safely: a `scopedBy` field, a group's `userField` or a group's `membersField` must be a relationship to exactly one collection (the scope collection, the group collection, and one user collection). The checks compare ids, and a field that can hold documents of two collections would let an id of one count as the other. A collection named `permissions` cannot be declared, since the built-in capabilities use that prefix.

`systemRoles` are created at start-up if missing. An existing role is left alone unless it is `codeOwned`. `defaultRole` is given to users created without roles.

`firstUserRole` is given to the user created while the admin panel's user collection (`config.admin.user`) is empty:

| The create | Roles stored |
|---|---|
| Over REST or GraphQL (the create-first-user screen posts to `first-register`), roles empty | `firstUserRole` |
| The same, with other roles picked | Those roles and `firstUserRole` |
| The same, with `firstUserRole` itself picked | `firstUserRole`, once |
| The same, with capabilities picked | `firstUserRole`. The capabilities are stored as sent |
| Local API outside a request, without roles or with an empty list | `firstUserRole` |
| Local API outside a request, with roles named | Exactly those roles |
| Any create in another user collection | As for every user: the default role when none is given |

On Payload 3.96 the roles picker of that screen does not load its options, because the admin panel fetches them only for a logged-in user, so in practice a role reaches `first-register` only from a hand-made request. The capabilities picker does work there. The rule does not depend on either.

The role is added and does not replace what was picked, because the option exists so that a new installation has an administrator, and the create-first-user screen shows the roles field: a first user who picked only "Editor" there would leave nobody who can edit roles, with `superAdmin` or the database as the only way back. Server code that names roles is left alone for the reason the guards trust it elsewhere: it is the host's own code saying which roles an account has, and a seed script that happens to create a demo account first must not turn it into an administrator. The same seed without roles on its first user still gets the role, so a seed can create the administrator without looking up a role id.

Whether the collection is empty is read just before the write, without a lock, as Payload's own `first-register` does. Two first registrations that arrive together can both be stored and both get the role. Users in the trash count as users: a collection whose users were all trashed is not a new installation. The system roles are written before the host's own `onInit` runs, so a seed can create users.

`superAdmin({ user, payload, req })` is the way back in when the stored data locks everyone out. The plugin calls it once per request and user. It must judge `user`: when the plugin computes the `permissions` field of another user's document, `req` belongs to whoever is reading. The same holds for `groupsOf` and grant resolvers.

## Threat model

**The plugin defends against**

- A user acting without the capability, through REST, GraphQL or the Local API with `overrideAccess: false`.
- A scoped holder reading, updating or deleting outside their scopes, creating a document in a scope they do not hold, or moving a document into one.
- Reading a gated field directly, through GraphQL, or through population of a related document (`depth`).
- Escalation: granting what you do not hold, editing a role you hold to add capabilities, turning a scoped grant into a global one.
- Self-assigned roles at sign-up: an anonymous REST or GraphQL create that carries roles or capabilities, through Payload's `first-register` route or a host endpoint that passes the request on.
- Lockout by mistake: deleting or re-keying a system role, removing the wildcard from a protected role.
- Stale authority: a capability taken from a role stays usable for checks for at most the documented bound, and cannot be turned into stored data in that time. Writes to roles, to a user's roles and capabilities and to grants are decided from the roles as stored, not from an instance's copy.
- Typos: a capability string that does not exist fails to compile.
- Leaking the permission model: role capabilities and other users' grants are readable only by those who manage them. Role keys and labels are readable by every logged-in user of a user collection, for the role picker.
- Reading old data through versions: `perms.crud` and `enforce` scope `readVersions` like `read`.
- Writing old data back through a version restore: Payload runs the field hooks and field access of an update on it, so the scope, role and grant rules apply to what the restore would store.

**The plugin leaves to the host**

- Putting `access` on every collection, global and custom endpoint. A collection with no access function is open to any logged-in user, as in any Payload app. The plugin changes access only on the collections named in `enforce`. This includes scope and group collections: a `teams` collection without `access` lets any user delete a team, and with it the grants the team holds.
- Code that calls the Local API with `overrideAccess: true`, including other plugins' endpoints that do so.
- `readVersions` on collections whose access is written by hand: use `perms.canReadVersions`. `perms.can` would compare version ids with document ids there.
- Trashed documents. Putting a user, a group or a scope document in Payload's trash runs no delete hook, so their grants stay until the document is deleted for good.
- Emptying a scope field. A holder who may update a document may take it out of a scope, also out of every scope, after which only global holders reach it.
- Authentication, sessions, API keys and password policy.
- What `superAdmin` returns. If it trusts a field a user can edit, the user is a super admin.
- Host hooks that set or change a scope field after access control has run. The plugin's checks see the data the client sent.
- Sign-up endpoints that call `payload.create` without `req`. That is a Local API call outside a request, which the plugin trusts like a seed script, so request data passed into `roles` or `capabilities` there is stored. [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#giving-new-accounts-a-role) shows a hook that replaces both fields.
- Group membership. Whoever can write the membership field can hand out what the group holds, and the plugin puts no guard on it.
- Collections with `scopeWriteChecks: false`: their own access decides who may create and move documents.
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

- No parent relation between scope types and no inheritance between scopes (see "A grant reaches only the documents that carry its scope").
- No global roles for a group. Group grants are scoped.
- No guard on group membership edits.
- No deny rules. Capabilities only add.
- No conditions on grants other than scope (no expiry, no "own documents only"; write a `Where` and combine it with `anyOf`).
- No capabilities generated for collections or globals the host did not list.
- No migration tooling from other role systems.
- No push invalidation between instances; the bound is the TTL.
- No admin screen beyond Payload's own collection views and the capability picker.
- The client provider reports the capability set; it does not evaluate a document against `scopedBy`.

## Supported Payload versions

The peer range is `^3.50.0`, higher than the `^3.37.0` of the other xtr.dev plugins. Two things set it:

- **Version restore.** From 3.50.0, `restoreVersion` runs the field `beforeValidate` hooks and field access of an update on the version it writes back. Before that it checked update access without data and wrote the old version straight to the database, so none of the plugin's write rules saw it. Run on 3.49.1: a scoped holder restores a version and moves the document into a scope where they hold nothing, a user without `permissions:manage-grants` restores their own old roles, and the same for a role's capabilities and a grant, when the host turned versions on for those collections. `tests/restore.spec.ts` covers the four cases and fails on 3.49.1.
- **Emptying a capability list.** Before 3.41.0, updating a text field with many values to an empty list leaves the stored values in place on SQLite and Postgres, so the last capability could not be taken from a role, a user or a grant.

Two things that Payload 3.50.0 does differently from 3.96.0 shaped the hooks, and both are tested on both versions:

- A bulk update (`PATCH /api/<collection>?where=…`) does not pass the incoming data to update access on 3.50.0, and does on 3.96.0. The move check is therefore also a field hook. Where only the hook sees the move, Payload reports the refusal per document and answers `400`; where the access function sees it, the answer is `403`.
- On 3.50.0 the `beforeDelete` hooks of a delete by id run before the document is looked up with the constraint that delete access returned, so they also run for a delete that is then refused. The grants of a deleted document are therefore only looked up there, and deleted in `afterDelete`.

The plugin's own collections get a `readVersions` function (`permissions:manage-roles` for roles, `permissions:manage-grants` held everywhere for grants). It matters only when a host turns versions on for them through `roles.overrides` or `grants.overrides`: Payload would otherwise let every logged-in user read every old version.
