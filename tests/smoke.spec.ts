import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { createActor, rest, startApp } from './helpers/app.js'

let app: TestApp

beforeAll(async () => {
  app = await startApp('smoke')
})
afterAll(() => app?.stop())

describe('plugin start-up', () => {
  it('creates the declared system roles', async () => {
    const { docs } = await app.payload.find({ collection: 'roles', sort: 'key' })
    expect(docs.map((role) => role.key)).toEqual(['admin', 'editor', 'member', 'viewer'])
    expect(docs.every((role) => role.system === true)).toBe(true)
  })

  it('answers the endpoint for an administrator and for nobody', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const mine = await rest(app, 'GET', '/permissions/me', { token: admin.token })
    expect(mine.status).toBe(200)
    expect(mine.json.global).toEqual(['*'])
    expect(mine.json.superUser).toBe(true)
    const anonymous = await rest(app, 'GET', '/permissions/me')
    expect(anonymous.json).toMatchObject({ global: [], superUser: false, user: null })
  })
})
