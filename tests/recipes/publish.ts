/**
 * The TypeScript code block of "Publishing on a collection with drafts" in
 * docs/actions.md, so that the type-check covers it. tests/publishRecipe.spec.ts runs
 * it. When the block changes in the page, change it here too.
 */
import type { CollectionBeforeOperationHook, CollectionConfig } from 'payload'

import { APIError } from 'payload'

import { definePermissions } from '../../src/index.js'

/** The reader's `src/permissions.ts` for this recipe. */
export const perms = definePermissions({
  collections: {
    articles: { actions: ['read', 'create', 'update', 'delete', 'publish'], scopedBy: { team: 'team' } },
  },
  scopes: { team: { collection: 'teams' } },
})

// --- docs/actions.md: Publishing on a collection with drafts ------------------------

const update = perms.can('articles:update')
const updateAndPublish = perms.allOf(update, perms.can('articles:publish'))

const draftsOnlyWithoutPublish: CollectionBeforeOperationHook = async ({ args, operation, req }) => {
  if (operation !== 'update' && operation !== 'restoreVersion') {
    return args
  }
  const { id, data, draft, overrideAccess } = args as {
    data?: { _status?: unknown }
    draft?: boolean
    id?: number | string
    overrideAccess?: boolean
  }
  // The Local API passes `true` unless the caller passes `false`. REST and GraphQL
  // leave it undefined, and Payload then checks access.
  if (overrideAccess) {
    return args
  }
  // A draft save writes a version and leaves the published document as it is.
  if (draft === true && data?._status !== 'published') {
    return args
  }
  // A restore names a version. The article is that version's parent.
  let articleID = id
  if (operation === 'restoreVersion' && id !== undefined) {
    const version = await req.payload.findVersionByID({
      id: String(id),
      collection: 'articles',
      depth: 0,
      disableErrors: true,
      req,
    })
    if (!version) {
      return args
    }
    articleID = version.parent
  }
  // One article is judged in its own scopes. An update of many needs the capability
  // everywhere, because the hook does not know which articles it will reach.
  const article =
    articleID === undefined
      ? undefined
      : await req.payload.findByID({ id: articleID, collection: 'articles', depth: 0, disableErrors: true, draft: true, req })
  const where = article ? { doc: article as Record<string, unknown> } : undefined
  // Somebody who may not update at all is refused by the access function.
  if (!(await perms.has(req, 'articles:update', where ?? { anyScope: true }))) {
    return args
  }
  if (!(await perms.has(req, 'articles:publish', where))) {
    throw new APIError('You can save this article as a draft. Publishing it needs articles:publish.', 403)
  }
  return args
}

export const Articles: CollectionConfig = {
  slug: 'articles',
  access: {
    ...perms.crud('articles'),
    // The admin panel asks update access with `_status: 'published'` to decide whether
    // to show the Publish button.
    update: (args) => ((args.data as { _status?: unknown } | undefined)?._status === 'published' ? updateAndPublish(args) : update(args)),
  },
  fields: [
    { name: 'title', type: 'text' },
    { name: 'team', type: 'relationship', relationTo: 'teams' },
  ],
  hooks: { beforeOperation: [draftsOnlyWithoutPublish] },
  versions: { drafts: true },
}
