import { PermissionsProvider } from '@xtr-dev/payload-permissions/client'
import { headers } from 'next/headers.js'
import { getPayload } from 'payload'

import config, { perms } from '../../payload.config.js'
import { WhatICanDo } from './WhatICanDo.js'

/**
 * Shows the same question answered twice: on the server, where the answer counts, and
 * in the browser, where it only decides what to show.
 */
export default async function Home() {
  const payload = await getPayload({ config })
  const { user } = await payload.auth({ headers: await headers() })
  // The server-side check. `{ payload, user }` is all it needs.
  const mayExport = await perms.has({ payload, user }, 'reports:export')
  const snapshot = await perms.snapshot({ payload, user })

  return (
    <main>
      <h1>payload-permissions</h1>
      <p>
        {user ? `Logged in as ${user.email}.` : 'Not logged in.'} <a href="/admin">Open the admin panel</a>
      </p>
      <p>Server: this user {mayExport ? 'may' : 'may not'} export reports.</p>
      <PermissionsProvider initial={snapshot}>
        <WhatICanDo />
      </PermissionsProvider>
    </main>
  )
}
