# Contributing

## Set-up

```sh
pnpm install
pnpm dev   # the dev app on http://localhost:3000, with a SQLite file in dev/
```

The dev app seeds itself on first start. `dev/seed.ts` lists the accounts, and all have the password `test`. After changing a custom admin component, run `pnpm dev:generate-importmap`.

## Checks

```sh
pnpm typecheck
pnpm lint
pnpm knip
pnpm test        # SQLite, in temporary files
pnpm test:pack   # builds, packs and imports the tarball the way a host application would
pnpm test:upgrade   # builds, then upgrades a database that the last published version filled, see below
```

The same tests run on Postgres and MongoDB. Run one suite at a time: they share the database server.

```sh
docker run -d --name permissions-postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55442:5432 timescale/timescaledb:2.17.2-pg16
DATABASE_URI=postgres://postgres:postgres@127.0.0.1:55442/postgres pnpm test:postgres

docker run -d --name permissions-mongo --ulimit nofile=64000 -p 127.0.0.1:57027:57027 mongo:7 --replSet rs0 --port 57027 --bind_ip_all
docker exec permissions-mongo mongosh --port 57027 --quiet --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:57027" }] })'
DATABASE_URI='mongodb://127.0.0.1:57027/?replicaSet=rs0' pnpm test:mongo
```

Without `DATABASE_URI`, `pnpm test:mongo` starts an in-memory replica set. Remove the containers when you are done: `docker rm -f permissions-postgres permissions-mongo`.

The MongoDB URL needs `replicaSet`: without it Payload's adapter turns transactions off, and the tests would not cover the paths that read through a transaction.

### Upgrade test

`pnpm test:upgrade` builds the plugin and runs the upgrade test that the xtr-dev plugins share. A host application gets the last published version of the plugin, which creates the schema and stores roles, users with roles and capabilities, team memberships and grants (`upgrade-test/seed.mjs`). It also records what that version lets each user read and change.

The build then replaces that version and the schema is brought up to date. `upgrade-test/assert.mjs` reads every document back, checks that the build decides the same for every user, and writes to each collection.

```sh
pnpm test:upgrade                              # SQLite, with migrations and with schema push
pnpm test:upgrade --mode migrations            # one mode: migrations or push
DATABASE_ADAPTER=mongodb pnpm test:upgrade     # starts an in-memory replica set
DATABASE_ADAPTER=postgres pnpm test:upgrade    # starts a Postgres container with Docker
```

With `DATABASE_URI` the Postgres run uses that server and creates databases of its own on it, named `upgrade_test_…`. A failure names the phase it happened in. CI runs the test as the `Upgrade` jobs, one per database and mode. [The runner's README](https://github.com/xtr-dev/.github/blob/main/upgrade-test/README.md) describes the phases and the files in `upgrade-test/`.

## What a change to access logic needs

- A test that shows the refusal, next to the one that shows the same request allowed. Most tests in `tests/` come in such pairs.
- The same behaviour through REST or GraphQL when the change touches a hook or field access (`tests/api.spec.ts`).
- An update of `docs/guards.md`, which lists every rule with its status code and message, and of `docs/DESIGN.md` when a rule in its tables changes.

## Documentation

The README is also the page on npmjs.com and on the manual site, so it links to files in this repository with absolute URLs (`https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md`). The pages in `docs/` are for users of the plugin, except `docs/DESIGN.md`, which is for maintainers and reviewers.

Every TypeScript code block in the README, in this file and in `docs/` has a copy in `tests/recipes/` that `pnpm typecheck` compiles. Change a block and its copy together. `tests/docBlocks.spec.ts` fails unless one file under `tests/recipes/` holds the whole block: its lines in the same order with nothing between them, and every name it imports. It compares blocks fenced as `ts`, `tsx` or `typescript`. A block inside a quote is compared like any other.

A block that imports from a file of the reader's own project, such as `'../permissions'`, starts with a comment that names the file it is written for, such as `// src/collections/Posts.ts`. The test works out where the import leads from there, and fails unless that is one of the files listed as `projectFiles` in `tests/helpers/docBlocks.ts`. Add a file to that list when a page tells the reader to make it.

The comparison allows what a fragment needs:

- Indentation, blank lines and a comma at the end of a line are not compared.
- A block imports `@xtr-dev/payload-permissions`, and its copy imports `src/`.
- A block may show a call on its own (`permissionsPlugin(perms, {`) where the copy gives the result a name (`export const plugin = permissionsPlugin(perms, {`).
- A line `// ...` in a block stands for lines it leaves out.
- A line of a copy that ends in `// not in the block` is left out of the comparison. Use it for the function a fragment is written in.

It does not catch a first or last line removed from a block when the rest still has its brackets in pairs, because the rest is then still code of the copy.

| Copy in `tests/recipes/` | Blocks of |
|---|---|
| `readme.ts`, `reports/page.tsx`, `reports/Toolbar.tsx` | `README.md` |
| `docs.ts` | `docs/scopes.md`, `docs/guards.md` and the interface in `docs/reference.md` |
| `siblings.ts`, `multiTenant.ts` | `docs/recipes.md` |
| `design.ts` | `docs/DESIGN.md` |
| `typed/signUp.ts` | The sign-up blocks of `docs/guards.md` once more, compiled against the generated types in `typed/payload-types.ts` |

`tests/recipes.spec.ts`, `tests/signup.spec.ts` and `tests/multiTenant.spec.ts` run most of the copies.

The screenshots in `.github/assets/screenshots/` are taken from the dev app at 1280 pixels wide with a device scale factor of 2.

Write the README, the pages in `docs/` and code comments by [DOCS-STYLE.md](https://github.com/xtr-dev/.github/blob/main/DOCS-STYLE.md), the writing rule for all xtr-dev plugins. Run its checklist before you merge a documentation change and before every release.

## Pull requests and releases

Give a pull request a conventional-commit title (`fix: …`, `feat: …`, `docs: …`) and do not change the version in `package.json`. Pull requests are squash-merged, so the title becomes the commit message on `main`. Releases are cut with the manual "Release" workflow, which derives the version and `CHANGELOG.md` from the conventional commits on `main` since the last tag.
