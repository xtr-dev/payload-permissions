import type { CollectionBeforeOperationHook, PayloadRequest, Where } from 'payload'

import { QueryError } from 'payload'

/**
 * A query can tell its sender about documents and fields they cannot read. Sorting
 * comments by `post.title` puts them in the order of titles the reader may not see,
 * and a filter on `post.title` says which comments belong to a post with that title.
 * Payload refuses or constrains such paths itself from 3.78 on for `where`, on no
 * supported version for a `sort` through a relationship, and before 3.78 it does not
 * ask field access for `sort` at all.
 *
 * The hook built here runs before every operation that takes a query and does the same
 * on every supported version, for the collections named in `guarded`:
 *
 * - a path that names a field whose read access refuses the request is refused,
 * - a `sort` through a relationship into a guarded collection is refused unless the
 *   user reads all of that collection,
 * - a `where` through a relationship gets the constraint of the related collection's
 *   read access added, on the same related document. Through a field with many values
 *   or a join that cannot be said in a way every database adapter applies to one and
 *   the same related document, so there the path is refused.
 *
 * A refusal is Payload's own "path cannot be queried" error with status 400.
 */

type AnyField = {
  access?: { read?: (args: { req: PayloadRequest }) => unknown }
  blockReferences?: unknown[]
  blocks?: Array<{ flattenedFields?: AnyField[] }>
  collection?: string | string[]
  flattenedFields?: AnyField[]
  hasMany?: boolean
  name?: string
  relationTo?: string | string[]
  type: string
}

/** One step of a path from a document into the documents it relates to. */
type Hop = {
  /** The path of the relationship field, from the collection the query is on. */
  prefix: string
  slug: string
  /** Whether this step, or one before it, can lead to several documents. */
  toMany: boolean
}

type Resolved = { fields: Array<{ field: AnyField; path: string }>; hops: Hop[] }

const fieldsOf = (req: PayloadRequest, slug: string): AnyField[] =>
  ((req.payload.collections[slug]?.config as { flattenedFields?: AnyField[] } | undefined)?.flattenedFields ??
    [])

/** The fields a path can continue with below a field that holds other fields. */
const below = (req: PayloadRequest, field: AnyField): AnyField[] | undefined => {
  if (field.type === 'blocks') {
    const referenced = (field.blockReferences ?? []).map((reference) =>
      typeof reference === 'string'
        ? (req.payload as unknown as { blocks?: Record<string, { flattenedFields?: AnyField[] }> }).blocks?.[
            reference
          ]
        : (reference as { flattenedFields?: AnyField[] }),
    )
    return [...(field.blocks ?? []), ...referenced].flatMap((block) => block?.flattenedFields ?? [])
  }
  return field.flattenedFields
}

/**
 * Walks a dotted path through the fields of a collection and into the collections its
 * relationships point at. A segment that is not a field (a locale, `id`, a key inside
 * a JSON value) ends the walk: what is past it is not another document.
 */
const resolve = (
  req: PayloadRequest,
  slug: string,
  segments: string[],
  prefix: string[],
  toMany: boolean,
  result: Resolved,
): void => {
  let fields: AnyField[] | undefined = fieldsOf(req, slug)
  for (let index = 0; index < segments.length && fields; index++) {
    const name = segments[index]
    const candidates: AnyField[] = fields.filter((field) => field.name === name)
    if (candidates.length === 0) {
      return
    }
    const path = [...prefix, ...segments.slice(0, index + 1)].join('.')
    for (const field of candidates) {
      result.fields.push({ field, path })
    }
    // Blocks may define the same name twice. Every definition is checked above, and
    // the walk goes on through the first.
    const field: AnyField = candidates[0]
    if (field.type === 'relationship' || field.type === 'upload' || field.type === 'join') {
      const target = field.type === 'join' ? field.collection : field.relationTo
      const targets = Array.isArray(target) ? target : target ? [target] : []
      let rest = segments.slice(index + 1)
      const here = [...prefix, ...segments.slice(0, index + 1)]
      // A relationship to several collections stores `{ relationTo, value }`.
      if (Array.isArray(target) && (rest[0] === 'value' || rest[0] === 'relationTo')) {
        if (rest[0] === 'relationTo') {
          return
        }
        here.push('value')
        rest = rest.slice(1)
      }
      // The id of a related document is stored in this document.
      if (rest.length === 0 || (rest.length === 1 && rest[0] === 'id')) {
        return
      }
      const many = toMany || field.type === 'join' || Boolean(field.hasMany) || targets.length > 1
      for (const related of targets) {
        result.hops.push({ slug: related, prefix: here.join('.'), toMany: many })
        resolve(req, related, rest, here, many, result)
      }
      return
    }
    fields = below(req, field)
  }
}

