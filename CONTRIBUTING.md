# Contributing

## Set-up

```sh
pnpm install
pnpm dev   # the dev app on http://localhost:3000, with a SQLite file in dev/
```

The dev app seeds itself on first start. `dev/seed.ts` lists the accounts; all have the password `test`. After changing a custom admin component, run `pnpm dev:generate-importmap`.

## Checks

```sh
pnpm typecheck
pnpm lint
pnpm knip
pnpm test        # SQLite, in temporary files
pnpm test:pack   # builds, packs and imports the tarball the way a host application would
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

## What a change to access logic needs

- A test that shows the refusal, next to the one that shows the permission. Most tests in `tests/` come in such pairs.
- The same behaviour through REST or GraphQL when the change touches a hook or field access (`tests/api.spec.ts`).
- An update of `docs/guards.md`, which lists every rule with its status code and message, and of `docs/DESIGN.md` when a rule in its tables changes.

## Documentation

The README is also the page on npmjs.com and on the manual site, so it links to files in this repository with absolute URLs (`https://github.com/xtr-dev/payload-permissions/blob/main/docs/scopes.md`). The pages in `docs/` are for users of the plugin, except `docs/DESIGN.md`, which is for maintainers and reviewers.

Every TypeScript code block in the README and in `docs/` has a copy in `tests/recipes/` that `pnpm typecheck` compiles: `readme.ts` and `client.tsx` for the README, `docs.ts` for `docs/scopes.md` and `docs/guards.md`, and `siblings.ts` for `docs/recipes.md`. `tests/recipes.spec.ts` and `tests/signup.spec.ts` run most of them. Change a block and its copy together.

The screenshots in `.github/assets/screenshots/` are taken from the dev app at 1280 pixels wide with a device scale factor of 2.

## Pull requests and releases

Give a pull request a conventional-commit title (`fix: …`, `feat: …`, `docs: …`) and do not change the version in `package.json`. Releases are cut with the manual "Release" workflow, which derives the version and `CHANGELOG.md` from the titles of merged pull requests.
