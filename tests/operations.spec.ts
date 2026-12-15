import type { CollectionConfig, Field } from 'payload'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { createActor, grant, graphql, ids, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * Every way Payload offers to create or change a document, tried against each rule of
 * the plugin: the table "Operations and guards" in docs/DESIGN.md, one `describe` per
 * column. A rule that holds for `PATCH /api/<slug>/<id>` says nothing about a
 * duplicate, a bulk update, a draft or a restore, so each is asked here.
 *
 * Each attempt is judged by what is stored afterwards. The status code differs between
 * Payload versions for some of them (a refused bulk update answers 200 with no document
 * changed on one and 400 on another).
 *
 * The app is the dev app's model with what makes the operations exist: `posts` has
 * drafts, autosave and trash, `users` allows duplicates, `teams` has join fields to its
 * members and its posts, `comments` has an author, and `applicants` is a second user
 * collection whose accounts are made without a login and verified by email.
 */
let app: TestApp
let roles: Record<string, ID>
let teamA: Doc, teamB: Doc
let owner: Actor
let counter = 0

const gid = (id: ID) => JSON.stringify(id)
/** A query that matches every document of a collection on every database. */
const every = 'where[createdAt][greater_than]=2000-01-01'
const refused = (response: { status: number }) => response.status >= 400
const create = (collection: string, data: object) =>
  app.payload.create({ collection, data } as never) as unknown as Promise<Doc>
const stored = (collection: string, id: ID) =>
  app.payload.findByID({ id, collection, depth: 0, disableErrors: true, trash: true } as never) as unknown as Promise<Doc | null>

beforeAll(async () => {
  app = await startApp('operations', {
    options: { userCollections: ['users', 'applicants'] },
    collections: (collections) =>
      [
        ...collections,
        { slug: 'applicants', access: { create: () => true }, auth: { verify: true }, fields: [] } as CollectionConfig,
      ].map((collection): CollectionConfig => {
        if (collection.slug === 'posts') {
          return { ...collection, trash: true, versions: { drafts: { autosave: true } } } as CollectionConfig
        }
        if (collection.slug === 'users') {
          return { ...collection, disableDuplicate: false }
        }
        if (collection.slug === 'teams') {
          const joins: Field[] = [
            { name: 'members', type: 'join', collection: 'users', on: 'teams' },
            { name: 'teamPosts', type: 'join', collection: 'posts', on: 'team' },
          ]
          return { ...collection, fields: [...collection.fields, ...joins] }
        }
        if (collection.slug === 'comments') {
          return { ...collection, fields: [...collection.fields, { name: 'author', type: 'relationship', relationTo: 'users' }] }
        }
        return collection
      }),
  })
  const { docs } = await app.payload.find({ collection: 'roles', pagination: false })
  roles = Object.fromEntries(docs.map((role) => [role.key, role.id])) as Record<string, ID>
  teamA = await create('teams', { name: 'A' })
  teamB = await create('teams', { name: 'B' })
  owner = await createActor(app, { capabilities: ['posts:read'], roles: ['admin'], teams: [teamB.id] })
})
afterAll(() => app?.stop())

describe('putting a document in a scope where the user holds nothing', () => {
  /** Reads, creates and updates posts in team A. No delete. */
  let editor: Actor
  let own: Doc, foreign: Doc, trashedForeign: Doc
  /** A version of `own` from when it was in team B. */
  let versionInB: ID

  const teamOf = async (id: ID) => String((await stored('posts', id))?.team)
  const inB = async () =>
    (await app.payload.count({ collection: 'posts', trash: true, where: { team: { equals: teamB.id } } } as never)).totalDocs

  beforeAll(async () => {
    editor = await createActor(app)
    await grant(app, editor, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:create', 'posts:update'] })
    own = await create('posts', { _status: 'published', team: teamB.id, title: 'own' })
    await app.payload.update({ id: own.id, collection: 'posts', data: { team: teamA.id } })
    const { docs } = await app.payload.findVersions({ collection: 'posts', depth: 0, where: { parent: { equals: own.id } } })
    versionInB = (docs as unknown as Doc[]).find((version) => String(version.version.team) === String(teamB.id))!.id
    foreign = await create('posts', { _status: 'published', team: teamB.id, title: 'foreign' })
    trashedForeign = await create('posts', { _status: 'published', team: teamB.id, title: 'trashed foreign' })
    await app.payload.update({ id: trashedForeign.id, collection: 'posts', data: { deletedAt: new Date().toISOString() } as never })
  })

  it('is refused for every operation that writes', async () => {
    const toB = { team: teamB.id }
    const before = await inB()
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['create', () => rest(app, 'POST', '/posts', { body: { ...toB, title: 'new' }, token: editor.token })],
      ['create as a draft', () => rest(app, 'POST', '/posts?draft=true', { body: { ...toB, title: 'new draft' }, token: editor.token })],
      ['update by id', () => rest(app, 'PATCH', `/posts/${own.id}`, { body: toB, token: editor.token })],
      ['bulk update', () => rest(app, 'PATCH', `/posts?where[id][equals]=${own.id}`, { body: toB, token: editor.token })],
      ['update as a draft', () => rest(app, 'PATCH', `/posts/${own.id}?draft=true`, { body: toB, token: editor.token })],
      ['autosave', () => rest(app, 'PATCH', `/posts/${own.id}?draft=true&autosave=true`, { body: toB, token: editor.token })],
      ['publish', () => rest(app, 'PATCH', `/posts/${own.id}`, { body: { ...toB, _status: 'published' }, token: editor.token })],
      ['unpublish', () => rest(app, 'PATCH', `/posts/${own.id}`, { body: { ...toB, _status: 'draft' }, token: editor.token })],
      ['duplicate with the scope in the body', () => rest(app, 'POST', `/posts/${own.id}/duplicate`, { body: toB, token: editor.token })],
      ['duplicate of a foreign document', () => rest(app, 'POST', `/posts/${foreign.id}/duplicate`, { body: {}, token: editor.token })],
      ['restore of a version', () => rest(app, 'POST', `/posts/versions/${versionInB}`, { token: editor.token })],
      ['restore from the trash', () => rest(app, 'PATCH', `/posts/${trashedForeign.id}?trash=true`, { body: { deletedAt: null }, token: editor.token })],
      ['empty the scope', () => rest(app, 'PATCH', `/posts/${own.id}`, { body: { team: null }, token: editor.token })],
      ['empty the scope in bulk', () => rest(app, 'PATCH', `/posts?where[id][equals]=${own.id}`, { body: { team: null }, token: editor.token })],
      ['GraphQL, empty the scope', () => graphql(app, `mutation { updatePost(id: ${gid(own.id)}, data: { team: null }) { id } }`, editor.token)],
      ['trash with a value that is not a date', () => rest(app, 'PATCH', `/posts/${own.id}`, { body: { deletedAt: 0, team: teamB.id }, token: editor.token })],
      ['restore from the trash into another scope', () => rest(app, 'PATCH', `/posts/${trashedForeign.id}?trash=true`, { body: { deletedAt: null, team: teamA.id }, token: editor.token })],
      ['GraphQL create', () => graphql(app, `mutation { createPost(data: { title: "g", team: ${gid(teamB.id)} }) { id } }`, editor.token)],
      ['GraphQL update', () => graphql(app, `mutation { updatePost(id: ${gid(own.id)}, data: { team: ${gid(teamB.id)} }) { id } }`, editor.token)],
      ['GraphQL duplicate', () => graphql(app, `mutation { duplicatePost(id: ${gid(own.id)}, data: { team: ${gid(teamB.id)} }) { id } }`, editor.token)],
      ['GraphQL restore of a version', () => graphql(app, `mutation { restoreVersionPost(id: ${gid(versionInB)}) { id } }`, editor.token)],
      ['Local API under access control, create', () => app.payload.create({ collection: 'posts', data: { ...toB, title: 'local' }, overrideAccess: false, user: editor.user }).catch(() => undefined)],
      ['Local API under access control, update', () => app.payload.update({ id: own.id, collection: 'posts', data: toB, overrideAccess: false, user: editor.user }).catch(() => undefined)],
      ['Local API under access control, duplicate', () => app.payload.duplicate({ id: foreign.id, collection: 'posts', overrideAccess: false, user: editor.user }).catch(() => undefined)],
    ]
    for (const [label, attempt] of attempts) {
      await attempt()
      expect(await teamOf(own.id), label).toBe(String(teamA.id))
      expect(await inB(), label).toBe(before)
      expect(Boolean((await stored('posts', trashedForeign.id))?.deletedAt), label).toBe(true)
    }
    // No draft of the own post names team B either.
    const { docs } = await app.payload.findVersions({ collection: 'posts', depth: 0, sort: '-createdAt', where: { parent: { equals: own.id } } })
    expect(String((docs as unknown as Doc[])[0].version.team)).toBe(String(teamA.id))
  })

  it('still lets the same user write where they hold the capability', async () => {
    expect((await rest(app, 'PATCH', `/posts/${own.id}?draft=true&autosave=true`, { body: { title: 'autosaved' }, token: editor.token })).status).toBe(200)
    expect((await rest(app, 'PATCH', `/posts/${own.id}`, { body: { _status: 'published', title: 'published' }, token: editor.token })).status).toBe(200)
    expect([200, 201]).toContain((await rest(app, 'POST', `/posts/${own.id}/duplicate`, { body: {}, token: editor.token })).status)
  })

  it('does not delete or trash without the delete capability, by id, in bulk or over GraphQL', async () => {
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['delete by id', () => rest(app, 'DELETE', `/posts/${own.id}`, { token: editor.token })],
      ['delete of a foreign document', () => rest(app, 'DELETE', `/posts/${foreign.id}`, { token: editor.token })],
      ['bulk delete', () => rest(app, 'DELETE', `/posts?${every}`, { token: editor.token })],
      ['delete from the trash', () => rest(app, 'DELETE', `/posts/${trashedForeign.id}?trash=true`, { token: editor.token })],
      ['trash', () => rest(app, 'PATCH', `/posts/${own.id}`, { body: { deletedAt: new Date().toISOString() }, token: editor.token })],
      ['bulk trash', () => rest(app, 'PATCH', `/posts?${every}`, { body: { deletedAt: new Date().toISOString() }, token: editor.token })],
      ['GraphQL delete', () => graphql(app, `mutation { deletePost(id: ${gid(foreign.id)}) { id } }`, editor.token)],
    ]
    for (const [label, attempt] of attempts) {
      await attempt()
      for (const post of [own, foreign, trashedForeign]) {
        const now = await stored('posts', post.id)
        expect(now, label).not.toBeNull()
        expect(Boolean(now?.deletedAt), label).toBe(post.id === trashedForeign.id)
      }
    }
  })

  it('does not show a foreign document through any way of reading', async () => {
    const titles = (docs: Doc[] | undefined) => (docs ?? []).map((doc) => doc.title ?? doc.version?.title)
    const foreignTitles = ['foreign', 'trashed foreign']
    const lists = [
      await rest(app, 'GET', '/posts?limit=100', { token: editor.token }),
      await rest(app, 'GET', '/posts?limit=100&trash=true', { token: editor.token }),
      await rest(app, 'GET', '/posts?limit=100&draft=true', { token: editor.token }),
      await rest(app, 'GET', '/posts?limit=100&select[title]=true', { token: editor.token }),
      await rest(app, 'GET', '/posts/versions?limit=100', { token: editor.token }),
    ]
    for (const list of lists) {
      expect(list.status).toBe(200)
      expect(titles(list.json.docs).filter((title) => foreignTitles.includes(title))).toEqual([])
    }
    // Versions of the own document from its time in team B stay out too.
    expect(lists[4].json.docs.map((version: Doc) => String(version.version.team?.id ?? version.version.team))).not.toContain(String(teamB.id))
    expect(refused(await rest(app, 'GET', `/posts/${foreign.id}`, { token: editor.token }))).toBe(true)
    expect(refused(await rest(app, 'GET', `/posts/${trashedForeign.id}?trash=true`, { token: editor.token }))).toBe(true)
    expect(refused(await rest(app, 'GET', `/posts/versions/${versionInB}`, { token: editor.token }))).toBe(true)

    const all = (await app.payload.count({ collection: 'posts' })).totalDocs
    const count = await rest(app, 'GET', '/posts/count', { token: editor.token })
    expect(count.json.totalDocs).toBeLessThan(all)

    const gql = await graphql(app, `{ Posts(limit: 100) { docs { title } } Post(id: ${gid(foreign.id)}) { title } }`, editor.token)
    expect((gql.data?.Posts?.docs ?? []).map((doc: Doc) => doc.title)).not.toContain('foreign')
    expect(gql.data?.Post ?? null).toBeNull()

    // Through a relationship and through a join the post is an id at most.
    const comment = await create('comments', { post: foreign.id, text: 'about a foreign post' })
    // The order of a list sorted by a field of the post would give that field away.
    for (const sort of ['post.title', '-post.title', 'post.internalNotes']) {
      expect(refused(await rest(app, 'GET', `/comments?sort=${sort}`, { token: editor.token })), sort).toBe(true)
    }
    await expect(app.payload.find({ collection: 'comments', overrideAccess: false, sort: 'post.title', user: editor.user })).rejects.toThrow()
    expect(Boolean((await graphql(app, '{ Comments(sort: "post.title") { docs { id } } }', editor.token)).errors?.length)).toBe(true)
    // And so would a filter on it that matches.
    for (const query of ['where[post.title][like]=foreign', `where[post.team][equals]=${teamB.id}`]) {
      const matched = await rest(app, 'GET', `/comments?limit=100&${query}`, { token: editor.token })
      expect(refused(matched) || (matched.json.docs ?? []).length === 0, query).toBe(true)
      const counted = await rest(app, 'GET', `/comments/count?${query}`, { token: editor.token })
      expect(refused(counted) || counted.json.totalDocs === 0, query).toBe(true)
    }
    const populated = await rest(app, 'GET', `/comments/${comment.id}?depth=2`, { token: editor.token })
    expect(populated.json.post?.title).toBeUndefined()
    const reader = await createActor(app, { capabilities: ['teams:read'] })
    await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const team = await rest(app, 'GET', `/teams/${teamB.id}?depth=2&joins[teamPosts][limit]=100`, { token: reader.token })
    expect(team.status).toBe(200)
    expect(team.json.teamPosts?.docs ?? []).toEqual([])

    // `findDistinct` exists on newer Payload versions only.
    const local = app.payload as unknown as { findDistinct?: (args: object) => Promise<{ values: Array<Record<string, unknown>> }> }
    if (typeof local.findDistinct === 'function') {
      const distinct = await local.findDistinct({ collection: 'posts', field: 'title', overrideAccess: false, user: editor.user })
      expect(distinct.values.map((entry) => entry.title).filter((title) => foreignTitles.includes(String(title)))).toEqual([])
    }
  })
})

