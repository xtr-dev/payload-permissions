/**
 * The first React code block of README.md ("Admin panel and client-side checks"), so
 * that the type-check covers it. Only the imports differ from the README: the Payload
 * config is the dev app's, because the `@payload-config` alias exists only in a host
 * application, and `next/headers` carries the `.js` that this repository's module
 * resolution asks for.
 */
import { headers } from 'next/headers.js'
import { getPayload } from 'payload'

import config from '../../../dev/payload.config.js'
import { PermissionsProvider } from '../../../src/exports/client.js'
import { perms } from '../readme.js'
import { Report } from './Report.js'
import { Toolbar } from './Toolbar.js'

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
