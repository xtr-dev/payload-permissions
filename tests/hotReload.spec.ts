import type { CollectionBeforeOperationHook, Config, Payload, Plugin, SanitizedConfig } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { buildConfig, reload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createFixture } from '../dev/fixture.js'
import { permissionsPlugin } from '../src/index.js'
import { createActor, grant, rest, startApp } from './helpers/app.js'

/**
 * In development Payload builds the config again after an edit and puts it into the
 * running instance. `onInit` is not called again, and the authentication strategies
 * of the first config stay. The plugin puts some of its hooks on collections after
 * Payload has built them, and has to do that for the new config too, once: a hook
 * that is there twice runs twice on every operation.
 *
 * `NAME` is the database both configs use, as an edited config keeps its database.
 */
const NAME = 'hot-reload'
/** Stands for the hook of a plugin that is listed after the permissions plugin. */
const laterHook: CollectionBeforeOperationHook = Object.assign(({ args }: { args: unknown }) => args, { later: true }) as never
const later: Plugin = (config) => ({
  ...config,
  collections: (config.collections ?? []).map((collection) => ({
    ...collection,
    hooks: { ...collection.hooks, beforeOperation: [...(collection.hooks?.beforeOperation ?? []), laterHook] },
  })),
})

let app: TestApp
let reader: Actor
let hiddenPost: { id: number | string }

/** A config as an edit of the config file gives it: everything is made again. */
const rebuilt = (): Promise<SanitizedConfig> => {
  const fixture = createFixture()
  return buildConfig({
    collections: fixture.collections,
    db: testDatabaseAdapter({ name: NAME }),
    plugins: [permissionsPlugin(fixture.perms, fixture.pluginOptions), later],
    secret: 'test-secret-key',
    typescript: { autoGenerate: false },
  } as Config)
}

/** The names of the hooks of each kind that the plugin adds after Payload built the collections, per collection. */
const hooksOf = (payload: Payload) => {
  const names = (hooks: unknown[] | undefined) => (hooks ?? []).map((hook) => (hook as { later?: boolean; name: string }).later ? 'later' : (hook as { name: string }).name)
  const locked = payload.config.collections.find((collection) => collection.slug === 'payload-locked-documents')
  const document = locked?.fields.find((field) => 'name' in field && field.name === 'document') as { hooks?: { beforeValidate?: unknown[] } }
  return {
    after: Object.fromEntries(payload.config.collections.map((collection) => [collection.slug, names(collection.hooks.afterOperation)])),
    before: Object.fromEntries(payload.config.collections.map((collection) => [collection.slug, names(collection.hooks.beforeOperation)])),
    lock: names(document?.hooks?.beforeValidate),
  }
}

const expectOnce = (payload: Payload, when: string) => {
  const { after, before, lock } = hooksOf(payload)
  for (const [slug, hooks] of Object.entries(before)) {
    expect(hooks.filter((name) => name === 'beforeOperation'), `${when}: beforeOperation of ${slug}: ${hooks.join(', ')}`).toHaveLength(1)
    // The check of queries is the last hook, behind those of later plugins.
    expect(hooks.at(-1), `${when}: ${slug}: ${hooks.join(', ')}`).toBe('beforeOperation')
  }
  for (const [slug, hooks] of Object.entries(after)) {
    expect(hooks.filter((name) => name === 'afterOperation'), `${when}: afterOperation of ${slug}: ${hooks.join(', ')}`).toHaveLength(1)
  }
  expect(lock.filter((name) => name === 'lockGuard'), `${when}: ${lock.join(', ')}`).toHaveLength(1)
}

/** A query that the plugin refuses, because it sorts by a field of posts the reader cannot read all of. */
const judged = () => rest(app, 'GET', '/posts?sort=internalNotes', { token: reader.token })

beforeAll(async () => {
  app = await startApp(NAME, { plugins: [later] })
  const teamA = await app.payload.create({ collection: 'teams', data: { name: 'A' } } as never)
  const teamB = await app.payload.create({ collection: 'teams', data: { name: 'B' } } as never)
  reader = await createActor(app, { capabilities: ['teams:read'] })
  await grant(app, reader, { id: (teamA as { id: number }).id, collection: 'teams' }, { capabilities: ['posts:read'] })
  await app.payload.create({ collection: 'posts', data: { team: (teamA as { id: number }).id, title: 'open' } } as never)
  hiddenPost = await app.payload.create({ collection: 'posts', data: { internalNotes: 'x', team: (teamB as { id: number }).id, title: 'hidden' } } as never)
}, 300_000)
afterAll(() => app?.stop())

describe('a config that is built again while Payload runs', () => {
  it('has each hook of the plugin once at the start', async () => {
    expect((await judged()).status).toBe(400)
    expectOnce(app.payload, 'at the start')
  })

  it.each([1, 2, 3])('has each hook of the plugin once after reload %i, and the checks hold', async (round) => {
    const config = await rebuilt()
    await reload(config, app.payload, true)
    Object.assign(app, { config })
    // Before any request: Payload versions with a hook for it have the steps taken by now.
    const refused = await judged()
    expect(refused.status).toBe(400)
    expectOnce(app.payload, `after reload ${round}`)
    expect((await rest(app, 'GET', `/posts/${hiddenPost.id}`, { token: reader.token })).status).toBe(404)
    const listed = await rest(app, 'GET', '/posts', { token: reader.token })
    expect(listed.json.docs.map((doc: { title: string }) => doc.title)).toEqual(['open'])
    // A second and third request, and a call from the strategies of the first config.
    await app.payload.auth({ headers: new Headers({ Authorization: `JWT ${reader.token}` }) })
    await judged()
    expectOnce(app.payload, `after reload ${round} and more requests`)
  })

  it('has each hook once when the same config is put in twice', async () => {
    const config = await rebuilt()
    await reload(config, app.payload, true)
    await reload(config, app.payload, true)
    Object.assign(app, { config })
    expect((await judged()).status).toBe(400)
    expectOnce(app.payload, 'the same config twice')
  })
})
