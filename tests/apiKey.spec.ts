import { randomUUID } from 'node:crypto'
import { handleEndpoints } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { TestApp } from './helpers/app.js'

import { grant, routeRequestsTo, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

/**
 * A request authenticated with an API key carries the same `permissions` field on its
 * user as one with a login token. Payload looks the user of a key up with a list query,
 * where the field is otherwise left out because of its cost per row.
 */
let app: TestApp
let admin: Doc, plain: Doc
const keys = { admin: randomUUID(), plain: randomUUID() }

const withKey = async (path: string, key: string, scheme = 'users API-Key') => {
  routeRequestsTo(app.payload)
  const response = await handleEndpoints({
    config: app.config,
    request: new Request(`http://localhost:3000/api${path}`, { headers: { Authorization: `${scheme} ${key}` } }),
  })
  const json: any = await response.json()
  return { json, status: response.status }
}

beforeAll(async () => {
  app = await startApp('api-key', {
    collections: (collections) =>
      collections.map((collection) =>
        collection.slug === 'users'
          ? // Readable by everybody, as a site with public author pages has it.
            {
              ...collection,
              access: { read: () => true },
              auth: { useAPIKey: true },
              // The user as the request carries it. `/users/me` reads the user again by
              // id, which would hide what the key's own lookup returned.
              endpoints: [
                {
                  handler: (req) => Response.json({ user: req.user }),
                  method: 'get',
                  path: '/as-authenticated',
                },
              ],
            }
          : collection,
      ),
  })
  const role = (await app.payload.find({ collection: 'roles', where: { key: { equals: 'admin' } } })).docs[0]
  const create = (data: object) => app.payload.create({ collection: 'users', data: data as never }) as Promise<Doc>
  admin = await create({ apiKey: keys.admin, email: 'admin-key@example.com', enableAPIKey: true, password: 'test-password', roles: [role.id] })
  plain = await create({ apiKey: keys.plain, capabilities: ['posts:read'], email: 'plain-key@example.com', enableAPIKey: true, password: 'test-password' })
})
afterAll(() => app?.stop())

describe('the user of a request with an API key', () => {
  it('has grants in a scope, so that a list which leaked the field would show them', async () => {
    const team = await app.payload.create({ collection: 'teams', data: { name: 'A' } })
    await grant(app, plain, { id: team.id, collection: 'teams' }, { capabilities: ['posts:update'] })
    const me = await withKey('/users/as-authenticated', keys.plain)
    expect(Object.values(me.json.user.permissions.scopes.teams)).toEqual([['posts:update']])
  })

  it('carries the permissions field, so the synchronous checks answer as for a login', async () => {
    const me = await withKey('/users/as-authenticated', keys.admin)
    expect(String(me.json.user?.id)).toBe(String(admin.id))
    expect(me.json.user.permissions?.superUser).toBe(true)
    expect(app.perms.userIsSuperUser(me.json.user)).toBe(true)
    const other = await withKey('/users/as-authenticated', keys.plain)
    expect(String(other.json.user?.id)).toBe(String(plain.id))
    expect(other.json.user.permissions?.superUser).toBe(false)
    expect(app.perms.userHas(other.json.user, 'posts:read')).toBe(true)
    expect(app.perms.userHas(other.json.user, 'posts:update')).toBe(false)
  })

  it('does not put the field on the rows of a list, whatever the query and the header say', async () => {
    for (const [key, scheme] of [
      [keys.plain, 'users API-Key'],
      ['no-such-key', 'users API-Key'],
      [keys.plain, 'Bearer'],
    ] as const) {
      for (const query of [
        '',
        '?where[apiKeyIndex][exists]=true',
        '?where[or][0][apiKeyIndex][exists]=true&where[or][1][id][exists]=true',
        // The name of the field as a value. It matches every user, so the rows are there
        // to carry the field if the lookup were recognised by the text of the query.
        '?where[email][not_equals]=apiKeyIndex',
        '?where[or][0][email][not_equals]=apiKeyIndex&where[or][1][id][exists]=true',
        // Spellings with the field as a key that Payload does not refuse on every
        // supported version: before 3.78 a constraint without a valid operator is
        // skipped, and the list is answered.
        '?where[apiKeyIndex]=x',
        '?where[apiKeyIndex]=',
        '?where[apiKeyIndex][0]=x',
        '?where[apiKeyIndex][bogus]=1',
        '?where[apiKeyIndex][EQUALS]=1',
        '?where[and][apiKeyIndex]=x',
        '?where[or][apiKeyIndex]=x',
        '?where[and][0][apiKeyIndex]=x',
        '?where[or][0][apiKeyIndex][bogus]=1&where[or][1][id][exists]=true',
        '?where[and][0][and][0][apiKeyIndex]=x',
        '?where[id][exists]=true&where[apiKeyIndex]=x',
      ]) {
        const list = await withKey(`/users${query}`, key, scheme)
        for (const user of list.json.docs ?? []) {
          expect(user.permissions, `${scheme} ${query}`).toBeUndefined()
        }
      }
    }
  })
})
