/**
 * The second React code block of README.md ("Admin panel and client-side checks"), so
 * that the type-check covers it. Only the import paths differ from the README.
 * tests/client.spec.tsx and tests/clientProvider.spec.tsx render the provider and the hook.
 */
'use client'

import type { InferCapability } from '../../../src/index.js'

import { usePermissions } from '../../../src/exports/client.js'

// A type import, unlike in page.tsx, so that the server code stays out of the browser bundle.
import type { perms } from '../readme.js'

type Capability = InferCapability<typeof perms>

export const Toolbar = () => {
  const { has } = usePermissions<Capability>()
  // Display only. The endpoint behind the button checks `perms.has` again.
  return has('reports:export') ? <button type="button">Export</button> : null
}
