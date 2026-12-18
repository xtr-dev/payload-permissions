import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { createActor, grant, startApp } from './helpers/app.js'

/**
 * A grant has a stored title made of the titles of its holder and its scope, so that the
 * admin panel shows it in the edit view heading, the breadcrumb and relationship pickers
 * instead of the id.
 */
let app: TestApp

beforeAll(async () => {
  app = await startApp('grantTitle')
})
afterAll(() => app?.stop())

describe('grant title', () => {
  it('is the title of the grants collection', () => {
    const config = app.payload.collections['permission-grants'].config
    expect(config.admin.useAsTitle).toBe('title')
  })

  it('names the holder and the scope, and follows a change of either', async () => {
    const user = await createActor(app)
    const teamA = await app.payload.create({ collection: 'teams', data: { name: 'Team A' } })
    const teamB = await app.payload.create({ collection: 'teams', data: { name: 'Team B' } })
    const created = await grant(app, user, { collection: 'teams', id: teamA.id }, { capabilities: ['posts:read'] })
    expect(created.title).toBe(`${user.user.email as string} in Team A`)

    const moved = await app.payload.update({
      id: created.id,
      collection: 'permission-grants',
      data: { scope: { relationTo: 'teams', value: teamB.id } },
    })
    expect(moved.title).toBe(`${user.user.email as string} in Team B`)

    const toTeam = await app.payload.update({
      id: created.id,
      collection: 'permission-grants',
      data: { holder: { relationTo: 'teams', value: teamA.id } },
    })
    expect(toTeam.title).toBe('Team A in Team B')
  })

  it('falls back to the id of a document without a title', async () => {
    const user = await createActor(app)
    const post = await app.payload.create({ collection: 'posts', data: {} })
    const created = await grant(app, user, { collection: 'posts', id: post.id }, { capabilities: ['posts:read'] })
    expect(created.title).toBe(`${user.user.email as string} in ${String(post.id)}`)
  })

  it('cannot be written by a client', async () => {
    const user = await createActor(app)
    const team = await app.payload.create({ collection: 'teams', data: { name: 'Team C' } })
    const created = await app.payload.create({
      collection: 'permission-grants',
      data: {
        capabilities: ['posts:read'],
        holder: { relationTo: 'users', value: user.id },
        scope: { relationTo: 'teams', value: team.id },
        title: 'Something else',
      },
    })
    expect(created.title).toBe(`${user.user.email as string} in Team C`)
  })
})
