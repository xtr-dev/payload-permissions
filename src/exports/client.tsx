'use client'

import type { ReactNode } from 'react'

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'

import type { PermissionsSnapshot, SnapshotCheckOptions } from '../snapshot.js'

import { anonymousSnapshot, snapshotHas } from '../snapshot.js'

export type { PermissionsSnapshot, SnapshotCheckOptions }
export { snapshotHas }

export interface PermissionsContextValue<TCapability extends string = string> {
  /**
   * Whether the current user holds the capability: globally, or in what `options` names.
   * This decides what to show. The server must check again before it acts.
   */
  has: (capability: TCapability, options?: SnapshotCheckOptions) => boolean
  /** True until the first answer from the endpoint, when no initial snapshot was given. */
  loading: boolean
  /** Asks the endpoint again, for instance after login or after a grant changed. */
  refresh: () => Promise<void>
  snapshot: PermissionsSnapshot
}

const PermissionsContext = createContext<null | PermissionsContextValue>(null)

export interface PermissionsProviderProps {
  children: ReactNode
  /**
   * Where the plugin's endpoint is. Change it when the Payload API is not at `/api` or
   * the plugin's `endpoint.path` option is set.
   * @default '/api/permissions/me'
   */
  endpoint?: string
  /**
   * The snapshot from `perms.snapshot()` in a server component. With it nothing is
   * fetched until `refresh` is called; without it the provider asks the endpoint once.
   */
  initial?: PermissionsSnapshot
}

/** Makes the current user's effective capabilities available to `usePermissions`. */
export const PermissionsProvider = ({
  children,
  endpoint = '/api/permissions/me',
  initial,
}: PermissionsProviderProps) => {
  const [snapshot, setSnapshot] = useState<PermissionsSnapshot>(() => initial ?? anonymousSnapshot())
  const [loading, setLoading] = useState(initial === undefined)

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(endpoint, { credentials: 'include' })
      // A failed request leaves nothing to show: holding nothing is the safe reading.
      setSnapshot(response.ok ? ((await response.json()) as PermissionsSnapshot) : anonymousSnapshot())
    } catch {
      setSnapshot(anonymousSnapshot())
    } finally {
      setLoading(false)
    }
  }, [endpoint])

  useEffect(() => {
    if (initial === undefined) {
      void refresh()
    }
  }, [initial, refresh])

  const value = useMemo<PermissionsContextValue>(
    () => ({
      has: (capability, options) => snapshotHas(snapshot, capability, options),
      loading,
      refresh,
      snapshot,
    }),
    [snapshot, loading, refresh],
  )

  return <PermissionsContext.Provider value={value}>{children}</PermissionsContext.Provider>
}

/**
 * The current user's capabilities, from the nearest `PermissionsProvider`. Pass the
 * capability union as the type argument to have `has` reject unknown strings:
 * `usePermissions<InferCapability<typeof perms>>()`.
 */
export const usePermissions = <TCapability extends string = string>(): PermissionsContextValue<TCapability> => {
  const value = useContext(PermissionsContext)
  if (!value) {
    throw new Error('usePermissions needs a PermissionsProvider above it.')
  }
  return value as PermissionsContextValue<TCapability>
}
