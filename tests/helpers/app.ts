import type { CollectionConfig, Config, Payload, SanitizedConfig } from 'payload'

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { BasePayload, buildConfig, handleEndpoints } from 'payload'

import type { Permissions, PermissionsPluginOptions } from '../../src/index.js'

import { createFixture } from '../../dev/fixture.js'
import { permissionsPlugin } from '../../src/index.js'

/**
 * Whether this process can hold more than one Payload instance on the database of this
 * run. Older versions of Payload's MongoDB adapter register their models on mongoose's
 * global connection, and a second instance fails with `OverwriteModelError`. Tests that
 * need a second instance are skipped there; they run on the other adapters and on
 * current Payload.
 */
export const severalInstances: boolean =
  process.env.DATABASE_ADAPTER !== 'mongodb' ||
  readFileSync(
    createRequire(import.meta.url).resolve('@payloadcms/db-mongodb').replace(/index\.js$/, 'init.js'),
    'utf8',
  ).includes('this.connection.model(')

type Fixture = ReturnType<typeof createFixture>
type ID = number | string

export interface TestApp<TPerms = Fixture['perms']> {
  config: SanitizedConfig
  payload: Payload
  perms: TPerms
  /** A second Payload instance on the same database, as another server would be. */
  secondInstance: () => Promise<Payload>
  stop: () => Promise<void>
}

/**
 * Makes `payload` the instance that Payload's request handlers find. They look it up in
 * a per-process cache by config, which holds one instance (older Payload) or one per key
 * (newer Payload), while a test file here starts several apps and needs its requests to
 * reach the very instance whose roles it has just changed. The cache is module state of
 * Payload with no public way to fill it, hence the two shapes handled here.
 */
export const routeRequestsTo = (payload: Payload): void => {
  const cache = (globalThis as { _payload?: unknown })._payload
  const entry = { initializedCrons: false, payload, promise: null, reload: false, ws: null }
  if (cache instanceof Map) {
    cache.set('default', entry)
  } else if (typeof cache === 'object' && cache !== null) {
    Object.assign(cache, entry)
  } else {
    throw new Error('Payload keeps its instance cache somewhere this helper does not know.')
  }
}

/**
 * Waits until MongoDB has created the collections and built their indexes.
 *
 * The MongoDB adapter of older Payload versions returns from `init` while mongoose is
 * still doing that in the background. A write in a transaction that meets a collection
 * under construction does not wait for it: MongoDB aborts the transaction with
 * `LockTimeout`. The first write of an app is the plugin's own, of the system roles when
 * Payload starts, and the more collections an app has, such as one with versions turned
 * on, the more likely that write is to meet one.
 */
const indexesBuilt = async (payload: Payload): Promise<void> => {
  type Model = { init?: () => Promise<unknown> }
  const db = payload.db as unknown as { collections?: Record<string, Model>; name: string; versions?: Record<string, Model> }
  if (db.name !== 'mongoose') {
    return
  }
  const models = [...Object.values(db.collections ?? {}), ...Object.values(db.versions ?? {})]
  await Promise.all(models.map((model) => model.init?.()))
}

/**
 * Starts an app with a permission model and collections of the test's own, on an empty
 * database of the selected adapter. `extra` is spread into the Payload config, for
 * settings such as `localization`.
 */
export const startCustom = async <TPerms extends Permissions<any, any, any>>(
  name: string,
  perms: TPerms,
  collections: CollectionConfig[],
  options: Partial<PermissionsPluginOptions<any, any>> = {},
  extra: Partial<Config> = {},
): Promise<TestApp<TPerms>> => {
  const config = await buildConfig({
    collections,
    db: testDatabaseAdapter({ name }),
    plugins: [
      permissionsPlugin(perms, options),
      // After the plugin in the list, so that it wraps the plugin's `onInit`, which
      // writes the system roles: the first transaction of every app.
      (incoming) => ({
        ...incoming,
        onInit: async (payload) => {
          await indexesBuilt(payload)
          await incoming.onInit?.(payload)
        },
      }),
    ],
    secret: 'test-secret-key',
    // Payload otherwise spawns a detached `payload generate:types` process on every init.
    typescript: { autoGenerate: false },
    ...extra,
  })
  const instances: Payload[] = []
  // `BasePayload` is initialised directly: `getPayload` hands every caller in the
  // process the same instance, and one test file starts several.
  const start = async () => {
    const instance = await new BasePayload().init({ config })
    instances.push(instance)
    return instance
  }
  const payload = await start()
  return {
    config,
    payload,
    perms,
    secondInstance: start,
    stop: async () => {
      for (const instance of instances) {
        const closable = instance as unknown as { destroy?: () => Promise<void> }
        await (closable.destroy ? closable.destroy() : instance.db.destroy?.())
      }
    },
  }
}

