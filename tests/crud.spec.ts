import type { Access, Payload } from 'payload'

import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import { BasePayload, buildConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { definePermissions, permissionsPlugin } from '../src/index.js'

type Doc = { id: number | string } & Record<string, any>

/**
 * The access functions of `perms.crud(slug)`, asked directly. It runs in a file of its
 * own because it starts a Payload instance of its own, and the MongoDB adapter of the
 * oldest supported Payload cannot hold two in one process.
 */
describe('what crud returns', () => {
  const perms = definePermissions({
    collections: { inbox: ['create'], notes: ['read', 'archive'] },
    custom: ['reports:export'],
  })
  let payload: Payload
  let users: Record<'holder' | 'nobody' | 'wildcard', Doc>

  beforeAll(async () => {
    const config = await buildConfig({
      collections: [
        { slug: 'users', auth: true, fields: [] },
        // `delete` is written by hand: an operation that should keep another rule than
        // "closed" is overridden after the spread.
        { slug: 'inbox', access: { ...perms.crud('inbox'), delete: ({ req }) => Boolean(req.user) }, fields: [] },
        { slug: 'notes', access: perms.crud('notes'), fields: [] },
      ],
      db: testDatabaseAdapter({ name: 'undeclared-unit' }),
      plugins: [permissionsPlugin(perms)],
      secret: 'test-secret-key',
      typescript: { autoGenerate: false },
    })
    payload = await new BasePayload().init({ config })
    const user = async (name: string, capabilities: string[]) =>
      ({
        ...(await payload.create({
          collection: 'users',
          data: { capabilities, email: `${name}@example.com`, password: 'test-password' },
        })),
        collection: 'users',
      }) as Doc
    users = {
      holder: await user('holder', ['inbox:create', 'notes:read', 'notes:archive', 'reports:export']),
      nobody: await user('nobody', []),
      wildcard: await user('wildcard', ['*']),
    }
  })
  afterAll(async () => {
    const closable = payload as unknown as { destroy?: () => Promise<void> } | undefined
    await (closable?.destroy ? closable.destroy() : payload?.db.destroy?.())
  })

  const answer = (access: Access, user: Doc | null) => access({ req: { payload, user } as never })

  it('is a function for create, read, update, delete and readVersions, and for nothing else', () => {
    for (const slug of ['inbox', 'notes'] as const) {
      expect(Object.keys(perms.crud(slug)).sort()).toEqual(['create', 'delete', 'read', 'readVersions', 'update'])
    }
  })

  it('answers false for an undeclared action, also on readVersions when read is not declared', async () => {
    const inbox = perms.crud('inbox')
    for (const operation of ['read', 'update', 'delete', 'readVersions'] as const) {
      expect(await answer(inbox[operation], users.holder), operation).toBe(false)
      expect(await answer(inbox[operation], users.nobody), operation).toBe(false)
      expect(await answer(inbox[operation], null), operation).toBe(false)
      expect(await answer(inbox[operation], users.wildcard), operation).toBe(true)
    }
    expect(await answer(inbox.create, users.holder)).toBe(true)
    const notes = perms.crud('notes')
    expect(await answer(notes.read, users.holder)).toBe(true)
    expect(await answer(notes.readVersions, users.holder)).toBe(true)
    for (const operation of ['create', 'update', 'delete'] as const) {
      expect(await answer(notes[operation], users.holder), operation).toBe(false)
    }
  })

  it('leaves an operation that the host overrides after the spread to the host', async () => {
    const asNobody = { overrideAccess: false, user: users.nobody } as const
    const doc = await payload.create({ collection: 'inbox', data: {} })
    await expect(payload.find({ collection: 'inbox', ...asNobody })).rejects.toThrow(/not allowed/i)
    await expect(payload.delete({ id: doc.id, collection: 'inbox', ...asNobody })).resolves.toBeDefined()
  })

  it('leaves custom capabilities, other action names and perms.has as they are', async () => {
    const context = (user: Doc) => ({ payload, user })
    expect(await perms.has(context(users.holder), 'reports:export')).toBe(true)
    expect(await perms.has(context(users.holder), 'notes:archive')).toBe(true)
    expect(await perms.has(context(users.nobody), 'reports:export')).toBe(false)
    expect(await answer(perms.can('notes:archive'), users.holder)).toBe(true)
    expect(await answer(perms.can('notes:archive'), users.nobody)).toBe(false)
  })
})
