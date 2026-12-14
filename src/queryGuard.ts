import type { CollectionBeforeOperationHook, PayloadRequest, Where } from 'payload'

import { QueryError } from 'payload'

/**
 * A query can tell its sender about documents and fields they cannot read. Sorting
 * comments by `post.title` puts them in the order of titles the reader may not see,
 * and a filter on `post.title` says which comments belong to a post with that title.
 * How much of this Payload refuses or constrains itself differs per version.
 *
 * The hook built here runs before every operation that takes a query, and works the
 * same on every supported version. It does not look for things to refuse. It reads
 * the query into the one form it understands, judges that, and hands Payload the form
 * it has judged in place of what was sent:
 *
 * - `where` becomes an object of `and`, `or` and field paths. Payload accepts `AND`
 *   and `Or` as well and reads `__` in a path as a dot, so both are written the plain
 *   way here.
 * - Every path, in `where`, in `sort`, in the field of `findDistinct` and in the
 *   queries of joins, is resolved against the fields of the collection, segment by
 *   segment, through groups, tabs, arrays, blocks, relationships and joins.
 * - A path that does not resolve, an operator or a value of a kind not listed in this
 *   file, and any other shape, is refused. So is a path with a field the user may not
 *   read.
 * - Where a path goes through a relationship into another collection, the read access
 *   of that collection decides. If the user reads all of it, the path stands. If they
 *   read none of it, it is refused. If they read part of it, a `sort` is refused, and a
 *   `where` gets the collection's read constraint added on the same related document.
 *   That cannot be said for a relationship with several values, for a relationship in
 *   the rows of an array or of blocks, or for a join, so there the path is refused.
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
  hidden?: boolean
  localized?: boolean
  name?: string
  relationTo?: string | string[]
  type: string
  virtual?: boolean | string
}

/** One step of a path from a document into the documents it relates to. */
type Hop = {
  /** The path of the relationship field, from the collection the query is on. */
  prefix: string
  slug: string
  /** Whether this step, or one before it, can lead to several documents. */
  toMany: boolean
}

/** A path, resolved: every field it names and every collection it goes into. */
type Chain = {
  fields: AnyField[]
  hops: Hop[]
  /** The field the path ends at. None when it ends at an id or at the type of a block. */
  leaf?: AnyField
  /** Fields that stand for another path, which the path was resolved as. */
  replaced?: AnyField[]
}

type Kind = 'sort' | 'where'

/** The operators of Payload's query language. */
const OPERATORS = new Set([
  'all',
  'contains',
  'equals',
  'exists',
  'greater_than',
  'greater_than_equal',
  'in',
  'intersects',
  'less_than',
  'less_than_equal',
  'like',
  'near',
  'not_equals',
  'not_in',
  'not_like',
  'within',
])

/** The keys of the query of one join. */
const JOIN_KEYS = new Set(['count', 'limit', 'page', 'sort', 'where'])

/** Field types that hold one value, or a list of plain values, and nothing below them. */
const VALUE_TYPES = new Set([
  'checkbox',
  'code',
  'date',
  'email',
  'number',
  'point',
  'radio',
  'select',
  'text',
  'textarea',
])

/**
 * How many copies of read constraints one query may get. Each copy is a join on the
 * SQL adapters, and SQLite stops at 200 tables in one statement.
 */
const MAX_CONSTRAINTS = 8

/**
 * How many times the conditions of one query may step into a collection the user reads
 * in part. Newer Payload versions add the read constraint of the related collection to
 * every such condition themselves, with two joins each on the SQL adapters, and SQLite
 * stops at 64 tables in one join.
 */
const MAX_PARTIAL_STEPS = 20

/** How many times a path may be rewritten by fields that stand for another path. */
const MAX_VIRTUAL_STEPS = 4

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

const isPlainValue = (value: unknown): boolean =>
  value === null || ['boolean', 'number', 'string', 'undefined'].includes(typeof value) || value instanceof Date