/** The same constraint, said about the document a relationship field points at. */
const prefixed = (where: Where, prefix: string): Where =>
  Object.fromEntries(
    Object.entries(where).map(([key, value]) =>
      key === 'and' || key === 'or'
        ? [key, (value as Where[]).map((entry) => prefixed(entry, prefix))]
        : [`${prefix}.${key}`, value],
    ),
  ) as Where

export const queryGuard = (guarded: ReadonlySet<string>): CollectionBeforeOperationHook => {
  type Verdict = { refused: string[]; where: Where[] }

  const judge = async (
    req: PayloadRequest,
    slug: string,
    rawPath: string,
    kind: 'sort' | 'where',
    verdict: Verdict,
  ): Promise<void> => {
    let segments = rawPath.split('.')
    const lead: string[] = []
    // A query on the versions of a collection names the document's fields under
    // `version`. The hook is not told which of the two a read is for, so the prefix
    // is read as that whenever the collection has no field of that name.
    if (segments[0] === 'version' && !fieldsOf(req, slug).some((field) => field.name === 'version')) {
      lead.push('version')
      segments = segments.slice(1)
    }
    const resolved: Resolved = { fields: [], hops: [] }
    resolve(req, slug, segments, lead, false, resolved)
    for (const { field, path } of resolved.fields) {
      const read = field.access?.read
      if (read && !(await Promise.resolve(read({ req })).catch(() => false))) {
        verdict.refused.push(path)
        return
      }
    }
    for (const hop of resolved.hops) {
      if (!guarded.has(hop.slug)) {
        continue
      }
      const read = req.payload.collections[hop.slug]?.config.access?.read
      const access = read ? await Promise.resolve(read({ req })).catch(() => false) : true
      if (access === true) {
        continue
      }
      if (!access || kind === 'sort' || hop.toMany) {
        verdict.refused.push(rawPath)
        return
      }
      verdict.where.push(prefixed(access, hop.prefix))
    }
  }

  const guardWhere = async (
    req: PayloadRequest,
    slug: string,
    where: unknown,
    refused: string[],
  ): Promise<unknown> => {
    if (!where || typeof where !== 'object' || Array.isArray(where)) {
      return where
    }
    const verdict: Verdict = { refused, where: [] }
    const next: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(where)) {
      if ((key === 'and' || key === 'or') && Array.isArray(value)) {
        next[key] = await Promise.all(value.map((entry) => guardWhere(req, slug, entry, refused)))
        continue
      }
      next[key] = value
      await judge(req, slug, key, 'where', verdict)
    }
    return verdict.where.length > 0 ? { and: [next, ...verdict.where] } : next
  }

  const guardSort = async (
    req: PayloadRequest,
    slug: string,
    sort: unknown,
    refused: string[],
  ): Promise<void> => {
    const entries = (Array.isArray(sort) ? sort : [sort]).flatMap((entry) =>
      typeof entry === 'string' ? entry.split(',') : [],
    )
    for (const entry of entries) {
      const path = entry.trim().replace(/^-/, '')
      if (path) {
        await judge(req, slug, path, 'sort', { refused, where: [] })
      }
    }
  }

  return async ({ args, collection, req }) => {
    const query = args as {
      field?: unknown
      joins?: unknown
      overrideAccess?: boolean
      sort?: unknown
      where?: unknown
    }
    if (query.overrideAccess || !req) {
      return args
    }
    const slug = collection.slug
    const refused: string[] = []
    const next: Record<string, unknown> = {}
    if (query.where !== undefined) {
      next.where = await guardWhere(req, slug, query.where, refused)
    }
    if (query.sort !== undefined) {
      await guardSort(req, slug, query.sort, refused)
    }
    // `findDistinct` returns the values of one field, which can be a field of a
    // related document.
    if (typeof query.field === 'string') {
      await guardSort(req, slug, query.field, refused)
    }
    if (query.joins && typeof query.joins === 'object') {
      const joins: Record<string, unknown> = {}
      for (const [path, join] of Object.entries(query.joins)) {
        joins[path] = join
        if (!join || typeof join !== 'object') {
          continue
        }
        const resolved: Resolved = { fields: [], hops: [] }
        resolve(req, slug, path.split('.'), [], false, resolved)
        const field = resolved.fields.at(-1)?.field
        const targets = field?.type === 'join' ? ([] as string[]).concat(field.collection ?? []) : []
        const { sort, where } = join as { sort?: unknown; where?: unknown }
        // The query of a join is a query on the collection the join reads.
        for (const target of targets) {
          if (sort !== undefined) {
            await guardSort(req, target, sort, refused)
          }
          if (where !== undefined && targets.length === 1) {
            joins[path] = { ...join, where: await guardWhere(req, target, where, refused) }
          } else if (where !== undefined) {
            await guardWhere(req, target, where, refused)
          }
        }
      }
      next.joins = joins
    }
    if (refused.length > 0) {
      throw new QueryError([...new Set(refused)].map((path) => ({ path })))
    }
    return { ...args, ...next }
  }
}
