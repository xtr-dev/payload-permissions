# Scopes, groups and grants

This page goes deeper into scoped grants than the [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#scoped-grants), which introduces them. A grant gives a holder (a user or a group) roles and capabilities within one scope, and a scope is one document.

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

| Declaration | A grant in scope S covers the document when |
|---|---|
| `scopedBy: { team: 'team' }` | The document's `team` field holds S. A field with many values counts when any value is S |
| `scopedBy: { folder: ['folder', 'ancestors'] }` | Any of the listed fields holds S |
| The collection is itself a scope type, as `teams` is | The document is S. There is nothing to declare |
| `documentGrants: true` | The document is S. This is the grant for one document, such as a shared post |

A `scopedBy` field must be at the top level of the collection (inside a row, a collapsible or an unnamed tab is fine) and must be a relationship to the scope's collection alone. The plugin throws when the config is built if it is not. The checks compare ids, so a field that could also hold a document of another collection would let an id of that collection count.

A capability belongs to the collection in its name: `posts:update` is judged by the `scopedBy` of `posts`. To guard a scoped collection with a custom capability, name the collection: `perms.can('reports:export', { collection: 'posts' })`. Without the option only users who hold a custom capability everywhere pass.

Three names are taken. A scope type cannot be called `collection` or `id`, and a collection called `permissions` cannot be declared, because the two built-in capabilities use that prefix. One collection can be one scope type and one group type, not two of either.

## What a grant reaches

A grant reaches the documents that carry its scope in a `scopedBy` field, and the scope document itself. Nothing is inherited, and there is no parent relation between scope types. A grant in an organisation does not cover the teams of that organisation, or the posts of those teams.

To make an organisation grant cover posts, give posts an `organisation` field, declare `scopedBy: { team: 'team', organisation: 'organisation' }`, and keep the field filled, for instance from the team in a hook. A collection without the field is out of reach of every organisation grant.

`*` in a grant means every capability within that grant's scope and nothing outside it.

A holder who may update a document may also empty its scope field. The document is then in no scope, and only users who hold the capability everywhere reach it.

## Nested folders

Folders inside folders work without a parent relation when each document stores the folders above it. The dev app does this:

1. `documents` has a `folder` relationship and a second relationship with many values, `ancestors`.
2. A field hook fills `ancestors` from the parents of `folder` on every write, and field access stops clients from writing it.
3. The declaration is `scopedBy: { folder: ['folder', 'ancestors'] }`.

A grant on a folder then covers the documents in it and in the folders below it, with one query. The cost is yours: moving a folder means rewriting `ancestors` on the documents below it.

Creating inside a sub-folder needs more. The create check looks at the data the client sent, and the client names only the direct folder, where the user may hold nothing. The dev app sets `scopeWriteChecks: false` on the collection and writes its own create access, which walks up from the named folder and asks `perms.has` for each one. [`dev/fixture.ts`](https://github.com/xtr-dev/payload-permissions/blob/main/dev/fixture.ts) has the collection, the hook and the access function, and `tests/sharing.spec.ts` runs them.

## Creating and moving documents

A user who holds a capability in some scopes gets a query constraint on read, update and delete. Create and the moving of a document need more, because the data decides which scope the document lands in.

- **Create.** A scoped holder may create a document when the data names at least one scope and they hold `<slug>:create` in every scope it names. A post without a `team` is refused, and so is a post with a team where they hold nothing. A scope does not have to come from the request body: the `defaultValue` of a scope field counts, and so does the scope of the document that `POST /api/<slug>/<id>/duplicate` copies.
- **Update.** If the data sets a scope field, every value it adds must be a scope where the user holds `<slug>:update`. A scoped holder cannot move a document into a scope they have no rights in. Repeating a scope the document is already in adds nothing, so saving a post of your team that also has an organisation where you hold nothing works. A bulk update that names such a scope writes the documents that are in it already and leaves the others alone.

`perms.crud` and `perms.can` make these checks in the access function. The plugin also adds a hook to every `scopedBy` field that makes them again, for two reasons. A collection whose access you wrote by hand cannot become a way to put a document in a foreign scope. And Payload does not hand the incoming data to update access on every route: a bulk update on Payload 3.50.0 gets none, and a version restore never does. Restoring a version that would put the document in a scope where the user does not hold `<slug>:update` is refused by the hook. The hook refuses with `403` and `You do not hold "<capability>" in the scope of this document.` On create it is less strict than the access function: one scope where the user holds the capability is enough. It judges the document as it will be stored, with defaults filled in, which is why a create whose data names no scope is left to it.

Both run only for requests under access control. The access function sees the data as the client sent it, without field defaults. The hook sees the defaults too. A hook of yours that sets or changes a scope field later in the operation, in `beforeChange` for instance, has to make its own check with `perms.has`.

`GET /api/access` reports `create` for a user who holds `<slug>:create` in at least one scope, so the admin panel shows them **Create New** and **Duplicate**.

`scopeWriteChecks: false` in a collection's declaration leaves the hook out. Use it only when the collection's own access decides who may write where, as in [Nested folders](#nested-folders).

`creatorCapabilities` gives the logged-in user who creates a document a grant on that document, in the same operation. It needs `documentGrants: true` and lists capabilities of the same collection. A document created by server code without a user gets no such grant.

## Who is in a group

A grant whose holder is a group gives every member of the group its roles and capabilities in the grant's scope. Exactly one of three options on the group declaration says who the members are:

| Option | Membership is | Cost per request that makes a check |
|---|---|---|
| `userField` | A relationship field on the user that lists the user's groups | None. The field is on the user Payload loaded for the request |
| `membersField` | A relationship field on the group that lists its users. It must point at one user collection | One query on the group collection |
| `groupsOf` | Your own function, `({ user, payload, req? }) => ids`, that returns the ids of the user's groups | Whatever the function does. It is called once per request |

Rules that follow from the model:

- Granting to a group needs the same as granting to a user: `permissions:manage-grants` in the grant's scope, and every capability the grant contains.
- A grant held by a group always has a scope. A group cannot hold a role everywhere, because those roles are fields on a user document.
- The plugin does not guard the membership field. Whoever may write it can give a user what the group holds. Put access on it that is as strict as the grants the groups hold, for example `perms.canField('permissions:manage-grants')`.
- Being a member of a group gives no rights over the group. To let somebody manage a team, declare the collection under `scopes` as well and give them a grant in that scope.
- Deleting a group deletes the grants it holds.
- A user can read their own grants. They cannot read the grants their groups hold unless they manage grants in the scope. The capabilities still show in the user's `permissions` field and in `GET /api/permissions/me`.
- `groupsOf` must judge the `user` it receives. When the plugin computes the `permissions` field of another user's document, `req` belongs to whoever is reading.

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

`grantsFor` is called once per request, on the first check, and its result is merged with the stored grants. A grant it returns has:

| Property | Meaning |
|---|---|
| `roles` | Keys of roles. Stored grants hold role ids, a resolver names roles by key |
| `capabilities` | Capabilities given directly |
| `scope` | `{ <scope type>: id }`, or `{ collection, id }` for one document of a collection with `documentGrants`. Left out or `null`, the grant counts everywhere |

A grant whose scope names an unknown scope type, or more than one, is skipped. It never becomes a grant that counts everywhere.

With `grants: false` there is no grants collection, so `creatorCapabilities` does nothing and nobody can write a grant through the API. Leave the option out to use a resolver next to stored grants.

## Finding the users who hold a capability

`perms.usersWhere(payload, capability, options?)` returns a `Where` for a user collection. It matches the users who hold the capability through a role or directly, and with `scope` also those who hold it through a grant in that scope, as a user or as a member of a group.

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
- The result holds ids of the users found through grants, so do not keep it for later. Build it when you need it.
