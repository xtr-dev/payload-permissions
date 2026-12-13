import type { CollectionConfig, Payload, SanitizedConfig } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { BasePayload, buildConfig, getPayload, handleEndpoints } from 'payload'

import type { PermissionsPluginOptions } from '../../src/index.js'

import { createFixture } from '../../dev/fixture.js'
import { permissionsPlugin } from '../../src/index.js'

type Fixture = ReturnType<typeof createFixture>
type ID = number | string

export interface TestApp {
  config: SanitizedConfig
  /** The key of this app's instance in Payload's cache, which the REST router looks up. */
  key: string
  payload: Payload
  perms: Fixture['perms']
  /** A second Payload instance on the same database, as another server would be. */
  secondInstance: () => Promise<Payload>
  stop: () => Promise<void>
}

/**
 * Starts the dev app's model on an empty database of the selected adapter. The instance
 * comes from `getPayload` under a key of its own, so that requests sent through the REST
 * router reach this same instance and not a second one with its own copy of the roles.
 */
export const startApp = async (
  name: string,
  overrides: {
    collections?: (collections: CollectionConfig[]) => CollectionConfig[]
    options?: Partial<PermissionsPluginOptions<any, any>>
  } = {},
): Promise<TestApp> => {
  const fixture = createFixture()
  const collections = overrides.collections?.(fixture.collections) ?? fixture.collections
  const config = await buildConfig({
    collections,
    db: testDatabaseAdapter({ name }),
    plugins: [permissionsPlugin(fixture.perms, { ...fixture.pluginOptions, ...overrides.options })],
    secret: 'test-secret-key',
    // Payload otherwise spawns a detached `payload generate:types` process on every init.
    typescript: { autoGenerate: false },
  })
  const key = `${name}-${process.pid}`
  const payload = await getPayload({ config, key })
  const instances: Payload[] = [payload]
  // `BasePayload` is initialised directly for the second one, because `getPayload`
  // would hand back the first.
  const start = async () => {
    const instance = await new BasePayload().init({ config })
    instances.push(instance)
    return instance
  }
  return {
    config,
    key,
    payload,
    perms: fixture.perms,
    secondInstance: start,
    stop: async () => {
      for (const instance of instances) {
        const closable = instance as unknown as { destroy?: () => Promise<void> }
        await (closable.destroy ? closable.destroy() : instance.db.destroy?.())
      }
    },
  }
}

let counter = 0

export interface Actor {
  id: ID
  token: string
  /** The user as a request would carry it: the stored document plus its collection. */
  user: { collection: string; id: ID } & Record<string, unknown>
}

/** Creates a user with these global roles (by key) and capabilities, and logs them in. */
export const createActor = async (
  app: TestApp,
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
  app: TestApp,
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
  app: TestApp,
  method: 'DELETE' | 'GET' | 'PATCH' | 'POST',
  path: string,
  { body, token }: { body?: unknown; token?: string } = {},
): Promise<{ json: any; status: number }> => {
  const response = await handleEndpoints({
    config: app.config,
    payloadInstanceCacheKey: app.key,
    request: new Request(`http://localhost:3000/api${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(token ? { Authorization: `JWT ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      method,
    }),
  })
  return { json: await response.json().catch(() => null), status: response.status }
}

/** The ids in a list of documents, as strings, sorted, for comparing across adapters. */
export const ids = (docs: Array<{ id: ID }>): string[] => docs.map((doc) => String(doc.id)).sort()
