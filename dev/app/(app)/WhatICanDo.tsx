'use client'

import type { InferCapability } from '@xtr-dev/payload-permissions'

import { usePermissions } from '@xtr-dev/payload-permissions/client'

import type { perms } from '../../payload.config.js'

type Capability = InferCapability<typeof perms>

/** Lists what the browser knows about the current user's capabilities. */
export const WhatICanDo = () => {
  const { has, snapshot } = usePermissions<Capability>()
  return (
    <section>
      <p>Browser: the export button is {has('reports:export') ? 'shown' : 'hidden'}.</p>
      <p>Posts are {has('posts:read', { anyScope: true }) ? 'listed' : 'not listed'} in the menu.</p>
      <h2>Held everywhere</h2>
      <p>{snapshot.global.join(', ') || 'Nothing'}</p>
      <h2>Held within a scope</h2>
      <ul>
        {Object.entries(snapshot.scopes).flatMap(([collection, byId]) =>
          Object.entries(byId).map(([id, capabilities]) => (
            <li key={`${collection}/${id}`}>
              {collection}/{id}: {capabilities.join(', ')}
            </li>
          )),
        )}
      </ul>
    </section>
  )
}
