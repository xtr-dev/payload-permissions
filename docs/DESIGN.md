# Design

This document is for maintainers and reviewers of `@xtr-dev/payload-permissions`. It describes how the plugin decides whether a user may do something, where it keeps the data it decides from, why it is built this way, and what it leaves to the host application. To use the plugin, start with the [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md) and the pages on [scopes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md), [guards](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md), [recipes](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md) and the [reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md).

## Terms

| Term | Meaning |
|---|---|
| Capability | A string the code checks, such as `posts:update` or `reports:export`. The set is fixed in code by `definePermissions`. |
| Wildcard | The capability `*`. It passes every check where it is held: everywhere when the user holds it globally, and within one scope when it comes from a grant for that scope. |
| Role | A document in the roles collection: a key, a label and a list of capabilities. Roles are data, edited in the admin panel. |
| Grant | Roles and capabilities given to one holder within one scope. |
| Holder | Who a grant is given to: a user, or a group. |
| Group | A document of a collection the host declares under `groups`, such as a team. Every member of the group holds the grants the group holds. |
| Scope | The one document a grant is limited to. Roles and capabilities on the user are global: they count everywhere. The user docs and the admin panel say "everywhere" where this document says "global". |
| Scope type | A name the host gives to a collection whose documents other documents belong to, such as `team` for the `teams` collection. |

A group says who holds a grant, and a scope says where it counts. One collection can be both: a team can hold a grant on a workspace (the team is the holder), and a user can hold a grant in a team (the team is the scope). The two declarations are separate, and neither implies the other.

## Data model

The plugin adds two collections and three fields.

### Roles collection

Its slug is `roles` by default.

| Field | Type | Notes |
|---|---|---|
| `key` | text, unique | Stable identifier that code and options refer to. |
| `label`, `description` | text | For the admin panel. |
| `capabilities` | text, many values | Stored as text, not as a select. See "Capabilities are stored as text". |
| `system` | checkbox, read-only | Set for roles declared in `systemRoles`. Display only: the guards compare the key with the options, not this flag. |

### Fields on each user collection

The user collections are the auth collections the host names in `userCollections`.

| Field | Type | Notes |
|---|---|---|
| `roles` | relationship to roles, many | Global roles. |
| `capabilities` | text, many values | Direct capabilities: held globally, outside any role. |
| `permissions` | json, virtual | The user's effective capabilities, computed on read. See "The effective set on the user document". |

### Grants collection

Its slug is `permission-grants` by default. It has one document per holder and scope.

| Field | Type | Notes |
|---|---|---|
| `holder` | relationship to the user collections and the group collections (polymorphic) | Who holds the grant. |
| `scope` | relationship to every scope collection and every collection with document grants (polymorphic) | The one document the grant counts in. Required. |
| `roles` | relationship to roles, many | Roles held within the scope. |
| `capabilities` | text, many values | Capabilities held within the scope, besides those of the roles. |

What a user holds globally is in the `roles` and `capabilities` fields on the user. A grant is a document in the grants collection. A grant held by a group counts for each of its members. All of them become the same thing in memory, `{ scope, capabilities }`, and every check runs over that one list. There is no second mechanism for document-level access: a grant on a single post is a grant whose scope is that post.

### Why scoped grants are a collection and not an array on the user

