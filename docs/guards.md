# Guards: who may change roles and grants

A permission system is only as good as the rules about who may change it. This page lists the rules `@xtr-dev/payload-permissions` applies to writes of roles, of the `roles` and `capabilities` fields on users, and of grants, and what it leaves to your application. The [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#guards) has the short version.

Two capabilities are built in. `permissions:manage-roles` lets a user create, change and delete roles. `permissions:manage-grants` lets a user give roles and capabilities to users: everywhere when it is held everywhere, and within one scope when it is held in a grant for that scope.

## Contents

- [The rules](#the-rules)
- [Public sign-up](#public-sign-up)
- [A way back in](#a-way-back-in)
- [An audit log](#an-audit-log)
- [Messages](#messages)
- [What is left to your application](#what-is-left-to-your-application)

## The rules

All of them run in hooks or as access functions of the plugin's own collections and fields, so they apply to REST, GraphQL and Local API calls with `overrideAccess: false`. The last column says whether a rule also applies to server code that overrides access, which is the Local API's default.

The rules that depend on what the writer holds, or on what a role contains, read the roles from the database for each request. They do not use the copy of the roles that each server keeps for ordinary checks (see [Caching](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#caching)), so a role edited on another server a moment ago is judged as edited.

A refused write throws Payload's `APIError` with the status and message in the table. REST answers with that status and message, and the admin panel shows the message.

| Rule | Status and message | Server code too |
|---|---|---|
| A system role cannot be deleted | `400` `The role "<key>" is a system role and cannot be deleted.` | Yes |
| The key of a system role cannot change | `400` `The key of the system role "<key>" cannot be changed.` | Yes |
| A role declared `protected` keeps `*` | `400` `The role "<key>" must keep the capability "*".` | Yes |
| The capabilities of a role declared `codeOwned` cannot be changed. They are written from the option on every start | `400` `The capabilities of the role "<key>" are set in code and cannot be changed here.` | Yes |
| A write cannot add a capability the code does not define, to a role, a user or a grant | `400` `Unknown capability: <capabilities>.` | Yes |
| Roles can be created, changed and deleted only with `permissions:manage-roles`, held everywhere | `403`, Payload's own `You are not allowed to perform this action.` | No |
| A user cannot add to a role a capability they do not hold everywhere | `403` `You cannot grant what you do not hold yourself: <capabilities>.` | No |
| A user cannot give another user, or themselves, a role or a capability that contains something they do not hold everywhere | The same `403` | No |
| The `roles` and `capabilities` fields on a user can be written only by users who hold `permissions:manage-grants` everywhere, on create and on update | None. Payload drops a field the user may not write and saves the rest | No |
| A grant can be written only for a scope where the writer holds `permissions:manage-grants`, and may contain only what the writer holds in that scope or everywhere | The same `403` as for roles | No |
| The scope of a grant must be one document of a scope collection | `400` `The scope of a grant must be one document of a collection that grants can be limited to.` | No |
| A role is named by its id exactly as stored | `400` `Not the id of a role: <ids>.` | No |
| A document cannot be created in, or moved into, a scope where the writer lacks the create or update capability of its collection | `403`, Payload's own message or `You do not hold "<capability>" in the scope of this document.` A bulk update (`PATCH` with `where`) on a Payload version that does not pass the data to update access, such as 3.50.0, reports it per document with status `400` and the second message | No |
| A create over REST or GraphQL without a logged-in user cannot carry roles or capabilities, in any user collection but the admin panel's | `403` `Roles and capabilities cannot be set without being logged in.` | Yes, when the call carries such a request. See [Public sign-up](#public-sign-up) |

Notes on these rules:

- **The two rules on a user's `roles` and `capabilities` work together.** The hook that compares what is given with what the writer holds runs first, and field access second. A user without `permissions:manage-grants` who asks for more than they hold gets the `403`. One who asks only for what they already hold gets no error, and the field is dropped.
- **Taking away is mostly free.** A user who may edit a role can remove a capability they do not hold, and the same goes for the roles and capabilities of another user. Two managers can remove each other.
- **A grant is checked as a whole.** The writer must hold everything the grant contains after the write. A team lead cannot edit a grant that holds more than they do, except to take those capabilities out. Deleting a grant needs only `permissions:manage-grants` in its scope.
- **Nothing a scoped holder can write counts everywhere.** Roles and capabilities that count everywhere are fields on the user document, which `permissions:manage-grants` held in a scope does not open.
- **Reading.** Every logged-in user of a user collection can read the keys and labels of roles, because the role picker on a user needs them. What a role allows, its `capabilities` field, is readable only with `permissions:manage-roles`, or with `permissions:manage-grants` in any scope. A user reads their own `roles`, `capabilities` and `permissions` fields and their own grants. Others' are readable only by those who manage them.
- **Restoring a version is a write.** On a collection with versions, a restore is checked as the update it is: the scope rule for documents, and the rules above for a user's `roles` and `capabilities`, for roles and for grants when you turned versions on for those collections. The versions of roles are readable with `permissions:manage-roles`, and those of grants with `permissions:manage-grants` held everywhere.
- **Grants are removed with what they point at.** Deleting a user, a group or a scope document deletes the grants that have it as holder or scope, after the delete has happened. A refused delete leaves them. Moving a document to Payload's trash is not a delete, and leaves them too.

The plugin also refuses a configuration it cannot check safely, with an error when the config is built. [Reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md#errors-when-the-config-is-built) lists those errors.

## Public sign-up

Read this if visitors can create their own account in a user collection, such as `customers`.

### What is refused

The plugin refuses a create when all of these are true:

1. It arrives over REST or GraphQL.
2. Nobody is logged in.
3. Its data has a non-empty `roles` or `capabilities`.
4. The collection is a user collection other than the admin panel's (`admin.user` in the Payload config).

The client gets status `403` with the message `Roles and capabilities cannot be set without being logged in.`

The rule also applies when your own endpoint calls `payload.create({ req, overrideAccess: true })`. Payload has a `first-register` route on every auth collection. While the collection is empty, that route creates the account with access overridden and with the data as the visitor sent it. To the plugin, your endpoint and that route look the same: a request, no user, access overridden. Without the rule, the first visitor of an empty `customers` collection could give themselves `*`.

In the admin panel's own collection the rule does not apply, so that the first administrator can be registered. A later create there without a login goes through the ordinary rules: it needs create access to the collection, and roles in its data are refused because nobody holds them.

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

Never pass data from a request body into `roles` or `capabilities`. The plugin catches it only when the create carries the request. If your endpoint calls `payload.create` without `req`, Payload treats the call as server code outside any request, and the plugin does too: whatever the endpoint puts in `roles` is stored. The `giveCustomerRole` hook still protects such an endpoint, because it replaces both fields.

### What the rule leaves alone

- Local API calls outside a request, such as a seed script or a job, can create accounts with any role.
- A logged-in user who holds `permissions:manage-grants` everywhere can create an account with the roles and capabilities they hold themselves.
- The first user of the admin panel's own collection can be registered with roles and capabilities, and gets `firstUserRole` in addition.
- A create with empty `roles` and `capabilities` passes.

## A way back in

`superAdmin` is a function that does not depend on stored data, for the day the roles are in a state nobody can fix from the admin panel. A user for whom it returns `true` passes every check.

```ts
permissionsPlugin(perms, {
  superAdmin: ({ user }) => user.email === process.env.ROOT_EMAIL,
})
```

It is called once per request and user, with `{ user, payload, req? }`. Judge the `user` it receives and not `req.user`: when the plugin computes the `permissions` field on another user's document, `req` belongs to whoever is reading. If the function trusts a field that users can edit on their own document, any user can make themselves a super admin.

## An audit log

`onChange` is called after a role was created, changed or deleted, after the `roles` or `capabilities` of a user changed, after a user who held any of either was deleted, and after a grant was created, changed or deleted. The plugin stores nothing itself.

Deleting a user also deletes their grants, and each of those is reported as a grant.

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

The event has:

| Property | Value |
|---|---|
| `kind` | `'role'`, `'user'` or `'grant'` |
| `operation` | `'create'`, `'update'` or `'delete'` |
| `collection` | The slug of the collection the document is in |
| `before` | The document before the change, or `null` after a create |
| `after` | The document after the change, or `null` after a delete |
| `req` | The request of the write |

The function runs inside the write, in the collection's `afterChange` or `afterDelete` hook, and is awaited. If it throws, the write fails, and where the database has transactions the change is rolled back. Pass `req` to your own writes, as the example does, so that the record is rolled back together with a change that fails later.

## Messages

The error texts are English. `messages` replaces any of them with a function that receives the request and the values named in the default, which is where a translation goes:

```ts
permissionsPlugin(perms, {
  messages: {
    cannotGrant: ({ capabilities, req }) =>
      req?.i18n.language === 'nl'
        ? `Je kunt niet geven wat je zelf niet hebt: ${capabilities.join(', ')}.`
        : `You cannot grant what you do not hold yourself: ${capabilities.join(', ')}.`,
  },
})
```

| Key | Arguments besides `req` | Default |
|---|---|---|
| `anonymousGrant` | | `Roles and capabilities cannot be set without being logged in.` |
| `cannotGrant` | `capabilities` | `You cannot grant what you do not hold yourself: <capabilities>.` |
| `codeOwnedRole` | `key` | `The capabilities of the role "<key>" are set in code and cannot be changed here.` |
| `invalidScope` | | `The scope of a grant must be one document of a collection that grants can be limited to.` |
| `outsideScope` | `capability` | `You do not hold "<capability>" in the scope of this document.` |
| `protectedRole` | `key` | `The role "<key>" must keep the capability "*".` |
| `systemRoleDelete` | `key` | `The role "<key>" is a system role and cannot be deleted.` |
| `systemRoleKey` | `key` | `The key of the system role "<key>" cannot be changed.` |
| `unknownCapability` | `capabilities` | `Unknown capability: <capabilities>.` |
| `unknownRole` | `ids` | `Not the id of a role: <ids>.` |

Refusals by an access function carry Payload's own text, `You are not allowed to perform this action.`, which Payload translates itself.

## What is left to your application

- Putting `access` on every collection, global and custom endpoint. The plugin changes access only on the collections named in `enforce`. `perms.crud(slug)` closes the operations whose action the collection does not declare, and a collection without any `access` stays open to every logged-in user, scope and group collections included.
- Code that calls the Local API with access overridden, including endpoints of other plugins that do so.
- `readVersions` on collections whose access you write by hand: use `perms.canReadVersions`.
- The field that says who is in a group. See [Who is in a group](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#who-is-in-a-group).
- Hooks of yours that set or change a scope field. The plugin's checks see the data the client sent.
- Sign-up endpoints that call `payload.create` without `req`.
- What `superAdmin` returns.
- Documents in Payload's trash, whose grants stay.
- Storing the audit record, rate limiting, authentication and sessions.

[docs/DESIGN.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md#threat-model) has the full threat model: what the plugin defends against and what it does not.
