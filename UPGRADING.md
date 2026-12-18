# Upgrading

What a host application has to do when it upgrades the plugin.

## Unreleased

### Grants have a title

The grants collection has a new text field, `title`. The admin panel uses it as the title of a grant, so the edit view, the breadcrumb and relationship pickers show `alice@example.com in Team A` instead of the id.

On Postgres and SQLite this is a schema change. Create and run a migration:

```bash
pnpm payload migrate:create grant_title
pnpm payload migrate
```

With `push` in development, Payload adds the column when it starts. MongoDB needs no schema change.

Grants stored before the upgrade have no title until they are saved again. To give them one now, save each grant once. The plugin writes the title on save. In a migration, for example the one created above, add this to `up` after the generated statements:

```ts
const { docs } = await payload.find({
  collection: 'permission-grants',
  depth: 0,
  pagination: false,
  req,
  trash: true,
  where: { title: { exists: false } },
})
for (const grant of docs) {
  await payload.update({ id: grant.id, collection: 'permission-grants', data: {}, req, trash: true })
}
```

Use your own slug if you set `grants.slug`. On MongoDB, run the same loop once from a script.
