import type { CollectionAfterOperationHook, CollectionBeforeOperationHook, PayloadRequest, Where } from 'payload'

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
 * - Where a path goes through a relationship or a join into another collection, the
 *   read access of that collection decides. If the user reads all of it, the path
 *   stands. In every other case it is refused, in a `where` as in a `sort`.
 *
 * The hook never adds a condition to a query. A condition that holds a filter to the
 * related documents the user can read would have to bind the same related document as
 * the filter does, and the SQL adapters do not promise that: two conditions that end
 * in the same table of a collection (the values of a `hasMany` field, of a localized
 * field) are answered from one join of that table, whatever path led there.
 *
 * A refusal is Payload's own "path cannot be queried" error with status 400.
 *
 * The lists of join fields are checked a second time after the read (`afterOperation`):
 * see `guardJoinResults`.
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

/** One step of a path from a document into the documents it relates to: the collection it enters. */
type Hop = { slug: string }

/** A path, resolved: every field it names and every collection it goes into. */
type Chain = {
  fields: AnyField[]
  hops: Hop[]
  /** The field the path ends at. None when it ends at an id or at the type of a block. */
  leaf?: AnyField
  /** Fields that stand for another path, which the path was resolved as. */
  replaced?: AnyField[]
}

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
 * How many steps into related collections the paths of one query may take together.
 * Each step is a join on the SQL adapters, a field kept in a table of its own adds
 * another, and SQLite stops at 64 tables in one join with an error that the caller
 * would see as a 500.
 */
