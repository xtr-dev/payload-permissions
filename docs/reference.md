# Reference

The API of `@xtr-dev/payload-permissions`. The plugin's options are in the [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#plugin-options), and this page has the rest.

## Contents

- [Entry points](#entry-points)
- [`definePermissions`](#definepermissions)
- [The permissions object](#the-permissions-object)
- [Collections and fields](#collections-and-fields)
- [The snapshot and the endpoint](#the-snapshot-and-the-endpoint)
- [The React provider](#the-react-provider)
- [Errors when the config is built](#errors-when-the-config-is-built)

## Entry points

| Import path | Exports |
|---|---|
| `@xtr-dev/payload-permissions` | `definePermissions`, `permissionsPlugin`, the combinators `anyOf`, `allOf` and `firstOf`, `snapshotHas`, the constants `WILDCARD` (`'*'`), `MANAGE_ROLES` (`'permissions:manage-roles'`) and `MANAGE_GRANTS` (`'permissions:manage-grants'`), and the types |
| `@xtr-dev/payload-permissions/client` | `PermissionsProvider`, `usePermissions`, `snapshotHas`, and the types `PermissionsProviderProps`, `PermissionsContextValue` (what `usePermissions` returns), `PermissionsSnapshot` and `SnapshotCheckOptions`. It imports React and nothing from `payload`, so it can be imported in client components |
| `@xtr-dev/payload-permissions/admin` | `CapabilitiesField`, the picker for a capability list, and `CapabilitiesCell`, which shows such a list in a list view. Payload loads both through the import map. Your code does not import them |

The types exported from the main entry: `Permissions`, `InferCapability`, `PermissionsPluginOptions`, `SystemRole`, `PermissionChangeEvent`, `PermissionMessages`, `CollectionDeclaration`, `ScopeTypeDeclaration`, `GroupDeclaration`, `Grant`, `GrantResolver`, `GroupMembershipArgs`, `CheckContext`, `HasOptions`, `AccessOptions`, `PermissionsSnapshot` and `SnapshotCheckOptions`. `Effective`, `RoleCatalogue` and `PermissionsBinding` are exported because they appear in the signatures of the members that are for the plugin itself (listed at the end of [The permissions object](#the-permissions-object)). Your code has no use for them.

`InferCapability<typeof perms>` is the union of the capability strings of a permissions object, for typing your own functions and the `usePermissions` hook.

## `definePermissions`

`definePermissions(definition)` returns the permissions object. Create it once, in a module that both your collections and your Payload config import, and pass it to one `permissionsPlugin` call.

| Property | Type | Meaning |
|---|---|---|
| `collections` | `Record<slug, string[] \| object>` | The collections that get capabilities. A list of action names, or an object with `actions` and the options in the next table |
| `custom` | `string[]` | Capabilities that belong to no collection, such as `reports:export` |
| `scopes` | `Record<name, { collection }>` | Scope types: a name for each collection whose documents a grant can be limited to |
| `groups` | `Record<name, { collection, userField? \| membersField? \| groupsOf?, membersOf? }>` | Group types: collections whose documents can hold a grant for their members. See [Who is in a group](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#who-is-in-a-group) |

The object form of a collection declaration:

| Property | Type | Default | Meaning |
|---|---|---|---|
| `actions` | `string[]` | required | Action names. Each becomes the capability `<slug>:<action>` |
| `scopedBy` | `{ <scope type>: field \| field[] }` | none | The relationship fields that put a document in a scope |
| `documentGrants` | `boolean` | `false` | Allows grants whose scope is one document of this collection |
| `creatorCapabilities` | `string[]` | `[]` | Capabilities of this collection that the logged-in creator of a document gets on it, as a grant. Needs `documentGrants` |
| `scopeWriteChecks` | `boolean` | `true` | `false` leaves out the plugin's hooks that check, on create and update, which scopes a document is put in. See [Creating and moving documents](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#creating-and-moving-documents) |

`definePermissions` throws an `Error` when the definition contradicts itself. Each message starts with `definePermissions:`.

| Message | Cause |
|---|---|
| `the group type "<name>" needs exactly one of userField, membersField and groupsOf.` | A group type with none, or more than one, of the three |
| `the collection "<slug>" is declared as two group types.` | Two entries under `groups` with the same collection |
| `the collection "<slug>" is declared as two scope types.` | Two entries under `scopes` with the same collection |
| `a scope type cannot be named "<name>".` | A scope type named `collection` or `id`, the two keys of a scope that is one document |
| `a collection named "permissions" cannot be declared.` | The two built-in capabilities use that prefix |
| `"<slug>" is scoped by "<name>", which is not a declared scope type.` | A key of `scopedBy` that is not under `scopes` |
| `creatorCapabilities of "<slug>" lists "<capability>", which is not one of its capabilities.` | A creator capability of another collection, or one whose action is not declared |
| `creatorCapabilities of "<slug>" needs documentGrants.` | `creatorCapabilities` without `documentGrants: true` |
| `these capabilities are declared more than once: <capabilities>.` | The same string under `custom` twice, or under `custom` and as `<slug>:<action>` |
| `"*" is the wildcard and cannot be declared.` | `*` under `custom` |

`perms.crud(slug)` throws `perms.crud: "<slug>" is not declared in definePermissions.` for a collection that is not under `collections`.

## The permissions object

In this table `ctx` is a `PayloadRequest` or `{ payload, user, req? }`. The helpers accept only the capability strings of the definition, so a misspelled capability does not compile.

| Member | Returns | Notes |
|---|---|---|
| `crud(slug)` | `{ create, read, update, delete, readVersions }` | An access function for each of the five operations. A declared action among `create`, `read`, `update` and `delete` checks `<slug>:<action>`, and `readVersions` follows `read`. An operation whose action is not declared returns `false` for everyone except a super user. `admin` and `unlock` are not set. Throws for a collection that is not declared |
| `can(capability, { collection? })` | `Access` | `true` for a user who holds the capability everywhere, a `Where` for one who holds it in some scopes, `false` otherwise. For the declared `<slug>:create` it behaves as `canCreate` |
| `canCreate(capability, { collection? })` | `Access` | Never returns a `Where`. A scoped holder passes when the data names at least one scope and they hold the capability in every scope it names. For the declared `<slug>:create`, data that names no scope passes when they hold the capability in at least one scope, and the plugin's hook on the collection decides on the document as it will be stored. Not for a collection with `scopeWriteChecks: false` |
| `canReadVersions(capability, { collection? })` | `Access` | `can` with its `Where` written for the versions of a collection |
| `canField(capability, { collection? })` | `FieldAccess` | A scoped holder passes when the document at hand is in a scope where they hold the capability: the stored document on read and update, the incoming data on create |
| `adminAccess(capability, { anyScope? })` | `({ req }) => Promise<boolean>` | For `access.admin` on the admin panel's user collection |
| `hidden(capability)` | `({ user }) => boolean` | For `admin.hidden`. Hides from users who hold the capability neither everywhere nor in any scope. Display only |
| `has(ctx, capability, options?)` | `Promise<boolean>` | Options: `scope: { <scope type>: id }`, `doc` (a document: the check looks at its `scopedBy` fields and its own id), `collection` (the collection `doc` is in, when it is not the one in the capability's name) and `anyScope`. A check of `permissions:manage-roles` or `permissions:manage-grants`, here and in `can` and `canField`, reads the roles from the database instead of from the server's copy |
| `isSuperUser(ctx)` | `Promise<boolean>` | `true` for a user who holds `*` everywhere or for whom `superAdmin` returns `true` |
| `snapshot(ctx)` | `Promise<PermissionsSnapshot>` | The user's effective capabilities as plain data: everything the user holds through roles, the `capabilities` field and grants |
| `usersWhere(payload, capability, { scope?, collection? })` | `Promise<Where>` | See [Finding the users who hold a capability](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#finding-the-users-who-hold-a-capability) |
| `userHas(user, capability, options?)` | `boolean` | A synchronous check on a user document, from its `permissions` field. Returns `false` for a user document without the field |
| `userIsSuperUser(user)` | `boolean` | The synchronous form of `isSuperUser` |
| `anyOf`, `allOf`, `firstOf` | `Access` | The [combinators](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#combining-rules) |
| `capabilities` | `string[]` | Every capability except `*`, the two built-in ones first |
| `wildcard` | `'*'` | The capability that stands for all others, the same value as the exported `WILDCARD` |
| `forget(ctx)` | `void` | Drops the capabilities worked out for this request. Call it after your own hook changed what the request's user holds, when the rest of the request should see the change |
| `invalidateRoles(payload)` | `void` | Drops this server's copy of the roles. Needed only after writing roles straight to the database |

What a user holds (their roles, capabilities, group memberships and grants, and the answers of `superAdmin`, `groupsOf` and `grantsFor`) is read once per request, the first time it is needed, and every later check on the same request (or the same `{ payload, user }` object) reuses it. For a request that logs in with a cookie, a token or an API key, the first time is when Payload authenticates the user, because the user's `permissions` field is computed then. The plugin reads it again when the request itself writes a role, a user's roles or a grant.

On Payload before 3.90 there are two reads per request: Payload authenticates the user in a request of its own there, and the first check of the real request reads again. The cost of the read grows with the number of grants the user and their groups hold: it is one query, and every grant in it is looked at.

Every check returns `false` for a user object without an `id`, or from an auth collection that is not in `userCollections`. A user object without a `collection` property is taken to be from the one user collection when there is one. When there are several, every check returns `false` for it.

The other members of the object (`bind`, `effective`, `roles`, `storedRoles`, `createAllowed`, `isKnown`, `collections`, `groups`, `scopeTypes`, `groupCollections`, `scopeCollections`) are for the plugin itself.

## Collections and fields

### The roles collection

Its slug is `roles`, or the `roles.slug` option.

| Field | Type | Notes |
|---|---|---|
| `key` | text, required, unique | The identifier that options and grant resolvers refer to |
| `label` | text, required | The title in the admin panel |
| `description` | textarea | Free text for the admin panel |
| `capabilities` | text, many values | Readable only with `permissions:manage-roles`, or `permissions:manage-grants` in any scope |
| `system` | checkbox | `true` for a role whose key is in `systemRoles`. The plugin sets it on every write, and clients cannot |

### Fields on each user collection

The names are those of the `userFields` option.

| Field | Type | Notes |
|---|---|---|
| `roles` | relationship to `roles`, many | Roles the user holds everywhere |
| `capabilities` | text, many values | Capabilities the user holds everywhere, besides those of the roles |
| `permissions` | JSON, computed, not stored | The user's [snapshot](#the-snapshot-and-the-endpoint). Present when one user document is read (`findByID`, login) and on the user of a request, whatever authenticated it: a cookie, a token, an API key or an auth strategy of your own. The plugin puts it on the request's user after authentication, so it does not depend on how the user was looked up. Never in a list, whatever the query says. Hidden in the admin panel |

All three are readable by the user concerned and by users who hold `permissions:manage-grants` everywhere.

### The grants collection

Its slug is `permission-grants`, or the `grants.slug` option. It is added when the definition has a scope type or a collection with `documentGrants`, unless `grants` is `false`.

| Field | Type | Notes |
|---|---|---|
| `title` | text, hidden and read-only | The title of the holder and the title of the scope, such as `alice@example.com in Team A`. The plugin writes it on every save and ignores a value a client sends. It does not change when the holder or the scope is renamed later; it changes on the next save of the grant |
| `holder` | relationship to the user collections and the group collections, required | A value is `{ relationTo, value }` |
| `scope` | relationship to the scope collections and the collections with `documentGrants`, required | A value is `{ relationTo, value }` |
| `roles` | relationship to `roles`, many | Roles held within the scope |
| `capabilities` | text, many values | Capabilities held within the scope, besides those of the roles |

The collection uses `title` as its title in the admin panel. The title of a holder or scope is the field its collection uses as title. A collection without one gives its id.

Capability lists are text and not a select, so that adding or removing a capability in code is not a schema change on Postgres.

## The snapshot and the endpoint

`perms.snapshot(ctx)`, the `permissions` field on a user and `GET /api/permissions/me` all return this:

```ts
interface PermissionsSnapshot {
  /** Capabilities held everywhere. A super user has `['*']` here. */
  global: string[]
  /** Collection slug of the scope document, then its id, then the capabilities held there. */
  scopes: Record<string, Record<string, string[]>>
  /** Scope type name to collection slug, so that `{ team: id }` can be looked up in `scopes`. */
  scopeTypes: Record<string, string>
  /** True when the user holds the wildcard everywhere or the `superAdmin` option says so. */
  superUser: boolean
  /** The user the snapshot is for, or `null` when no one is logged in. */
  user: { collection: string; id: number | string } | null
}
```

For a user who holds only the Editor role of the README's quick start, the endpoint answers:

```json
{"global":["posts:read","posts:create","posts:update"],"scopes":{},"scopeTypes":{},"superUser":false,"user":{"id":2,"collection":"users"}}
```

Without a login it answers `200` with `{"global":[],"scopes":{},"scopeTypes":{},"superUser":false,"user":null}`: a visitor is not told which scope types exist. Every answer carries `Cache-Control: private, no-store`.

`snapshotHas(snapshot, capability, options?)` checks a snapshot without React. Its options are `scope: { <scope type>: id }`, `document: { collection, id }` and `anyScope`. An id can be a number or a string: `7` and `'7'` name the same document. It returns `false` for anything that is not a snapshot.

## The React provider

| Export | What it is |
|---|---|
| `PermissionsProvider` | Props: `initial` (a snapshot from `perms.snapshot` in a server component) and `endpoint` (default `'/api/permissions/me'`). With `initial` nothing is fetched until `refresh` is called. Without it the provider asks the endpoint once, with the session cookie. A new `initial` from a later server render replaces the snapshot in use. The same object passed again does not |
| `usePermissions<Capability>()` | Returns `{ has, loading, refresh, snapshot }`. Throws `usePermissions needs a PermissionsProvider above it.` outside a provider |

- `has(capability, options?)` takes the options of `snapshotHas`.
- `loading` is `true` until the first answer from the endpoint, when no `initial` was given. Until then `has` returns `false`.
- `refresh()` asks the endpoint again, for instance after login or after a grant changed. After a failed request the snapshot is empty, and `has` returns `false`.
- Set `endpoint` when the Payload API is not at `/api` or the plugin's `endpoint.path` option is set.

## Errors when the config is built

`permissionsPlugin` throws an `Error` for a configuration it cannot check safely. Each message starts with `permissionsPlugin:`.

| Message | Cause |
|---|---|
| `the system role "<key>" lists unknown capabilities: …` | A capability in `systemRoles` that the definition does not have |
| `the protected role "<key>" must list "*".` | `protected: true` on a role without the wildcard |
| `the role "<key>" is named in defaultRole or firstUserRole but is not in systemRoles.` | `defaultRole` or `firstUserRole` names a role that is not declared |
| `"<slug>" has no field "<name>" at its top level (…).` | A `scopedBy` field or a group's `membersField` that the collection does not have |
| `the field "<name>" of "<slug>" (…) must be a relationship to "<collection>" alone.` | A `scopedBy` field, a `userField` or a `membersField` that is not a relationship to exactly one collection |
| `the field "<name>" of "<slug>" (…) cannot be localized.` | A `scopedBy` field, a `userField` or a `membersField` with `localized: true`. With a value per locale, who may read or write a document would depend on the locale of the request |
| `the userField "<path>" of the group "<collection>" must be a field at the top level of the document, not a path into another field.` | A `userField` or `membersField` with a dot in it, such as `profile.teams` |
| `the collection "<slug>" (…) is not in the config. If another plugin adds it, list permissionsPlugin after that plugin.` | A collection that the plugin has to change does not exist when the plugin runs. That is every user collection and every collection in `enforce`. With a grants collection it is also every scope and group collection and every collection with `documentGrants` or `creatorCapabilities`. A collection with `scopedBy` is checked only when it gets the plugin's hook: it declares `create` or `update`, and `scopeWriteChecks` is not `false` |
| `"<slug>" is in enforce but has no actions declared in definePermissions.` | `enforce` names a collection the definition does not list |

A helper called on a permissions object that no `permissionsPlugin` call received throws `payload-permissions: this permissions object is not in use. Add permissionsPlugin(perms) to the plugins of the Payload config.`
