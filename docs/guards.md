# Guards: who may change roles and grants

This page lists the rules `@xtr-dev/payload-permissions` applies to writes of roles, of the `roles` and `capabilities` fields on users, and of grants, and what it leaves to your application. The [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#guards) has the short version.

Two capabilities are built in. `permissions:manage-roles` lets a user create, change and delete roles. `permissions:manage-grants` lets a user give roles and capabilities to users: everywhere when it is held everywhere, and within one scope when it is held through a grant for that scope.

A user who holds a capability only through grants is called a scoped holder on this page. A super user is a user who passes every check: one who holds `*` everywhere, or one for whom the `superAdmin` option returns `true`.

## Contents

- [The rules](#the-rules)
- [Public sign-up](#public-sign-up)
- [`superAdmin`: a way back in](#superadmin-a-way-back-in)
- [An audit log](#an-audit-log)
- [Messages](#messages)
- [What is left to your application](#what-is-left-to-your-application)

## The rules

The rules run in hooks or as access functions of the plugin's own collections and fields, so they apply to REST, GraphQL and Local API calls with `overrideAccess: false`. The last column says whether a rule also applies to server code that overrides access, which is the Local API's default.

The rules that depend on what the writer holds, or on what a role contains, read the roles from the database for each request. They do not use the copy of the roles that each server keeps for ordinary checks (see [Caching](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#caching)), so a role edited on another server a moment ago counts as edited.

A refused write throws Payload's `APIError` with the status and message in the table. REST answers with that status and message, and the admin panel shows the message.

| Rule | Status and message | Server code too |
|---|---|---|
| A system role cannot be deleted, and cannot be moved to the trash where the roles collection has `trash: true` | `400` `The role "<key>" is a system role and cannot be deleted.` | Yes |
| The key of a system role cannot change | `400` `The key of the system role "<key>" cannot be changed.` | Yes |
| A role declared `protected` keeps `*` | `400` `The role "<key>" must keep the capability "*".` | Yes |
| The capabilities of a role declared `codeOwned` cannot be changed. They are written from the option every time Payload starts | `400` `The capabilities of the role "<key>" are set in code and cannot be changed.` | Yes |
| A write cannot add a capability the code does not define, to a role, a user or a grant | `400` `The code does not define these capabilities: <capabilities>.` | Yes |
| Roles can be created, changed and deleted only with `permissions:manage-roles`, held everywhere | `403`, Payload's own `You are not allowed to perform this action.` | No |
| A user cannot add to a role a capability they do not hold everywhere | `403` `You cannot grant what you do not hold yourself: <capabilities>.` | No |
| A role or a capability can be added to a user only by a writer who holds `permissions:manage-grants` everywhere, on create and on update | `403` `You cannot grant what you do not hold yourself: "permissions:manage-grants".` The message names nothing else, so it does not tell the writer what a role contains | No |
| Such a writer cannot give another user, or themselves, a capability they do not hold everywhere, or a role that contains one | `403` `You cannot grant what you do not hold yourself: <capabilities>.` | No |
| A write to a user's `roles` or `capabilities` that adds nothing, by a writer without `permissions:manage-grants` everywhere | None. Payload drops a field the user may not write and saves the rest | No |
| A grant can be written only for a scope where the writer holds `permissions:manage-grants`, and may contain only what the writer holds in that scope or everywhere | `403`. A writer who holds `permissions:manage-grants` nowhere gets Payload's own `You are not allowed to perform this action.` So does a writer who updates or deletes a grant of a scope where they do not hold it. A writer who holds it in some scope and writes a grant for another scope gets `You cannot grant what you do not hold yourself: "permissions:manage-grants".` A writer who manages grants in the grant's scope gets the same message with the list of what they lack there | No |
| The scope of a grant must be one document of a scope collection | `400` `The scope of a grant must be one document of a collection that grants can be limited to.` | No |
| A role is named by its id exactly as stored. An id in another spelling that the database would still resolve, such as `"01"` for the role `1`, is refused | `400` `These are not ids of roles: <ids>.` | No |
| A document cannot be created in, or moved into, a scope where the writer lacks the create or update capability of its collection | `403`. Payload's own `You are not allowed to perform this action.` when the collection's access function refuses, which is the usual case with `perms.crud`. `You can only put this document in a scope where you hold this capability: "<capability>".` when the plugin's hook on the collection refuses: a create whose data names no scope, a restored version, or a collection whose access you wrote yourself. A bulk update (`PATCH` with `where`) on a Payload version that does not pass the data to update access, such as 3.67.0, reports the refusal per document, with status `400` and the hook's message | No |
| An update cannot name more than 20 scopes where the writer lacks the update capability, even when the document is in all of them already | `403`, Payload's own `You are not allowed to perform this action.` | No |
| An update cannot leave a document in no scope unless the writer holds the update capability everywhere | `403` `Taking this document out of every scope needs this capability everywhere: "<capability>".` | No |
| A group can be added to a user, or a user to a group, only by a writer who holds `permissions:manage-grants` in the scope of every grant the group holds, and what those grants contain there | `403` with the two messages for a grant above | No. A create of a user that arrives with a request is judged also when your code overrides access, as for `roles` |
| `deletedAt` is a date and time in ISO 8601 form, such as `2026-12-14T09:30:00.000Z`, or `null`. The date must exist: 30 February, hour 24, the year 0000 and an offset beyond 14 hours are refused. This holds on roles, grants, users and every collection named in the definition | `400` `deletedAt must be a date and time in ISO 8601 form, or null to take the document out of the trash.` | Yes |
| A document of a guarded collection can be locked through `payload-locked-documents` only by a user who may update it. The `document` of the lock must be one `{ relationTo, value }` object: a list, or any other shape, is refused. The admin panel writes its locks to the database without this check | `403` `You can only lock a document that you are allowed to update.` | No |
| A query cannot sort or filter by a field the user may not read, or through a relationship or a join into a collection they do not read all of. A query in a form the plugin has no rule for is refused as well. [docs/DESIGN.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md#queries) lists the forms | `400`, Payload's own `The following path cannot be queried: <path>` | No |
| A create of a user that arrives with a request over REST or GraphQL can carry roles or capabilities only when the user of that request may give them. Without a logged-in user it cannot carry any. The first user of the admin panel's collection is the one exception | `403` `Roles and capabilities cannot be set without being logged in.` without a user. The two messages for a user's `roles` above for a logged-in user | Yes, when the call carries such a request. See [Public sign-up](#public-sign-up) |
| A capability list is a list of text. A single text is stored as a list of one | `400` `The code does not define these capabilities: <capabilities>.` for an entry that is not text, with the entry as JSON | Yes |

In the messages, `<capabilities>` and `<ids>` stand for a list in which each value is in double quotes, such as `"posts:delete", "*"`.

Notes on these rules:

- **The rules on a user's `roles` and `capabilities` work together.** The hook that judges what is added runs first, and field access second. A user without `permissions:manage-grants` who adds a role or a capability gets the `403`, whatever the role contains. One who sends the fields without adding anything, to remove a role for instance, gets no error, and the field is dropped.
- **Removing is not limited to what the remover holds.** A user who may edit a role can remove a capability they do not hold, and the same goes for the roles and capabilities of another user. Two users who both hold `permissions:manage-grants` can therefore take it away from each other: everywhere by editing each other's `roles`, and within a scope by deleting each other's grants.
- **A grant is checked as a whole.** The writer must hold everything the grant contains after the write. A scoped holder cannot edit a grant that contains more than they hold, except to take those capabilities out. Deleting a grant needs only `permissions:manage-grants` in its scope.
- **Nothing a scoped holder can write counts everywhere.** Roles and capabilities that count everywhere are fields on the user document, which a user who holds `permissions:manage-grants` only in a scope cannot write.
- **Who can read roles and grants.** Every logged-in user of a user collection can read the keys and labels of roles, because the role picker on a user needs them. What a role allows, its `capabilities` field, is readable only with `permissions:manage-roles`, or with `permissions:manage-grants` in any scope. A user reads their own `roles`, `capabilities` and `permissions` fields and the grants they hold as a user. Another user's three fields are readable only with `permissions:manage-grants` held everywhere, and another holder's grants only with `permissions:manage-grants` in the grant's scope or everywhere.
- **A duplicate is a create.** Payload's duplicate, in the admin panel, over REST (`POST /api/<slug>/<id>/duplicate`) and over GraphQL, creates a document from the copied one and the data sent with it. The copy is checked as a create of everything it will contain: every scope it will be in, every capability of a copied role, the whole of a copied grant, and the roles and capabilities of a copied user where a user collection allows duplicates.
- **The trash.** On a collection with `trash: true`, Payload moves a document to the trash with an update and no delete hook runs. A role or a grant in the trash gives nothing. Moving one there is judged as a delete, and taking one out as a create: the restorer must hold everything it contains. A system role cannot be moved to the trash by anyone. If one is in the trash when Payload starts, because it was put there in the database, the plugin takes it out again. A user in the trash cannot log in, and their token stops working. A scope document in the trash keeps its grants, because the documents in that scope are still there. A user in the trash holds nothing either, so taking a user out is judged as giving them the roles, capabilities and groups on their document, the grants made to them, and what the groups hold that list them in a `membersField`. Such a group gives its members nothing while it is in the trash, and taking it out is judged as putting every member in it. A group whose members are listed on the user (`userField`) keeps giving its grants in the trash. A write that changes what a grant in the trash contains is judged like the same write outside it. `deletedAt` must be a full date and time or `null`, on roles, grants, users and every collection named in the definition.
- **Restoring a version is a write.** On a collection with versions, a restore is checked as the update it is: the scope rule for documents, and the rules above for a user's `roles` and `capabilities`, for roles and for grants when you turned versions on for those collections. The versions of roles are readable with `permissions:manage-roles`, and those of grants with `permissions:manage-grants` held everywhere.
- **Grants are deleted with their holder and with their scope document.** Deleting a user, a group or a scope document deletes the grants that have it as holder or scope, after the delete has happened. A refused delete leaves them. Moving a document to Payload's trash is not a delete, and leaves them too.
- **The plugin's own writes at start.** When Payload starts, the plugin creates missing system roles and writes the capabilities of `codeOwned` roles. Those two writes skip the `protected` and `codeOwned` rules, which they exist to carry out. They are marked on Payload's request context, which is created on the server for each request: nothing in a request's body, query or headers can set it. Server code that passes the same mark in the `context` of a Local API call skips the two rules as well, like any other code that runs on your server.

The plugin also refuses a configuration it cannot check safely, with an error when the config is built. [Reference](https://github.com/xtr-dev/payload-permissions/blob/main/docs/reference.md#errors-when-the-config-is-built) lists those errors.

## Public sign-up

Read this if visitors can create their own account in a user collection, such as `customers`.

> [!WARNING]
> Never pass data from a request body into `roles` or `capabilities` of a user. Pick the fields a visitor may set (`email`, `password`) and pass only those to `payload.create`.

### What is refused

A create of a user that arrives with a request, over REST or GraphQL, and has a non-empty `roles` or `capabilities` is judged by who sent the request:

| Sender | Result |
|---|---|
| No one is logged in | `403` `Roles and capabilities cannot be set without being logged in.` |
| A logged-in user of any user collection, without `permissions:manage-grants` everywhere | `403` `You cannot grant what you do not hold yourself: "permissions:manage-grants".` |
| A logged-in user who holds `permissions:manage-grants` everywhere | Allowed for what they hold themselves. `403` with the list of what they lack otherwise |

It makes no difference whether the create ran with access overridden. Payload has a `first-register` route on every auth collection. While the collection has no users, that route creates the account with access overridden and with the data as the client sent it, and anyone can call it: a visitor, or a user who is logged in to another collection. An endpoint of yours that calls `payload.create({ req, overrideAccess: true })` looks the same to the plugin. Both are a create that carries a request, and what the request's body put in `roles` cannot be told from what your code put there. Without the rule, the first caller of `first-register` on an empty `customers` collection could give themselves `*`.

This check is a field hook, and Payload asks the collection's create access first. A plain `POST /api/customers` without a login therefore gets Payload's own `403`, `You are not allowed to perform this action.`, on any collection whose create access refuses visitors, which is Payload's default. The plugin's messages appear where access is overridden or open: on `first-register`, in your own endpoint, and on a collection with `create: () => true`.

There is one exception. In the admin panel's own collection (`admin.user` in the Payload config), a create with access overridden may carry roles and capabilities while that collection has no users at all, so that the first administrator can be registered. Users in the trash count as users here. Payload's own `first-register` does not count them: it opens again when every user of a collection with `trash: true` is in the trash. An account registered then gets `defaultRole` and nothing it asks for.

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

A form that creates accounts should leave `roles` out and let `defaultRole` fill it. A request that names a role is a request to give that role, also when it is the default role and the role has no capabilities, and it answers `403` for a writer who manages grants only in a scope.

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
    const body = (await req.json?.()) as { email?: unknown; password?: unknown }
    if (typeof body.email !== 'string' || typeof body.password !== 'string') {
      return Response.json({ message: 'Send an email and a password.' }, { status: 400 })
    }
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

export const Customers: CollectionConfig = {
  slug: 'customers',
  auth: true,
  endpoints: [signUp],
  fields: [],
  hooks: { beforeChange: [giveCustomerRole] },
}
```

A customer who signs up this way is a logged-in user. Every collection without `access` is open to them, and by Payload's default that includes reading the `users` collection: put `access` on your other collections before you open sign-up.

The hook works because the plugin looks at `roles` and `capabilities` when Payload validates the fields, which is before the collection's hooks run. A collection `beforeValidate` hook works the same way. Do not set the role in a `beforeValidate` hook of another field: Payload runs the field hooks of a document side by side, so the plugin's check may or may not see the value.

### Request data and `roles`

The plugin catches request data in `roles` or `capabilities` only when the create carries the request. If your endpoint calls `payload.create` without `req`, Payload treats the call as server code outside any request, and the plugin does too: whatever the endpoint puts in `roles` is stored. The `giveCustomerRole` hook still protects such an endpoint, because it replaces both fields.

### What the rule leaves alone

- Local API calls outside a request, such as a seed script or a job that a schedule runs, can create accounts with any role. A job started through `POST /api/payload-jobs/run` carries that request, so a task that creates accounts is judged by the user who called the route.
- A logged-in user who holds `permissions:manage-grants` everywhere can create an account with the roles and capabilities they hold themselves.
- The first user of the admin panel's own collection can be registered with roles and capabilities, and gets `firstUserRole` in addition.
- A create with empty `roles` and `capabilities` passes.
- A role that a hook of yours sets in `beforeChange`, as `giveCustomerRole` does, is stored: the check has run by then, on the data as the request sent it.

## `superAdmin`: a way back in

`superAdmin` is an option for when the stored roles lock every user out. It is a function that does not depend on stored data, and a user for whom it returns `true` passes every check.

```ts
permissionsPlugin(perms, {
  superAdmin: ({ user }) => user.email === process.env.ROOT_EMAIL,
})
```

It is called once per request and user, with `{ user, payload, req? }`. It must answer for the `user` it receives, and not for `req.user`: when the plugin computes the `permissions` field on another user's document, `req` belongs to whoever is reading. If the function trusts a field that users can edit on their own document, any user can make themselves a super user.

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

The error texts are in English. To translate or replace one, set its key in `messages` to a function. The function receives the request and the values named in the default text:

```ts
permissionsPlugin(perms, {
  messages: {
    cannotGrant: ({ capabilities, req }) =>
      req?.i18n.language === 'nl'
        ? `Je kunt niet geven wat je zelf niet hebt: ${capabilities.join(', ')}.`
        : `You cannot give what you do not hold: ${capabilities.join(', ')}.`,
  },
})
```

| Key | Arguments besides `req` | Default |
|---|---|---|
| `anonymousGrant` | None | `Roles and capabilities cannot be set without being logged in.` |
| `cannotGrant` | `capabilities` | `You cannot grant what you do not hold yourself: <capabilities>.` |
| `codeOwnedRole` | `key` | `The capabilities of the role "<key>" are set in code and cannot be changed.` |
| `emptiedScope` | `capability` | `Taking this document out of every scope needs this capability everywhere: "<capability>".` |
| `invalidDeletedAt` | None | `deletedAt must be a date and time in ISO 8601 form, or null to take the document out of the trash.` |
| `invalidScope` | None | `The scope of a grant must be one document of a collection that grants can be limited to.` |
| `lockWithoutUpdate` | None | `You can only lock a document that you are allowed to update.` |
| `outsideScope` | `capability` | `You can only put this document in a scope where you hold this capability: "<capability>".` |
| `protectedRole` | `key` | `The role "<key>" must keep the capability "*".` |
| `systemRoleDelete` | `key` | `The role "<key>" is a system role and cannot be deleted.` |
| `systemRoleKey` | `key` | `The key of the system role "<key>" cannot be changed.` |
| `unknownCapability` | `capabilities` | `The code does not define these capabilities: <capabilities>.` |
| `unknownRole` | `ids` | `These are not ids of roles: <ids>.` |

The defaults write a list of capabilities or ids with each value in double quotes. Your function receives the plain strings.

The admin panel shows a refusal in two parts: the text before the first colon, and the text after it as a list split at the commas. A capability has a colon of its own, so `…where you hold "posts:create".` would be shown as `…where you hold "posts: create".` The defaults therefore put a colon before the first value. Do the same in a message of your own that names a capability.

Refusals by an access function carry Payload's own text, `You are not allowed to perform this action.`, which Payload translates itself.

## What is left to your application

- Putting `access` on every collection, global and custom endpoint. The plugin changes access only on the collections named in `enforce`. `perms.crud(slug)` closes the operations whose action the collection does not declare, and a collection without any `access` stays open to every logged-in user, scope and group collections included.
- Code that calls the Local API with access overridden, including endpoints of other plugins that do so.
- `readVersions` on collections whose access you write by hand: use `perms.canReadVersions`.
- The field that says who is in a group. See [Who is in a group](https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md#who-is-in-a-group).
- Hooks of yours that set or change a `scopedBy` field after validation, in `beforeChange` for instance. The plugin's checks have run by then.
- Sign-up endpoints that call `payload.create` without `req`.
- What `superAdmin` returns.
- Users, groups and scope documents in Payload's trash, whose grants stay until the document is deleted for good. A `userField` group in the trash still gives its members what it holds.
- Locks taken in the admin panel, and who may read or delete a lock. Payload lets every logged-in user do both.
- Closing Payload's `first-register` route on a user collection with `trash: true` once every user is in the trash. The plugin limits what such an account holds, and Payload decides whether it can be made.
- Two requests at the same moment. Each write is checked against what is stored when the check runs. A write that another request finishes between the check and the save is not seen. A user who saves a document's scope list as they read it, while an administrator takes a scope out of it, puts that scope back, and Payload's `first-register` itself lets several requests through when they arrive together on an empty collection.
- Storing the audit record, rate limiting, authentication and sessions.

[docs/DESIGN.md](https://github.com/xtr-dev/payload-permissions/blob/main/docs/DESIGN.md#threat-model) has the full threat model: what the plugin defends against and what it does not.