const MAX_STEPS = 20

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
  let below = rest
  // A localized field may be followed by the locale to read.
  const locales = (req.payload.config.localization as { localeCodes?: string[] } | false | undefined) || undefined
  if (field.localized && below[0] !== undefined && locales?.localeCodes?.includes(below[0])) {
    below = below.slice(1)
  }
  const through = (chains: Chain[]): Chain[] =>
    chains.map((chain) => ({ ...chain, fields: [field, ...chain.fields] }))

  switch (field.type) {
    case 'array':
      return through(resolve(req, field.flattenedFields ?? [], below, false))
    case 'blocks':
      return through(blocksOf(req, field).flatMap((block) => resolve(req, block, below, true)))
    case 'group':
    case 'tab':
      return through(resolve(req, field.flattenedFields ?? [], below, false))
    case 'join': {
      // A join reads documents of another collection, also when the path ends at it:
      // the filter then asks which documents point here.
      if (typeof field.collection !== 'string') {
        return []
      }
      const hop: Hop = { slug: field.collection }
      const target = below.length === 0 ? ['id'] : below
      return through(
        resolve(req, fieldsOf(req, field.collection), target, false).map((chain) => ({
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
      const hop: Hop = { slug: field.relationTo }
      return through(
        resolve(req, fieldsOf(req, field.relationTo), below, false).map((chain) => ({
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

/** A refusal: the path that cannot be queried. */
class Refusal extends Error {
  constructor(readonly path: string) {
    super(path)
  }
}

/** A join field of a collection as Payload lists it: the field and its path through groups and tabs. */
type JoinEntry = {
  field: {
    collection: string | string[]
    defaultLimit?: number
    defaultSort?: string | string[]
    on: string
    targetField?: { relationTo?: string | string[] }
    where?: Where
  }
  joinPath: string
}

type ID = number | string

/** What a join field holds in a document that was read. */
type JoinValue = { docs: unknown[]; hasNextPage?: boolean; totalDocs?: number }

/** The parts of the check on queries, for the plugin to register. */
export type QueryGuard = {
  /** Checks the lists of join fields in what a read returns. */
  afterOperation: CollectionAfterOperationHook
  /** Judges the query of an operation. Meant to be the last `beforeOperation` hook of a collection. */
  beforeOperation: CollectionBeforeOperationHook
}

export type QueryGuardOptions = {
  /**
   * Asked when the `sort` of a query is refused: whether the query may be answered
   * without that sort instead. The plugin says yes for the order of a list that the
   * admin panel has stored for the user, which nobody can unpick in the panel once
   * it is refused.
   */
  forgetSort?: (req: PayloadRequest, slug: string, sort: unknown) => Promise<boolean>
}

export const queryGuard = (options: QueryGuardOptions = {}): QueryGuard => {
  /** What one request is asked while one query is judged. */
  type Context = {
    /** The read access of the collections met so far. */
    access: Map<string, unknown>
    req: PayloadRequest
    showHiddenFields: boolean
    /** Steps into related collections that the paths of the query have taken so far. */
    steps: number
  }

  const contextOf = (req: PayloadRequest, showHiddenFields: unknown): Context => ({
    access: new Map(),
    req,
    showHiddenFields: Boolean(showHiddenFields),
    steps: 0,
  })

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
        ? resolve(context.req, tree, real.segments, false).map((chain) => ({
            ...chain,
            replaced: real.replaced,
          }))
        : []
    })

  /** Judges one path, of a `where` or of a `sort` alike. Throws when it is refused. */
  const judge = async (context: Context, slug: string, path: string): Promise<Chain[]> => {
    // `_id` is how the id is called in MongoDB, and Payload reads it as `id`.
    const chains = path === '_id' ? [{ fields: [], hops: [] }] : chainsOf(context, slug, path)
    if (chains.length === 0) {
      throw new Refusal(path)
    }
    context.steps += Math.max(...chains.map((chain) => chain.hops.length))
    if (context.steps > MAX_STEPS) {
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
      // A step into a collection stands only when the user reads all of it. Access
      // that answers with a constraint means that some documents are hidden, and
      // nothing this hook could add would keep the query away from them.
      for (const hop of chain.hops) {
        if ((await readAccess(context, hop.slug)) !== true) {
          throw new Refusal(path)
        }
      }
    }
    return chains
  }

  /** Reads a `where` into the plain form and judges every path in it. */
  const guardWhere = async (context: Context, slug: string, where: unknown, at: string): Promise<Where> => {
    if (!isPlainObject(where)) {
      throw new Refusal(at)
    }
    const next: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(where)) {
      const combinator = key.toLowerCase()
      if (combinator === 'and' || combinator === 'or') {
        // One of each in an object: `and` next to `AND` has no single plain form.
        if (!Array.isArray(value) || combinator in next) {
          throw new Refusal(key)
        }
        const entries: Where[] = []
        for (const entry of value) {
          entries.push(await guardWhere(context, slug, entry, key))
        }
        next[combinator] = entries
        continue
      }
      const path = key.replace(/__/g, '.')
      if (!isPlainObject(value) || path in next) {
        throw new Refusal(key)
      }
      const chains = await judge(context, slug, path)
      for (const [operator, operand] of Object.entries(value)) {
        if (!OPERATORS.has(operator) || !chains.every((chain) => isOperatorValue(operator, operand, chain.leaf))) {
          throw new Refusal(`${path}.${operator}`)
        }
      }
      next[path] = value
    }
    return next as Where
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
          await judge(context, slug, path)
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
   * Whether the query of a join asks for nothing: `false`, or no filter, order, page
   * or count. The REST API turns `?joins=false` into five such entries, named `0` to
   * `4` after the letters of the word, and Payload then reads every join as usual.
   */
  const asksNothing = (join: unknown): boolean =>
    join === false ||
    (isPlainObject(join) &&
      Object.entries(join).every(
        ([name, value]) => value === undefined || value === null || (name === 'count' && value === false),
      ))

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
        // A name that is no join of the collection is left out when nothing is
        // asked of it, which is what Payload does with it, and refused otherwise.
        if (asksNothing(join)) {
          continue
        }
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
        // A join over several collections has one query for all of them, so it is
        // judged in each.
        let where: undefined | Where
        for (const collection of collections) {
          where = await guardWhere(context, collection, join.where, 'where')
        }
        judged.where = where
      }
      next[path] = judged
    }
    return next
  }

  /**
   * The queries of joins as they were judged, by the object that was handed to
   * Payload. Payload writes the read constraint of the joined collection into that
   * object, and `afterOperation` needs the query without it.
   */
  const judgedJoins = new WeakMap<object, Record<string, unknown>>()

  /** Collections for which the warning about a later hook has been logged. */
  const warned = new Set<string>()

  const beforeOperation: CollectionBeforeOperationHook = async ({ args, collection, req }) => {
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
    // A hook that runs after this one can write a query that nobody judges. The
    // plugin puts this hook last when Payload starts, so this is a hook that was
    // added later than that.
    const hooks = collection.hooks?.beforeOperation ?? []
    if (hooks.includes(beforeOperation) && hooks[hooks.length - 1] !== beforeOperation && !warned.has(slug)) {
      warned.add(slug)
      req.payload.logger.warn(
        `payload-permissions: collection "${slug}" has a beforeOperation hook that runs after the plugin's check on queries. A where or sort that such a hook writes is not checked.`,
      )
    }
    const context = contextOf(req, query.showHiddenFields)
    const next: Record<string, unknown> = {}
    try {
      if (query.where !== undefined && query.where !== null) {
        next.where = await guardWhere(context, slug, query.where, 'where')
      }
      if (query.sort !== undefined && query.sort !== null && query.sort !== '') {
        try {
          next.sort = await guardSort(context, [slug], query.sort)
        } catch (error) {
          if (!(error instanceof Refusal) || !(await options.forgetSort?.(req, slug, query.sort))) {
            throw error
          }
          next.sort = undefined
        }
      }
      // `findDistinct` returns the values of one field, which can be a field of a
      // related document.
      if (query.field !== undefined) {
        if (typeof query.field !== 'string' || query.field.startsWith('-') || query.field.includes(',')) {
          throw new Refusal('field')
        }
        const path = query.field.trim().replace(/__/g, '.')
        const chains = path === '' ? [] : await judge(context, slug, path)
        // The values of a relationship field of a related document are refused:
        // the MongoDB adapter answers such a path with the stored related
        // documents, hidden fields and all, where every other path gives ids.
        const relatedDocuments = chains.some(
          (chain) => chain.hops.length > 0 && (chain.leaf?.type === 'relationship' || chain.leaf?.type === 'upload'),
        )
        if (chains.length === 0 || relatedDocuments) {
          throw new Refusal('field')
        }
        next.field = path
      }
      if (query.joins !== undefined) {
        next.joins = await guardJoins(context, slug, query.joins)
        if (isPlainObject(next.joins)) {
          judgedJoins.set(next.joins, structuredClone(next.joins))
        }
      }
    } catch (error) {
      if (error instanceof Refusal) {
        throw new QueryError([{ path: error.path }])
      }
      throw error
    }
    return { ...args, ...next }
  }

  /** The id of an entry of a join's list: an id, a document, or `{ relationTo, value }` of either. */
  const entryOf = (entry: unknown, slug: string | undefined): { id: ID; slug: string } | undefined => {
    if (isPlainObject(entry) && typeof entry.relationTo === 'string' && 'value' in entry) {
      return entryOf(entry.value, entry.relationTo)
    }
    const id = isPlainObject(entry) ? entry.id : entry
    return slug !== undefined && (typeof id === 'string' || typeof id === 'number') ? { id, slug } : undefined
  }

  /**
   * Whether a value can be the id of a document of a collection. A join that is
   * sorted through another join can list values that are no ids of the joined
   * collection, and a database with typed ids answers a read by such a value with
   * an error where the others find nothing.
   */
  const canBeID = (req: PayloadRequest, slug: string, id: ID): boolean => {
    const custom = (req.payload.collections[slug] as { customIDType?: string } | undefined)?.customIDType
    if ((custom ?? req.payload.db.defaultIDType) === 'number') {
      return typeof id === 'number' ? Number.isFinite(id) : /^-?\d+$/.test(id)
    }
    if (custom || typeof id !== 'string') {
      return true
    }
    // Ids the database makes itself: an ObjectId in MongoDB, a UUID elsewhere.
    return req.payload.db.name === 'mongoose'
      ? /^[\da-f]{24}$/i.test(id)
      : /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id)
  }

  const valueAt = (doc: unknown, path: string): unknown =>
    path.split('.').reduce<unknown>((value, segment) => (isPlainObject(value) ? value[segment] : undefined), doc)

  const joinValueAt = (doc: unknown, path: string): JoinValue | undefined => {
    const value = valueAt(doc, path)
    return isPlainObject(value) && Array.isArray(value.docs) ? (value as JoinValue) : undefined
  }

  /**
   * The documents of a collection that a `where` matches, read without access control
   * and with the ones in the trash, as a join lists them.
   */
  const readAll = (req: PayloadRequest, args: Record<string, unknown>) =>
    req.payload.find({ depth: 0, overrideAccess: true, req, trash: true, ...args } as never) as unknown as Promise<{
      docs: Array<{ id: ID } & Record<string, unknown>>
      hasNextPage?: boolean
      totalDocs?: number
    }>

  /** The fields a `sort` names, in its order, each with its direction. */
  const sortKeys = (sort: string | string[]): Array<{ descending: boolean; path: string }> =>
    ([] as string[])
      .concat(sort)
      .flatMap((entry) => entry.split(','))
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '' && entry !== '-')
      .map((entry) => (entry.startsWith('-') ? { descending: true, path: entry.slice(1) } : { descending: false, path: entry }))

  /** Orders documents by a `sort` the way a list of them is ordered: numbers as numbers, the rest as text, nothing last. */
  const compareBy = (sort: string | string[]) => {
    const keys = sortKeys(sort)
    return (first: unknown, second: unknown): number => {
      for (const key of keys) {
        const [a, b] = [valueAt(first, key.path), valueAt(second, key.path)]
        if (a === b) {
          continue
        }
        if (a === undefined || a === null) {
          return 1
        }
        if (b === undefined || b === null) {
          return -1
        }
        const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value))
        const order = typeof a === 'number' && typeof b === 'number' ? a - b : text(a).localeCompare(text(b))
        if (order !== 0) {
          return key.descending ? -order : order
        }
      }
      return 0
    }
  }

  /**
   * Reads the list of one join field of one document, with the read access of the
   * joined collections as a condition of the read. The result has the form Payload
   * gives a join: ids, or `{ relationTo, value }` for a join over several collections.
   */
  const readJoin = async (
    context: Context,
    parent: { id: ID; slug: string },
    join: JoinEntry,
    query: Record<string, unknown>,
  ): Promise<JoinValue> => {
    const { field } = join
    const several = Array.isArray(field.collection)
    const limit = typeof query.limit === 'number' ? query.limit : (field.defaultLimit ?? 10)
    const page = typeof query.page === 'number' && query.page > 0 ? query.page : 1
    const asked = (query.sort ?? field.defaultSort) as string | string[] | undefined
    // The SQL adapters cannot put documents in the order of a field behind a join
    // field: such a read fails or gives no documents. A list asked in such an order
    // is read in the order of the collection, which is also the order Payload gives
    // it in a read of drafts.
    const behindJoin =
      context.req.payload.db.name !== 'mongoose' &&
      sortKeys(asked ?? []).some((key) =>
        ([] as string[])
          .concat(field.collection)
          .some((slug) => chainsOf(context, slug, key.path).some((chain) => chain.fields.some((passed) => passed.type === 'join'))),
      )
    const sort = behindJoin ? undefined : asked
    const pointsHere = Array.isArray(field.targetField?.relationTo)
      ? { [field.on]: { equals: { relationTo: parent.slug, value: parent.id } } }
      : { [field.on]: { equals: parent.id } }
    const lists: Array<{ docs: Array<{ id: ID } & Record<string, unknown>>; hasNextPage?: boolean; slug: string; totalDocs?: number }> = []
    for (const slug of ([] as string[]).concat(field.collection)) {
      const access = await readAccess(context, slug)
      if (access !== true && !isPlainObject(access)) {
        continue
      }
      // Copies, because Payload rewrites a `where` it is given, and these belong to
      // the config, to the request and to the access function.
      const where = { and: structuredClone([pointsHere, query.where, field.where, access === true ? undefined : access].filter(isPlainObject)) }
      lists.push({
        slug,
        ...(await readAll(context.req, {
          collection: slug,
          draft: true,
          // A join over several collections is put in order here, so each collection
          // gives everything up to the end of the page that was asked for.
          ...(several ? { limit: limit === 0 ? 0 : limit * page + 1 } : { limit, page }),
          pagination: !several || query.count === true,
          ...(several ? {} : { select: {} }),
          sort,
          where,
        })),
      })
    }
    const total = query.count === true ? { totalDocs: lists.reduce((sum, list) => sum + (list.totalDocs ?? list.docs.length), 0) } : {}
    if (!several) {
      return { docs: (lists[0]?.docs ?? []).map((doc) => doc.id), hasNextPage: Boolean(lists[0]?.hasNextPage), ...total }
    }
    const order = compareBy(sort ?? '-createdAt')
    const all = lists.flatMap((list) => list.docs.map((doc) => ({ doc, entry: { relationTo: list.slug, value: doc.id } })))
    all.sort((first, second) => order(first.doc, second.doc))
    const end = limit === 0 ? all.length : limit * page
    return { docs: all.slice(limit === 0 ? 0 : end - limit, end).map((row) => row.entry), hasNextPage: all.length > end, ...total }
  }

  /**
   * Checks the lists of join fields in what `find` and `findByID` return, for a user
   * who does not read all of a joined collection. Payload asks the read access of the
   * joined collection as a condition of the join, and this hook does not rely on that:
   *
   * - A read with `draft: true` of a collection with drafts takes its documents from
   *   their versions, and the SQL adapters then read the joins without the query that
   *   Payload prepared for them: no read access, no filter, order, limit or count of
   *   the request. Such a list is read again here (`readJoin`).
   * - From every other list, the ids of documents the user cannot read are taken out.
   *   One read per joined collection finds them for all documents of the result.
   *
   * Documents inside the result (a related document at `depth` 1 or more) are read by
   * their own `find`, which runs this hook for them.
   */
  const afterOperation: CollectionAfterOperationHook = async ({ args, collection, operation, req, result }) => {
    if ((operation !== 'find' && operation !== 'findByID') || !isPlainObject(result) || !req) {
      return result
    }
    const query = args as { currentDepth?: number; depth?: number; draft?: boolean; joins?: unknown; overrideAccess?: boolean }
    const config = collection as unknown as {
      joins?: Record<string, JoinEntry[]>
      polymorphicJoins?: JoinEntry[]
      slug: string
      versions?: { drafts?: unknown }
    }
    const joins = [...Object.values(config.joins ?? {}).flat(), ...(config.polymorphicJoins ?? [])]
    if (query.overrideAccess || joins.length === 0) {
      return result
    }
    const docs = (operation === 'find' ? result.docs : [result]) as unknown[]
    if (!Array.isArray(docs)) {
      return result
    }
    // The lists that are in the result: a read can leave them out (`joins: false`,
    // `select`), and GraphQL reads a join by a query of its own.
    const present = docs.flatMap((doc) =>
      joins.flatMap((join) => {
        const value = joinValueAt(doc, join.joinPath)
        return value ? [{ doc, join, value }] : []
      }),
    )
    if (present.length === 0) {
      return result
    }
    const context = contextOf(req, false)
    /** Whether the user reads all of every collection a join lists, in which case the list stands as it is. */
    const readsAll = new Map<JoinEntry, boolean>()
    for (const { join } of present) {
      if (!readsAll.has(join)) {
        let all = true
        for (const slug of ([] as string[]).concat(join.field.collection)) {
          all = all && (await readAccess(context, slug)) === true
        }
        readsAll.set(join, all)
      }
    }
    const fromVersions = query.draft === true && Boolean(config.versions?.drafts)
    const asked = (isPlainObject(query.joins) && judgedJoins.get(query.joins)) || {}
    const depth = typeof query.depth === 'number' ? query.depth : req.payload.config.defaultDepth
    const currentDepth = query.currentDepth ?? 1
    // A list that was read again holds ids, and the read of this hook is then also
    // the one that fetches the documents to show for them, where the depth of the
    // request asks for documents.
    const populate = fromVersions && currentDepth <= depth
    // The lists to check, with the collection of a join over one collection, and
    // the ids in them by collection.
    const lists: Array<{ slug?: string; value: JoinValue }> = []
    const ids = new Map<string, Map<string, ID>>()
    for (const { doc, join, value } of present) {
      if (readsAll.get(join)) {
        continue
      }
      if (fromVersions && isPlainObject(doc) && (typeof doc.id === 'string' || typeof doc.id === 'number')) {
        const own = asked[join.joinPath]
        const read = await readJoin(context, { id: doc.id, slug: config.slug }, join, isPlainObject(own) ? own : {})
        delete value.totalDocs
        Object.assign(value, read)
      }
      const slug = typeof join.field.collection === 'string' ? join.field.collection : undefined
      lists.push({ slug, value })
      for (const entry of value.docs) {
        const known = entryOf(entry, slug)
        if (known && req.payload.collections[known.slug] && canBeID(req, known.slug, known.id)) {
          ids.set(known.slug, (ids.get(known.slug) ?? new Map<string, ID>()).set(String(known.id), known.id))
        }
      }
    }
    // What the user reads of those ids. The read asks for no joins unless it fetches
    // documents to show, so that it does not come back here for the lists of the
    // documents it finds, and theirs, without end.
    const readable = new Map<string, Map<string, unknown>>()
    for (const [slug, wanted] of ids) {
      const found = (await req.payload.find({
        collection: slug,
        draft: query.draft,
        limit: wanted.size,
        overrideAccess: false,
        pagination: false,
        req,
        trash: true,
        where: { id: { in: [...wanted.values()] } },
        ...(populate ? { currentDepth: currentDepth + 1, depth } : { depth: 0, joins: false, select: {} }),
      } as never)) as unknown as { docs: Array<{ id: ID }> }
      readable.set(slug, new Map(found.docs.map((doc) => [String(doc.id), doc])))
    }
    for (const { slug, value } of lists) {
      const kept: unknown[] = []
      for (const entry of value.docs) {
        const known = entryOf(entry, slug)
        const doc = known && readable.get(known.slug)?.get(String(known.id))
        if (!known || doc === undefined) {
          continue
        }
        if (populate) {
          kept.push(slug === undefined ? { relationTo: known.slug, value: doc } : doc)
        } else {
          kept.push(entry)
        }
      }
      if (typeof value.totalDocs === 'number') {
        value.totalDocs -= value.docs.length - kept.length
      }
      value.docs = kept
    }
    return result
  }

  return { afterOperation, beforeOperation }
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