/** The value of a relationship to several collections: `{ relationTo, value }`. */
const isRelationValue = (value: unknown): boolean =>
  isPlainObject(value) &&
  Object.keys(value).length === 2 &&
  typeof value.relationTo === 'string' &&
  isPlainValue(value.value)

/** Numbers, and lists of them to any depth: the coordinates of a shape. */
const isCoordinates = (value: unknown): boolean =>
  typeof value === 'number' || (Array.isArray(value) && value.every(isCoordinates))

/**
 * Whether the value of an operator is of a kind this guard knows to be only a value.
 * An object could be read as a query of its own by Payload or by a database adapter,
 * so the two objects with a meaning are named and every other one is refused.
 */
const isOperatorValue = (operator: string, value: unknown, leaf: AnyField | undefined): boolean => {
  if (isPlainValue(value)) {
    return true
  }
  if (Array.isArray(value)) {
    return value.every((entry) => isPlainValue(entry) || isRelationValue(entry))
  }
  if ((operator === 'equals' || operator === 'not_equals') && isRelationValue(value)) {
    return true
  }
  return (
    (operator === 'within' || operator === 'intersects') &&
    leaf?.type === 'point' &&
    isPlainObject(value) &&
    Object.keys(value).every((key) => key === 'type' || key === 'coordinates') &&
    typeof value.type === 'string' &&
    isCoordinates(value.coordinates)
  )
}

type Entity = { config: { flattenedFields?: AnyField[]; versions?: unknown } }

const collectionOf = (req: PayloadRequest, slug: string): Entity | undefined =>
  req.payload.collections[slug] as unknown as Entity | undefined

const fieldsOf = (req: PayloadRequest, slug: string): AnyField[] =>
  collectionOf(req, slug)?.config.flattenedFields ?? []

/**
 * The fields of a version of a document, as Payload stores one: the document under
 * `version`, the document it is a version of under `parent`, and what Payload records
 * about the version itself.
 */
const versionFieldsOf = (req: PayloadRequest, slug: string): AnyField[] | undefined =>
  collectionOf(req, slug)?.config.versions
    ? [
        { name: 'parent', type: 'relationship', relationTo: slug },
        { name: 'version', type: 'group', flattenedFields: fieldsOf(req, slug) },
        { name: 'createdAt', type: 'date' },
        { name: 'updatedAt', type: 'date' },
        { name: 'latest', type: 'checkbox' },
        { name: 'autosave', type: 'checkbox' },
        { name: 'snapshot', type: 'checkbox' },
        { name: 'publishedLocale', type: 'text' },
      ]
    : undefined

/** The field lists of the blocks a blocks field can hold. */
const blocksOf = (req: PayloadRequest, field: AnyField): AnyField[][] => {
  const known = (req.payload as unknown as { blocks?: Record<string, { flattenedFields?: AnyField[] }> }).blocks
  const referenced = (field.blockReferences ?? []).map((reference) =>
    typeof reference === 'string' ? known?.[reference] : (reference as { flattenedFields?: AnyField[] }),
  )
  return [...(field.blocks ?? []), ...referenced].map((block) => block?.flattenedFields ?? [])
}

/**
 * Resolves the segments of a path against a list of fields. The answer is every way
 * the path can be read, which is more than one only where two blocks of a blocks field
 * define the same name. No answer means that the path is not one this guard knows.
 */
