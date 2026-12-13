/**
 * The two React code blocks of README.md ("Admin panel and client-side checks"), so that
 * the type-check covers them. They are one file here, so `Toolbar` comes before the page
 * that renders it. Two things differ from the README: the Payload config is the dev
 * app's, because the `@payload-config` alias exists only in a host application, and
 * `next/headers` carries the `.js` that this repository's module resolution asks for.
 * tests/client.spec.tsx renders the provider and the hook.
 */
import { headers } from 'next/headers.js'
import { getPayload } from 'payload'

import type { InferCapability } from '../../src/index.js'

import config from '../../dev/payload.config.js'
import { PermissionsProvider, usePermissions } from '../../src/exports/client.js'
import { perms } from './readme.js'

type Capability = InferCapability<typeof perms>

const Report = () => <p>The report</p>

export const Toolbar = () => {
  const { has } = usePermissions<Capability>()
  // Display only. The endpoint behind the button checks `perms.has` again.
  return has('reports:export') ? <button type="button">Export</button> : null
}

export default async function Page() {
  const payload = await getPayload({ config })
  const { user } = await payload.auth({ headers: await headers() })
  // The server-side check. This decides what the page may contain.
  const mayExport = await perms.has({ payload, user }, 'reports:export')
  const snapshot = await perms.snapshot({ payload, user })

  return (
    <PermissionsProvider initial={snapshot}>
      {mayExport ? <Report /> : null}
      <Toolbar />
    </PermissionsProvider>
  )
}
