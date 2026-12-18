// Runs with the build installed, on the database the old version filled. It runs twice;
// the second time (`run` is 2) it only reads.
import assert from 'node:assert/strict'

import { COLLECTIONS, decisionsOf } from './seed.mjs'
import { assertSnapshotUnchanged } from './shared.mjs'

export default async ({ payload, run, state }) => {
  if (run !== 1) {
    assert.deepEqual(await decisionsOf(payload, state.userIds), state.decisions)
    return
  }
  // Every role, grant and user of the old version reads as that version read it, and the
  // build decides the same for every user. Starting Payload with the build has run the
  // plugin's start-up again, which must not have added or changed a role.
  const count = await assertSnapshotUnchanged(payload, state.snapshot)
  assert.equal(count, COLLECTIONS.reduce((total, collection) => total + state.snapshot[collection].length, 0))
  console.log(`${count} documents of the old version read the same with the build`)
  assert.deepEqual(await decisionsOf(payload, state.userIds), state.decisions)
  assert.deepEqual((await payload.find({ collection: 'roles', sort: 'key' })).docs.map((role) => role.key), ['admin', 'editor', 'member', 'reviewer'])

  // Writes of each kind, each followed by what it must change for the user concerned.
  const { guest, writer } = state.userIds
  const decide = async () => decisionsOf(payload, state.userIds)
  // A new grant on a team: the guest reads the posts of the Web team.
  const grant = await payload.create({
    collection: 'permission-grants',
    data: { capabilities: ['posts:read'], holder: { relationTo: 'users', value: guest }, scope: { relationTo: 'teams', value: state.ids.web } },
  })
  assert.deepEqual((await decide()).guest.posts, ['Launch notes', 'Shared draft'])
  // A grant of the old version loses a capability: the guest still reads the shared post
  // and may no longer update it.
  const oldGrant = state.snapshot['permission-grants'].find((candidate) => candidate.scope.relationTo === 'posts')
  const saved = await payload.update({ id: oldGrant.id, collection: 'permission-grants', data: { capabilities: ['posts:read'] } })
  // A grant of the old version has no title until it is saved with the build.
  assert.match(saved.title, / in /)
  assert.deepEqual((await decide()).guest.mayUpdate, [])
  // A role of the old version gains a capability, and a user gets that role.
  const reviewer = state.snapshot.roles.find((candidate) => candidate.key === 'reviewer')
  await payload.update({ id: reviewer.id, collection: 'roles', data: { capabilities: ['posts:read', 'pages:read', 'pages:update'] } })
  await payload.update({ id: writer, collection: 'users', data: { roles: [reviewer.id] } })
  assert.deepEqual((await decide()).writer.pages, ['Home'])
  // A new role, and the delete of a grant.
  await payload.create({ collection: 'roles', data: { capabilities: ['reports:export'], key: 'analyst', label: 'Analyst' } })
  await payload.delete({ id: grant.id, collection: 'permission-grants' })
  assert.deepEqual((await decide()).guest.posts, ['Shared draft'])
  await payload.delete({ collection: 'roles', where: { key: { equals: 'analyst' } } })
  state.decisions = await decide()
}