| Question | Array on the user | Grants collection (chosen) |
|---|---|---|
| Who holds X in team T | Query into array rows on every user document. Works, but on SQL the polymorphic scope sits in a relationship table keyed to array rows. | A query on the grants collection by `scope`, then users by id. |
| Managing the members of one team | Open each user in turn. | A join field on the team lists its grants, and a team manager can be given access to exactly those documents. |
| Access for a team manager | Field-level access on one array inside the user document. A manager of team A would need update access to the user document itself. | Collection access with a `Where` on `scope`. The user document stays out of it. |
| Deleting a team or a user | Rewrite every user that mentions the team. | Delete the grants with that scope or holder. |
| A group as holder | Not possible: the array is on a user. | The `holder` field points at the group. |
| Many grants per user | Every read of the user loads all rows. | Loaded once per request of a logged-in user. |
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
],
```

Resolver grants are merged with stored grants before any check. A resolver may also implement `holders`, which `usersWhere` calls to find users by scope and capability. Without it, `usersWhere` reports only the holders it finds in the plugin's own storage. Setting `grants: false` removes the grants collection altogether for hosts that resolve everything themselves. Group declarations then do nothing: only a stored grant can have a group as holder, so `groupsOf` is never called.

### Groups as holders

```ts
definePermissions({
  scopes: { workspace: { collection: 'workspaces' } },
  groups: { team: { collection: 'teams', userField: 'teams' } },
  collections: { documents: { actions: ['read', 'update'], scopedBy: { workspace: 'workspace' } } },
})
```

A grant whose `holder` is a team gives every member of that team its roles and capabilities in the grant's scope. Exactly one of three options says who the members are:

| Option | Membership is | Cost per request of a logged-in user |
|---|---|---|
| `userField` | a relationship field on the user that lists the user's groups | None. The field is on `req.user`. |
| `membersField` | a relationship field on the group that lists its users | One query on the group collection. |
| `groupsOf` | a function that returns the user's group ids | Whatever the function does. It is called once. |

The grants of the user and of all their groups are then read in one query. Membership is read for every request and is not cached between requests, so a user removed from a group loses its grants on their next request, on every instance.

Rules for groups:

- Granting to a group needs the same as granting to a user: `permissions:manage-grants` in the grant's scope (or globally), and every capability the grant contains. Who the holder is does not change what the writer needs.
- A grant held by a group is always scoped. A group cannot hold a global role, because global roles are fields on a user document.
- Putting a user in a group gives them what the group holds, so a write that adds a group to a user's `userField`, or a user to a group's `membersField`, is judged like creating the group's grants for that user: the writer must hold `permissions:manage-grants` in the scope of each grant the group holds, and everything the grant contains there. The rule is a hook of the plugin and holds on every route, `first-register` included, where Payload does not ask the field access of the host. See "Guards".
- A group that holds no grant asks nothing of the writer. Who may put users in groups at all is for the host's access rules on the membership field: a grant that the group receives later reaches everybody who is in it by then. `perms.canField('permissions:manage-grants')` is one way to write them.
- Membership through `groupsOf` or a grant resolver is computed by the host's code. The plugin cannot see what that code reads, so every field it reads from the user document needs access rules from the host, also against `first-register`: see "What the plugin leaves to the host".
- Being a member of a group gives no rights over the group, not even reading its document. Declare the collection under `scopes` as well, and grant in that scope, to let someone read or manage a team.
- Deleting a group deletes the grants it holds. Deleting a user or a scope document does the same for theirs.
- `usersWhere` includes the members of groups that hold the capability, for `userField` and `membersField` groups. For `groupsOf` groups it needs the inverse function `membersOf`, and leaves those members out without it.
- Users can read their own grants. They cannot read the grants of their groups unless they manage grants in the scope. The capabilities still show in their effective set.

### Capabilities are stored as text

A select field would give the admin panel its picker for free. On Postgres, Payload stores a select's options as an enum type, so every capability added or removed in code would be a schema migration, and a role could never hold a string the code no longer lists. The plugin stores text and validates on write:

- A write that adds a capability the code does not define is refused.
- A stored capability the code no longer defines is ignored by checks, kept in the database, and reported through `onUnknownCapability` (the default logs a warning): for a role each time the roles are loaded, and for a user's own `capabilities`, the grants they hold and the grants a resolver returns for them on each request of that user. `source` names the role, the user, the grant document or the resolver by its position in `grantResolvers`.

The admin panel gets its picker from a field component in the `./admin` entry. A cell component in the same entry shows the list in list views, where Payload's default cell would print the stored array as JSON.

## Scopes

A scope is always one document: `{ collection, id }`. The host gives collections a scope-type name so code can say `{ team: id }`:

```ts
const perms = definePermissions({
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

| Declaration | A grant in scope S reaches the document when |
|---|---|
| `scopedBy: { team: 'team' }` | the document's `team` field contains S (S is a team). Fields with many values count if any value is S. |
| the collection is itself a scope type (`teams`) | the document is S. Nothing to declare. |
| `scopedBy: { folder: ['folder', 'ancestors'] }` | any of the listed fields contains S. |
| `documentGrants: true` | the document is S. This is the grant for one document, such as a shared post. `creatorCapabilities` gives the creating user such a grant. |

A wildcard in a grant means every capability within that scope and nothing outside it.

### A grant reaches only the documents that carry its scope

A grant in an organisation reaches the documents whose own `organisation` field (declared in `scopedBy`) contains that organisation, and the organisation document itself. That a team belongs to the organisation does not put the team, or its posts, within the grant's reach. This version has no parent relation between scope types and no inheritance.

A host that wants a grant in an organisation to reach a collection opts in for that collection: it declares `scopedBy: { organisation: 'organisation' }` there and fills the field on every write, for instance in a hook that copies the organisation from the document's team. No grant in an organisation reaches a collection without the field.

### Sharing a container or one document

The usual way to give access is to share something with a user or a team, and both cases are a grant:

- A workspace or folder is a scope type. `scopedBy: { workspace: 'workspace' }` puts documents in it, and a grant with the workspace as scope and a user or team as holder shares it.
- One document is shared by a grant whose scope is that document, on a collection with `documentGrants: true`.

Nested folders work without a parent relation when each document stores the folders above it. The dev app does this: `scopedBy: { folder: ['folder', 'ancestors'] }`, where `ancestors` is a relationship field with many values that a hook fills from the folder's parents and that no client may write. A grant on a folder then reaches the documents in it and in the folders below it, in one indexed query. Moving a folder means rewriting `ancestors` on the documents below it, and the host's code has to do that.

The create check refuses a create inside a sub-folder when the user's grant is on a folder higher up. It looks at what the client sent, and the client names only the direct folder, where the user holds nothing. The host sets `scopeWriteChecks: false` on that collection and writes its own create access, which walks up from the named folder and asks `perms.has` for each one. `dev/fixture.ts` shows it.

## The check

`effective(user)` is computed once per request, the first time it is needed:

```
global  = capabilities of user.roles  ∪  user.capabilities  ∪  global resolver grants
scoped  = for each grant: scope → capabilities of its roles ∪ its capabilities
```

`decide(capability, collection)`:

| # | Condition | Result |
|---|---|---|
| 1 | No user | `false` |
| 2 | `superAdmin` returns true | `true` |
| 3 | `global` contains `*` or the capability | `true` |
| 4 | The collection has a scope mapping and the user holds the capability (or `*`) in at least one scope that the mapping can reach | a `Where` (below) |
| 5 | Otherwise | `false` |

The `Where` for row 4 is an `or` over the mapping: `{ team: { in: [...] } }` for each `scopedBy` entry with held scopes, and `{ id: { in: [...] } }` for held scopes that are documents of the collection itself. A single branch is returned without the `or`. With no branch, the result is row 5.

Which collection applies: the `collection` option when given, otherwise the collection in the capability's own name (`posts:update` → `posts`). A custom capability used as collection access without a `collection` option has no mapping, so only global holders pass.

### Operations

| Operation | What Payload passes | What the check does |
|---|---|---|
| read, delete | no data | The table above. Payload applies the `Where`. |
| readVersions | no data | The same decision, with the `Where` written for the versions collection: a scope field `team` becomes `version.team`, and the document's own id becomes `parent`. Payload has no default for this operation, so without a function every logged-in user reads all versions. |
| update | incoming `data`, except for a bulk update on older Payload versions (see "Supported Payload versions") | The table above, and if `data` sets a scope field, every value it adds must be a scope where the user holds the capability. A scoped holder cannot move a document into a scope where they do not hold the capability. A save that repeats the document's scopes must pass, because the admin panel sends the whole document. For an update of one document, the access function therefore reads the stored document when the data names a scope where the user holds nothing, and refuses unless the document carries that scope in the same field already. A bulk update names no document. There the field hook judges each document it reaches (see "The second check, in hooks"), and the access function returns the plain `Where`. On a collection with `scopeWriteChecks: false`, which has no such hook, it adds `{ <field>: { in: [<id>] } }` to the `Where` for each such scope instead, so the write reaches only documents that carry the value already. |
| create | incoming `data` | Payload treats a `Where` from create access as "allowed", so the check never returns one. A scoped holder is allowed when the data names at least one scope and holds the capability in every scope it names. Data that names no scope is passed on to the second check (see "The second check, in hooks"), when the user holds the capability in at least one scope. |

An update whose data names more than 20 scopes where the user does not hold the capability is refused outright, without a query. Where each such scope is a condition of the `Where`, it is a join on the SQL adapters for a field with many values: SQLite stops at 64 joins, and Postgres took seconds for 2,000. No document a user works on is in that many scopes where they hold nothing. Payload hands the data of a bulk update to the access function on 3.96.0 and not on 3.50.0 or 3.77.0. Where it does not, the limit does not apply to a bulk update, and the hook on the scope fields judges each document the update reaches.

The conditions are not used for a scope field with many values on the collections the plugin checks itself, because they do not work there on every Payload version: the SQL adapters of newer versions (seen on 3.77.0 and 3.96.0) ask all conditions on one such field of a single stored value, so `[A, B]` with one held and one foreign scope matched no document and the save was refused. On a collection with `scopeWriteChecks: false` a bulk update that repeats two or more foreign values of such a field therefore still changes nothing on those versions, which is the safe side.

Removing a scope is part of updating the document. A holder in team A may take team B off a document that is in both, or take A off and so end their own reach. Leaving a document in no scope at all is different: only holders of the capability everywhere reach such a document, so a scoped holder who empties the last scope field is refused (`messages.emptiedScope`).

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

### The second check, in hooks

As a second check on create and update, the plugin adds `beforeValidate` hooks to every declared collection with scope fields. They run only when access control is not overridden, and do two things:

- On create, they refuse a non-global holder unless the document is in at least one scope and they hold `<slug>:create` in every scope it is in. This is the rule of the access function, applied to the document as it will be stored.
- On update, they refuse a value that adds a scope where the user does not hold `<slug>:update` (in that scope or globally).

**Create access without a scope in the data.** Payload asks create access in three situations where the data names no scope although the document will be in one:

| Situation | What create access receives |
|---|---|
| `GET /api/access`, from which the admin panel decides whether to show "Create New" | No data |
| `POST /api/<slug>/<id>/duplicate` | The overrides only, `{}` from the admin panel. The scope comes from the copied document |
| A create that relies on the `defaultValue` of a scope field | The data without the default. Payload fills it in later |

Refusing these would hide the button from every scoped creator and make a duplicate impossible for them. So for the declared `<slug>:create`, data that names no scope passes the access function when the user holds the capability in at least one scope, and the create check on the document decides. That check runs in the collection's `beforeValidate` hook, after Payload has filled in defaults and the values of a copied document, so it sees the scopes the document will be stored with. A document that ends up in a scope where the user does not hold the capability, or in none, is refused with `403` and the `outsideScope` message.

The check on the stored document was once weaker than the access function: one held scope was enough. A duplicate showed why that is wrong. A user who reads a post through its organisation and holds `posts:create` there could copy a post of a team where they hold nothing, and the copy was in that team. A field default that adds a scope is judged the same way, so a creator needs the capability in the default scope too.

Two details follow from where Payload makes its information available:

- A collection hook is not told whether access control is overridden, and a field hook is. The scope field's hook therefore notes the data object of a create that overrides access, and the collection hook skips those. Payload passes both the same object. If a Payload version stopped doing that, trusted creates would be refused, which is the direction the tests notice.
- A collection declared with `scopeWriteChecks: false` has no second check, so its create access keeps refusing data without a scope. `GET /api/access` reports no `create` for a scoped holder there, and the host's own create access has to cover it.

The hook exists for two reasons. First, a collection whose access was not built with `perms.crud` (a hand-written function, or `perms.can` with another capability) cannot be used to put a document into a scope where the user holds nothing. Second, the update access function does not see the incoming data on every route of every supported Payload version (a bulk update on 3.67.0 and 3.78.0 passes none), so the move check cannot live there alone. Restoring a version is an update too, and the hook is what checks it. `scopeWriteChecks: false` on a collection leaves the hook out, for a host whose own access decides who may write where.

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

- It is computed in a field hook on reads of a single document (`findByID`, login, the lookup Payload's JWT strategy does for every request). List reads never have it, since computing it costs one grants query per user.
- Payload's API-key strategy finds its user with a list read, so that user would lack the field. The plugin does not try to recognise that read. An earlier version did, by the shape of the query and the headers of the request, and each of those can be produced by a client: before Payload 3.78 a `where[apiKeyIndex]=x` with an operator Payload does not know is dropped from the query and still looks like the strategy's lookup, which showed every user's field to a visitor on a publicly readable collection. Instead, the plugin's `onInit` replaces each entry of `payload.authStrategies` with a wrapper that calls the strategy and, when it returns a user of a user collection without the field, computes the field for that user. The decision is made from the strategy's result, which only a successful authentication produces, and no read of the collection is involved.
- The wrapper covers the auth strategies of the host's collections as well. A user object that other code builds has to get the field from `perms.snapshot`. With `disableOnInit: true` the wrapper is not installed. A user who logs in with a token still has the field then, because Payload's JWT strategy reads the user as a single document. A user who logs in with an API key or through a strategy of the host does not, and `hidden` hides everything from them. The same start leaves out the two other things `onInit` installs: the lock guard, and the query guard on Payload's own collections.
- A strategy of the host that returns a user object without `roles` and `capabilities` gives that user nothing: what a user holds is read from the object the strategy returned, and never looked up again. Return the stored user document.
- Field access lets a user read their own and lets holders of `permissions:manage-grants` read anyone's.
- `perms.hidden(cap)` reads it. A user object without the field hides the collection.

`hidden` controls navigation only. Every collection still needs its own `access`.

## Caching

| Data | Where it lives | Freshness |
|---|---|---|
| Roles | One in-memory copy per Payload instance | Reloaded when older than `roleCacheTtlMs` (default 5000). A role write on the same instance drops the copy. Inside a transaction a copy that is still fresh is used. One that has expired is not replaced there: the roles are read through the transaction for that check and the result is not kept, because it may contain writes that are rolled back later. |
| The user's `roles` and `capabilities` | On `req.user`, which Payload loads for every request | Always current. |
| The user's group memberships | Read once per request, when the effective set is computed | Current as of that request. |
| The grants of the user and their groups | Loaded once per request, when the effective set is computed | Current as of that request. |
| The effective set | Memoised per request (or per `{ payload, user }` object) | Lives as long as the request. |

Cost per request:

- A request without a user pays nothing.
- A request with a user pays for the effective set once, however many checks it makes: one grants query, one query per group type declared with `membersField`, and one roles query if the roles copy has expired.
- A request that logs in with a cookie, a token or an API key pays this even when it makes no check. Payload loads the user for it, and the `permissions` field is computed then. Making the field lazy was considered and left: `admin.hidden` and `userIsSuperUser` read it synchronously, so it has to be there before the first of them runs.
- Payload hands its auth strategies the request from 3.90 on, and the field is then computed on the request itself. Before 3.90 a strategy loads the user in a request of its own. The field is computed there, and the first check on the real request reads the user's holdings again: two reads per request on those versions. Carrying the first read over to the request was tried and dropped. The only link between the two is the user object, and a user document that was read earlier, in a test or in a host's own code, carries a snapshot too, so a request made with it would have been judged by holdings from before a grant was added or taken away.
- What a user holds (the user's fields, group memberships, grants, and the answers of `superAdmin`, `groupsOf` and the grant resolvers) is read once per request and user, apart from the read at authentication just described. A request that checks `permissions:manage-roles` or `permissions:manage-grants`, or that writes a role, a user's roles or capabilities, or a grant, resolves those holdings a second time against the stored roles, and pays the roles query for it (see "Writes are decided from the stored roles"). It does not read the holdings again.
- The grants query returns every grant of the user and their groups, and the effective set is built from all of them on every request. Measured on a laptop: 150 to 185 ms per request for a user with 2,001 grants. Nothing bounds the number of grants a user can hold. A host that shares single documents with many users one grant at a time gets there, and a group or a containing scope is the way out.
- With `grants: false` and no resolver, the effective set needs no query beyond the roles.

The bound: after a role is changed on one instance, every other instance stops honouring the old capabilities at most `roleCacheTtlMs` later, plus the duration of requests already in flight. `roleCacheTtlMs: 0` reloads roles on every request of a logged-in user, which makes the bound one request. Changes to a user's own roles, direct capabilities, group memberships and grants take effect on that user's next request on every instance, since none of them are cached across requests.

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

All guards run in hooks, so they hold for REST, GraphQL and the Local API with `overrideAccess: false`. Writes with `overrideAccess: true` (the Local API default) are trusted server code and skip the guards marked "Access-controlled writes" in the table. The guards marked "Every write" apply to them too.

| Guard | Applies to |
|---|---|
| A system role cannot be deleted, cannot be moved to the trash, and its key cannot change. | Every write. |
| A role or a grant in the trash gives nothing, and neither does anything a user in the trash holds, on their document or through grants and groups. A group declared with `membersField` gives its members nothing while it is in the trash. Taking one of these out is judged as creating it: the restorer must hold everything the role or grant contains, may give the user's roles, capabilities and groups only under the rules for giving them, and must be able to write every grant that the restore gives back, those made to the user, to the groups that list the user, and to the restored group for its members. A user or a group that holds nothing can be restored by whoever the host's access lets. A write that changes what a grant in the trash contains, or who holds it, is judged like the same write outside the trash. | Access-controlled writes. |
| `deletedAt` is a date and time in ISO 8601 form (`2026-12-14T09:30:00.000Z`) or `null`, on a role, a grant, a user, and every collection named in the definition under `collections`, `groups` or `scopes`. Anything else is refused with `400` before anything is stored, and so is a date that does not exist: 30 February, 29 February outside a leap year, hour 24, the year 0000 and an offset of more than 14 hours. JavaScript reads the first three as a later moment, and Postgres answers each of them with an error. Payload's own validation lets `0`, `""`, `false`, `"0"` and `"2020"` through, and the databases store them as the first second of 1970, as nothing, as a date nobody meant, or as a value they cannot read back, so the same request trashed a role on one database and restored it on another. What a write does to the trash is read from the stored value and the one sent, never from whether the sent value is truthy. | Every write. |
| A role declared `protected` keeps the wildcard. | Every write. |
| A role declared `codeOwned` takes its capabilities from the options when Payload starts, and a write that changes them is refused. | Every write except the plugin's own sync. |
| A write cannot add a capability the code does not define. | Every write. |
| A user cannot add to a role a capability they do not hold globally. | Access-controlled writes. |
| A role or a direct capability can be added to a user only by a global holder of `permissions:manage-grants`. A writer without it is told only that it is missing (`cannotGrant` with `"permissions:manage-grants"`), whatever the role contains, so that a refusal cannot be used to read a role's capabilities. | Access-controlled writes, and every create that carries a REST or GraphQL request. |
| Such a writer cannot give another user (or themselves) a role or direct capability containing something they do not hold globally. | The same. |
| The `roles` and `capabilities` fields on a user are writable, on create and on update, only by global holders of `permissions:manage-grants`, and readable only by them and by the user concerned. | Field access. |
| A group can be added to a user's `userField`, or a user to a group's `membersField`, only by a writer who holds `permissions:manage-grants` in the scope of every grant the group holds, and everything those grants contain there. A writer without the first is told only that it is missing. A group without grants asks nothing. Removing asks nothing. | Access-controlled writes, and every create of a user that carries a REST or GraphQL request. |
| A grant can be written only for a scope where the writer holds `permissions:manage-grants` (or globally), and may contain only what the writer holds in that scope or globally. The holder can be a user or a group. The check covers everything the grant contains after the write, so a scoped holder of `permissions:manage-grants` cannot edit a grant that contains more than they hold. | Access-controlled writes. |
| A document cannot be created in, or moved into, a scope where the writer lacks the create or update capability of its collection. An update cannot leave it in no scope unless the writer holds the update capability everywhere. | Access-controlled writes, unless `scopeWriteChecks: false`. |
| Grants are deleted with their holder or their scope document, and only once that delete has happened. A refused delete leaves them. | Every delete. |
| A grant's scope must be one `{ relationTo, value }` in a scope collection. A list, a missing id or another collection is refused. Payload's validation accepts a list on such a field and the SQL adapters store its first entry. | Access-controlled writes. |
| A role is named by its id exactly as stored. An id in another spelling that the database would still resolve (`"01"`, an ObjectId in capitals) is refused, because it cannot be looked up to see what the role contains. | Access-controlled writes. |
| A capability list sent as one string is checked and stored as a list of one. An entry that is not a string is refused with `400`. | Every write. |
| A create of a user that carries a REST or GraphQL request is judged by the user of that request, also when access control is overridden: without a user it cannot carry non-empty roles or capabilities (`403`, `messages.anonymousGrant`), and with one the two rules above apply. Payload's `first-register` route exists for every auth collection, and creates the first account with access control overridden and the caller's data. The caller can be a visitor or a user who is logged in to another collection, so the rule cannot be "no user on the request". A host endpoint that calls `payload.create({ req, overrideAccess: true })` looks the same and is judged the same. The check is a field `beforeValidate` hook, so a role set later by a collection `beforeValidate` or `beforeChange` hook is stored. The one exception is the admin panel's collection while it has no users, trashed ones included: its first user may carry roles. | Every create that carries such a request. |
| A duplicate is judged as a create of everything the copy will contain: the scopes of the copied document, the capabilities of a copied role, the whole of a copied grant, the roles, capabilities and groups of a copied user. For a user the judgement is made twice: by the field hooks, which know whether access control is overridden, and by a collection hook on the data as it will be stored. Payload versions before 3.78 put the copied value back in place of an empty one after the field hooks have run, so `roles: []` in the body of a duplicate of an administrator stored the administrator role. | Access-controlled writes. |
| A lock on a role, a grant, a user or a document of a declared collection can be taken only by a user who may update that document. Payload's `payload-locked-documents` collection is writable by every logged-in user, and while somebody else's lock exists nobody can update or delete the document through the API. The `document` of a lock must be exactly one `{ relationTo, value }` object with a text or a number as `value`. Payload stores a list of one as the same lock, so every other shape is refused and not interpreted. | Access-controlled writes to that collection. The admin panel writes its locks straight to the database, where no hook runs, and is not affected. |
| A query is answered only in a form the plugin has judged. It cannot sort by, or filter on, a field the user may not read, cannot sort through a relationship into a collection the user reads only in part, and a filter through such a relationship matches only through documents the user reads. Every other spelling and shape is refused. See "Queries". | Every operation that takes a query under access control, on every collection. |
| Nothing a scoped holder can write counts globally: global roles and capabilities are fields on the user document, which a user who holds `permissions:manage-grants` only in a scope cannot write. | By construction. |

Removing is not limited to what the remover holds: a user who may edit a role, a user's fields or a grant may take away a capability they do not hold. Two users who both hold `permissions:manage-grants` can therefore take it away from each other.

The plugin's own sync is the one write that skips the `protected` and `codeOwned` guards, which it exists to carry out. It marks its two writes (creating a missing system role, writing the capabilities of a `codeOwned` role) with a key on `req.context`. Payload creates that context on the server for each request, and nothing in a request's body, query or headers sets it: `tests/guards.spec.ts` sends the key both ways and the guard still refuses. Server code that passes the key in the `context` of a Local API call skips the two guards too, which is within what the guards trust server code with.

The plugin also refuses a configuration it cannot check safely: a `scopedBy` field, a group's `userField` or a group's `membersField` must be a relationship to exactly one collection (the scope collection, the group collection, and one user collection). The checks compare ids, and a field that can hold documents of two collections would let an id of one count as the other. A `userField` or `membersField` must be a field at the top level of the document: a path such as `profile.teams` is refused, because the checks and the guard on membership find the field by its name. None of the three can be localized. A localized field has a value per locale, the hooks see the value of the request's locale or an object of all of them with `locale=all`, and the `Where` matches the request's locale: a document would be in different scopes depending on how it is asked for. Checking every locale's value on write would close the write side and leave reads that differ per locale, so the config is refused instead. A collection named `permissions` cannot be declared, since the built-in capabilities use that prefix.

`systemRoles` are created when Payload starts if missing. An existing role is left alone unless it is `codeOwned` or in the trash. A system role cannot be put in the trash through Payload, so one that is there was put there in the database, and the sync takes it out: with the role in the trash, creating it again would fail on its unique key and Payload would not start. `defaultRole` is given to users created without roles.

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

On Payload 3.96 the roles picker of that screen does not load its options, because the admin panel fetches them only for a logged-in user, so in practice a role reaches `first-register` only from a hand-made request. The capabilities field is a plain tag input there, without the picker's list, for the same reason. The rule does not depend on either.

The role is added and does not replace what was picked, because the option exists so that a new installation has an administrator, and the create-first-user screen shows the roles field: a first user who picked only "Editor" there would leave no one who can edit roles, with `superAdmin` or the database as the only way back. Server code that names roles is left alone for the reason the guards trust it elsewhere: it is the host's own code saying which roles an account has, and a seed script that happens to create a demo account first must not turn it into an administrator. The same seed without roles on its first user still gets the role, so a seed can create the administrator without looking up a role id.

- Whether the collection is empty is read just before the write, without a lock, as Payload's own `first-register` does. Two first registrations that arrive together can both be stored and both get the role. Five sent at once to an empty collection were all stored as administrators in a test. Closing this needs a lock or a unique marker in the database, which Payload's route does not have either.
- Users in the trash count when the plugin asks whether the collection is empty: a collection whose users were all trashed is not a new installation. The next user gets no `firstUserRole`, and roles or capabilities sent with it are refused. Payload's own `first-register` does not count trashed users, so the route itself opens again. The plugin limits what the account holds, and whether it can be made is Payload's decision.
- The system roles are written before the host's own `onInit` runs, so a seed can create users.

`superAdmin({ user, payload, req })` is the way back in when the stored data locks everyone out. The plugin calls it once per request and user. It must answer for `user`, and not for `req.user`: when the plugin computes the `permissions` field of another user's document, `req` belongs to whoever is reading. The same holds for `groupsOf` and grant resolvers.

### Operations and guards

A guard that holds for `PATCH /api/<slug>/<id>` says nothing about a duplicate, a bulk update or a restore. The table lists every way Payload offers to create or change a document, and what each of four rules does with it. The rules are the columns:

- **Scope**: a document cannot be put in a scope where the writer lacks the capability.
- **User**: a user's `roles`, `capabilities` and group membership cannot gain what the writer may not give.
- **Role**: a role cannot gain what the writer does not hold, and the system role rules.
- **Grant**: a grant is written only where the writer manages grants and holds what it contains.

Each row holds over REST, over GraphQL where Payload has the operation there, and through the Local API with `overrideAccess: false`. `tests/operations.spec.ts` sends the rows that the dev app has for a collection and compares what is stored before and after. It does not send every row at every column. Drafts, a version restore and the trash exist there for posts only, so for users, roles and grants those rows are in `restore.spec.ts` and `trash.spec.ts`. `locale=all` is in `localized.spec.ts`, and the two Local API rows are in `guards.spec.ts` and `firstRegister.spec.ts`. The file named in a cell has the detailed cases.

| Operation | Scope | User | Role | Grant |
|---|---|---|---|---|
| Create | Access function and hook. `scopedCreate.spec.ts` | Field hooks. `guards.spec.ts` | Field hook. `guards.spec.ts` | Field hook. `guards.spec.ts` |
| Create as a draft, autosave, publish, unpublish | The same hooks. Payload skips validation for a draft, and not hooks | The same hooks, when the host turns drafts on for the collection | The same | The same |
| Update by id | Access function and hook. `unchangedScope.spec.ts`, `scopeLists.spec.ts` | Field hooks | Field hook and `beforeChange` | Field hook |
| Update that leaves the document in no scope | Refused unless the writer holds the update capability everywhere. `scopeLists.spec.ts` | Does not apply | Does not apply | Does not apply |
| Bulk update | The hook on every Payload version. The access function too where Payload hands it the data | Field hooks, per document | The same, per document | Field hook, per document |
| Delete by id, bulk delete | The `Where` of delete access | Field access is not asked. Deleting a user needs the host's delete access | System roles are refused in `beforeDelete`, for every caller | Delete access: `permissions:manage-grants` in the grant's scope |
| Duplicate | The copy must pass the create rule with all its scopes. `duplicate.spec.ts` | The copied roles, capabilities and groups count as added, and the copy is judged again as it will be stored. Payload turns duplicates off for auth collections unless the host sets `disableDuplicate: false` | The copied capabilities count as added | The whole copy is judged as a new grant |
| Restore a version | Judged as the update it is. `restore.spec.ts` | The same. `restore.spec.ts` | The same | The same |
| Move to the trash (`trash: true`) | Payload asks delete access | The host's delete access. A trashed user cannot log in | Refused for a system role, for every caller. `trash.spec.ts` | Needs `permissions:manage-grants` in the scope, as a delete. The grant gives nothing while it is there |
| A `deletedAt` that is not a full date and time or `null` (`0`, `""`, `false`, `"2020"`) | Refused with `400`, nothing stored, on the collections named in the definition. `restores.spec.ts` | Refused with `400`, nothing stored. `trash.spec.ts` | The same | The same |
| A write to a document in the trash | The update rule | The update rule | The update rule | Judged as the same write outside the trash |
| Restore from the trash | The update rule, on the stored scopes and those in the data. A `membersField` group: judged as putting every member in it. `restores.spec.ts` | Judged as giving every role, capability and group on the document, every grant made to the user, and every `membersField` group that lists them. `restores.spec.ts` | Judged as adding every capability of the role | Judged as writing the whole grant |
| Delete from the trash | Delete access | Delete access | Refused for a system role | Delete access |
| `first-register` | Not a document write | Judged by the user of the request, for every user collection: roles, capabilities and groups. The first user of the admin panel's collection is the exception. `firstRegister.spec.ts`, `membership.spec.ts` | Not a role write | Not a grant write |
| Login, refresh, forgot and reset password, unlock, verify | Not a document write | Payload writes only its own fields. `roles` and `capabilities` in the body are not stored | Not a role write | Not a grant write |
| Login with an API key | Reads only | Reads only. The `permissions` field is put on the user after authentication, and no query on the collection shows it. `apiKey.spec.ts` | Reads only | Reads only |
| A lock on a document (`payload-locked-documents`), as one `{ relationTo, value }` object | Needs update access to the document, for the collections named in the definition. `queries.spec.ts` | Needs the host's update access to the user | Needs `permissions:manage-roles` | Needs update access to the grant |
| A write with `locale=all` | A scope field cannot be localized, so there is one value. `localized.spec.ts` | The fields are not localized | The fields are not localized | The fields are not localized |
| Local API with `overrideAccess: true`, outside a request | Trusted | Trusted | The system role rules still apply | Trusted |
| Local API with `overrideAccess: true`, carrying a REST or GraphQL request | Trusted | A create is judged by the user of the request. An update is trusted | The system role rules still apply | Trusted |

Reads are the fifth rule: a document outside the reader's scopes, another user's `roles`, `capabilities` and `permissions`, a role's `capabilities` and a grant of another scope stay hidden. `tests/operations.spec.ts` asks for each through a list, a single read, `count`, `select`, `sort`, `where` on the hidden field and through a relationship, `depth`, a join field, the versions list, the trash and GraphQL, and through `findDistinct` in the Local API where Payload has it (it has no REST route). What a query can give away without showing a document is the next section.

Writing the table found gaps, which are closed. A duplicate of a role copied capabilities the writer did not hold, and a duplicate of a user copied its roles where a host allows duplicates of users: both judged a copied value as one that was there before. `first-register` on a second user collection stored a membership field. A `deletedAt` of `0` trashed a system role. A grant in the trash could be rewritten without the check on what it contains.

### Queries

A query can tell its sender about documents and fields they cannot read. A list of comments sorted by `post.title` is in the order of titles the reader may not see, and with one post of their own to retitle they can work a hidden title out one comparison at a time. A filter on `post.title` says which comments belong to a post with that title.

Payload closes part of this itself, and how much depends on the version. Payload also reads more than one spelling of the same query: `AND` and `Or` are `and` and `or`, and `post__title` is `post.title`, in `where` and in `sort`. The table is what Payload did by itself on SQLite, with the plugin's hook taken off, for a user who reads some posts and not others.

| | Payload 3.67.0 to 3.87.0 | Payload 3.88.0 and 3.89.0 | Payload 3.90.0 to 3.96.0 |
|---|---|---|---|
| `where` on a field the user may not read | Refused | Refused | Refused |
| `where` through a relationship (`post.title`, `post__title`, under `OR`) | Not constrained: matches through documents the user cannot read | Not constrained | Constrained by the read access of the related collection |
| `sort` on a field the user may not read, in the collection or a related one | Not checked | Refused | Refused |
| `sort` through a relationship, for a user who reads none of the related collection | Not checked | Refused | Refused |
| `sort` through a relationship, for a user who reads part of it | Not constrained: the order is that of all related documents | Not constrained | Not constrained |

Run on 3.67.0, 3.78.0, 3.87.0, 3.88.0, 3.89.0, 3.90.0, 3.92.0 and 3.96.0. The last row is open on every version, so the plugin's check is needed on all of them.

The constraint of the second row does not hold everywhere either. The SQL adapters keep the values of a `hasMany` field, of a localized field and of a `hasMany` relationship in tables of their own, and they answer two conditions that end in the same such table from one join of it, whatever path led there. In a collection `docs` with a relationship `parentDoc` to itself and a `hasMany` text `tags`, `where[or][0][parentDoc.tags][equals]=zzzz&where[or][1][tags][equals]=kiwi` asks the second condition of the parent's tags, outside the constraint that Payload put on the first. A reader of a document whose hidden parent has the tag `kiwi` gets that document back, and with `like` the tag comes out letter by letter. Run on SQLite and Postgres, 3.67.0 and 3.96.0. MongoDB does not do this. A constraint that the plugin added had the same weakness, which is why the plugin adds none.

#### The rule

The plugin does not look for queries to refuse. It reads a query into the one form it knows, judges that form, and hands Payload the form it judged in place of what was sent. A query it cannot read into that form is refused. A spelling or an operator that a later Payload version adds is therefore refused until the plugin has a rule for it.

The judgement has two answers: the query stands as it is, or it is refused. The plugin never adds a condition to a query. A path that stays inside the collection stands when the user may read every field on it. A path that goes through a relationship or a join into another collection stands only when the user reads all of that collection, in `where` as in `sort`.

The check is a `beforeOperation` hook on every collection of the config, and in `onInit` on the collections Payload adds itself. It runs for every operation that takes a query (`find`, `findByID`, `count`, `findDistinct`, `findVersions`, `countVersions`, bulk update, bulk delete) unless access control is overridden, and looks at `where`, `sort`, the `field` of `findDistinct` and `joins`. A refusal is Payload's own `The following path cannot be queried: <path>` with status `400`.

The hook has to be the last `beforeOperation` hook of a collection, because a hook that runs after it can write a `where` or a `sort` that nobody judges. Payload runs these hooks in the order of the list and offers no later place to see the query, so in `onInit` the plugin moves its hook to the end of every collection's list, behind the hooks of plugins that are listed after it. Two things follow for a host. A hook that writes a query for the user must write one the user could have sent: a condition through a relationship that the hook adds is judged like any other, and refused for a user who reads only part of the related collection. And a hook that is added after `onInit` has run is behind the check. The plugin sees that on the next request and logs a warning once for the collection, naming it. Payload's hot reload in development puts a config that was built again in place of the one `onInit` saw and does not call `onInit`. The plugin therefore takes these steps again for the new config, together with the guard on locks: in Payload's `afterHotReload` hook where the version has one, and otherwise at the next request or operation. Taking the steps again changes nothing: the plugin marks its hooks and takes every marked hook out of a list before it adds its own, so a list holds each hook once, also when the module of the plugin was loaded again and the hooks in the list come from the earlier load.

#### The form of a query

- **`where`** is an object. A key is `and` or `or` with a list of such objects, or a path with an object of operators. `AND`, `Or` and the other casings are written as `and` and `or`. Two keys of one object that come out the same, such as `and` next to `AND` or `post.title` next to `post__title`, are refused.
- **A path** is field names with dots between them. `__` is read as a dot.
- **An operator** is one of `equals`, `not_equals`, `in`, `not_in`, `all`, `exists`, `contains`, `like`, `not_like`, `greater_than`, `greater_than_equal`, `less_than`, `less_than_equal`, `near`, `within` and `intersects`. Its value is a text, a number, a boolean, `null`, a date, or a list of those. Two objects are values as well: `{ relationTo, value }` with `equals` and `not_equals` and in a list, and `{ type, coordinates }` with `within` and `intersects` on a point field. Every other object is refused, because Payload or a database adapter could read it as a query of its own.
- **`sort`** is a text or a list of texts. Each text is split at its commas, and each piece is a path with or without `-` in front. Empty pieces are dropped.
- **The `field` of `findDistinct`** is one path.
- **`joins`** is `false`, or an object from the path of a join field to `false` or to an object with `count`, `limit`, `page`, `sort` and `where`. The `where` and the `sort` are a query on the joined collection.

Every path is resolved against the fields of the collection, one name at a time:

| The name is | What may follow it |
|---|---|
| A text, textarea, email, code, number, date, checkbox, select, radio or point field | Nothing |
| A group or a named tab | A field of it |
| An array | A field of its rows, or `id` |
| A blocks field | A field of one of its blocks, or `id`, `blockType` or `blockName` |
| A JSON or rich text field | Any number of names of letters, digits and `_`, for a path inside the stored value |
| A relationship or an upload to one collection | Nothing, `id`, or a path in the related collection |
| A relationship to several collections | Nothing, `value` or `relationTo` |
| A join on one collection | Nothing, or a path in the joined collection |
| A field declared with `virtual: '<path>'` | The field is replaced by that path first, as Payload does |
| `id`, and `_id` as the whole path | Nothing |

A localized field may have a locale code after its name. A path that ends at a group, an array, a blocks field or a tab is refused, and so is a path with a name that is not in the table.

Payload calls the same hook for a read of documents and for a read of their versions and does not say which. On a collection with versions a path is therefore also resolved against the fields of a version: `version.<a path in the document>`, `parent`, `createdAt`, `updatedAt`, `latest`, `autosave`, `snapshot` and `publishedLocale`. A path is judged in each of the two readings in which it resolves.

#### The judgement

- **Fields.** Every field on the path is asked for its read access, in the collection itself and in the related ones. A field with `hidden: true` is refused unless the operation was called with `showHiddenFields`. A field whose value a hook computes (`virtual: true`) has nothing stored and is refused.
- **Other collections.** Each step from a relationship or a join into another collection asks the read access of that collection, whether the plugin guards it or the host wrote its access. If it answers `true`, the user reads all of the collection and the step stands. Every other answer refuses the path: `false`, and a constraint, which means that some documents are hidden.
- **The values of `findDistinct`.** The `field` is judged like a `sort`. A path that goes through a relationship and ends at a relationship or an upload is refused as well: the MongoDB adapter answers it with the stored related documents, hidden fields included, where every other path gives ids.
- **How many steps.** The paths of one query may step into related collections 20 times together, and the query is refused beyond that. Each step is a join on the SQL adapters, which they do not share between conditions, and SQLite fails beyond 64 tables in one join: Payload alone answers 62 conditions on `post.title` there and answers `500` for 64. Conditions on the collection's own fields take no step.
- **A join on several collections** has one query for all of them, and it is judged in each.

#### Join fields in what a read returns

A join field lists documents of another collection, and Payload asks the read access of that collection as a condition of the join. The plugin checks the lists again after the read, in an `afterOperation` hook on `find` and `findByID`, for a user who does not read all of the joined collection:

- **A read with `draft=true` of a collection with drafts.** Payload takes such documents from their versions. The SQL adapters then look for the query of each join under the path of the version (`version.children`), where Payload did not put it, and read the join without it: no read access of the joined collection, and no `where`, `sort`, `limit`, `page` or `count` of the request either. Run on SQLite and Postgres, on 3.67.0 for `find` and on 3.96.0 for `find` and `findByID`. The plugin reads each such list again itself, with the read access of the joined collection as a condition, and with the `where`, `sort`, `limit`, `page` and `count` the request asked for, which were judged before the read. One read per join field and joined collection finds the joined documents of all documents of the result, in the order that was asked for, and each document's list, page and count are cut from it. That read fetches at most 2,000 joined documents. Beyond that, and for a joined document that cannot be placed with one of the documents of the result, the lists are read one document at a time. One more read per joined collection fetches the documents to show where `depth` asks for them. Measured on a list of 50 documents with 5 join fields on 3.96.0, for a user who reads part of the joined collections: 48 ms against 15 ms without the hook on SQLite at `depth=0`, and 74 ms against 29 ms at `depth=1`.
- **The user of a request.** Payload reads the user of a login, of a refreshed token and of a request with access control switched off, and the lists of the user's join fields with it. These lists, and every other document inside a user document, are handled as [The user document that Payload hands out](#the-user-document-that-payload-hands-out) describes.
- **Every other read.** The plugin collects the ids of all lists in the result and reads them once per joined collection under access control. An id that this read does not return is taken out of its list. On the supported versions nothing is taken out, because Payload's own condition already held. The read is there so that the promise does not rest on it.

A user who reads all of the joined collection gets the lists as Payload made them, with no extra read. A list over several collections that the plugin reads again is put in order by the plugin: numbers as numbers, everything else as text.

Payload's SQL adapters cannot sort by a field behind a join field (`joins[children][sort]=stickers.id`, where `stickers` is a join field of the joined collection). A list of documents asked in such an order fails on Postgres and is empty on SQLite, and a join asked in it lists values that are no ids of the joined collection. The check takes those values out without asking the database for them, and the plugin's own read of a list of drafts uses the order of the collection for such a `sort`. MongoDB answers the `sort`, and there the plugin passes it on.

Versions, the results of writes and GraphQL carry no lists from the database adapter. A version has no join fields, a write returns none, and GraphQL reads a join by a `find` of its own on the joined collection, which runs that collection's access and this check.

#### The user document that Payload hands out

Payload reads the user of a request with access control switched off: the JWT and API key strategies do, and so do login and refresh-token for the user in their answer, and on older Payload versions reset-password. It fills in the related documents the same way, to the depth of `auth.depth`, which is 2 where the host sets nothing. A relationship of the user to a document the user cannot read then holds that document whole, with the fields the user may not read and with the lists of that document's own join fields. A user who may write a relationship field of their own document can point it at any id. This user document is `req.user`, it is what `payload.auth` returns, and the admin panel sends it to the browser with every page.

The rule is one sentence: a user document that Payload hands out holds of other documents what that user gets when it reads its own document under access control, and no more. The plugin does not go by the kind of field. In the authentication strategies it wraps, and in the `afterOperation` hook for `login`, `refresh` and `resetPassword`, it has the user read their own document with `overrideAccess: false`, at the depth and in the locale that Payload used, and takes from that reading every value that is not a stored value of the user itself. Those are what relationship and upload fields hold (one collection or several, one value or many, inside groups, tabs, arrays and blocks), the lists of join fields, rich text, and every computed field. A computed field is one with `virtual` set: Payload fills a field with `virtual: 'favorite.title'` from the related document when the user is read, and a hook of the host fills a field with `virtual: true`. Nothing of such a field is stored, so it has the value of the user's own reading and is dropped where that reading has none. Two fields are not treated as computed. The plugin's own `permissions` field says what the user holds, whoever reads it. And `hasAPIKey`, which newer Payload versions add to a collection with API keys, is computed by Payload from the stored key of the same user, so it is one of the user's own values and causes no read. Payload does not export that field, so the plugin recognises it by its place and its shape: at the top of a collection with `auth.useAPIKey`, a checkbox with `virtual: true`, no field hook, read access of its own and no admin component. A field of yours named `hasAPIKey` on a collection without API keys is a computed field like any other.

- **The user of a request** keeps its own stored values as Payload read them, also the fields the user may not read of itself, because access functions go by them. A computed field the user may not read of itself is not kept. A relationship always keeps its id. It holds the document only where the user's own reading holds it, and then that reading's document. A list of a join field becomes the list of the user's own reading.
- **The user in the answer of login, refresh-token and reset-password** is the user's own reading, with the `collection` and the `_strategy` that Payload adds.
- **`/me`** is read under access control by Payload itself.

What changes for a host: an access function, a hook or a server component that reads a field *of a related document* from `req.user` (`req.user.organisation.plan`) finds that document only if the user may read it, and in it only the fields the user may read. Where the user may not read it, `req.user.organisation` is the id. Code that goes by the id (`req.user.organisation?.id ?? req.user.organisation`), by the user's own fields, or by what the plugin keeps on the user is not affected. A host that needs more of a related document in its access functions reads it there with the Local API, which overrides access unless told otherwise.

The read is left out where it would change nothing: the user document holds only ids, or every document in it is of a collection whose read access gives this user plain `true` and has every field readable for this user, and the user reads all of every joined collection. A field with `virtual: 'favorite.title'` that has a value counts as unchanged only where the user reads all of every collection on that path and no field on it has a read access of its own. A field with `virtual: true` that has a value always leads to the read, because the plugin cannot know what its hook computes. That is the case for an administrator, and for every user with `auth.depth: 0` and no join fields on the user collection. Otherwise it costs one read of the user's own document, at `auth.depth`, on every authenticated request. Setting `auth: { depth: 0 }` on the user collection makes that read as small as it can be.

The request is left as the client sent it. On newer Payload versions a Local API call that is given a request writes its own `depth` into the query of that request and works out the locale and the fallback locale again, so the plugin puts back the query, the locale, the fallback locale and the user after its read.

Not covered: a strategy of the host that the plugin could not wrap, because it was added to `payload.authStrategies` after `onInit`.

A stored field whose value an `afterRead` hook of the host computes is the host's to restrict. Payload tells such a hook whether access is overridden (`overrideAccess`), and it is overridden when Payload reads the user of a request. A hook that then reads another document with access overridden puts what it finds into `req.user` and into what `payload.auth` returns, with or without this plugin. To the plugin the field is a stored value of the user, and it keeps what the hook left. A hook that must not show the user more than the user reads should read with `overrideAccess: false` and the user, whatever it was told. Rich text in a user document that holds related documents is always read again, and where the user may not read the rich text field the ids are put back in place of the documents.

#### How it is tested

`tests/userDocument.spec.ts` gives the users one field of every kind that can hold another document or is computed from one, points each at a document the reader cannot read, and compares every user document that leaves Payload with the reader's own `findByID` under access control, at three settings of `auth.depth`. `tests/hotReload.spec.ts` puts a config that was built again into a running instance several times and counts the plugin's hooks. `tests/queries.spec.ts` has the cases by name, and `tests/joins.spec.ts` those of join fields and of the order of hooks. `tests/queryOracle.spec.ts` does not know the cases. It walks the fields of an extended dev app and makes every path through them of up to two relationships, in documents and in versions. It writes each path in several spellings (`.`, `__`, both, and wrong on purpose), puts it in `where` under nestings of `and`, `or`, `AND`, `OR`, `Or` and `And`, in `sort` as a text, a list and a comma list with and without `-`, in `findDistinct` and in the query of a join. Posts have a relationship to themselves and fields that the SQL adapters keep in tables of their own, and the oracle pairs a condition through that relationship with one on the same field of the document itself, under `or` and `and`. It reads the joins of posts with and without `draft=true`. It sends each query over REST as a list, a count and a bulk update that every document refuses, through the Local API and through GraphQL, as two users. Then it changes everything those users cannot read (hidden posts, their parents and labels, hidden fields of visible documents, what another user holds, what a role contains) and sends every query again. A query passes when it was refused, or when both answers are the same in ids, order, counts and the documents the bulk update reached. The default run is about 7,900 queries, and `ORACLE_ROUNDS` multiplies the random part. The same file sends the 69 addresses that the list views of the dev app's admin panel produce, as a scoped user and as the administrator, and expects every one of them answered except the six that name a field the scoped user may not read.

On MongoDB, Payload 3.90.0 and later now and then answer a bulk update whose filter goes through a relationship with `500`: the server reports `NoSuchTransaction`, nothing is written, and Payload does the same without the plugin. The oracle sends such an update again, and only an answer lost to that error is left out of the comparison.

#### What the rule refuses that Payload would answer

A host may meet these in its own queries. Each is refused for every user, the administrator included, unless access control is overridden:

- An object as the value of an operator, other than the two named above. That includes a nested query in `contains` or `like` on a JSON field.
- A path that ends at a group, an array, a blocks field or a tab.
- A path through a relationship to several collections beyond `value` and `relationTo`.
- A field with `hidden: true` without `showHiddenFields`, and a field with `virtual: true`. The plugin's own `permissions` field on a user is one: `where[permissions][exists]=true` answers `400`.
- `and` next to `AND` in one object.

- `sort` on a group field, which Payload answers on the SQL adapters.
- A query for a join that the collection does not have (`joins[nothing][limit]=1`). A name that asks nothing is left out as Payload leaves it out: `?joins=false` over REST reaches the operation as five empty entries named `0` to `4`, and is answered.
- `within` on SQLite, which has no such operator. Payload answers `400` there as well.
- More than 20 steps into related collections in one query, such as 21 conditions on `post.title`. The bound does not keep every query below what the SQL adapters can answer: 20 one-step conditions that end at a localized field with many values, or 10 two-step conditions, answer `500` on SQLite and Postgres for every user, the administrator included. That is Payload's limit and gives no data.
- The `field` of `findDistinct` when it goes through a relationship and ends at a relationship or an upload.

And these for a user who does not read all of a related collection, where the same user reads the documents themselves:

- A `where`, a `sort` or a `findDistinct` through the relationship or the join. An editor of one team's posts cannot filter comments by `post.title`, and cannot sort posts by `team.name` unless they read all teams. This holds also when the relationship points back at the collection itself, as in `parent.title`.

The admin panel offers no such filter or sort: its list filters name the fields of the collection itself, and a relationship is filtered by the document that is picked. There are two ways to ask the same thing with what the user may read:

- Filter by the relationship itself. `where[post][equals]=<id>` and `where[post][in]=<id>,<id>` compare ids that are stored in the document, and take no step into the other collection.
- Read the related collection first. `GET /api/posts?where[title][like]=plan` runs under the user's read access of posts, and the ids it returns go into `where[post][in]` of the second read.

A host that needs the one-step form for a list of its own can run the query in server code with `overrideAccess: true` after its own check, or give the users read access to all of the related collection and hide its fields with field access.

#### What this does not cover

- **The order of a list in the admin panel.** The panel keeps the order of a list as a preference of the user and reads the list in that order on every visit. An order the check refuses, typed into the address by hand or kept from a time when the user could read the field, would leave the list empty on every visit, with no column heading left to pick another order. So when a refused `sort` is the one stored for the user and the collection (the preference `collection-<slug>`), the plugin takes it out of the preference and answers the query in the order of the collection. That is the one case in which a refused `sort` is answered, and it happens once: the next query with that `sort` finds no such preference and gets `400`. `tests/joins.spec.ts`.
- **Field access that depends on the document.** The check asks the read access of a field without a document, because a query has none. The plugin's own `canField` then answers for the collection as a whole. A field access of the host that returns `true` without a document and `false` for some documents lets the path through, and the hidden values can then be found by filtering, as in Payload without the plugin. Such a field needs an access function that refuses when it gets no document.
- **A join `where` that Payload cannot answer, in a draft read.** A draft read with a join whose `where` Payload fails on, such as a path inside a rich text value (`joins[children][where][body.k][not_equals]=x&draft=true`), answers `500` for a user who reads part of the joined collection, because the plugin's own read of the list passes the `where` on. An administrator gets `200` there, because Payload ignores the `where` of a join in a draft read. Without `draft=true` the same query answers `500` for everybody.
- **Versions of globals.** A global has no hook that runs before a query on its versions, on any Payload version. Such a query is as Payload leaves it (the table above), for a user whom the global's `readVersions` lets in.
- **Queries in server code.** A read with `overrideAccess: true` is not judged and its join lists are not checked. That is every Local API call that does not say `overrideAccess: false`.
- **A draft read of one document on older Payload versions.** On 3.67.0, `findByID` with `draft: true` returns no join lists at all on the SQL adapters, and a draft read with a join into a collection that keeps no versions fails in Payload with a `500`.
- **A computed field on users and a way back to the same user.** Payload alone: with a field such as `virtual: 'card.label'` on the user collection, and a document in the user's relationships or join lists that relates back to that user and is filled in within `auth.depth` (a post of the user with its `author`), refresh-token and reset-password never answer on 3.96.0. The read of the user waits for itself. Setting `maxDepth: 0` on the field that points back, or a smaller `auth.depth`, avoids it.
- **A hook on users that reads a related document with the request.** Payload alone, on 3.67.0 and 3.96.0: a read of the user never answers when three things come together. A field hook on the user collection reads a related document and passes `req` on. That document is filled in with a relationship back to the same user, within the depth of the read. And that document has a field with `virtual: 'org.label'`. Payload fetches related documents of one request in batches, and the hook then waits for the batch it runs inside. Login and every authenticated request hang. Leaving `req` out of the hook's read, `maxDepth: 0` on the relationship that points back, or a smaller `auth.depth` avoids it.
- **Computed values that Payload stores in block rows.** Payload alone, on 3.67.0 with MongoDB: a field with `virtual: 'favorite.secret'` inside a block row has its computed value written into the stored document when the document is saved. A reader who may not read `secret` then gets the stored value, which can come from an earlier `favorite`. Every read of the document returns it, the user's own reading included, so the plugin has nothing better to put in its place. Payload 3.96.0 does not store the value. On the older version, keep such fields out of block rows or put field read access on the computed field itself.
- **Join fields that Payload reads wrongly for everybody.** Two things Payload does without the plugin and for an administrator as well. A join field whose `defaultSort` names a localized field makes every read of the document fail on the SQL adapters. And the GraphQL resolver of a join field does not apply the field's own `where`, `defaultLimit` and `defaultSort`: it lists the joined documents the user can read, by the arguments of the query alone. A `where` on a join field is therefore no access rule. Put it in the read access of the joined collection.
- **What a user may know anyway.** Sorting or filtering by the relationship field itself compares ids, and a reader of a comment sees the id of its post. The time a document was last written is readable with the document, also when the write changed only a field the reader may not see.

### Entry points without a rule or a test

The plugin has no rule of its own for these, and `tests/` does not exercise them. One sentence each on what applies:

- **Globals.** No capabilities are declared for globals and no hook is put on them. `perms.can` with a custom capability works in a global's `access`.
- **Uploads.** An upload collection is a collection, so every row of the table applies to its documents. The file is not looked at, and a bulk upload or a crop is a series of ordinary creates and updates.
- **Jobs.** A task runs the host's code. A job started by `POST /api/payload-jobs/run` carries that request, so a task that creates users with `overrideAccess: true` is judged by the user who called the route, like any create that carries a request. A job run by a schedule or by `payload.jobs.run()` in a script is server code outside a request and is trusted.
- **Scheduled publish.** It is a job that Payload runs later as an update of `_status`. The scope hooks see an update that changes no scope.
- **Live preview.** It reads documents through the same REST or Local API reads as any client, with the user's access.
- **Folders and query presets.** They are collections that Payload adds, with access rules of Payload's own. They get the query hook in `onInit`. A preset stores a `where` and a `sort` that the list view then sends as an ordinary query.
- **Import and export** (`@payloadcms/plugin-import-export`). An import creates documents through the Local API from a job, so the sentence on jobs applies. An export reads with what that plugin passes as access control, which the plugin does not change.
- **The form state of the admin panel.** It computes field permissions with the access functions. It takes the document lock by writing to the database adapter (`payload.db.create`), which runs no hook and asks no access, so the lock rule does not see it. Anybody who can open a document in the admin panel therefore holds its lock while they have it open, and the panel offers the next editor to take over. The action is a route of its own (`form-state`) that takes the collection and the id from its caller, so a logged-in user who calls it by hand gets the lock of a document they cannot open, a role or a post of another team for example, and a change to that document answers `423` until the lock is deleted or runs out. Set `lockDocuments: false` through `roles.overrides` or `grants.overrides` to have no locks on those collections.

## Threat model

### What the plugin defends against

- A user acting without the capability, through REST, GraphQL or the Local API with `overrideAccess: false`.
- A scoped holder reading, updating or deleting outside their scopes, creating a document in a scope they do not hold, or moving a document into one.
- Reading a gated field directly, through GraphQL, or through population of a related document (`depth`).
- A user granting what they do not hold, editing a role they hold to add capabilities, or turning a grant in a scope into something that counts globally.
- A visitor, or a user of another collection, giving themselves roles, capabilities or membership of a group that holds grants at sign-up, with a REST or GraphQL create, through Payload's `first-register` route or a host endpoint that passes the request on.
- A copy that holds more than its maker may create: a duplicate of a document in a scope where they hold nothing, of a role with capabilities they lack, of a grant, or of a user with roles, capabilities or groups.
- A user being put in a group, by themselves or by somebody else, by a writer who could not create the group's grants for them.
- A query that gives away what it does not show: a sort or a filter on a field the user may not read, or through a relationship into a collection they read only in part, in any spelling Payload accepts. "Queries" says what is left open for the versions of globals.
- A user without update rights locking a role, a grant, another user or a document of a declared collection through Payload's locks collection, which would keep an administrator from changing it through the API.
- A `deletedAt` that is not a date and time on a role, a grant, a user or a document of a collection named in the definition, which the databases store in ways that trash, restore or break the document.
- A restore from the trash that gives back what the restorer could not give: a user with grants or memberships, or a `membersField` group with grants.
- A way around the delete rules through the trash, and a refusal that names what a role contains to somebody who may not read it.
- An installation locked out by mistake, by deleting or re-keying a system role or by removing the wildcard from a protected role.
- A capability that outlives its removal. A capability taken from a role stays usable for checks for at most the documented bound, and cannot be turned into stored data in that time. Writes to roles, to a user's roles and capabilities and to grants are decided from the roles as stored, not from an instance's copy.
- A misspelled capability. A capability string that does not exist fails to compile.
- Users reading what others may do. Role capabilities are readable only with `permissions:manage-roles` or with `permissions:manage-grants` in any scope, and another holder's grants only with `permissions:manage-grants` in the grant's scope or globally. Role keys and labels are readable by every logged-in user of a user collection, for the role picker.
- Reading old data through versions. `perms.crud` and `enforce` scope `readVersions` like `read`.
- Writing old data back through a version restore. Payload runs the field hooks and field access of an update on it, so the scope, role and grant rules apply to what the restore would store.

### What the plugin leaves to the host

- Putting `access` on every collection, global and custom endpoint. A collection with no access function is open to any logged-in user, as in any Payload app. The plugin changes access only on the collections named in `enforce`. Scope and group collections are no exception: a `teams` collection without `access` lets any user delete a team, and with it the grants the team holds.
- Code that calls the Local API with `overrideAccess: true`, including other plugins' endpoints that do so.
- `readVersions` on collections whose access is written by hand: use `perms.canReadVersions`. `perms.can` would compare version ids with document ids there.
- Trashed documents. Putting a user, a group or a scope document in Payload's trash runs no delete hook, so their grants stay until the document is deleted for good. A trashed user cannot log in, so their grants give nothing meanwhile. A trashed `membersField` group gives nothing either, because its members are found by a read that leaves the trash out. A trashed group declared with `userField` keeps giving its grants: membership is then a field on the user, and nothing looks at the group document. With `groupsOf` the host's function decides. A trashed scope document still has its documents, and grants in it keep working. Delete a group or a scope for good to end what it gives.
- Old versions of a document that has moved. A version is a copy of the document with the scope it had then, and `readVersions` goes by the copy. Somebody who could read a document while it was in their team can still read the versions from that time after it has moved to another team, and cannot read the later ones. Deleting those versions is the way to take them back.
- Atomic checks. Every guard reads what is stored and then lets Payload write, without a lock. A second request that finishes between the two is not seen: a role can gain a capability between the moment a grant of it was judged and the moment the grant is saved. The window is one request, and a host hook that waits inside a write makes it longer. The same window loses a removal. A scoped holder who sends a document's scope list as they read it, `[A, B]`, while an administrator takes `B` out, is judged against the stored `[A, B]` as adding nothing, and the write that lands last puts `B` back. On MongoDB the later of the two writes can answer `500` with a write conflict instead. Nobody gains a right this way, and the administrator has to repeat the removal. Payload has no way to make a write conditional on the version of the document it read.
- Removing a scope from a document that stays in another. A holder who may update a document may take it out of one of its scopes, also one where they hold nothing. Leaving it in no scope at all needs the capability everywhere, on collections with the plugin's scope check.
- Authentication, sessions, API keys and password policy.
- What `superAdmin` returns. If it trusts a field a user can edit, the user is a super user.
- Host hooks that set or change a `scopedBy` field after validation, in `beforeChange` for instance. The plugin's checks have run by then.
- Sign-up endpoints that call `payload.create` without `req`. That is a Local API call outside a request, which the plugin trusts like a seed script, so request data passed into `roles` or `capabilities` there is stored. [docs/guards.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/guards.md#giving-new-accounts-a-role) shows a hook that replaces both fields.
- Who may put users in groups. The plugin refuses a write that gives a user more than the writer holds, through a `userField` or a `membersField`. It does not decide who may edit membership otherwise: a group that holds no grant yet can be joined by anybody the host's access lets write the field, and a grant made to the group later reaches them.
- Everything a `groupsOf` function or a grant resolver reads. The plugin does not know which fields of the user document such a function goes by. Give each of them field access, and remember that Payload's `first-register` route does not ask field access: a second user collection that is still empty takes those fields from the body of a visitor's request. A `beforeValidate` hook on the collection that clears them for a create without a user closes that.
- A grant resolver or `groupsOf` function that throws. The plugin works out what a user holds when the user is authenticated, so the error ends the authentication: Payload logs it and goes on as for a request without a user. A failing lookup locks users out and does not let them in.
- Locks taken through the admin panel. Anybody who can open a document there holds its lock while they have it open, and its form-state action locks any document it is called with. See "Entry points without a rule or a test".
- Reading and deleting other users' locks. Payload lets every logged-in user read the locks collection and delete a lock, whoever holds it. A lock says who has which document open.
- A user who locks a document they may update. Where the host lets users update their own account, a user can lock it, and an administrator's change to that account answers `423` until the lock is deleted or runs out. An administrator can delete the lock.
- Collections with `scopeWriteChecks: false`: their own access decides who may create and move documents.
- The admin panel: `hidden` and the client hook decide what is shown, never what is allowed.
- Rate limiting, audit storage (the plugin calls `onChange`, and keeping the record is the host's) and database-level security.
- Globals. This version has helpers that work in a global's `access`, but declares no capabilities for globals by itself. Use custom capabilities.

## With `@payloadcms/plugin-multi-tenant`

Read in version 3.96.0 of that package (its `types.d.ts`, `withTenantAccess.js` and `getUserTenantIDs.js`), and run by `tests/multiTenant.spec.ts` on 3.96.0 and 3.67.0:

- It adds a tenant field to each listed collection and wraps the collection's existing access functions. The wrapper calls the original function, and for users who do not have access to all tenants it adds `{ tenant: { in: <the user's tenant ids> } }` with `and`.
- The user's tenants are an array field on the user (`tenants: [{ tenant }]`), and `rowFields` lets the host add fields to each row.
- `userHasAccessToAllTenants(user)` is synchronous and receives only the user.

Multi-tenant decides which tenant's data a user may touch at all, and this plugin decides what they may do there. They combine as follows:

- Multi-tenant is listed first. It adds the `tenant` field, and this plugin checks when the config is built that every `scopedBy` field exists. In the other order the build fails with `"<slug>" has no field "tenant" at its top level`.
- Collection access is `perms.crud(slug)` in the collection's own config. Multi-tenant wraps it, so both constraints apply: a member of tenant One with a grant in tenant Two reads nothing.
- `enforce` does not fit a tenant collection. It replaces the access functions after multi-tenant has wrapped them, and the tenant constraint is gone. Listing this plugin first to avoid that is not possible when `scopedBy` names the tenant field, for the reason in the first bullet.
- For roles per tenant, declare `scopes: { tenant: { collection: 'tenants' } }` and `scopedBy: { tenant: 'tenant' }`, and either store grants in the grants collection or add a `roles` row field to the tenants array and read it in a grant resolver.
- `userHasAccessToAllTenants: (user) => perms.userIsSuperUser(user)` reads the `permissions` field on the user of the request.

When to use which is in [docs/recipes.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/recipes.md#with-payloadcmsplugin-multi-tenant).

## What this version does not do

- No parent relation between scope types and no inheritance between scopes (see "A grant reaches only the documents that carry its scope").
- No global roles for a group. A grant held by a group always has a scope.
- No deny rules. Capabilities only add.
- No conditions on grants other than scope: no expiry and no "own documents only". For the second, write a `Where` and combine it with `anyOf`.
- No capabilities generated for collections or globals the host did not list.
- No migration tooling from other role systems.
- No push invalidation between instances. The bound is the TTL.
- No admin screen beyond Payload's own collection views and the capability picker.
- The client provider reports the capability set. It does not evaluate a document against `scopedBy`.

## Supported Payload versions

The peer range is `^3.67.0`, higher than the `^3.37.0` of the other xtr.dev plugins. A package manager only warns about a peer range, so the plugin reads the version of the running Payload when Payload starts and stops with an error on an older one. It reads the `package.json` of the package that `payload` resolves to from the plugin's own file, not the one under the folder the application was started in, which can be another copy in a monorepo. Where the package cannot be found, in a bundle without `node_modules`, the check is left out. Three things set the range:

- **Queries on versions.** From 3.67.0, a query on the versions of a document (`findVersions`, `countVersions`) runs the `beforeOperation` hooks of its collection. Before that the plugin's check on `sort` and `where` did not see such a query, and a user who may read the versions of a collection could sort and filter them by fields they may not read. See "Queries".
- **Version restore.** From 3.50.0, `restoreVersion` runs the field `beforeValidate` hooks and field access of an update on the version it writes back. Before that it checked update access without data and wrote the old version straight to the database, so none of the plugin's write rules saw it. `tests/restore.spec.ts` covers a scoped holder, a user's roles, a role's capabilities and a grant.
- **Emptying a capability list.** Before 3.41.0, updating a text field with many values to an empty list leaves the stored values in place on SQLite and Postgres, so the last capability could not be taken from a role, a user or a grant.

Three things that the older supported versions do differently from 3.96.0 shaped the hooks. CI runs the tests on 3.67.0 and on 3.96.0:

- A bulk update (`PATCH /api/<collection>?where=…`) does not pass the incoming data to update access on 3.67.0 and 3.78.0, and does on 3.96.0. The move check is therefore also a field hook. Where only the hook sees the move, Payload reports the refusal per document and answers `400`. Where the access function sees it, the answer is `403`.
- On a duplicate, Payload before 3.78.0 puts the copied document's value in place of an empty one after the field hooks have run. The roles, capabilities and groups of a copied user are therefore judged a second time, in a collection hook that sees the data as it will be stored.
- On 3.67.0 and 3.78.0 the `beforeDelete` hooks of a delete by id run before the document is looked up with the constraint that delete access returned, so they also run for a delete that is then refused. The grants of a deleted document are therefore only looked up there, and deleted in `afterDelete`.

The plugin's own collections get a `readVersions` function (`permissions:manage-roles` for roles, `permissions:manage-grants` held everywhere for grants). It matters only when a host turns versions on for them through `roles.overrides` or `grants.overrides`: Payload would otherwise let every logged-in user read every old version.
