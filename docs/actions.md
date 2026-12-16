# Actions of your own: publishing on a collection with drafts

`perms.crud` checks `read`, `create`, `update` and `delete`. Any other action you declare, such as `publish`, is a capability with no operation behind it, and your code decides where it is asked. This page shows one such action in full, because Payload has several routes to a published document and an access function sees only some of them.

The page assumes a permissions object named `perms`, made with `definePermissions` as in the [README](https://github.com/xtr-dev/payload-permissions/blob/main/README.md#quick-start). The code is compiled, and run by `tests/publishRecipe.spec.ts`.

## Contents

- [What the rule is](#what-the-rule-is)
- [Publishing on a collection with drafts](#publishing-on-a-collection-with-drafts)
- [Why the access function is not enough](#why-the-access-function-is-not-enough)
- [What to check in your own application](#what-to-check-in-your-own-application)

## What the rule is

An article has drafts (`versions: { drafts: true }`). A holder of `articles:update` may save a draft. Changing the published article needs `articles:publish` as well. Both capabilities can be held everywhere or in one team, as any capability.

Payload keeps a draft as a version next to the published document. A draft save leaves the published document alone, so a user who can only save drafts changes nothing that a visitor reads.

The definition declares the action and the scope:

```ts
export const perms = definePermissions({
  collections: {
    articles: { actions: ['read', 'create', 'update', 'delete', 'publish'], scopedBy: { team: 'team' } },
  },
  scopes: { team: { collection: 'teams' } },
})
```

## Publishing on a collection with drafts

The collection asks `articles:publish` in two places: in its `update` access, and in a `beforeOperation` hook.

```ts
// src/collections/Articles.ts
import type { CollectionBeforeOperationHook, CollectionConfig } from 'payload'

import { APIError } from 'payload'

import { perms } from '../permissions'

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
```

A user without `articles:publish` who tries to publish gets `403`. Over REST the access function answers first, with Payload's `You are not allowed to perform this action.` The hook's message is what the user gets for a save that names no status, a bulk update and a restore.

## Why the access function is not enough

- **The Publish button.** The admin panel asks update access twice for a document: once with the data of the form, and once with `_status: 'published'`. The second answer decides whether the Publish button is shown. This is what Payload 3.94 and 3.96 do. `POST /api/articles/access/<id>` gives the same answers there when the body holds the data, and ignores the body on 3.67.0. An access function that looks at `data._status` therefore hides the button from a user who can only save drafts.
- **A save that names no status.** `PATCH /api/articles/<id>` without `?draft=true` writes to the published document, with or without `_status` in the data. The access function sees no status in that data and allows it. The hook looks at the `draft` argument of the operation.
- **Unpublishing.** `_status: 'draft'` in a save that is not a draft save takes the article offline. The hook treats it like any other write to the published document.
- **A bulk update.** An update with a `where` has no document id. The hook does not know which articles it will reach, so it asks for `articles:publish` everywhere.
- **A version restore.** Restoring a version writes that version over the published document. Payload gives update access no data for a restore. In the hook, `args.id` of a `restoreVersion` operation is the id of the version, and the article is the version's `parent`.
- **`overrideAccess`.** The Local API passes `true` unless the caller passes `false`. REST and GraphQL leave it `undefined`. A hook that tests `overrideAccess === false` skips every REST request, so the hook tests whether the value is truthy.

## What to check in your own application

- **Other code that reads the document.** A page, a price calculation or an email that reads the article with `draft: true` shows the draft. Read without `draft` where the published text is meant.
- **Scheduled publishing.** Payload runs it as a job, later, with access overridden. The hook does not check it. Who may schedule is decided by who may write the schedule.
- **Create.** A user who may create an article can create it as published. Ask for `articles:publish` in `create` access in the same way if that should need the capability.
- **Autosave.** An autosave is a draft save and passes.
