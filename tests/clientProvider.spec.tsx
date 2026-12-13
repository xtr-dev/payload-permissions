// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { PermissionsSnapshot } from '../src/exports/client.js'

import { PermissionsProvider, usePermissions } from '../src/exports/client.js'

// Tells React that state updates in this file happen inside `act`.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const snapshotOf = (global: string[], id: null | number = 1): PermissionsSnapshot => ({
  global,
  scopes: {},
  scopeTypes: {},
  superUser: false,
  user: id === null ? null : { id, collection: 'users' },
})

let refresh: () => Promise<void>
const Probe = () => {
  const permissions = usePermissions()
  refresh = permissions.refresh
  return <output>{JSON.stringify({ global: permissions.snapshot.global, loading: permissions.loading })}</output>
}

const mount = async (initial?: PermissionsSnapshot) => {
  const container = document.createElement('div')
  const root = createRoot(container)
  const render = (next?: PermissionsSnapshot) =>
    // The async form of `act`, which also waits for the fetch that the provider starts.
    act(() => {
      root.render(
        <PermissionsProvider initial={next}>
          <Probe />
        </PermissionsProvider>,
      )
      return Promise.resolve()
    })
  await render(initial)
  return { read: () => JSON.parse(container.textContent ?? '{}'), render }
}

afterEach(() => vi.unstubAllGlobals())

describe('PermissionsProvider in the browser', () => {
  it('takes over a new initial snapshot, as a later server render passes one after a login', async () => {
    const fetched = vi.fn()
    vi.stubGlobal('fetch', fetched)
    const { read, render } = await mount(snapshotOf([], null))
    expect(read()).toEqual({ global: [], loading: false })
    await render(snapshotOf(['posts:read']))
    expect(read()).toEqual({ global: ['posts:read'], loading: false })
    expect(fetched).not.toHaveBeenCalled()
  })

  it('keeps what refresh fetched while the server passes the same snapshot again', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(snapshotOf(['posts:update'])))))
    const initial = snapshotOf(['posts:read'])
    const { read, render } = await mount(initial)
    await act(() => refresh())
    expect(read().global).toEqual(['posts:update'])
    await render(initial)
    expect(read().global).toEqual(['posts:update'])
  })

  it('asks the endpoint once when no snapshot was passed, and holds nothing when it fails', async () => {
    const fetched = vi.fn(() => Promise.resolve(Response.json(snapshotOf(['reports:export']))))
    vi.stubGlobal('fetch', fetched)
    const { read } = await mount()
    expect(fetched).toHaveBeenCalledTimes(1)
    expect(fetched).toHaveBeenCalledWith('/api/permissions/me', { credentials: 'include' })
    expect(read()).toEqual({ global: ['reports:export'], loading: false })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('', { status: 500 }))))
    await act(() => refresh())
    expect(read().global).toEqual([])
  })
})
