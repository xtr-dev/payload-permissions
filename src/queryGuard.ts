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
  custom?: Record<string, unknown>
  flattenedFields?: AnyField[]
  hasMany?: boolean
  hidden?: boolean
  hooks?: { afterRead?: unknown[] }
  localized?: boolean
  name?: string
  relationTo?: string | string[]
  type: string
  virtual?: boolean | string
}

/**
 * The key in the `custom` of a field by which the plugin marks a computed field of its
 * own, so that the check of user documents leaves its value alone.
 */
export const OWN_COMPUTED_FIELD = 'payloadPermissionsComputed'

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
  /**
   * Makes a user document that Payload read with access control switched off (the
   * user of a request, of a login, of a refreshed token) hold of other documents only
   * what that user reads. Gives the document to use: the one it was given, changed in
   * place, or with `answer` the user's own reading of it.
   */
  checkUser: (
    req: PayloadRequest,
    slug: string,
    user: Record<string, unknown>,
    options?: { answer?: boolean; depth?: number },
  ) => Promise<Record<string, unknown>>
}

export type QueryGuardOptions = {
  /** Called with the request of every operation, before anything is judged. */
  beforeJudging?: (req: PayloadRequest) => void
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
    if (req) {
      options.beforeJudging?.(req)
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
   * The order to read the list of a join in: the one that was asked for, or the one
   * of the field. The SQL adapters cannot put documents in the order of a field
   * behind a join field: such a read fails or gives no documents. A list asked in
   * such an order is read in the order of the collection, which is also the order
   * Payload gives it in a read of drafts.
   */
  const joinSort = (context: Context, join: JoinEntry, query: Record<string, unknown>): string | string[] | undefined => {
    const asked = (query.sort ?? join.field.defaultSort) as string | string[] | undefined
    const behindJoin =
      context.req.payload.db.name !== 'mongoose' &&
      sortKeys(asked ?? []).some((key) =>
        ([] as string[])
          .concat(join.field.collection)
          .some((slug) => chainsOf(context, slug, key.path).some((chain) => chain.fields.some((passed) => passed.type === 'join'))),
      )
    return behindJoin ? undefined : asked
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
    draft: boolean,
  ): Promise<JoinValue> => {
    const { field } = join
    const several = Array.isArray(field.collection)
    const limit = typeof query.limit === 'number' ? query.limit : (field.defaultLimit ?? 10)
    const page = typeof query.page === 'number' && query.page > 0 ? query.page : 1
    const sort = joinSort(context, join, query)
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
          draft,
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
   * The most documents one read fetches for the lists of one join field of all the
   * documents of a result. Beyond it the lists are read one document at a time, each
   * with its own limit.
   */
  const MAX_JOINED = 2000

  /** The ids of the documents that a field of a joined document points at, as texts. */
  const pointedAt = (doc: unknown, path: string, slug: string): string[] => {
    const idsOf = (value: unknown): string[] => {
      if (Array.isArray(value)) {
        return value.flatMap(idsOf)
      }
      if (isPlainObject(value)) {
        if (typeof value.relationTo === 'string' && 'value' in value) {
          return value.relationTo === slug ? idsOf(value.value) : []
        }
        // A document, or the values of a localized field by locale.
        return 'id' in value ? idsOf(value.id) : Object.values(value).flatMap(idsOf)
      }
      return typeof value === 'string' || typeof value === 'number' ? [String(value)] : []
    }
    let values: unknown[] = [doc]
    for (const segment of path.split('.')) {
      values = values.flatMap((value) => (Array.isArray(value) ? value : [value])).flatMap((value) => (isPlainObject(value) ? [value[segment]] : []))
    }
    return [...new Set(values.flatMap(idsOf))]
  }

  /**
   * Reads the lists of one join field for all documents of a result at once: one read
   * per joined collection finds the documents that point at any of them, in the order
   * that was asked for, and each document's list, page and count are cut from that.
   * Gives nothing when there are more joined documents than `MAX_JOINED`, or when a
   * joined document cannot be placed, and the lists are then read one by one.
   */
  const readJoins = async (
    context: Context,
    parents: { ids: ID[]; slug: string },
    join: JoinEntry,
    query: Record<string, unknown>,
    draft: boolean,
  ): Promise<Map<string, JoinValue> | undefined> => {
    const { field } = join
    const several = Array.isArray(field.collection)
    const limit = typeof query.limit === 'number' ? query.limit : (field.defaultLimit ?? 10)
    const page = typeof query.page === 'number' && query.page > 0 ? query.page : 1
    const sort = joinSort(context, join, query)
    const pointHere = Array.isArray(field.targetField?.relationTo)
      ? { or: parents.ids.map((id) => ({ [field.on]: { equals: { relationTo: parents.slug, value: id } } })) }
      : { [field.on]: { in: parents.ids } }
    const rows: Array<{ doc: { id: ID } & Record<string, unknown>; slug: string }> = []
    for (const slug of ([] as string[]).concat(field.collection)) {
      const access = await readAccess(context, slug)
      if (access !== true && !isPlainObject(access)) {
        continue
      }
      const where = { and: structuredClone([pointHere, query.where, field.where, access === true ? undefined : access].filter(isPlainObject)) }
      const found = await readAll(context.req, {
        collection: slug,
        draft,
        limit: MAX_JOINED + 1,
        pagination: false,
        // The field that points back is all that is needed of a document, unless the
        // documents of several collections are put in order here.
        ...(several || field.on.includes('.') ? {} : { select: { [field.on]: true } }),
        sort,
        where,
      })
      if (found.docs.length > MAX_JOINED) {
        return undefined
      }
      rows.push(...found.docs.map((doc) => ({ doc, slug })))
    }
    if (several) {
      const order = compareBy(sort ?? '-createdAt')
      rows.sort((first, second) => order(first.doc, second.doc))
    }
    const wanted = new Set(parents.ids.map(String))
    const byParent = new Map<string, typeof rows>()
    for (const row of rows) {
      const pointed = pointedAt(row.doc, field.on, parents.slug).filter((id) => wanted.has(id))
      if (pointed.length === 0) {
        return undefined
      }
      for (const id of pointed) {
        byParent.set(id, [...(byParent.get(id) ?? []), row])
      }
    }
    const lists = new Map<string, JoinValue>()
    for (const id of wanted) {
      const all = byParent.get(id) ?? []
      const end = limit === 0 ? all.length : limit * page
      lists.set(id, {
        docs: all.slice(limit === 0 ? 0 : end - limit, end).map((row) => (several ? { relationTo: row.slug, value: row.doc.id } : row.doc.id)),
        hasNextPage: all.length > end,
        ...(query.count === true ? { totalDocs: all.length } : {}),
      })
    }
    return lists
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
  type JoinConfig = {
    joins?: Record<string, JoinEntry[]>
    polymorphicJoins?: JoinEntry[]
    slug: string
    versions?: { drafts?: unknown }
  }
  type ListQuery = { currentDepth?: number; depth?: number; draft?: boolean; joins?: unknown }

  /** Checks the lists of join fields in documents of one collection that were read under access control, in place. */
  const checkLists = async (req: PayloadRequest, config: JoinConfig, docs: unknown[], query: ListQuery): Promise<void> => {
    const joins = [...Object.values(config.joins ?? {}).flat(), ...(config.polymorphicJoins ?? [])]
    // The lists that are in the documents: a read can leave them out (`joins: false`,
    // `select`), and GraphQL reads a join by a query of its own.
    const present = docs.flatMap((doc) =>
      joins.flatMap((join) => {
        const value = joinValueAt(doc, join.joinPath)
        return value ? [{ doc, join, value }] : []
      }),
    )
    if (present.length === 0) {
      return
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
    // The lists to read again, for all documents at once where that can be done.
    const again = new Map<JoinEntry, Map<string, JoinValue> | undefined>()
    if (fromVersions) {
      for (const { join } of present) {
        if (!readsAll.get(join) && !again.has(join)) {
          const parents = present.flatMap((entry) =>
            entry.join === join && isPlainObject(entry.doc) && (typeof entry.doc.id === 'string' || typeof entry.doc.id === 'number') ? [entry.doc.id] : [],
          )
          const own = asked[join.joinPath]
          again.set(join, await readJoins(context, { ids: parents, slug: config.slug }, join, isPlainObject(own) ? own : {}, true))
        }
      }
    }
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
        const read =
          again.get(join)?.get(String(doc.id)) ??
          (await readJoin(context, { id: doc.id, slug: config.slug }, join, isPlainObject(own) ? own : {}, true))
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
  }

  /** The id of a related document, whether the value is the id or the document. */
  const idOfRelated = (value: unknown): unknown => (isPlainObject(value) && 'id' in value ? value.id : value)

  /** Whether a value of a relationship or upload field, of any shape, holds a document in place of an id. */
  const holdsDocument = (value: unknown): boolean => {
    if (Array.isArray(value)) {
      return value.some(holdsDocument)
    }
    if (!isPlainObject(value)) {
      return false
    }
    if (typeof value.relationTo === 'string' && 'value' in value) {
      return isPlainObject(value.value)
    }
    // A document, or the values of a localized field by locale.
    return 'id' in value || Object.values(value).some(holdsDocument)
  }

  /**
   * A value of a relationship or upload field with ids in place of documents. Where
   * `readable` has the document as the user reads it, that document is put there.
   */
  const related = (value: unknown, readable: unknown): unknown => {
    const found = new Map<string, unknown>()
    const collect = (entry: unknown): void => {
      if (Array.isArray(entry)) {
        entry.forEach(collect)
      } else if (isPlainObject(entry)) {
        if (typeof entry.relationTo === 'string' && 'value' in entry) {
          if (isPlainObject(entry.value)) {
            found.set(`${entry.relationTo}:${String(entry.value.id)}`, entry.value)
          }
        } else if ('id' in entry) {
          found.set(`:${String(entry.id)}`, entry)
        } else {
          Object.values(entry).forEach(collect)
        }
      }
    }
    collect(readable)
    const place = (entry: unknown): unknown => {
      if (Array.isArray(entry)) {
        return entry.map(place)
      }
      if (!isPlainObject(entry)) {
        return found.get(`:${String(entry)}`) ?? entry
      }
      if (typeof entry.relationTo === 'string' && 'value' in entry) {
        const id = idOfRelated(entry.value)
        return { ...entry, value: found.get(`${entry.relationTo}:${String(id)}`) ?? id }
      }
      if ('id' in entry) {
        return found.get(`:${String(entry.id)}`) ?? entry.id
      }
      return Object.fromEntries(Object.entries(entry).map(([locale, inner]) => [locale, place(inner)]))
    }
    return place(value)
  }

  /** Whether a rich text value holds a related document in place of its id, at any depth. */
  const richHoldsDocument = (value: unknown): boolean =>
    Array.isArray(value)
      ? value.some(richHoldsDocument)
      : isPlainObject(value) && ((typeof value.relationTo === 'string' && isPlainObject(value.value)) || Object.values(value).some(richHoldsDocument))

  /** A rich text value with the ids of related documents in place of the documents. */
  const richWithIDs = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(richWithIDs)
    }
    if (!isPlainObject(value)) {
      return value
    }
    if (typeof value.relationTo === 'string' && isPlainObject(value.value)) {
      return { ...value, value: idOfRelated(value.value) }
    }
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, richWithIDs(inner)]))
  }

  /** The fields of a row of a blocks field, by the type the row names. */
  const blockFields = (req: PayloadRequest, field: AnyField, row: unknown): AnyField[] => {
    const type = isPlainObject(row) ? row.blockType : undefined
    const own = (field.blocks as Array<{ flattenedFields?: AnyField[]; slug?: string }> | undefined)?.find((block) => block.slug === type)
    const shared = (req.payload.blocks as Record<string, { flattenedFields?: AnyField[] }> | undefined)?.[String(type)]
    return own?.flattenedFields ?? shared?.flattenedFields ?? []
  }

  /** Per Payload instance, the `hasAPIKey` fields that Payload itself added to collections with API keys. */
  const keyFlags = new WeakMap<object, Set<AnyField>>()

  /**
   * Whether a field is the `hasAPIKey` that newer Payload versions add to a collection
   * with API keys. It is computed, but from the stored key of the same user and by
   * Payload itself, with no hook, so it is one of the user's own values. Payload does
   * not export the field, so it is recognised by where it is and how it looks: at the
   * top of a collection with `auth.useAPIKey`, a checkbox with `virtual: true`, no hook,
   * read access of its own and no admin component, which is how Payload builds it. A
   * field of that name anywhere else is a computed field like any other.
   */
  const isPayloadsKeyFlag = (req: PayloadRequest, field: AnyField): boolean => {
    let flags = keyFlags.get(req.payload)
    if (!flags) {
      flags = new Set()
      for (const collection of Object.values(req.payload.collections)) {
        const config = collection.config as unknown as { auth?: { useAPIKey?: boolean }; flattenedFields?: AnyField[] }
        if (config.auth?.useAPIKey !== true) {
          continue
        }
        for (const candidate of config.flattenedFields ?? []) {
          const shape = candidate as { access?: { read?: unknown }; admin?: { components?: { Field?: unknown } } } & AnyField
          if (
            shape.name === 'hasAPIKey' &&
            shape.type === 'checkbox' &&
            shape.virtual === true &&
            !shape.hooks?.afterRead?.length &&
            typeof shape.access?.read === 'function' &&
            shape.admin?.components?.Field === false
          ) {
            flags.add(candidate)
          }
        }
      }
      keyFlags.set(req.payload, flags)
    }
    return flags.has(field)
  }

  /**
   * Whether Payload or a hook computes the value of a field when a document is read
   * from something that is not stored in that document: a field that stands for a
   * field of a related document (`virtual: 'post.title'`) and a field with
   * `virtual: true`. Left out are the plugin's own computed fields, which say what the
   * user of the document holds, whoever reads it, and Payload's `hasAPIKey`.
   */
  const isComputed = (req: PayloadRequest, field: AnyField): boolean =>
    field.virtual !== undefined && field.virtual !== false && field.custom?.[OWN_COMPUTED_FIELD] !== true && !isPayloadsKeyFlag(req, field)

  /**
   * Walks a document along its fields, into groups, named tabs and the rows of arrays
   * and blocks, and calls `visit` for every field whose value can come from another
   * document: a relationship, an upload, a join, a rich text, and every computed field
   * of any type, which is not walked into. `other` is a second reading of the
   * same document, walked alongside where it has the same parts. A row is matched by
   * its id, and by its place where rows have none.
   */
  const eachRelation = (
    req: PayloadRequest,
    fields: AnyField[],
    doc: Record<string, unknown>,
    other: Record<string, unknown> | undefined,
    visit: (field: AnyField, holder: Record<string, unknown>, other: Record<string, unknown> | undefined) => void,
  ): void => {
    for (const field of fields) {
      const name = field.name
      if (!name || !(name in doc)) {
        continue
      }
      if (isComputed(req, field) || field.type === 'relationship' || field.type === 'upload' || field.type === 'join' || field.type === 'richText') {
        visit(field, doc, other)
        continue
      }
      const within = (value: unknown, second: unknown): void => {
        if (field.type === 'group' || field.type === 'tab') {
          if (isPlainObject(value)) {
            eachRelation(req, field.flattenedFields ?? [], value, isPlainObject(second) ? second : undefined, visit)
          }
        } else if (Array.isArray(value)) {
          const rows = Array.isArray(second) ? second : []
          value.forEach((row, index) => {
            if (isPlainObject(row)) {
              const twin = rows.find((candidate) => isPlainObject(candidate) && row.id !== undefined && candidate.id === row.id) ?? (row.id === undefined ? rows[index] : undefined)
              eachRelation(req, field.type === 'blocks' ? blockFields(req, field, row) : (field.flattenedFields ?? []), row, isPlainObject(twin) ? twin : undefined, visit)
            }
          })
        }
      }
      if (field.type !== 'group' && field.type !== 'tab' && field.type !== 'array' && field.type !== 'blocks') {
        continue
      }
      const [value, second] = [doc[name], other?.[name]]
      // With every locale asked for, a localized field holds its values by locale.
      if (field.localized && req.locale === 'all' && isPlainObject(value)) {
        for (const [locale, inner] of Object.entries(value)) {
          within(inner, isPlainObject(second) ? second[locale] : undefined)
        }
      } else {
        within(value, second)
      }
    }
  }

  /** The documents that a value of a relationship, upload or join field holds in place of ids, each with its collection. */
  const documentsIn = (value: unknown, slug: string | undefined, into: Array<{ doc: Record<string, unknown>; slug: string | undefined }> = []) => {
    if (Array.isArray(value)) {
      value.forEach((entry) => documentsIn(entry, slug, into))
    } else if (isPlainObject(value)) {
      if (typeof value.relationTo === 'string' && 'value' in value) {
        documentsIn(value.value, value.relationTo, into)
      } else if ('id' in value) {
        into.push({ slug, doc: value })
      } else {
        // The values of a localized field by locale.
        Object.values(value).forEach((entry) => documentsIn(entry, slug, into))
      }
    }
    return into
  }

  /**
   * Whether the user of the request may read every field of a document that has a
   * read access of its own, asked the way Payload asks it when it reads the document.
   */
  const fieldsReadable = async (
    req: PayloadRequest,
    fields: AnyField[],
    holder: Record<string, unknown>,
    doc: Record<string, unknown>,
    blockData?: Record<string, unknown>,
  ): Promise<boolean> => {
    for (const field of fields) {
      const name = field.name
      if (!name || !(name in holder)) {
        continue
      }
      const read = field.access?.read as ((args: Record<string, unknown>) => unknown) | undefined
      if (read) {
        const allowed = await Promise.resolve(read({ id: doc.id, blockData, data: doc, doc, req, siblingData: holder })).catch(() => false)
        if (!allowed) {
          return false
        }
      }
      const value = holder[name]
      const parts = field.localized && req.locale === 'all' && isPlainObject(value) ? Object.values(value) : [value]
      for (const part of parts) {
        if ((field.type === 'group' || field.type === 'tab') && isPlainObject(part)) {
          if (!(await fieldsReadable(req, field.flattenedFields ?? [], part, doc, blockData))) {
            return false
          }
        } else if ((field.type === 'array' || field.type === 'blocks') && Array.isArray(part)) {
          for (const row of part) {
            if (!isPlainObject(row)) {
              continue
            }
            const inner = field.type === 'blocks' ? blockFields(req, field, row) : (field.flattenedFields ?? [])
            if (!(await fieldsReadable(req, inner, row, doc, field.type === 'blocks' ? row : blockData))) {
              return false
            }
          }
        }
      }
    }
    return true
  }

  /**
   * Whether a computed field of a collection has the same value for the user of the
   * request as for a read without access control. That is known only for a field that
   * stands for a field of a related document, and then where the user reads all of
   * every collection on the way and no field on the way has a read access of its own.
   * What a hook computes for a field with `virtual: true` is not known here.
   */
  const computedStands = async (context: Context, slug: string, field: AnyField): Promise<boolean> => {
    if (typeof field.virtual !== 'string') {
      return false
    }
    const chains = chainsOf(context, slug, field.virtual)
    if (chains.length === 0 || field.access?.read) {
      return false
    }
    for (const chain of chains) {
      if (chain.fields.some((step) => step.access?.read)) {
        return false
      }
      for (const hop of chain.hops) {
        if ((await readAccess(context, hop.slug)) !== true) {
          return false
        }
      }
    }
    return true
  }

  /**
   * Whether everything a document holds of other documents is what the user of the
   * request reads whole: every document in a relationship, an upload or a join is of a
   * collection whose read access gives this user plain `true`, with every field
   * readable, and so on for what those documents hold. A computed field stands as
   * `computedStands` says. A list of a join stands where
   * the user reads all of the joined collections. Rich text that holds a document does
   * not stand: its fields are the editor's to know.
   *
   * Where this is so, a read under access control gives the same document, and the
   * read is left out. An administrator is the common case.
   */
  const relationsStand = async (context: Context, slug: string, doc: Record<string, unknown>): Promise<boolean> => {
    const fields = fieldsOf(context.req, slug)
    const { req } = context
    const found: Array<{ field: AnyField; value: unknown }> = []
    eachRelation(req, fields, doc, undefined, (field, holder) => found.push({ field, value: holder[field.name as string] }))
    for (const { field, value } of found) {
      if (isComputed(req, field)) {
        if (value !== undefined && value !== null && !(await computedStands(context, slug, field))) {
          return false
        }
        continue
      }
      if (field.type === 'richText') {
        if (richHoldsDocument(value)) {
          return false
        }
        continue
      }
      const single = (slugs: string | string[] | undefined) => (typeof slugs === 'string' ? slugs : undefined)
      let documents: ReturnType<typeof documentsIn>
      if (field.type === 'join') {
        for (const joined of ([] as string[]).concat(field.collection ?? [])) {
          if ((await readAccess(context, joined)) !== true) {
            return false
          }
        }
        documents = documentsIn(isPlainObject(value) ? value.docs : undefined, single(field.collection))
      } else {
        documents = documentsIn(value, single(field.relationTo))
      }
      for (const { slug: related, doc: inner } of documents) {
        if (!related || (await readAccess(context, related)) !== true) {
          return false
        }
        const innerFields = fieldsOf(req, related)
        if (!(await fieldsReadable(req, innerFields, inner, inner)) || !(await relationsStand(context, related, inner))) {
          return false
        }
      }
    }
    return true
  }

  /**
   * Payload reads the user of a request, of a login and of a refreshed token with
   * access control switched off, and fills in the related documents the same way: a
   * relationship of the user to a document the user cannot read then holds that
   * document whole, and a join field lists documents the user cannot read. This user
   * is what `payload.auth` returns, what the admin panel sends to the browser and what
   * a login answers.
   *
   * So the user reads their own document here, under access control and at the same
   * depth, and everything in the user document that is not a stored value of the user
   * itself is taken from that reading: the documents in relationships and uploads, the
   * lists of join fields, rich text, and every computed field, which is dropped where
   * the reading has none. The user's own values stay as Payload read them, also
   * the fields the user may not read of itself, because access functions go by them.
   * A relationship always keeps its id: it holds the document only where the user's
   * own reading holds it.
   *
   * With `answer`, the document is one that goes to the client and nowhere else, and
   * the user's own reading is returned in its place.
   */
  const checkUser: QueryGuard['checkUser'] = async (req, slug, user, { answer = false, depth } = {}) => {
    const config = req.payload.collections[slug]?.config as JoinConfig | undefined
    const id = user.id
    if (!config || (typeof id !== 'string' && typeof id !== 'number')) {
      return user
    }
    const fields = fieldsOf(req, slug)
    // What a Local API call changes on the request it is given, on some Payload
    // version: the locale and the fallback locale are worked out again, and the
    // `depth` of the call is written into the query. A strategy runs before the
    // request is answered, so all of it is put back.
    const query = req.query as Record<string, unknown> | undefined
    const kept = { fallbackLocale: req.fallbackLocale, locale: req.locale, query: query && { ...query }, user: req.user }
    // The access of the request's user is asked. A strategy has not set it yet. A
    // login and a refresh have, and that one is used: the user in their answer has
    // lost the fields it may not read of itself, which the access may go by.
    if (!kept.user || String(kept.user.id) !== String(id)) {
      req.user = user as PayloadRequest['user']
    }
    try {
      // Nothing to do where the user document holds of other documents only what
      // this user reads whole.
      if (await relationsStand(contextOf(req, false), slug, user)) {
        return user
      }
      const own = (await req.payload.findByID({
        id,
        collection: slug,
        depth,
        disableErrors: true,
        fallbackLocale: kept.fallbackLocale,
        locale: kept.locale,
        overrideAccess: false,
        req,
      } as never)) as null | Record<string, unknown>
      if (answer && own) {
        // What Payload adds to the user of a login beside the fields of the document.
        const added = Object.fromEntries(Object.entries(user).filter(([key]) => !(key in own) && (key === 'collection' || key.startsWith('_'))))
        return { ...own, ...added }
      }
      eachRelation(req, fields, user, own ?? undefined, (field, holder, reading) => {
        const name = field.name as string
        const has = reading !== undefined && name in reading
        if (isComputed(req, field)) {
          // Nothing of it is stored: the value is the one of the user's own reading,
          // and there is none where that reading has none.
          if (has) {
            holder[name] = reading[name]
          } else {
            delete holder[name]
          }
        } else if (field.type === 'join') {
          holder[name] = has ? reading[name] : { docs: [], hasNextPage: false }
        } else if (field.type === 'richText') {
          holder[name] = has ? reading[name] : richWithIDs(holder[name])
        } else {
          holder[name] = related(holder[name], has ? reading[name] : undefined)
        }
      })
      return user
    } finally {
      req.user = kept.user
      req.locale = kept.locale
      req.fallbackLocale = kept.fallbackLocale
      if (query && kept.query) {
        for (const key of Object.keys(query)) {
          delete query[key]
        }
        Object.assign(query, kept.query)
      }
    }
  }

  const afterOperation: CollectionAfterOperationHook = async ({ args, collection, operation, req, result }) => {
    if (!isPlainObject(result) || !req) {
      return result
    }
    const config = collection as unknown as JoinConfig
    // The user in the answer of a login, of a refreshed token and of a password that
    // was set again. Older Payload versions read the last one without access control.
    if (operation === 'login' || operation === 'refresh' || (operation as string) === 'resetPassword') {
      const answered = result as { user?: unknown }
      if (isPlainObject(answered.user)) {
        const auth = (collection as { auth?: { depth?: number } }).auth
        const depth = operation !== 'refresh' ? (args as { depth?: number }).depth : req.payloadAPI === 'GraphQL' ? 0 : auth?.depth
        answered.user = await checkUser(req, config.slug, answered.user, { answer: true, depth })
      }
      return result
    }
    const query = args as { overrideAccess?: boolean } & ListQuery
    if ((operation !== 'find' && operation !== 'findByID') || query.overrideAccess) {
      return result
    }
    const docs = (operation === 'find' ? result.docs : [result]) as unknown[]
    if (Array.isArray(docs)) {
      await checkLists(req, config, docs, query)
    }
    return result
  }

  return { afterOperation, beforeOperation, checkUser }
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