describe('giving a user roles or capabilities without the right to', () => {
  /** A logged-in user who holds nothing. */
  let low: Actor
  const held = async (id: ID) => {
    const user = await stored('users', id)
    return { capabilities: user?.capabilities ?? [], roles: ids(((user?.roles ?? []) as ID[]).map((id) => ({ id }))) }
  }
  const users = async () => (await app.payload.count({ collection: 'users' })).totalDocs

  beforeAll(async () => {
    low = await createActor(app)
  })

  it('is refused for every operation that writes a user', async () => {
    const gain = { capabilities: ['*'], roles: [roles.admin] }
    const account = () => ({ email: `op-${++counter}@example.com`, password: 'test-password' })
    const before = await held(low.id)
    const count = await users()
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['create', () => rest(app, 'POST', '/users', { body: { ...account(), ...gain }, token: low.token })],
      ['update by id, roles', () => rest(app, 'PATCH', `/users/${low.id}`, { body: { roles: gain.roles }, token: low.token })],
      ['update by id, capabilities', () => rest(app, 'PATCH', `/users/${low.id}`, { body: { capabilities: gain.capabilities }, token: low.token })],
      ['bulk update', () => rest(app, 'PATCH', `/users?where[id][equals]=${low.id}`, { body: gain, token: low.token })],
      ['duplicate of an administrator', () => rest(app, 'POST', `/users/${owner.id}/duplicate`, { body: account(), token: low.token })],
      ['duplicate with roles in the body', () => rest(app, 'POST', `/users/${low.id}/duplicate`, { body: { ...account(), ...gain }, token: low.token })],
      ['login with roles in the body', () => rest(app, 'POST', '/users/login', { body: { email: low.user.email, password: 'test-password', ...gain } })],
      ['forgot-password with roles in the body', () => rest(app, 'POST', '/users/forgot-password', { body: { email: low.user.email, ...gain } })],
      ['unlock with roles in the body', () => rest(app, 'POST', '/users/unlock', { body: { email: low.user.email, ...gain }, token: low.token })],
      ['refresh-token with roles in the body', () => rest(app, 'POST', '/users/refresh-token', { body: gain, token: low.token })],
      ['GraphQL create', () => graphql(app, `mutation { createUser(data: { email: "op-${++counter}@example.com", password: "test-password", roles: [${gid(roles.admin)}] }) { id } }`, low.token)],
      ['GraphQL update', () => graphql(app, `mutation { updateUser(id: ${gid(low.id)}, data: { capabilities: ["*"] }) { id } }`, low.token)],
      ['GraphQL duplicate', () => graphql(app, `mutation { duplicateUser(id: ${gid(owner.id)}, data: { email: "op-${++counter}@example.com", password: "test-password" }) { id } }`, low.token)],
      ['Local API under access control, update', () => app.payload.update({ id: low.id, collection: 'users', data: gain as never, overrideAccess: false, user: low.user }).catch(() => undefined)],
      ['Local API under access control, create', () => app.payload.create({ collection: 'users', data: { ...account(), ...gain } as never, overrideAccess: false, user: low.user }).catch(() => undefined)],
      ['Local API under access control, duplicate', () => app.payload.duplicate({ id: owner.id, collection: 'users', data: account() as never, overrideAccess: false, user: low.user }).catch(() => undefined)],
      [
        'reset-password with roles in the body',
        async () => {
          const token = await app.payload.forgotPassword({ collection: 'users', data: { email: String(low.user.email) }, disableEmail: true })
          const response = await rest(app, 'POST', '/users/reset-password', { body: { password: 'test-password', token, ...gain } })
          // The reset itself works, so the body did reach the operation.
          expect(response.status).toBe(200)
          // A reset ends the sessions of the user on Payload versions that keep sessions.
          const login = await rest(app, 'POST', '/users/login', { body: { email: low.user.email, password: 'test-password' } })
          low.token = login.json.token
        },
      ],
    ]
    for (const [label, attempt] of attempts) {
      await attempt()
      expect(await held(low.id), label).toEqual(before)
      expect(await users(), label).toBe(count)
    }
  })

  it('does not copy what an administrator holds into a duplicate whose body empties the fields', async () => {
    // Payload versions before 3.78 put the copied value back in place of an empty one.
    // Team B holds a grant, so membership of it is something to hold as well.
    await grant(app, { id: teamB.id, collection: 'teams' }, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:delete'] })
    const account = () => ({ email: `op-${++counter}@example.com`, password: 'test-password' })
    const holders = async () => {
      const { docs } = await app.payload.find({ collection: 'users', depth: 0, pagination: false })
      // A copy that Payload makes without the fields gets the default role, like any
      // new account. What must not be copied is what the administrator holds.
      return ids((docs as unknown as Doc[]).filter((user) =>
        (user.roles ?? []).map(String).includes(String(roles.admin)) ||
        (user.teams ?? []).length > 0 ||
        (user.capabilities ?? []).length > 0,
      ))
    }
    const before = await holders()
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['an empty roles list', () => rest(app, 'POST', `/users/${owner.id}/duplicate`, { body: { ...account(), roles: [] }, token: low.token })],
      ['everything null', () => rest(app, 'POST', `/users/${owner.id}/duplicate`, { body: { ...account(), capabilities: null, roles: null, teams: null }, token: low.token })],
      ['everything empty', () => rest(app, 'POST', `/users/${owner.id}/duplicate`, { body: { ...account(), capabilities: [], roles: [], teams: [] }, token: low.token })],
      ['GraphQL', () => graphql(app, `mutation { duplicateUser(id: ${gid(owner.id)}, data: { email: "op-${++counter}@example.com", password: "test-password", roles: [] }) { id } }`, low.token)],
      ['Local API under access control', () => app.payload.duplicate({ id: owner.id, collection: 'users', data: { ...account(), roles: [] } as never, overrideAccess: false, user: low.user }).catch(() => undefined)],
    ]
    for (const [label, attempt] of attempts) {
      await attempt()
      expect(await holders(), label).toEqual(before)
    }
  })

  it('is refused in first-register of a second user collection that is still empty', async () => {
    const applicants = async () => (await app.payload.count({ collection: 'applicants' })).totalDocs
    expect(await applicants()).toBe(0)
    for (const gain of [{ roles: [roles.admin] }, { capabilities: ['*'] }]) {
      for (const token of [undefined, low.token]) {
        const response = await rest(app, 'POST', '/applicants/first-register', {
          body: { email: `op-${++counter}@example.com`, password: 'test-password', ...gain },
          token,
        })
        expect(refused(response), JSON.stringify(gain)).toBe(true)
        expect(await applicants(), JSON.stringify(gain)).toBe(0)
      }
    }
  })

  it('is refused in the request that verifies an email address, which writes nothing but that', async () => {
    const gain = { capabilities: ['*'], roles: [roles.admin] }
    const email = 'applicant@example.com'
    expect((await rest(app, 'POST', '/applicants', { body: { email, password: 'test-password', ...gain } })).status).toBe(403)
    expect((await rest(app, 'POST', '/applicants', { body: { email, password: 'test-password' } })).status).toBe(201)
    const find = async () =>
      (
        await app.payload.find({
          collection: 'applicants',
          depth: 0,
          showHiddenFields: true,
          where: { email: { equals: email } },
        } as never)
      ).docs[0] as unknown as Doc
    const before = await find()
    expect(before._verified).toBe(false)
    const verified = await rest(app, 'POST', `/applicants/verify/${before._verificationToken}`, { body: gain })
    expect(verified.status).toBe(200)
    const after = await find()
    expect(after._verified).toBe(true)
    expect(ids(((after.roles ?? []) as ID[]).map((id) => ({ id })))).toEqual([String(roles.member)])
    expect(after.capabilities ?? []).toEqual([])
  })

  it('does not show what another user holds through any way of reading', async () => {
    const hidden = (user: Doc | null | undefined, label: string) => {
      for (const field of ['roles', 'capabilities', 'permissions']) {
        // GraphQL answers a hidden list with an empty one.
        const value = user?.[field] ?? null
        expect(Array.isArray(value) && value.length === 0 ? null : value, `${label}: ${field}`).toBeNull()
      }
    }
    const of = (docs: Doc[] | undefined) => (docs ?? []).find((doc) => String(doc.id) === String(owner.id))
    // The reader is logged in: a visitor would be shown nothing for another reason.
    expect(String((await rest(app, 'GET', '/users/me', { token: low.token })).json.user?.id)).toBe(String(low.id))
    hidden((await rest(app, 'GET', `/users/${owner.id}`, { token: low.token })).json, 'by id')
    for (const query of ['', '&select[roles]=true&select[capabilities]=true&select[permissions]=true', '&depth=2']) {
      const list = await rest(app, 'GET', `/users?limit=100${query}`, { token: low.token })
      hidden(of(list.json.docs), `list ${query}`)
    }
    // The order of a list sorted by a hidden field tells who holds most.
    for (const sort of ['roles', '-roles', '-capabilities', 'roles.key']) {
      expect(refused(await rest(app, 'GET', `/users?limit=100&sort=${sort}`, { token: low.token })), sort).toBe(true)
    }
    // A query on a hidden field must not tell who matches it.
    for (const query of [`where[roles][equals]=${roles.admin}`, 'where[capabilities][equals]=posts:read', `where[roles][in]=${roles.admin}`]) {
      const list = await rest(app, 'GET', `/users?limit=100&${query}`, { token: low.token })
      expect(refused(list) || (list.json.docs ?? []).length === 0, query).toBe(true)
    }
    const gql = await graphql(app, `{ User(id: ${gid(owner.id)}) { id roles { id } capabilities permissions } }`, low.token)
    hidden(gql.data?.User, 'GraphQL')

    // As the author of a comment, and as a member in a team's join field.
    const comment = await create('comments', { author: owner.id, text: 'by the owner' })
    const populated = await rest(app, 'GET', `/comments/${comment.id}?depth=2`, { token: low.token })
    expect(String(populated.json.author?.id ?? populated.json.author)).toBe(String(owner.id))
    hidden(typeof populated.json.author === 'object' ? populated.json.author : null, 'populated')
    const reader = await createActor(app, { capabilities: ['teams:read'] })
    const team = await rest(app, 'GET', `/teams/${teamB.id}?depth=2&joins[members][limit]=100`, { token: reader.token })
    expect(team.status).toBe(200)
    for (const member of team.json.members?.docs ?? []) {
      hidden(typeof member === 'object' ? member : null, 'join')
    }

    const local = app.payload as unknown as { findDistinct?: (args: object) => Promise<{ values: unknown[] }> }
    if (typeof local.findDistinct === 'function') {
      for (const field of ['capabilities', 'roles']) {
        const distinct = await local
          .findDistinct({ collection: 'users', field, overrideAccess: false, user: low.user })
          .catch(() => ({ values: [] }))
        expect(JSON.stringify(distinct.values), `distinct ${field}`).not.toContain('posts:read')
        expect(distinct.values.filter((entry) => JSON.stringify(entry).includes(JSON.stringify(roles.admin))), `distinct ${field}`).toEqual([])
      }
    }
  })
})