const resolve = (
  req: PayloadRequest,
  fields: AnyField[],
  segments: string[],
  prefix: string[],
  toMany: boolean,
  /** Inside the rows of a blocks field, where a row has a type as well as an id. */
  inBlock: boolean,
): Chain[] => {
  const [name, ...rest] = segments
  if (name === undefined || name === '') {
    return []
  }
  const field = fields.find((candidate) => candidate.name === name)
  if (!field) {
    // The id of the document or of a row, and the type of a block.
    const known = name === 'id' || (inBlock && (name === 'blockType' || name === 'blockName'))
    return known && rest.length === 0 ? [{ fields: [], hops: [] }] : []
  }
  const here = [...prefix, name]
  let below = rest
  // A localized field may be followed by the locale to read.
  const locales = (req.payload.config.localization as { localeCodes?: string[] } | false | undefined) || undefined
  if (field.localized && below[0] !== undefined && locales?.localeCodes?.includes(below[0])) {
    here.push(below[0])
    below = below.slice(1)
  }
  const through = (chains: Chain[]): Chain[] =>
    chains.map((chain) => ({ ...chain, fields: [field, ...chain.fields] }))

  switch (field.type) {
    case 'array':
      return through(resolve(req, field.flattenedFields ?? [], below, here, true, false))
    case 'blocks':
      return through(blocksOf(req, field).flatMap((block) => resolve(req, block, below, here, true, true)))
    case 'group':
    case 'tab':
      return through(resolve(req, field.flattenedFields ?? [], below, here, toMany, false))
    case 'join': {
      // A join reads documents of another collection, also when the path ends at it:
      // the filter then asks which documents point here.
      if (typeof field.collection !== 'string') {
        return []
      }
      const hop: Hop = { slug: field.collection, prefix: here.join('.'), toMany: true }
      const target = below.length === 0 ? ['id'] : below
      return through(
        resolve(req, fieldsOf(req, field.collection), target, here, true, false).map((chain) => ({
          ...chain,
          hops: [hop, ...chain.hops],
        })),
      )
    }
    case 'json':
    case 'richText':
      // What follows is a path inside the stored value.
      return below.every((segment) => /^\w+$/.test(segment)) ? [{ fields: [field], hops: [], leaf: field }] : []
    case 'relationship':
    case 'upload': {
      // A relationship to several collections stores `{ relationTo, value }`, and
      // Payload has no query through it.
      if (typeof field.relationTo !== 'string') {
        const stored = below.length === 0 || (below.length === 1 && ['relationTo', 'value'].includes(below[0]))
        return stored ? [{ fields: [field], hops: [], leaf: field }] : []
      }
      // The id of the related document is stored in this document.
      if (below.length === 0 || (below.length === 1 && below[0] === 'id')) {
        return [{ fields: [field], hops: [], leaf: field }]
      }
      const many = toMany || Boolean(field.hasMany)
      const hop: Hop = { slug: field.relationTo, prefix: here.join('.'), toMany: many }
      return through(
        resolve(req, fieldsOf(req, field.relationTo), below, here, many, false).map((chain) => ({
          ...chain,
          hops: [hop, ...chain.hops],
        })),
      )
    }
    default:
      return VALUE_TYPES.has(field.type) && below.length === 0 ? [{ fields: [field], hops: [], leaf: field }] : []
  }
}

/**
 * A field can stand for a field of a related document (`virtual: 'post.title'`).
 * Payload replaces its name in a path by that path after this hook has run, so the
 * same is done here and the result is what gets judged. No answer means the path
 * keeps naming such fields after several rounds.
 */
const withoutVirtualFields = (
  req: PayloadRequest,
  tree: AnyField[],
  path: string[],
): { replaced: AnyField[]; segments: string[] } | undefined => {
  let segments = path
  const replaced: AnyField[] = []
  for (let round = 0; round <= MAX_VIRTUAL_STEPS; round++) {
    let fields: AnyField[] | undefined = tree
    let found = false
    for (let index = 0; index < segments.length && fields; index++) {
      const field: AnyField | undefined = fields.find((candidate) => candidate.name === segments[index])
      if (!field) {
        break
      }
      if (typeof field.virtual === 'string') {
        segments = [...segments.slice(0, index), ...field.virtual.split('.'), ...segments.slice(index + 1)]
        replaced.push(field)
        found = true
        break
      }
      fields =
        field.flattenedFields ??
        ((field.type === 'relationship' || field.type === 'upload') && typeof field.relationTo === 'string'
          ? fieldsOf(req, field.relationTo)
          : undefined)
    }
    if (!found) {
      return { replaced, segments }
    }
  }
  return undefined
}

