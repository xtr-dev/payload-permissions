# Scopes, groups and grants

A grant gives a holder (a user or a group) roles and capabilities within one scope, and a scope is one document. The [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#scoped-grants) introduces scoped grants, and this page has the rules in full.

A user who holds a capability only through grants, and so only in some scopes, is called a scoped holder on this page.

The examples use this definition, the same as in the README:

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

## Contents

- [How a document belongs to a scope](#how-a-document-belongs-to-a-scope)
- [What a grant reaches](#what-a-grant-reaches)
- [Nested folders](#nested-folders)
- [Creating and moving documents](#creating-and-moving-documents)
- [Who is in a group](#who-is-in-a-group)
- [Memberships you already store](#memberships-you-already-store)
- [Finding the users who hold a capability](#finding-the-users-who-hold-a-capability)

## How a document belongs to a scope

| Declaration | A grant in scope S reaches the document when |
|---|---|
| `scopedBy: { team: 'team' }` | The document's `team` field contains S. A field with many values counts when any value is S |
| `scopedBy: { folder: ['folder', 'ancestors'] }` | Any of the listed fields contains S |
| The collection is itself a scope type, as `teams` is | The document is S. There is nothing to declare |
| `documentGrants: true` | The document is S. This is the grant for one document, such as a shared post |

A `scopedBy` field must be at the top level of the collection (inside a row, a collapsible or an unnamed tab is fine) and must be a relationship to the scope's collection alone. If it is not, the plugin throws when the config is built. The checks compare ids, so a field that could also hold a document of another collection would let an id of that collection count.

A capability belongs to the collection in its name: for `posts:update`, the `scopedBy` of `posts` decides which scopes a document is in. To guard a scoped collection with a custom capability, name the collection: `perms.can('reports:export', { collection: 'posts' })`. Without the option only users who hold the custom capability everywhere pass.

Three names are reserved. A scope type cannot be called `collection` or `id`, and a collection called `permissions` cannot be declared, because the two built-in capabilities use that prefix. One collection can be one scope type and one group type, not two of either.

## What a grant reaches

A grant reaches the documents that carry its scope in a `scopedBy` field, and the scope document itself. Nothing is inherited, and there is no parent relation between scope types. A grant in an organisation does not reach the teams of that organisation, or the posts of those teams.

To make a grant in an organisation reach posts, give posts an `organisation` field and declare `scopedBy: { team: 'team', organisation: 'organisation' }`. The field has to be filled on every post: the plugin does not fill it. A hook of yours can, for instance one that copies the organisation from the post's team. No grant in an organisation reaches a collection without the field.

`*` in a grant means every capability within that grant's scope and nothing outside it.

A grant does not reach the documents that a document in its scope relates to. A booking in the scope of a workshop has a `member` field that points at a user. An instructor who reads the bookings of their workshop reads the booking, and reads the member only if the access of the users collection lets them.

Where it does not, the API returns the id and the admin panel shows `Untitled - ID: 3` in place of the name. If holders should read those related documents, say so in the read access of the related collection. One way is to derive it from the scoped collection: read the bookings with the access of the user, and allow the users that those bookings name.

```ts
// src/collections/Users.ts
import type { Access } from 'payload'

const membersOfOwnBookings: Access = async ({ req }) => {
  if (!req.user) {
    return false
  }
  const { docs } = await req.payload.find({
    collection: 'bookings',
    depth: 0,
    overrideAccess: false,
    pagination: false,
    select: { member: true },
    user: req.user,
  })
  const members = docs.flatMap((booking) => (booking.member ? [booking.member as number | string] : []))
  return members.length > 0 ? { id: { in: members } } : false
}
```

The query runs on every read of a user by somebody who is not let in by another rule, so put the cheap rules first in `perms.anyOf`. It is limited to what the user reads of `bookings`, and gives nothing to a user who reads no booking.

A holder who may update a document may take it out of a scope, also out of one where they hold nothing, as long as it stays in another. An update that leaves the document in no scope at all is refused unless the user holds `<slug>:update` everywhere: only such users reach a document without a scope. The message is `Taking this document out of every scope needs this capability everywhere: "<capability>".`

A `scopedBy` field cannot be localized, and neither can the `userField` or `membersField` of a group. The plugin refuses such a config when it is built. With a value per locale, a document would be in one scope in English and in another in Dutch, and who may read or write it would depend on the locale of the request.

A `userField` or `membersField` must also be a field at the top level of its document. A path into a group field, such as `profile.teams`, is refused.

## Nested folders

Folders inside folders work without a parent relation when each document stores the folders above it. The dev app in this repository (`dev/`) does this:

1. `documents` has a `folder` relationship and a second relationship with many values, `ancestors`.
2. A field hook fills `ancestors` from the parents of `folder` on every write, and field access stops clients from writing it.
3. The declaration is `scopedBy: { folder: ['folder', 'ancestors'] }`.

A grant on a folder then reaches the documents in it and in the folders below it, with one query. Moving a folder means rewriting `ancestors` on the documents below it, and your code has to do that.

The create check refuses a create inside a sub-folder when the user's grant is on a folder higher up. It looks at the data the client sent, and the client names only the direct folder, where the user holds nothing. The dev app sets `scopeWriteChecks: false` on the collection and writes its own create access, which walks up from the named folder and asks `perms.has` for each one. [`dev/fixture.ts`](https://github.com/xtr-dev/payload-permissions/blob/main/dev/fixture.ts) has the collection, the hook and the access function, and `tests/sharing.spec.ts` runs them.

## Creating and moving documents

A scoped holder gets a `Where` on read, update and delete. Creating a document and moving one to another scope need a second check, because the data decides which scope the document lands in.

- **Create.** A scoped holder may create a document when the data names at least one scope and they hold `<slug>:create` in every scope it names. A post without a `team` is refused, and so is a post with a team where they hold nothing. A scope does not have to come from the request body: the `defaultValue` of a `scopedBy` field counts, and so does every scope of the document that a duplicate copies.
- **Duplicate.** A duplicate is a create. The copy starts with the scopes of the copied document, and the data sent with the duplicate replaces the fields it names. The user must hold `<slug>:create` in every scope the copy ends up in. A user who can read a post of another team, through an organisation for instance, cannot copy it unless they also hold `posts:create` in that team, or send a `team` of their own with the duplicate.
- **Update.** If the data sets a `scopedBy` field, every value it adds must be a scope where the user holds `<slug>:update`. A scoped holder cannot move a document into a scope where they do not hold the capability. Repeating a scope the document is already in adds nothing, so saving a post of your team that also has an organisation where you hold nothing works, and so does saving a document whose `scopedBy` field lists several teams of which you hold one, in any order.

  A bulk update that names such a scope writes the documents that are in it already and leaves the others alone. An update that names more than 20 scopes where the user holds nothing is refused whatever the document is in. The plugin stores the list as it was sent: a scope named twice is stored twice, and which forms of an id are accepted is the database adapter's validation.

`perms.crud` and `perms.can` make these checks in the access function. The plugin also adds hooks to every collection with a `scopedBy` field, which make the checks again on the document itself, for two reasons. First, a collection whose access you wrote by hand cannot become a way to put a document in a scope where the user holds nothing.

Second, Payload does not hand the incoming data to update access on every route: a bulk update on Payload 3.67.0 gets none, and a version restore never does. Restoring a version that would put the document in a scope where the user does not hold `<slug>:update` is refused by these hooks.

The two refuse with different messages. With `perms.crud` or `perms.can` the access function comes first, and the client gets `403` with Payload's own `You are not allowed to perform this action.` for a create or a move the request's data names. The hooks refuse with `403` and `You can only put this document in a scope where you hold this capability: "<capability>".` That is the message for what only they can see: a scope that comes from a field default or from a copied document, a restored version, and every refusal on a collection whose access you wrote yourself.

The hooks apply the same rule as the access function: the capability in every scope. They look at the document as it will be stored, with defaults filled in and with the fields of a copied document, which is why the access function leaves a create whose data names no scope to them. A field default that adds a scope therefore counts: if every post gets a default organisation, a user needs `posts:create` in that organisation to create one.

The access function and the hooks run only when access is not overridden. The access function sees the data as the client sent it, without field defaults. The hooks see the defaults too. A hook of yours that sets or changes a `scopedBy` field later in the operation, in `beforeChange` for instance, has to make its own check with `perms.has`.

`GET /api/access` reports `create` for a user who holds `<slug>:create` in at least one scope, so the admin panel shows them **Create New** and **Duplicate**.

`scopeWriteChecks: false` in a collection's declaration leaves the hooks out. Use it only when the collection's own access decides who may write where, as in [Nested folders](#nested-folders).

`creatorCapabilities` gives the logged-in user who creates a document a grant on that document, in the same operation. It needs `documentGrants: true` and lists capabilities of the same collection. A document created by server code without a user gets no such grant.

## Who is in a group

A grant whose holder is a group gives every member of the group its roles and capabilities in the grant's scope. Exactly one of three options on the group declaration says who the members are:

| Option | Membership is | Cost per request that makes a check |
|---|---|---|
| `userField` | A relationship field on the user that lists the user's groups | None. The field is on the user Payload loaded for the request |
| `membersField` | A relationship field on the group that lists its users. It must point at one user collection | One query on the group collection |
| `groupsOf` | Your own function, `({ user, payload, req? }) => ids`, that returns the ids of the user's groups | Whatever the function does. It is called once per request and user |

Rules for groups:

- Granting to a group needs the same as granting to a user: `permissions:manage-grants` in the grant's scope, and every capability the grant contains.
- A grant held by a group always has a scope. A group cannot hold a role everywhere, because those roles are fields on a user document.
- Putting a user in a group gives them what the group holds, so the plugin judges it like writing the group's grants for that user. A write that adds a group to a user's `userField`, or a user to a group's `membersField`, needs `permissions:manage-grants` in the scope of every grant the group holds, and every capability those grants contain there. This holds on every route, also where Payload does not ask your field access: `first-register` creates the first account of a user collection from the body of a visitor's request.
- A group that holds no grant can be joined by anybody your access rules let write the field, and a grant made to the group later reaches them. So the membership field still needs access of your own that says who may edit membership at all, for example `perms.canField('permissions:manage-grants')`.
- With `groupsOf` the plugin does not know what your function reads. Guard those fields yourself, also against `first-register` on a second user collection: a `beforeValidate` hook that clears them when the request has no user does that.
- Being a member of a group gives no rights over the group, not even reading its document. To let the members of a team read it, declare the collection under `scopes` as well and give the team a grant on itself, with `teams:read`. To let someone change the team or write grants for it, give them a grant in that scope.
- A collection under `groups` gets capabilities only when it is also listed under `collections`.
- Deleting a group deletes the grants it holds. Moving a group to Payload's trash does not. A group with a `membersField` gives its members nothing while it is there, and taking it out is judged as putting every member in it. A group with a `userField` keeps giving its grants in the trash, because nothing reads the group document to find its members.
- A user can read their own grants. They cannot read the grants their groups hold unless they manage grants in the scope. The capabilities still show in the user's `permissions` field and in `GET /api/permissions/me`.
- `groupsOf` must answer for the `user` it receives, and not for `req.user`. When the plugin computes the `permissions` field of another user's document, `req` belongs to whoever is reading.

## Memberships you already store

If your application already has a collection that says which user has which role in which team, a grant resolver reads it and nothing has to be copied into grants:

```ts
permissionsPlugin(scoped, {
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
        // `role` holds the key of a role, and `team` the id of a team.
        return docs.map((membership) => ({ roles: [membership.role], scope: { team: membership.team } }))
      },
    },
  ],
  grants: false, // no grants collection: everything comes from the resolver
})
```

`grantsFor` is called once per request and user, when what the user holds is read, and its result is merged with the stored grants. Unlike a stored grant, a grant from a resolver can also count everywhere. A grant it returns has:

| Property | Meaning |
|---|---|
| `roles` | Keys of roles. Stored grants contain role ids, and a resolver names roles by key |
| `capabilities` | Capabilities given outside any role |
| `scope` | `{ <scope type>: id }`, or `{ collection, id }` for one document of a collection with `documentGrants`. Left out or `null`, the grant counts everywhere |

A grant whose scope names an unknown scope type, or more than one, is skipped. It never becomes a grant that counts everywhere. A capability the code does not define is left out of the grant and reported through `onUnknownCapability`.

With `grants: false` there is no grants collection, so `creatorCapabilities` does nothing and no one can write a grant through the API. Group declarations do nothing either: only a stored grant can have a group as its holder, so `groupsOf` is never called. Leave the option out to use a resolver next to stored grants.

## Finding the users who hold a capability

`perms.usersWhere(payload, capability, options?)` returns a `Where` for a user collection. It matches the users who hold the capability everywhere, through a role or as a direct capability, and with `scope` also those who hold it through a grant in that scope, as a user or as a member of a group.

```ts
const editors = await payload.find({
  collection: 'users',
  where: await scoped.usersWhere(payload, 'posts:update', { scope: { team: teamID } }),
})
```

- `options.collection` names the user collection. The default is the first of `userCollections`.
- Users who pass only because of the `superAdmin` option are not in the result.
- Members of a group declared with `groupsOf` are in the result only when the group also declares the inverse function, `membersOf({ groupIDs, payload, userCollection })`, which returns user ids.
- Holders that come from a grant resolver are in the result only when the resolver implements `holders({ capabilities, roleKeys, scope, userCollection, payload })`, which returns user ids.
- The result contains the ids of the users found through grants, so do not keep it for later. Build it when you need it.