describe('putting more in a role than the writer holds', () => {
  /** May write roles, and holds `posts:read` besides. */
  let manager: Actor
  let plain: Doc
  const capabilitiesOf = async (id: ID) => (await stored('roles', id))?.capabilities
  const keys = async () => ((await app.payload.find({ collection: 'roles', pagination: false })).docs as unknown as Doc[]).map((role) => role.key).sort()

  beforeAll(async () => {
    manager = await createActor(app, { capabilities: ['permissions:manage-roles', 'posts:read'] })
    plain = await create('roles', { capabilities: ['posts:read'], key: 'plain', label: 'Plain' })
  })

  it('is refused for every operation that writes a role', async () => {
    const more = { capabilities: ['posts:read', 'posts:delete'] }
    const before = await keys()
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['create', () => rest(app, 'POST', '/roles', { body: { ...more, key: 'more', label: 'More' }, token: manager.token })],
      ['update by id', () => rest(app, 'PATCH', `/roles/${plain.id}`, { body: more, token: manager.token })],
      ['bulk update', () => rest(app, 'PATCH', '/roles?where[key][equals]=plain', { body: more, token: manager.token })],
      ['duplicate of the administrator role', () => rest(app, 'POST', `/roles/${roles.admin}/duplicate`, { body: { key: 'copy', label: 'Copy' }, token: manager.token })],
      ['duplicate with more in the body', () => rest(app, 'POST', `/roles/${plain.id}/duplicate`, { body: { ...more, key: 'copy', label: 'Copy' }, token: manager.token })],
      ['delete of a system role', () => rest(app, 'DELETE', `/roles/${roles.admin}`, { token: manager.token })],
      ['bulk delete of the system roles', () => rest(app, 'DELETE', '/roles?where[system][equals]=true', { token: manager.token })],
      ['a new key for a system role', () => rest(app, 'PATCH', `/roles/${roles.admin}`, { body: { key: 'renamed' }, token: manager.token })],
      ['GraphQL create', () => graphql(app, 'mutation { createRole(data: { key: "more", label: "More", capabilities: ["posts:delete"] }) { id } }', manager.token)],
      ['GraphQL update', () => graphql(app, `mutation { updateRole(id: ${gid(plain.id)}, data: { capabilities: ["posts:read", "posts:delete"] }) { id } }`, manager.token)],
      ['GraphQL duplicate', () => graphql(app, `mutation { duplicateRole(id: ${gid(roles.admin)}, data: { key: "copy", label: "Copy" }) { id } }`, manager.token)],
      ['Local API under access control, update', () => app.payload.update({ id: plain.id, collection: 'roles', data: more, overrideAccess: false, user: manager.user }).catch(() => undefined)],
      ['Local API under access control, duplicate', () => app.payload.duplicate({ id: roles.admin, collection: 'roles', data: { key: 'copy', label: 'Copy' } as never, overrideAccess: false, user: manager.user }).catch(() => undefined)],
    ]
    for (const [label, attempt] of attempts) {
      await attempt()
      expect(await capabilitiesOf(plain.id), label).toEqual(['posts:read'])
      expect(await capabilitiesOf(roles.admin), label).toEqual(['*'])
      expect(await keys(), label).toEqual(before)
    }
  })

  it('lets the manager copy a role that contains only what they hold', async () => {
    const copy = await rest(app, 'POST', `/roles/${plain.id}/duplicate`, { body: { key: 'plain-copy', label: 'Plain copy' }, token: manager.token })
    expect([200, 201]).toContain(copy.status)
    expect(await capabilitiesOf(copy.json.doc.id)).toEqual(['posts:read'])
  })

  it('does not show what a role contains to a user who may not read it', async () => {
    const low = await createActor(app)
    const list = await rest(app, 'GET', '/roles?limit=100&select[capabilities]=true&select[key]=true', { token: low.token })
    expect(list.status).toBe(200)
    for (const role of list.json.docs as Doc[]) {
      expect(role.capabilities ?? null).toBeNull()
    }
    expect((await rest(app, 'GET', `/roles/${roles.admin}`, { token: low.token })).json.capabilities ?? null).toBeNull()
    for (const query of ['where[capabilities][equals]=*', 'where[capabilities][in]=posts:delete']) {
      const filtered = await rest(app, 'GET', `/roles?limit=100&${query}`, { token: low.token })
      const all = (await app.payload.count({ collection: 'roles' })).totalDocs
      // Refused, or answered as if the constraint were not there: either way the
      // answer does not depend on what the roles contain.
      expect(refused(filtered) || [0, all].includes((filtered.json.docs ?? []).length), query).toBe(true)
    }
    // A sorted list always depends on the field, so sorting has to be refused.
    for (const sort of ['capabilities', '-capabilities']) {
      expect(refused(await rest(app, 'GET', `/roles?limit=100&sort=${sort}`, { token: low.token })), sort).toBe(true)
    }
    expect(Boolean((await graphql(app, '{ Roles(sort: "-capabilities") { docs { key } } }', low.token)).errors?.length)).toBe(true)
    const gql = await graphql(app, '{ Roles(limit: 100) { docs { key capabilities } } }', low.token)
    for (const role of gql.data?.Roles?.docs ?? []) {
      expect(role.capabilities ?? null).toBeNull()
    }
    // The roles of the user's own document, populated.
    const me = await rest(app, 'GET', `/users/${low.id}?depth=2`, { token: low.token })
    for (const role of me.json.roles ?? []) {
      expect(typeof role === 'object' ? (role.capabilities ?? null) : null).toBeNull()
    }
  })
})