/** The same constraint, said about the document a relationship field points at. */
const prefixed = (where: Where, prefix: string): Where =>
  Object.fromEntries(
    Object.entries(where).map(([key, value]) =>
      ['and', 'or'].includes(key.toLowerCase()) && Array.isArray(value)
        ? [key.toLowerCase(), (value).map((entry) => prefixed(entry, prefix))]
        : [`${prefix}.${key.replace(/__/g, '.')}`, value],
    ),
  ) as Where

/** A refusal: the path that cannot be queried. */
class Refusal extends Error {
  constructor(readonly path: string) {
    super(path)
  }
}

/** Read constraints that a part of a `where` needs, by their text so that equal ones are one. */
type Needs = Map<string, Where>

export const queryGuard = (): CollectionBeforeOperationHook => {
  /** What one request is asked while one query is judged. */
  type Context = {
    /** The read access of the collections met so far. */
    access: Map<string, unknown>
    constraints: number
    /** Steps of conditions into collections the user reads in part, so far. */
    partialSteps: number
    req: PayloadRequest
    showHiddenFields: boolean
  }

  const readAccess = async (context: Context, slug: string): Promise<unknown> => {
    if (!context.access.has(slug)) {
      const read = context.req.payload.collections[slug]?.config.access?.read
      context.access.set(
        slug,
        read ? await Promise.resolve(read({ req: context.req })).catch(() => false) : Boolean(context.req.user),
      )
    }
    return context.access.get(slug)
  }

  /**
   * Resolves a path in a collection: against its fields and, where it keeps versions,
   * against the fields of a version. The hook is not told whether a read is for
   * documents or for their versions, so a path is judged in every way it can be read.
   */
  const chainsOf = (context: Context, slug: string, path: string): Chain[] =>
    [fieldsOf(context.req, slug), versionFieldsOf(context.req, slug)].flatMap((tree) => {
      if (!tree) {
        return []
      }
      const real = withoutVirtualFields(context.req, tree, path.split('.'))
      return real
        ? resolve(context.req, tree, real.segments, [], false, false).map((chain) => ({
            ...chain,
            replaced: real.replaced,
          }))
        : []
    })

  /**
   * Judges one path. Throws when it is refused. For a `where`, adds the constraints
   * the path needs to `needs`.
   */
  const judge = async (
    context: Context,
    slug: string,
    path: string,
    kind: Kind,
    needs: Needs,
  ): Promise<Chain[]> => {
    // `_id` is how the id is called in MongoDB, and Payload reads it as `id`.
    const chains = path === '_id' ? [{ fields: [], hops: [] }] : chainsOf(context, slug, path)
    if (chains.length === 0) {
      throw new Refusal(path)
    }
    for (const chain of chains) {
      for (const field of [...(chain.replaced ?? []), ...chain.fields]) {
        // A field that has no value in the database cannot be asked about. One that
        // stands for another path has been replaced by it, unless it is somewhere
        // Payload does not replace it either.
        const computed = field.virtual !== undefined && field.virtual !== false && !chain.replaced?.includes(field)
        if (computed || (field.hidden && !context.showHiddenFields)) {
          throw new Refusal(path)
        }
        const read = field.access?.read
        if (read && !(await Promise.resolve(read({ req: context.req })).catch(() => false))) {
          throw new Refusal(path)
        }
      }
      for (const hop of chain.hops) {
        const access = await readAccess(context, hop.slug)
        if (access === true) {
          continue
        }
        if (!isPlainObject(access) || kind === 'sort' || hop.toMany) {
          throw new Refusal(path)
        }
        context.partialSteps += 1
        if (context.partialSteps > MAX_PARTIAL_STEPS) {
          throw new Refusal(path)
        }
        const constraint = prefixed(access as Where, hop.prefix)
        needs.set(JSON.stringify(constraint), constraint)
      }
    }
    return chains
  }

  /** Puts the constraints a part of a `where` needs on that part. */
  const attach = (context: Context, where: Where, needs: Needs, path: string): Where => {
    if (needs.size === 0) {
      return where
    }
    context.constraints += needs.size
    if (context.constraints > MAX_CONSTRAINTS) {
      throw new Refusal(path)
    }
    return { and: [where, ...needs.values()] }
  }

  /**
   * Reads a `where` into the plain form and judges every path in it. The constraints
   * it needs are returned next to it and put on by the caller, as far up as they can
   * go: all conditions of an object and all entries of an `and` must hold together, so
   * what one of them needs can be asked once for all. Of the entries of an `or`, only
   * what every entry needs can be asked once, and the rest stays with its entry.
   */
  const guardWhere = async (
    context: Context,
    slug: string,
    where: unknown,
    at: string,
  ): Promise<{ needs: Needs; where: Where }> => {
    if (!isPlainObject(where)) {
      throw new Refusal(at)
    }
    const next: Record<string, unknown> = {}
    const needs: Needs = new Map()
    for (const [key, value] of Object.entries(where)) {
      const combinator = key.toLowerCase()
      if (combinator === 'and' || combinator === 'or') {
        // One of each in an object: `and` next to `AND` has no single plain form.
        if (!Array.isArray(value) || combinator in next) {
          throw new Refusal(key)
        }
        const entries: Array<{ needs: Needs; where: Where }> = []
        for (const entry of value) {
          entries.push(await guardWhere(context, slug, entry, key))
        }
        const shared = (text: string): boolean =>
          combinator === 'and' || entries.every((entry) => entry.needs.has(text))
        next[combinator] = entries.map((entry) => {
          const own: Needs = new Map()
          for (const [text, constraint] of entry.needs) {
            if (shared(text)) {
              needs.set(text, constraint)
            } else {
              own.set(text, constraint)
            }
          }
          return attach(context, entry.where, own, key)
        })
        continue
      }
      const path = key.replace(/__/g, '.')
      if (!isPlainObject(value) || path in next) {
        throw new Refusal(key)
      }
      const chains = await judge(context, slug, path, 'where', needs)
      for (const [operator, operand] of Object.entries(value)) {
        if (!OPERATORS.has(operator) || !chains.every((chain) => isOperatorValue(operator, operand, chain.leaf))) {
          throw new Refusal(`${path}.${operator}`)
        }
      }
      next[path] = value
    }
    return { needs, where: next as Where }
  }

  const guardedWhere = async (context: Context, slug: string, where: unknown): Promise<Where> => {
    const judged = await guardWhere(context, slug, where, 'where')
    return attach(context, judged.where, judged.needs, 'where')
  }

  /**
   * Reads a `sort` into a list of plain paths, each with a `-` in front or not, and
   * judges them. The answer has the shape that was sent, a text or a list.
   */
  const guardSort = async (
    context: Context,
    slugs: string[],
    sort: unknown,
  ): Promise<string | string[] | undefined> => {
    const sent: unknown[] = Array.isArray(sort) ? sort : [sort]
    const entries: string[] = []
    for (const part of sent) {
      if (typeof part !== 'string') {
        throw new Refusal('sort')
      }
      for (const piece of part.split(',')) {
        const entry = piece.trim()
        // `sort=` and a comma too many name nothing.
        if (entry === '') {
          continue
        }
        const descending = entry.startsWith('-')
        const path = (descending ? entry.slice(1) : entry).replace(/__/g, '.')
        for (const slug of slugs) {
          await judge(context, slug, path, 'sort', new Map())
        }
        entries.push(`${descending ? '-' : ''}${path}`)
      }
    }
    if (entries.length === 0) {
      return undefined
    }
    return Array.isArray(sort) ? entries : entries.join(',')
  }

  /**
   * The queries of joins: each is a query on the collection the join reads, which no
   * hook of that collection sees.
   */
  const guardJoins = async (context: Context, slug: string, joins: unknown): Promise<unknown> => {
    if (joins === false || joins === undefined || joins === null) {
      return joins
    }
    if (!isPlainObject(joins)) {
      throw new Refusal('joins')
    }
    const next: Record<string, unknown> = {}
    for (const [key, join] of Object.entries(joins)) {
      const path = key.replace(/__/g, '.')
      const collections = ([] as string[]).concat(joinAt(context.req, slug, path)?.collection ?? [])
      if (collections.length === 0) {
        throw new Refusal(`joins.${key}`)
      }
      if (join === false) {
        next[path] = false
        continue
      }
      if (!isPlainObject(join) || Object.keys(join).some((name) => !JOIN_KEYS.has(name))) {
        throw new Refusal(`joins.${key}`)
      }
      const judged: Record<string, unknown> = { ...join }
      if (join.sort !== undefined && join.sort !== null) {
        judged.sort = await guardSort(context, collections, join.sort)
      }
      if (join.where !== undefined && join.where !== null) {
        if (collections.length === 1) {
          judged.where = await guardedWhere(context, collections[0], join.where)
        } else {
          // A join over several collections has one query for all of them. It is
          // judged in each, and it cannot carry the constraint of one of them.
          for (const collection of collections) {
            const before = context.constraints
            await guardedWhere(context, collection, join.where)
            if (context.constraints !== before) {
              throw new Refusal(`joins.${key}`)
            }
          }
          judged.where = (await guardWhere(context, collections[0], join.where, 'where')).where
        }
      }
      next[path] = judged
    }
    return next
  }

  return async ({ args, collection, req }) => {
    const query = args as {
      field?: unknown
      joins?: unknown
      overrideAccess?: boolean
      showHiddenFields?: boolean
      sort?: unknown
      where?: unknown
    }
    if (query.overrideAccess || !req) {
      return args
    }
    const slug = collection.slug
    const context: Context = {
      access: new Map(),
      constraints: 0,
      partialSteps: 0,
      req,
      showHiddenFields: Boolean(query.showHiddenFields),
    }
    const next: Record<string, unknown> = {}
    try {
      if (query.where !== undefined && query.where !== null) {
        next.where = await guardedWhere(context, slug, query.where)
      }
      if (query.sort !== undefined && query.sort !== null && query.sort !== '') {
        next.sort = await guardSort(context, [slug], query.sort)
      }
      // `findDistinct` returns the values of one field, which can be a field of a
      // related document. It is judged like a sort: nothing can be added to it.
      if (query.field !== undefined) {
        if (typeof query.field !== 'string' || query.field.startsWith('-') || query.field.includes(',')) {
          throw new Refusal('field')
        }
        next.field = await guardSort(context, [slug], query.field)
        if (next.field === undefined) {
          throw new Refusal('field')
        }
      }
      if (query.joins !== undefined) {
        next.joins = await guardJoins(context, slug, query.joins)
      }
    } catch (error) {
      if (error instanceof Refusal) {
        throw new QueryError([{ path: error.path }])
      }
      throw error
    }
    return { ...args, ...next }
  }
}

/** The join field at a path through groups and tabs of a collection, if there is one. */
const joinAt = (req: PayloadRequest, slug: string, path: string): AnyField | undefined => {
  let fields: AnyField[] | undefined = fieldsOf(req, slug)
  let field: AnyField | undefined
  for (const segment of path.split('.')) {
    field = fields?.find((candidate) => candidate.name === segment)
    if (!field) {
      return undefined
    }
    fields = field.type === 'group' || field.type === 'tab' ? field.flattenedFields : undefined
  }
  return field?.type === 'join' ? field : undefined
}
