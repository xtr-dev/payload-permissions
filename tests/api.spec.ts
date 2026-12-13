import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, rest, startApp } from './helpers/app.js'

type Doc = { id: number | string } & Record<string, any>

let app: TestApp
/** Holds `posts:read` everywhere: reads posts, without the field that asks for `posts:update`. */
let reader: Actor
/** Holds the editor role in team A only. */
let scopedEditor: Actor
let nobody: Actor
let teamA: Doc, teamB: Doc
let pA: Doc, pB: Doc
let commentA: Doc, commentB: Doc
let adminRole: number | string

/** Sends a GraphQL request through the route handler a Next.js app mounts. */
const graphql = async (query: string, token?: string): Promise<{ data?: any; errors?: Array<{ message: string }> }> => {
  const response = await GRAPHQL_POST(app.config)(
    new Request('http://localhost:3000/api/graphql', {
      body: JSON.stringify({ query }),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `JWT ${token}` } : {}) },
      method: 'POST',
    }),
  )
  return response.json()
}

beforeAll(async () => {
  app = await startApp('api')
  // The GraphQL handler looks its Payload instance up under the default key. Giving it
  // one here, before any test changes a role, keeps the tests off its role cache.
  await getPayload({ config: app.config })
  const create = (collection: string, data: object) => app.payload.create({ collection, data }) as Promise<Doc>
  teamA = await create('teams', { budget: 1, name: 'A' })
  teamB = await create('teams', { budget: 2, name: 'B' })
  pA = await create('posts', { internalNotes: 'notes A', team: teamA.id, title: 'A' })
  pB = await create('posts', { internalNotes: 'notes B', team: teamB.id, title: 'B' })
  commentA = await create('comments', { post: pA.id, text: 'on A' })
  commentB = await create('comments', { post: pB.id, text: 'on B' })
  reader = await createActor(app, { roles: ['viewer'] })
  scopedEditor = await createActor(app)
  nobody = await createActor(app)
  await grant(app, scopedEditor, { id: teamA.id, collection: 'teams' }, { roles: ['editor'] })
  adminRole = (await app.payload.find({ collection: 'roles', where: { key: { equals: 'admin' } } })).docs[0].id
})
afterAll(() => app?.stop())