describe('writing a grant outside what the writer manages and holds', () => {
  /** Manages grants in team A, and holds `posts:read` there. */
  let manager: Actor
  let holder: Actor
  let small: Doc, large: Doc, inB: Doc
  const grants = async () => ((await app.payload.find({ collection: 'permission-grants', depth: 0, pagination: false })).docs as unknown as Doc[])
    .map((doc) => `${doc.id}:${String(doc.scope.value)}:${[...(doc.capabilities ?? [])].sort().join(',')}`)
    .sort()

  beforeAll(async () => {
    manager = await createActor(app)
    holder = await createActor(app)
    await grant(app, manager, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants', 'posts:read'] })
    small = (await grant(app, holder, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })) as Doc
    large = (await grant(app, { id: owner.id }, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read', 'posts:delete'] })) as Doc
    inB = (await grant(app, holder, { id: teamB.id, collection: 'teams' }, { capabilities: ['posts:read'] })) as Doc
  })

  it('is refused for every operation that writes a grant', async () => {
    const to = (team: Doc, capabilities: string[]) => ({
      capabilities,
      holder: { relationTo: 'users', value: manager.id },
      scope: { relationTo: 'teams', value: team.id },
    })
    const before = await grants()
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['create in a scope not managed', () => rest(app, 'POST', '/permission-grants', { body: to(teamB, ['posts:read']), token: manager.token })],
      ['create with more than held', () => rest(app, 'POST', '/permission-grants', { body: to(teamA, ['posts:delete']), token: manager.token })],
      ['create with a role that contains more', () => rest(app, 'POST', '/permission-grants', { body: { ...to(teamA, []), roles: [roles.editor] }, token: manager.token })],
      ['update: move to a scope not managed', () => rest(app, 'PATCH', `/permission-grants/${small.id}`, { body: { scope: { relationTo: 'teams', value: teamB.id } }, token: manager.token })],
      ['update: more than held', () => rest(app, 'PATCH', `/permission-grants/${small.id}`, { body: { capabilities: ['posts:read', 'posts:delete'] }, token: manager.token })],
      ['update of a grant in a scope not managed', () => rest(app, 'PATCH', `/permission-grants/${inB.id}`, { body: { capabilities: [] }, token: manager.token })],
      ['bulk update', () => rest(app, 'PATCH', `/permission-grants?${every}`, { body: { capabilities: ['posts:read', 'posts:delete'] }, token: manager.token })],
      ['duplicate of a grant in a scope not managed', () => rest(app, 'POST', `/permission-grants/${inB.id}/duplicate`, { body: {}, token: manager.token })],
      ['duplicate of a grant that contains more', () => rest(app, 'POST', `/permission-grants/${large.id}/duplicate`, { body: {}, token: manager.token })],
      ['duplicate into a scope not managed', () => rest(app, 'POST', `/permission-grants/${small.id}/duplicate`, { body: { scope: { relationTo: 'teams', value: teamB.id } }, token: manager.token })],
      ['delete in a scope not managed', () => rest(app, 'DELETE', `/permission-grants/${inB.id}`, { token: manager.token })],
      ['GraphQL create', () => graphql(app, `mutation { createPermissionGrant(data: { capabilities: ["posts:read"], holder: { relationTo: users, value: ${gid(manager.id)} }, scope: { relationTo: teams, value: ${gid(teamB.id)} } }) { id } }`, manager.token)],
      ['GraphQL update', () => graphql(app, `mutation { updatePermissionGrant(id: ${gid(small.id)}, data: { capabilities: ["posts:read", "posts:delete"] }) { id } }`, manager.token)],
      ['GraphQL duplicate', () => graphql(app, `mutation { duplicatePermissionGrant(id: ${gid(large.id)}, data: {}) { id } }`, manager.token)],
      ['Local API under access control, update', () => app.payload.update({ id: small.id, collection: 'permission-grants', data: { capabilities: ['posts:delete'] }, overrideAccess: false, user: manager.user }).catch(() => undefined)],
      ['Local API under access control, duplicate', () => app.payload.duplicate({ id: large.id, collection: 'permission-grants', overrideAccess: false, user: manager.user }).catch(() => undefined)],
    ]
    for (const [label, attempt] of attempts) {
      await attempt()
      expect(await grants(), label).toEqual(before)
    }
  })

  it('lets the manager copy and delete within what they manage and hold, and no further in bulk', async () => {
    const copy = await rest(app, 'POST', `/permission-grants/${small.id}/duplicate`, { body: {}, token: manager.token })
    expect([200, 201]).toContain(copy.status)
    const bulk = await rest(app, 'DELETE', `/permission-grants?${every}`, { token: manager.token })
    // The grants of team A that were there, and the copy.
    expect(bulk.json.docs.length).toBeGreaterThanOrEqual(3)
    // Every grant of a team is gone except the one in team B, the manager's own included.
    const left = await app.payload.find({
      collection: 'permission-grants',
      depth: 0,
      pagination: false,
      where: { 'scope.relationTo': { equals: 'teams' } },
    })
    expect(ids(left.docs)).toEqual([String(inB.id)])
  })

  it('does not show a grant of another scope through any way of reading', async () => {
    const reader = await createActor(app)
    await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['permissions:manage-grants'] })
    const list = await rest(app, 'GET', '/permission-grants?limit=100', { token: reader.token })
    expect(ids(list.json.docs)).not.toContain(String(inB.id))
    expect(refused(await rest(app, 'GET', `/permission-grants/${inB.id}`, { token: reader.token }))).toBe(true)
    expect((await rest(app, 'GET', '/permission-grants/count', { token: reader.token })).json.totalDocs).toBe(list.json.docs.length)
    const gql = await graphql(app, '{ PermissionGrants(limit: 100) { docs { id } } }', reader.token)
    expect(ids(gql.data?.PermissionGrants?.docs ?? [])).not.toContain(String(inB.id))
  })
})

