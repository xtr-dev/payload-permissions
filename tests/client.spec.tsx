import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { PermissionsSnapshot } from '../src/exports/client.js'

import { PermissionsProvider, usePermissions } from '../src/exports/client.js'

const snapshot: PermissionsSnapshot = {
  global: ['reports:export'],
  scopes: { teams: { '7': ['posts:update'] } },
  scopeTypes: { team: 'teams' },
  superUser: false,
  user: { id: 1, collection: 'users' },
}

type Capability = 'posts:update' | 'reports:export'

const Probe = () => {
  const { has, loading } = usePermissions<Capability>()
  const answers = {
    exportGlobal: has('reports:export'),
    loading,
    updateAnywhere: has('posts:update', { anyScope: true }),
    updateGlobal: has('posts:update'),
    updateInOtherTeam: has('posts:update', { scope: { team: 8 } }),
    updateInTeam: has('posts:update', { scope: { team: 7 } }),
  }
  // @ts-expect-error not a capability of this application
  has('posts:delete')
  return <output>{JSON.stringify(answers)}</output>
}

const render = (initial?: PermissionsSnapshot) =>
  JSON.parse(
    renderToStaticMarkup(
      <PermissionsProvider initial={initial}>
        <Probe />
      </PermissionsProvider>,
    )
      .replace(/<\/?output>/g, '')
      .replaceAll('&quot;', '"'),
  )

describe('PermissionsProvider and usePermissions', () => {
  it('answer from the snapshot a server component passed in', () => {
    expect(render(snapshot)).toEqual({
      exportGlobal: true,
      loading: false,
      updateAnywhere: true,
      updateGlobal: false,
      updateInOtherTeam: false,
      updateInTeam: true,
    })
  })

  it('hold nothing until the endpoint has answered', () => {
    expect(render()).toEqual({
      exportGlobal: false,
      loading: true,
      updateAnywhere: false,
      updateGlobal: false,
      updateInOtherTeam: false,
      updateInTeam: false,
    })
  })

  it('refuse to work without a provider', () => {
    expect(() => renderToStaticMarkup(<Probe />)).toThrow(/PermissionsProvider/)
  })
})