describe('GraphQL', () => {
  it('applies collection access and the scope', async () => {
    const query = '{ Posts(limit: 100) { docs { id title } } }'
    expect((await graphql(query, reader.token)).data.Posts.docs.map((doc: Doc) => doc.title).sort()).toEqual(['A', 'B'])
    expect((await graphql(query, scopedEditor.token)).data.Posts.docs.map((doc: Doc) => doc.title)).toEqual(['A'])
    for (const token of [nobody.token, undefined]) {
      const refused = await graphql(query, token)
      expect(refused.errors?.[0].message).toMatch(/not allowed/i)
      expect(refused.data?.Posts ?? null).toBeNull()
    }
    const single = await graphql(`{ Post(id: ${JSON.stringify(pB.id)}) { title } }`, scopedEditor.token)
    expect(single.data?.Post ?? null).toBeNull()
  })

  it('does not return a gated field to a reader', async () => {
    const query = '{ Posts(limit: 100) { docs { title internalNotes } } }'
    const forReader = await graphql(query, reader.token)
    expect(forReader.data.Posts.docs.every((doc: Doc) => doc.internalNotes === null)).toBe(true)
    const forEditor = await graphql(query, scopedEditor.token)
    expect(forEditor.data.Posts.docs).toEqual([{ internalNotes: 'notes A', title: 'A' }])
  })

  const id = (value: number | string) => JSON.stringify(value)
  /** Writes that a holder of the editor role in team A must not be able to make. */
  const forbiddenWrites = (post: Doc, user: { id: number | string }) => [
    `mutation { updatePost(id: ${id(post.id)}, data: { title: "hacked" }) { id } }`,
    `mutation { createPost(data: { title: "forged", team: ${id(teamB.id)} }) { id } }`,
    `mutation { updatePost(id: ${id(pA.id)}, data: { team: ${id(teamB.id)} }) { id } }`,
    `mutation { updateUser(id: ${id(user.id)}, data: { roles: [${id(adminRole)}] }) { id } }`,
    `mutation { updateUser(id: ${id(user.id)}, data: { capabilities: ["*"] }) { id } }`,
    `mutation { createPermissionGrant(data: { capabilities: ["*"], holder: { relationTo: users, value: ${id(user.id)} }, scope: { relationTo: teams, value: ${id(teamB.id)} } }) { id } }`,
    `mutation { deletePost(id: ${id(post.id)}) { id } }`,
  ]

  it('refuses writes outside the scope and escalation', async () => {
    const mutations = forbiddenWrites(pB, scopedEditor)
    for (const mutation of mutations) {
      const result = await graphql(mutation, scopedEditor.token)
      expect(result.errors?.length, mutation).toBeGreaterThan(0)
    }
    expect((await app.payload.findByID({ id: pB.id, collection: 'posts', depth: 0 })).title).toBe('B')
    expect((await app.payload.findByID({ id: pA.id, collection: 'posts', depth: 0 })).team).toEqual(teamA.id)
    expect((await app.payload.count({ collection: 'posts', where: { title: { equals: 'forged' } } })).totalDocs).toBe(0)
    const user = await app.payload.findByID({ id: scopedEditor.id, collection: 'users', depth: 0 })
    expect(user.capabilities ?? []).toEqual([])
    expect((await app.perms.snapshot({ payload: app.payload, user: { ...user, collection: 'users' } })).global).toEqual([])
    expect((await app.payload.count({ collection: 'permission-grants', where: { 'scope.value': { equals: teamB.id } } })).totalDocs).toBe(0)
  })

  it('accepts the same writes from an administrator, so that the refusals above are refusals', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const target = await createActor(app)
    const post = (await app.payload.create({ collection: 'posts', data: { team: teamB.id, title: 'Throwaway' } })) as Doc
    for (const mutation of forbiddenWrites(post, target)) {
      const result = await graphql(mutation, admin.token)
      expect(result.errors, mutation).toBeUndefined()
    }
    // Back to the state the other tests expect.
    await app.payload.update({ id: pA.id, collection: 'posts', data: { team: teamA.id } })
    await app.payload.delete({ collection: 'posts', where: { title: { equals: 'forged' } } })
    await app.payload.delete({ id: target.id, collection: 'users' })
  })

  it('does not hand out the capabilities of roles or the grants of others', async () => {
    const roles = await graphql('{ Roles { docs { key capabilities } } }', reader.token)
    expect(roles.data.Roles.docs.every((role: Doc) => role.capabilities === null)).toBe(true)
    const grants = await graphql('{ PermissionGrants { docs { id } } }', reader.token)
    expect(grants.data?.PermissionGrants?.docs ?? []).toEqual([])
  })
})

describe('population of a related document', () => {
  it('does not show a post the reader of the comment may not read', async () => {
    for (const depth of [1, 2]) {
      const forEditor = await rest(app, 'GET', `/comments?depth=${depth}&sort=text`, { token: scopedEditor.token })
      const [onA, onB] = forEditor.json.docs as Doc[]
      expect(onA.post.title).toBe('A')
      expect(onA.post.internalNotes).toBe('notes A')
      // Out of scope: Payload leaves the bare id, and none of the post's fields.
      expect(typeof onB.post).not.toBe('object')
      const forNobody = await rest(app, 'GET', `/comments?depth=${depth}`, { token: nobody.token })
      expect((forNobody.json.docs as Doc[]).every((doc) => typeof doc.post !== 'object')).toBe(true)
    }
  })

  it('leaves the gated field out of a populated post', async () => {
    const forReader = await rest(app, 'GET', `/comments/${commentA.id}?depth=1`, { token: reader.token })
    expect(forReader.json.post.title).toBe('A')
    expect(forReader.json.post).not.toHaveProperty('internalNotes')
    const viaGraphQL = await graphql(`{ Comment(id: ${JSON.stringify(commentB.id)}) { post { title internalNotes } } }`, reader.token)
    expect(viaGraphQL.data.Comment.post).toEqual({ internalNotes: null, title: 'B' })
    const outOfScope = await graphql(`{ Comment(id: ${JSON.stringify(commentB.id)}) { post { title internalNotes } } }`, scopedEditor.token)
    expect(outOfScope.data.Comment.post).toBeNull()
  })

  it('leaves the capabilities out of a populated role, and the grants of a populated user', async () => {
    const admin = await createActor(app, { roles: ['admin'] })
    const me = await rest(app, 'GET', `/users/${admin.id}?depth=2`, { token: reader.token })
    expect(me.json).not.toHaveProperty('roles')
    const own = await rest(app, 'GET', `/users/${reader.id}?depth=2`, { token: reader.token })
    // One's own roles are visible by name. What they allow is in the effective set, not in the role.
    expect(own.json.roles[0].key).toBe('viewer')
    expect(own.json.roles[0]).not.toHaveProperty('capabilities')
  })
})