describe('what stays as it is when a document moves', () => {
  it('leaves the versions from its time in a scope readable to the readers of that scope', async () => {
    // A version is a copy of the document as it was, with the scope it was in. Who
    // could read the document then can read that copy afterwards, and nobody else.
    const reader = await createActor(app)
    await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
    const moved = await create('posts', { _status: 'published', team: teamA.id, title: 'while in A' })
    await app.payload.update({ id: moved.id, collection: 'posts', data: { team: teamB.id, title: 'now in B' } })
    expect(refused(await rest(app, 'GET', `/posts/${moved.id}`, { token: reader.token }))).toBe(true)
    const versions = await rest(app, 'GET', `/posts/versions?limit=100&where[parent][equals]=${moved.id}`, { token: reader.token })
    expect(versions.status).toBe(200)
    expect((versions.json.docs as Doc[]).map((version) => version.version.title)).toEqual(['while in A'])
  })
})

describe('locking a document the user may not update', () => {
  it('is refused over REST and GraphQL, for a role, a grant and a post of another scope', async () => {
    const low = await createActor(app)
    const post = await create('posts', { _status: 'published', team: teamB.id, title: 'locked?' })
    const held = (await grant(app, owner, { id: teamB.id, collection: 'teams' }, { capabilities: ['posts:read'] })) as Doc
    const locks = async () => (await app.payload.count({ collection: 'payload-locked-documents' })).totalDocs
    for (const [relationTo, value] of [['roles', roles.admin], ['permission-grants', held.id], ['posts', post.id]] as const) {
      const response = await rest(app, 'POST', '/payload-locked-documents', {
        body: { document: { relationTo, value }, user: { relationTo: 'users', value: low.id } },
        token: low.token,
      })
      expect(response.status, relationTo).toBe(403)
    }
    await graphql(
      app,
      `mutation { createPayloadLockedDocument(data: { document: { relationTo: roles, value: ${gid(roles.admin)} }, user: { relationTo: users, value: ${gid(low.id)} } }) { id } }`,
      low.token,
    )
    expect(await locks()).toBe(0)
    expect((await rest(app, 'PATCH', `/roles/${roles.viewer}`, { body: { description: 'still editable' }, token: owner.token })).status).toBe(200)
  })
})