/** Starts the dev app's model on an empty database of the selected adapter. */
export const startApp = (
  name: string,
  overrides: {
    collections?: (collections: CollectionConfig[]) => CollectionConfig[]
    extra?: Partial<Config>
    options?: Partial<PermissionsPluginOptions<any, any>>
  } = {},
): Promise<TestApp> => {
  const fixture = createFixture()
  return startCustom(
    name,
    fixture.perms,
    overrides.collections?.(fixture.collections) ?? fixture.collections,
    { ...fixture.pluginOptions, ...overrides.options },
    overrides.extra,
  )
}

/** The minor version of the installed Payload 3: 50 for 3.50.0. Its package does not export `package.json`, so the file is read. */
export const payloadMinor: number = Number(
  (
    JSON.parse(readFileSync(new URL('../../node_modules/payload/package.json', import.meta.url), 'utf8')) as {
      version: string
    }
  ).version.split('.')[1],
)

let counter = 0

export interface Actor {
  id: ID
  token: string
  /** The user as a request would carry it: the stored document plus its collection. */
  user: { collection: string; id: ID } & Record<string, unknown>
}

/** Creates a user with these global roles (by key) and capabilities, and logs them in. */
export const createActor = async (
  app: Pick<TestApp<unknown>, 'payload'>,
  data: { capabilities?: string[]; collection?: string; roles?: string[]; teams?: ID[] } = {},
): Promise<Actor> => {
  const { payload } = app
  const collection = data.collection ?? 'users'
  const email = `user-${process.pid}-${++counter}@example.com`
  const roleIDs: ID[] = []
  for (const key of data.roles ?? []) {
    const { docs } = await payload.find({ collection: 'roles', where: { key: { equals: key } } })
    if (!docs[0]) {
      throw new Error(`No role with key ${key}`)
    }
    roleIDs.push(docs[0].id)
  }
  const created = await payload.create({
    collection,
    data: {
      email,
      password: 'test-password',
      ...(collection === 'users'
        ? { capabilities: data.capabilities ?? [], roles: roleIDs, teams: data.teams ?? [] }
        : {}),
    },
  })
  const { token } = await payload.login({ collection, data: { email, password: 'test-password' } })
  const user = await payload.findByID({ id: created.id, collection, depth: 0 })
  return { id: created.id, token: token as string, user: { ...user, collection } }
}

/** Gives a holder (a user by default) roles and capabilities within one scope. */
export const grant = async (
  app: Pick<TestApp<unknown>, 'payload'>,
  holder: { collection?: string; id: ID },
  scope: { collection: string; id: ID },
  what: { capabilities?: string[]; roles?: string[] },
) => {
  const roleIDs: ID[] = []
  for (const key of what.roles ?? []) {
    const { docs } = await app.payload.find({ collection: 'roles', where: { key: { equals: key } } })
    roleIDs.push(docs[0].id)
  }
  return app.payload.create({
    collection: 'permission-grants',
    data: {
      capabilities: what.capabilities ?? [],
      holder: { relationTo: holder.collection ?? 'users', value: holder.id },
      roles: roleIDs,
      scope: { relationTo: scope.collection, value: scope.id },
    },
  })
}

/**
 * Sends a request through Payload's REST router, so that authentication, access control
 * and the plugin's endpoint run as they do in a deployed app.
 */
export const rest = async (
  app: Pick<TestApp<unknown>, 'config' | 'payload'>,
  method: 'DELETE' | 'GET' | 'PATCH' | 'POST',
  path: string,
  { body, headers = {}, token }: { body?: unknown; headers?: Record<string, string>; token?: string } = {},
): Promise<{ json: any; status: number }> => {
  routeRequestsTo(app.payload)
  const response = await handleEndpoints({
    config: app.config,
    request: new Request(`http://localhost:3000/api${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(token ? { Authorization: `JWT ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      method,
    }),
  })
  return { json: await response.json().catch(() => null), status: response.status }
}

/** Sends a GraphQL request through the route handler that a Next.js app mounts. */
export const graphql = async (
  app: Pick<TestApp<unknown>, 'config' | 'payload'>,
  query: string,
  token?: string,
): Promise<{ data?: any; errors?: Array<{ message: string }> }> => {
  routeRequestsTo(app.payload)
  const response = await GRAPHQL_POST(app.config)(
    new Request('http://localhost:3000/api/graphql', {
      body: JSON.stringify({ query }),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `JWT ${token}` } : {}) },
      method: 'POST',
    }),
  )
  return response.json()
}

/** The message of a refusal, or of a success, as REST answers it. */
export const message = (response: { json: any }): string | undefined =>
  response.json?.errors?.[0]?.message ?? response.json?.message

/** The ids in a list of documents, as strings, sorted, for comparing across adapters. */
export const ids = (docs: Array<{ id: ID }>): string[] => docs.map((doc) => String(doc.id)).sort()
