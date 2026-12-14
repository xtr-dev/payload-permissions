import type { CollectionConfig, Field } from 'payload'

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Actor, TestApp } from './helpers/app.js'

import { seed } from '../dev/seed.js'
import { createActor, grant, graphql, rest, startApp } from './helpers/app.js'

type ID = number | string
type Doc = { id: ID } & Record<string, any>

/**
 * A query must not tell its sender anything about what they cannot read. This file
 * tests that without a list of known bad queries.
 *
 * It builds queries from the fields the running app really has: every path through
 * groups, arrays, blocks, relationships and joins, written in every way Payload
 * accepts (`.` and `__`, `and` and `AND`, a `-` in front, lists, wrappers), together
 * with paths that are wrong on purpose. Each query is sent as two users with limited
 * rights, over REST, GraphQL and the Local API, as a list, a count, a bulk update, a
 * distinct read and the query of a join.
 *
 * Then everything those users cannot read is changed: the titles, notes and teams of
 * posts outside their team, hidden fields of documents they can read, the roles of
 * another user. Every query is sent again. An answer that differs from the first one
 * in the ids, their order, a count or the rows a bulk update reaches has told the
 * user something about the hidden data, and fails the test. A query the guard refuses
 * is refused both times.
 *
 * The numbers are set with `ORACLE_ROUNDS` (how often each path is written out, 1 by
 * default) and `ORACLE_SEED`. `ORACLE_OUT` names a file for the counts of a run.
 */
const rounds = Number(process.env.ORACLE_ROUNDS ?? 1)
/** What stands for the answer of a bulk update that kept failing with a server error. */
const NO_ANSWER = 'no answer'
/** What the server logged as errors since the last bulk update was sent. */
const serverErrors: string[] = []
const seedNumber = Number(process.env.ORACLE_SEED ?? 20261214)

let app: TestApp
let reader: Actor, low: Actor
let teamA: Doc, teamB: Doc, teamC: Doc
let hiddenPosts: Doc[], visiblePosts: Doc[]
let pawn: Doc, spare: Doc

/** A small generator of numbers from a seed, so that a failing run can be repeated. */
const generator = (seed: number) => {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    chance: (probability: number) => next() < probability,
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)],
  }
}

type AnyField = {
  blocks?: Array<{ flattenedFields?: AnyField[] }>
  collection?: string | string[]
  flattenedFields?: AnyField[]
  name: string
  relationTo?: string | string[]
  type: string
}

const fieldsOf = (slug: string): AnyField[] =>
  (app.payload.collections[slug].config as unknown as { flattenedFields: AnyField[] }).flattenedFields

/** Every path through the fields of a collection, going into at most two related collections. */
const pathsOf = (fields: AnyField[], prefix: string[] = [], hops = 0): string[][] => {
  const out: string[][] = [[...prefix, 'id']]
  for (const field of fields) {
    const path = [...prefix, field.name]
    out.push(path)
    if (field.type === 'group' || field.type === 'tab' || field.type === 'array') {
      out.push(...pathsOf(field.flattenedFields ?? [], path, hops))
    } else if (field.type === 'blocks') {
      out.push([...path, 'blockType'])
      for (const block of field.blocks ?? []) {
        out.push(...pathsOf(block.flattenedFields ?? [], path, hops))
      }
    } else if (field.type === 'relationship' || field.type === 'upload' || field.type === 'join') {
      const target = field.type === 'join' ? field.collection : field.relationTo
      if (typeof target === 'string') {
        if (hops < 2) {
          out.push(...pathsOf(fieldsOf(target), path, hops + 1))
        }
      } else {
        out.push([...path, 'value'], [...path, 'relationTo'], [...path, 'value', 'title'])
      }
    } else if (field.type === 'json') {
      out.push([...path, 'a', 'b'])
    }
  }
  return out
}

/**
 * Pairs of paths that end at the same field of a collection: one that goes through
 * relationships and arrives back in the collection, and the path of the field itself.
 */
const pathsBack = (slug: string): Array<[string[], string[]]> => {
  const own = pathsOf(fieldsOf(slug), [], 2)
  const pairs: Array<[string[], string[]]> = []
  const walk = (fields: AnyField[], prefix: string[], hops: number) => {
    for (const field of fields) {
      if ((field.type !== 'relationship' && field.type !== 'upload') || typeof field.relationTo !== 'string') {
        continue
      }
      const path = [...prefix, field.name]
      if (field.relationTo === slug) {
        pairs.push(...own.map((near): [string[], string[]] => [[...path, ...near], near]))
      }
      if (hops < 1) {
        walk(fieldsOf(field.relationTo), path, hops + 1)
      }
    }
  }
  walk(fieldsOf(slug), [], 0)
  return pairs
}

const OPERATORS = [
  'like', 'like', 'like', 'equals', 'equals', 'not_equals', 'contains', 'in', 'not_in', 'exists',
  'greater_than', 'less_than', 'greater_than_equal', 'not_like', 'all', 'matches',
] as const

/** A query in the forms the channels need. */
type Sample = {
  actor: 'low' | 'reader'
  /** The field of a distinct read. */
  field?: string
  /** Whether the read asks for drafts, which Payload reads from the versions. */
  draft?: boolean
  join?: { sort?: string; where?: Record<string, unknown> }
  kind: 'distinct' | 'join' | 'sort' | 'where'
  label: string
  /** The segments of the path the query is about. */
  segments: string[]
  slug: string
  sort?: string | string[]
  versions: boolean
  where?: Record<string, unknown>
}

/** Writes a query string the way `qs` reads it: `where[or][0][post.title][like]=x`. */
const queryString = (value: unknown, key: string, encodeKeys: boolean): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => queryString(entry, `${key}[${index}]`, encodeKeys))
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([name, entry]) =>
      queryString(entry, `${key}[${encodeKeys ? encodeURIComponent(name) : name.replace(/[&=#+%]/g, encodeURIComponent)}]`, encodeKeys),
    )
  }
  return [`${encodeKeys ? encodeURIComponent(key) : key}=${encodeURIComponent(String(value))}`]
}

/** Writes a value as a GraphQL input literal. */
const literal = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(literal).join(', ')}]`
  }
  if (typeof value === 'object' && value !== null) {
    return `{ ${Object.entries(value)
      .map(([key, entry]) => `${key}: ${literal(entry)}`)
      .join(', ')} }`
  }
  return JSON.stringify(value)
}

const GRAPHQL_NAMES: Record<string, string> = { comments: 'Comments', digests: 'Digests', posts: 'Posts', teams: 'Teams', users: 'Users' }

const buildSamples = (): Sample[] => {
  const random = generator(seedNumber)
  const ids = [teamA.id, teamB.id, teamC.id, ...hiddenPosts.map((post) => post.id), ...visiblePosts.map((post) => post.id)]
  // Words from titles and notes of both states, numbers on both sides of the budgets.
  const words = ['zebra', 'mango', 'yak', 'secret', 'alpha', 'visible', 'a', 'q7x', 'notes', 'on-', 'plan', 'kiwi', 'true', 'en', 'plum', 'first', 'second']
  const value = (operator: string): unknown => {
    if (operator === 'exists') {
      return random.pick([true, false, 'true'])
    }
    if (operator === 'in' || operator === 'not_in' || operator === 'all') {
      const list = [random.pick(ids), random.pick([...ids, ...words])]
      return random.chance(0.5) ? list : list.join(',')
    }
    if (operator === 'greater_than' || operator === 'less_than' || operator === 'greater_than_equal') {
      return random.pick([500, 50, 'm', 'zebra', '2020-01-01T00:00:00.000Z'])
    }
    return random.pick([...words, ...words, ...ids, 500, { like: 'zebra' }, { title: { like: 'zebra' } }])
  }
  /** A path as a client may spell it, and now and then one that is wrong on purpose. */
  const spell = (segments: string[]): { segments: string[]; text: string } => {
    let parts = [...segments]
    if (random.chance(0.12)) {
      const at = Math.floor(parts.length * 0.999 * (random.chance(0.5) ? 1 : 0.5))
      const wrong = random.pick(['upper', 'empty', 'id', 'extra', 'locale', 'proto', 'value'])
      if (wrong === 'upper') {
        parts[at] = parts[at].charAt(0).toUpperCase() + parts[at].slice(1)
      } else if (wrong === 'empty') {
        parts.splice(at, 0, '')
      } else if (wrong === 'id') {
        parts = [...parts, 'id']
      } else if (wrong === 'extra') {
        parts = [...parts, random.pick(['title', 'name', 'team', 'budget', 'key', 'hash', 'docs'])]
      } else if (wrong === 'locale') {
        parts.splice(at + 1, 0, random.pick(['en', 'nl', 'all']))
      } else if (wrong === 'proto') {
        parts[at] = random.pick(['__proto__', 'constructor', '$where'])
      } else {
        parts.splice(at + 1, 0, 'value')
      }
    }
    const style = random.pick(['dots', 'dots', 'underscores', 'mixed'])
    let text = parts[0] ?? ''
    for (const part of parts.slice(1)) {
      text += (style === 'dots' || (style === 'mixed' && random.chance(0.5)) ? '.' : '__') + part
    }
    return { segments: parts, text }
  }
  const harmless = (): Record<string, unknown> =>
    random.pick([{ id: { exists: true } }, { createdAt: { exists: true } }, { id: { not_equals: 0 } }])
  const wrap = (condition: Record<string, unknown>): Record<string, unknown> => {
    const and = random.pick(['and', 'AND', 'And'])
    const or = random.pick(['or', 'OR', 'Or'])
    return random.pick<() => Record<string, unknown>>([
      () => condition,
      () => condition,
      () => ({ [and]: [condition] }),
      () => ({ [or]: [condition] }),
      () => ({ [or]: [condition, { id: { equals: 0 } }] }),
      () => ({ [or]: [{ [and]: [condition, harmless()] }, { id: { equals: 0 } }] }),
      () => ({ [and]: [{ [or]: [condition] }, harmless()] }),
      () => ({ ...condition, ...harmless() }),
      () => ({ [or]: [condition, harmless()] }),
      () => ({ [and]: [{ [or]: [{ [and]: [condition] }] }] }),
    ])()
  }
  const condition = (segments: string[]) => {
    const operator = random.pick(OPERATORS)
    const spelled = spell(segments)
    return { operator, spelled, where: { [spelled.text]: { [operator]: value(operator) } } }
  }

  const samples: Sample[] = []
  const collections = ['comments', 'posts', 'teams', 'digests', 'users']
  for (let round = 0; round < rounds; round++) {
    for (const slug of collections) {
      const config = app.payload.collections[slug].config
      const plain = pathsOf(fieldsOf(slug))
      const versioned = config.versions
        ? [...plain.flatMap((path) => [['version', ...path], ['parent', ...path]]), ['latest'], ['updatedAt'], ['parent']]
        : []
      for (const versions of versioned.length > 0 ? [false, true] : [false]) {
        // A query on documents now and then names a path of a version, and the other way round.
        const paths = versions ? [...versioned, ...plain.filter(() => random.chance(0.05))] : [...plain, ...versioned.filter(() => random.chance(0.05))]
        for (const path of paths) {
          const actor = random.pick(['reader', 'reader', 'low'] as const)
          const made = condition(path)
          const where = wrap(made.where)
          samples.push({
            actor,
            kind: 'where',
            label: `${slug}${versions ? '/versions' : ''} where ${JSON.stringify(where)}`,
            segments: made.spelled.segments,
            slug,
            versions,
            where,
          })
          const spelled = spell(path)
          const entry = `${random.chance(0.4) ? '-' : ''}${spelled.text}`
          const sort = random.pick<() => string | string[]>([
            () => entry,
            () => entry,
            () => `${entry},id`,
            () => `id,${entry}`,
            () => [entry],
            () => ['-createdAt', entry],
            () => ` ${entry}`,
          ])()
          samples.push({
            actor,
            kind: 'sort',
            label: `${slug}${versions ? '/versions' : ''} sort ${JSON.stringify(sort)}`,
            segments: spelled.segments,
            slug,
            sort,
            versions,
          })
          if (!versions) {
            samples.push({ actor, field: spelled.text, kind: 'distinct', label: `${slug} distinct ${spelled.text}`, segments: spelled.segments, slug, versions })
          }
        }
      }
    }
    // The query of the join of a team over its posts, and of a post over the posts
    // below it, which is also read with drafts.
    for (const path of pathsOf(fieldsOf('posts'))) {
      const made = condition(path)
      const spelled = spell(path)
      const join = random.chance(0.5) ? { where: wrap(made.where) } : { sort: `${random.chance(0.4) ? '-' : ''}${spelled.text}` }
      const slug = random.pick(['teams', 'posts', 'posts'])
      const draft = slug === 'posts' && random.chance(0.5)
      samples.push({ actor: 'reader', draft, join, kind: 'join', label: `${slug} join${draft ? ' with drafts' : ''} ${JSON.stringify(join)}`, segments: spelled.segments, slug, versions: false })
    }
    // Two conditions that end at the same field: one through a relationship that
    // leads back to the collection, one on the document itself.
    for (const slug of collections) {
      for (const [far, near] of pathsBack(slug)) {
        // Values that documents have in one of the two states, so that a condition
        // matches now and then, and one that nothing has.
        const texts = ['kiwi', 'plum', 'first', 'second', 'zebra summary', 'apple summary']
        const stored = () => (random.chance(0.75) ? random.pick<unknown>(texts) : random.pick<unknown>(ids))
        const one = (path: string[], nothing: boolean) => {
          const operator = random.pick(['equals', 'equals', 'equals', 'like', 'in', 'not_equals', 'exists'] as const)
          const operand = operator === 'exists' ? true : nothing ? 'zzzz' : operator === 'in' ? [stored(), stored()] : stored()
          return { [path.join(random.pick(['.', '.', '__']))]: { [operator]: operand } }
        }
        for (let variant = 0; variant < 4; variant++) {
          const pair = [one(far, random.chance(0.6)), one(near, false)]
          const where = { [random.pick(['or', 'or', 'OR', 'and'])]: random.chance(0.5) ? pair : pair.reverse() }
          samples.push({ actor: random.pick(['reader', 'reader', 'low'] as const), kind: 'where', label: `${slug} where ${JSON.stringify(where)}`, segments: far, slug, versions: false, where })
        }
      }
    }
  }
  return samples
}

/** The Local API's read of documents or of their versions. */
const readLocally = (versions: boolean) => (args: object) =>
  (versions ? app.payload.findVersions(args as never) : app.payload.find(args as never)) as Promise<{
    docs?: unknown
    totalDocs?: number
  }>

/** What the answer to a request showed: a status, ids in order, a count. */
type Outcome = Record<string, unknown>

const idsOf = (docs: unknown): ID[] | undefined =>
  Array.isArray(docs) ? (docs as Doc[]).map((doc) => doc.id) : undefined

const ask = async (sample: Sample, index: number): Promise<Outcome> => {
  const actor = sample.actor === 'reader' ? reader : low
  const outcome: Outcome = {}
  const base = `/${sample.slug}${sample.versions ? '/versions' : ''}`
  const encodeKeys = index % 3 === 0
  const local = async (run: () => Promise<{ docs?: unknown; totalDocs?: number; values?: unknown }>) => {
    try {
      const result = await run()
      return { ids: idsOf(result.docs), total: result.totalDocs, values: result.values }
    } catch (error) {
      return { threw: (error as { status?: number }).status ?? (error as Error).name }
    }
  }
  if (sample.kind === 'where') {
    const query = queryString(sample.where, 'where', encodeKeys).join('&')
    const list = await rest(app, 'GET', `${base}?depth=0&limit=100&${query}`, { token: actor.token })
    outcome.list = [list.status, idsOf(list.json?.docs), list.json?.totalDocs]
    if (!sample.versions) {
      const count = await rest(app, 'GET', `${base}/count?${query}`, { token: actor.token })
      outcome.count = [count.status, count.json?.totalDocs]
      // A bulk update that every document refuses, so that nothing is written: the
      // answer names the documents the query reached.
      if (sample.slug === 'comments' || sample.slug === 'digests') {
        // On MongoDB a bulk update now and then answers 500 where the list and the
        // count of the same filter are answered: the server reports
        // `NoSuchTransaction` for a read inside the transaction of the update,
        // which Payload does without the plugin as well. The request is sent
        // again after a pause. If it keeps failing with that error and no other,
        // the bulk update has no answer to compare (`NO_ANSWER`), and the test
        // bounds how often that may happen. Any other server error is an answer
        // like every other, and is compared.
        const send = async () => {
          serverErrors.length = 0
          const answer = await rest(app, 'PATCH', `${base}?depth=0&${query}`, { body: { probe: 'refuse' }, token: actor.token })
          const lostTransaction = answer.status >= 500 && serverErrors.length > 0 && serverErrors.every((text) => /NoSuchTransaction|TransientTransactionError/.test(text))
          return { answer, lostTransaction }
        }
        let bulk = await send()
        for (let attempt = 0; attempt < 4 && bulk.lostTransaction; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 250))
          bulk = await send()
        }
        outcome.bulk = bulk.lostTransaction
          ? NO_ANSWER
          : [bulk.answer.status, idsOf(bulk.answer.json?.docs), ((bulk.answer.json?.errors ?? []) as Doc[]).map((error) => error.id).sort()]
      }
    }
    if (index % 3 === 1) {
      outcome.local = await local(() =>
        readLocally(sample.versions)({
          collection: sample.slug,
          depth: 0,
          limit: 100,
          overrideAccess: false,
          user: actor.user,
          where: sample.where,
        }),
      )
    }
  }
  if (sample.kind === 'sort') {
    const text = Array.isArray(sample.sort) ? sample.sort.map((entry, at) => `sort[${at}]=${encodeURIComponent(entry)}`).join('&') : `sort=${encodeURIComponent(sample.sort as string)}`
    const list = await rest(app, 'GET', `${base}?depth=0&limit=100&${text}`, { token: actor.token })
    outcome.list = [list.status, idsOf(list.json?.docs)]
    if (index % 3 === 1) {
      outcome.local = await local(() =>
        readLocally(sample.versions)({
          collection: sample.slug,
          depth: 0,
          limit: 100,
          overrideAccess: false,
          sort: sample.sort,
          user: actor.user,
        }),
      )
    }
  }
  // GraphQL names fields of related documents with `__` and writes `AND` and `OR`.
  if ((sample.kind === 'where' || sample.kind === 'sort') && !sample.versions && index % 3 === 2 && GRAPHQL_NAMES[sample.slug]) {
    const argument =
      sample.kind === 'sort'
        ? `sort: ${JSON.stringify(Array.isArray(sample.sort) ? sample.sort.join(',') : sample.sort)}`
        : `where: ${literal(graphqlWhere(sample.where as Record<string, unknown>))}`
    const answer = await graphql(app, `{ ${GRAPHQL_NAMES[sample.slug]}(limit: 100, ${argument}) { docs { id } totalDocs } }`, actor.token)
    const data = answer.data?.[GRAPHQL_NAMES[sample.slug]]
    outcome.graphql = data ? [idsOf(data.docs), data.totalDocs] : 'error'
  }
  if (sample.kind === 'distinct') {
    const findDistinct = (app.payload as unknown as { findDistinct?: (args: object) => Promise<{ values?: unknown }> }).findDistinct
    if (findDistinct) {
      outcome.distinct = await local(() =>
        findDistinct.call(app.payload, {
          collection: sample.slug,
          field: sample.field,
          overrideAccess: false,
          user: actor.user,
        }),
      )
    }
  }
  if (sample.kind === 'join') {
    const field = sample.slug === 'teams' ? 'posts' : 'children'
    const query = queryString(sample.join, `joins[${field}]`, encodeKeys).join('&')
    const drafts = sample.draft ? '&draft=true' : ''
    // The documents of a join come as ids, or as documents where Payload has read them.
    const joined = (doc: Doc) => [
      doc.id,
      ((doc[field]?.docs ?? []) as Array<Doc | ID>).map((entry) => (typeof entry === 'object' && entry !== null ? entry.id : entry)),
      doc[field]?.totalDocs,
    ]
    const list = await rest(app, 'GET', `/${sample.slug}?depth=${index % 2}&limit=100&sort=${sample.slug === 'teams' ? 'name' : 'title'}${drafts}&joins[${field}][count]=true&${query}`, { token: actor.token })
    outcome.join = [list.status, ((list.json?.docs ?? []) as Doc[]).map(joined)]
    if (sample.slug === 'posts') {
      const one = await rest(app, 'GET', `/posts/${visiblePosts[index % visiblePosts.length].id}?depth=0${drafts}&${query}`, { token: actor.token })
      outcome.one = [one.status, one.status === 200 ? joined(one.json as Doc) : undefined]
      if (index % 3 === 0) {
        outcome.local = await app.payload
          .find({ collection: 'posts', depth: 0, draft: sample.draft, joins: { children: sample.join }, limit: 100, overrideAccess: false, sort: 'title', user: actor.user } as never)
          .then((result) => (result.docs as Doc[]).map(joined), (error: { status?: number }) => ({ threw: error.status ?? 'error' }))
      }
    }
  }
  return outcome
}

/** The same `where` with the names GraphQL has for it. */
const graphqlWhere = (where: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(where).map(([key, value]) =>
      ['and', 'or'].includes(key.toLowerCase()) && Array.isArray(value)
        ? [key.toUpperCase(), value.map((entry) => graphqlWhere(entry as Record<string, unknown>))]
        : [key.replace(/\./g, '__'), value],
    ),
  )

/** Everything a user can read, by reading every collection as that user. */
const visibleTo = async (actor: Actor): Promise<Record<string, unknown>> => {
  const seen: Record<string, unknown> = {}
  for (const slug of ['comments', 'posts', 'teams', 'digests', 'users', 'roles', 'permission-grants', 'organisations']) {
    const list = await rest(app, 'GET', `/${slug}?depth=0&limit=500&sort=id`, { token: actor.token })
    seen[slug] = list.status === 200 ? list.json.docs : list.status
  }
  for (const slug of ['comments', 'posts']) {
    const versions = await rest(app, 'GET', `/${slug}/versions?depth=0&limit=500&sort=id`, { token: actor.token })
    seen[`${slug} versions`] = versions.status === 200 ? versions.json.docs : versions.status
  }
  return seen
}

/**
 * Changes a document without Payload's hooks, for the hidden fields of documents that
 * the users can read: nothing else about such a document may change, and a hook would
 * add a version to it.
 *
 * Older Payload versions give the document a new `updatedAt` all the same. That the
 * document was written is not hidden data, so the test writes the same documents in
 * the same order once before the first round of queries too (`rewriteNothing`), and
 * compares what the users can read without the times themselves. A list sorted by
 * `updatedAt` is then in the same order in both rounds.
 */
const rewrite = async (collection: string, id: ID, changes: Record<string, unknown>): Promise<void> => {
  const stored = (await app.payload.db.findOne({ collection, where: { id: { equals: id } } } as never)) as Doc
  await app.payload.db.updateOne({ id, collection, data: { ...stored, ...changes } } as never)
}

/** The documents that `changeHiddenData` rewrites, in its order. */
const rewritten = (): Array<[string, ID]> => [
  ['posts', visiblePosts[0].id],
  ['posts', visiblePosts[1].id],
  ['teams', teamA.id],
  ['teams', teamB.id],
  ['teams', teamC.id],
  ['users', pawn.id],
  ['roles', spare.id],
]

const rewriteNothing = async (): Promise<void> => {
  for (const [collection, id] of rewritten()) {
    await rewrite(collection, id, {})
  }
}

const withoutTimes = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, entry: unknown) => (key === 'updatedAt' ? undefined : entry)))

beforeAll(async () => {
  const posts = (name: string): Field => ({ name, type: 'relationship', relationTo: 'posts' })
  app = await startApp('query-oracle', {
    collections: (collections) => [
      ...collections.map((collection): CollectionConfig => {
        if (collection.slug === 'teams') {
          return { ...collection, fields: [...collection.fields, { name: 'posts', type: 'join', collection: 'posts', on: 'team' }] }
        }
        if (collection.slug === 'posts') {
          return {
            ...collection,
            fields: [
              ...collection.fields,
              { name: 'summary', type: 'text', localized: true },
              { name: 'data', type: 'json' },
              // A relationship back to the collection itself, with fields that the SQL
              // adapters keep in side tables (`labels`, `summary`, `seeAlso`): a filter
              // through `parent` and one on the document's own field then meet in one
              // table. `children` is the join over it, and the drafts make Payload
              // read a join from the versions for `draft=true`.
              { name: 'parent', type: 'relationship', relationTo: 'posts' },
              { name: 'labels', type: 'text', hasMany: true },
              { name: 'seeAlso', type: 'relationship', hasMany: true, relationTo: 'posts' },
              { name: 'children', type: 'join', collection: 'posts', on: 'parent' },
            ],
            versions: { drafts: true },
          }
        }
        if (collection.slug === 'comments') {
          return {
            ...collection,
            fields: [
              ...collection.fields,
              // Refuses one value, for a bulk update that must not write anything.
              { name: 'probe', type: 'text', validate: (value: unknown) => (value === 'refuse' ? 'Refused on purpose.' : true) },
              { name: 'meta', type: 'group', fields: [posts('post2'), { name: 'note', type: 'text' }] },
              { name: 'refs', type: 'array', fields: [posts('post'), { name: 'label', type: 'text' }] },
              {
                name: 'layout',
                type: 'blocks',
                blocks: [
                  { slug: 'ref', fields: [posts('bpost'), { name: 'caption', type: 'text' }] },
                  { slug: 'quote', fields: [{ name: 'caption', type: 'text' }, posts('source')] },
                ],
              },
              {
                type: 'tabs',
                tabs: [{ name: 'extra', fields: [posts('related'), { name: 'rating', type: 'number' }] }],
              },
              { name: 'subject', type: 'relationship', relationTo: ['posts', 'pages'] },
              { name: 'tags', type: 'relationship', hasMany: true, relationTo: 'posts' },
              { ...posts('featured'), localized: true } as Field,
            ],
            versions: true,
          }
        }
        return collection
      }),
      {
        slug: 'digests',
        access: { read: ({ req }) => Boolean(req.user) },
        fields: [
          { name: 'text', type: 'text' },
          { name: 'probe', type: 'text', validate: (value: unknown) => (value === 'refuse' ? 'Refused on purpose.' : true) },
          { name: 'posts', type: 'relationship', hasMany: true, relationTo: 'posts' },
        ],
      },
    ],
    extra: { localization: { defaultLocale: 'en', locales: ['en', 'nl'] } },
  })
  app.payload.collections.posts.config.access.readVersions = app.perms.canReadVersions('posts:read') as never
  const logError = app.payload.logger.error.bind(app.payload.logger)
  app.payload.logger.error = ((...args: unknown[]) => {
    const [first] = args as [{ err?: { codeName?: string; errorLabels?: string[]; message?: string }; msg?: string } | string]
    serverErrors.push(typeof first === 'string' ? first : `${first?.err?.message ?? first?.msg ?? ''} ${first?.err?.codeName ?? ''} ${(first?.err?.errorLabels ?? []).join(' ')}`)
    return (logError as (...rest: unknown[]) => void)(...args)
  }) as never
  // The accounts and documents of the dev app, for the list views at the end of this file.
  await seed(app.payload)
  const create = (collection: string, data: object) => app.payload.create({ collection, data } as never) as Promise<Doc>
  teamA = await create('teams', { name: 'A', budget: 100 })
  teamB = await create('teams', { name: 'B', budget: 900 })
  teamC = await create('teams', { name: 'C', budget: 400 })
  const organisation = await create('organisations', { name: 'Example' })
  visiblePosts = [
    await create('posts', { data: { a: { b: 'one' } }, internalNotes: 'alpha-notes', labels: ['first'], summary: 'first', team: teamA.id, title: 'alpha visible' }),
    await create('posts', { internalNotes: 'kiwi-notes', labels: ['kiwi', 'plum'], organisation: organisation.id, published: true, summary: 'second', team: teamA.id, title: 'kiwi visible' }),
    await create('posts', { labels: ['plum'], summary: 'zebra summary', team: teamA.id, title: 'mid visible' }),
  ]
  hiddenPosts = [
    await create('posts', { data: { a: { b: 'zebra' } }, internalNotes: 'zebra-notes', labels: ['kiwi'], summary: 'zebra summary', team: teamB.id, title: 'zebra secret' }),
    await create('posts', { labels: ['plum'], organisation: organisation.id, published: true, summary: 'second', team: teamB.id, title: 'mango secret' }),
    await create('posts', { internalNotes: 'q7x', team: teamC.id, title: 'q7x-salary-plan' }),
    await create('posts', { team: teamC.id, title: 'beta secret' }),
  ]
  const [alpha, kiwi, mid] = visiblePosts
  const [zebra, mango, salary, beta] = hiddenPosts
  // Visible posts under hidden parents and the other way round, and a chain of two.
  const relate = (post: Doc, data: object) => app.payload.update({ id: post.id, collection: 'posts', data, depth: 0 } as never)
  await relate(alpha, { parent: zebra.id, seeAlso: [kiwi.id, zebra.id] })
  await relate(mid, { parent: mango.id, seeAlso: [mango.id] })
  await relate(zebra, { parent: mango.id, seeAlso: [kiwi.id] })
  await relate(mango, { seeAlso: [mid.id, alpha.id] })
  await relate(salary, { parent: kiwi.id })
  await relate(beta, { parent: alpha.id, seeAlso: [alpha.id] })
  const comment = (text: string, data: object) => create('comments', { text, ...data })
  await comment('on-alpha', { post: alpha.id, meta: { note: 'n1', post2: zebra.id }, tags: [alpha.id, zebra.id] })
  await comment('on-zebra', { post: zebra.id, meta: { post2: alpha.id }, refs: [{ label: 'r1', post: alpha.id }, { label: 'r2', post: zebra.id }] })
  await comment('on-mango', { post: mango.id, layout: [{ blockType: 'ref', bpost: mango.id, caption: 'c1' }, { blockType: 'quote', caption: 'c2', source: kiwi.id }] })
  await comment('on-salary', { post: salary.id, extra: { rating: 3, related: salary.id }, subject: { relationTo: 'posts', value: salary.id } })
  await comment('on-kiwi', { post: kiwi.id, featured: beta.id, refs: [{ post: mango.id }], tags: [mango.id] })
  await comment('on-beta', { post: beta.id, extra: { related: kiwi.id }, featured: kiwi.id, layout: [{ blockType: 'ref', bpost: alpha.id }] })
  await comment('on-mid', { post: mid.id, meta: { post2: salary.id }, refs: [{ post: beta.id }, { post: kiwi.id }], subject: { relationTo: 'posts', value: mid.id } })
  await comment('on-nothing', {})
  await create('digests', { posts: [alpha.id, zebra.id], text: 'alpha-and-zebra' })
  await create('digests', { posts: [mango.id], text: 'mango-only' })
  await create('digests', { posts: [kiwi.id, mid.id], text: 'visible-only' })
  spare = await create('roles', { capabilities: ['posts:read'], key: 'spare', label: 'Spare' })
  pawn = (await createActor(app, { capabilities: ['posts:read'], roles: ['editor'] })).user as unknown as Doc
  low = await createActor(app)
  reader = await createActor(app, { capabilities: ['teams:read'] })
  await grant(app, reader, { id: teamA.id, collection: 'teams' }, { capabilities: ['posts:read'] })
}, 300_000)
afterAll(() => app?.stop())

/** Changes everything the two users cannot read, and nothing they can. */
const changeHiddenData = async (): Promise<void> => {
  const update = (collection: string, id: ID, data: object) => app.payload.update({ id, collection, data } as never)
  const [zebra, mango, salary, beta] = hiddenPosts
  // The titles change places in the alphabet, and the posts change teams.
  const [alpha, kiwi, mid] = visiblePosts
  await update('posts', zebra.id, { data: { a: { b: 'apple' } }, internalNotes: 'changed', labels: ['plum'], parent: null, seeAlso: [mid.id], summary: 'apple summary', team: teamC.id, title: 'apple moved' })
  await update('posts', mango.id, { labels: ['kiwi', 'first'], organisation: null, published: false, seeAlso: [kiwi.id], summary: 'first', title: 'yak secret' })
  await update('posts', salary.id, { internalNotes: 'zebra', parent: alpha.id, team: teamB.id, title: 'zebra secret' })
  await update('posts', beta.id, { parent: kiwi.id, seeAlso: [], title: 'q7x-salary-plan' })
  await app.payload.create({ collection: 'posts', data: { team: teamB.id, title: 'mango secret' } } as never)
  // Hidden fields of documents the users can read.
  // What another user holds, and what a role contains.
  const viewer = (await app.payload.find({ collection: 'roles', where: { key: { equals: 'viewer' } } })).docs[0] as Doc
  const changes: Array<Record<string, unknown>> = [
    { internalNotes: 'zebra-notes' },
    { internalNotes: null },
    { budget: 900 },
    { budget: 100 },
    { budget: 600 },
    { capabilities: ['teams:read'], roles: [viewer.id] },
    { capabilities: ['*'] },
  ]
  for (const [index, [collection, id]] of rewritten().entries()) {
    await rewrite(collection, id, changes[index])
  }
}

describe('a query as a user with limited rights', () => {
  it('answers the same whatever the data is that the user cannot read', async () => {
    const samples = buildSamples()
    await rewriteNothing()
    const before = withoutTimes({ low: await visibleTo(low), reader: await visibleTo(reader) })
    const first: Outcome[] = []
    for (const [index, sample] of samples.entries()) {
      first.push(await ask(sample, index))
    }
    await changeHiddenData()
    // The change itself must be one the users cannot see by reading.
    expect(withoutTimes({ low: await visibleTo(low), reader: await visibleTo(reader) })).toEqual(before)

    const differences: string[] = []
    let unanswered = 0
    let refused = 0
    const verdicts: string[] = []
    for (const [index, sample] of samples.entries()) {
      const second = await ask(sample, index)
      // The time of the last write to a document the users can read is not hidden, and
      // it is not the same in both rounds (see `rewrite`). A list sorted by it is
      // compared, a filter on its value and a read of its values are not.
      const aboutTimes = sample.kind !== 'sort' && sample.segments.includes('updatedAt')
      // A bulk update without an answer in one of the rounds is left out of the
      // comparison. Its filter is the one of the list and the count, which are compared.
      if (first[index].bulk === NO_ANSWER || second.bulk === NO_ANSWER) {
        unanswered += 1
        delete first[index].bulk
        delete second.bulk
      }
      if (!aboutTimes && JSON.stringify(second) !== JSON.stringify(first[index])) {
        differences.push(`${sample.actor}: ${sample.label}\n    before ${JSON.stringify(first[index])}\n    after  ${JSON.stringify(second)}`)
      }
      const status = (second.list as unknown[] | undefined)?.[0] ?? (second.join as unknown[] | undefined)?.[0] ?? (second.distinct as { threw?: unknown } | undefined)?.threw
      refused += status === 400 ? 1 : 0
      verdicts.push(`${status === 400 ? 'refused ' : 'answered'} ${sample.actor}: ${sample.label}`)
    }
    if (process.env.ORACLE_OUT) {
      mkdirSync(dirname(process.env.ORACLE_OUT), { recursive: true })
      const kinds: Record<string, number> = {}
      for (const sample of samples) {
        kinds[sample.kind] = (kinds[sample.kind] ?? 0) + 1
      }
      writeFileSync(
        process.env.ORACLE_OUT,
        JSON.stringify(
          {
            adapter: process.env.DATABASE_ADAPTER ?? 'sqlite',
            answered: samples.length - refused,
            differences,
            unanswered,
            kinds,
            payload: (JSON.parse(readFileSync(new URL('../node_modules/payload/package.json', import.meta.url), 'utf8')) as { version: string }).version,
            refused,
            rounds,
            samples: samples.length,
            seed: seedNumber,
            verdicts,
          },
          null,
          2,
        ),
      )
    }
    // Both happen: a test in which every query is refused, or none, has tested little.
    expect(refused).toBeGreaterThan(samples.length / 20)
    expect(samples.length - refused).toBeGreaterThan(samples.length / 20)
    // Only MongoDB loses the answer of a bulk update, and seldom.
    expect(unanswered).toBeLessThanOrEqual(process.env.DATABASE_ADAPTER === 'mongodb' ? Math.ceil(samples.length / 100) : 0)
    expect(differences.slice(0, 25), `${differences.length} of ${samples.length} queries gave something away`).toEqual([])
  }, 1_800_000)
})

/**
 * The list views of the admin panel of the dev app: every collection with its default
 * list, a search, a sort on every column and the filters the panel builds. A review
 * of the plugin opened these 69 addresses in a browser as the scoped user
 * `lead@example.com` and as the administrator. The guard has to leave all of them
 * alone, except the six that name a field the scoped user may not read, for which
 * the panel shows an empty list.
 */
describe('the list views of the admin panel', () => {
  // On the app of this file: the dev app with its seed, and more fields and documents.
  let ids: { editor: ID; organisation: ID; post: ID; web: ID }
  const tokens: Record<string, string> = {}

  beforeAll(async () => {
    const first = async (collection: string, where: object) =>
      ((await app.payload.find({ collection, where } as never)).docs[0] as Doc).id
    ids = {
      editor: await first('roles', { key: { equals: 'editor' } }),
      organisation: await first('organisations', { name: { equals: 'Example Ltd' } }),
      post: await first('posts', { title: { equals: 'Launch notes' } }),
      web: await first('teams', { name: { equals: 'Web' } }),
    }
    const admin = await first('users', { email: { equals: 'admin@example.com' } })
    await app.payload.update({ id: admin, collection: 'users', data: { roles: [await first('roles', { key: { equals: 'admin' } })] } } as never)
    for (const name of ['admin', 'lead']) {
      const login = await app.payload.login({ collection: 'users', data: { email: `${name}@example.com`, password: 'test' } })
      tokens[name] = login.token as string
    }
  }, 120_000)

  it('are answered as before, for the scoped user and for the administrator', async () => {
    const columns: Record<string, string[]> = {
      comments: ['text', 'post', '-post'],
      customers: ['email'],
      folders: ['name', 'parent'],
      organisations: ['name'],
      'permission-grants': ['holder', 'scope', 'roles', 'capabilities', 'updatedAt'],
      posts: ['title', 'team', 'organisation', 'internalNotes', 'published', 'updatedAt', '-title'],
      roles: ['label', 'key', 'system', 'updatedAt', 'capabilities'],
      teams: ['name', 'budget', 'updatedAt'],
      users: ['email', 'name', 'teams', 'roles', 'capabilities', 'updatedAt'],
      workspaces: ['name'],
    }
    const filter = (condition: string) => `where[or][0][and][0]${condition}`
    const filters: Record<string, string[]> = {
      comments: [filter(`[post][equals]=${ids.post}`), filter('[text][like]=comment')],
      'permission-grants': [
        filter(`[roles][in][0]=${ids.editor}`),
        filter('[capabilities][in][0]=teams:read'),
        `${filter('[scope][equals][relationTo]=teams')}&${filter(`[scope][equals][value]=${ids.web}`)}`,
      ],
      posts: [
        filter(`[team][equals]=${ids.web}`),
        filter('[title][like]=Launch'),
        filter(`[organisation][equals]=${ids.organisation}`),
        filter('[published][equals]=false'),
      ],
      roles: [filter('[key][equals]=editor'), filter('[capabilities][in][0]=*')],
      teams: [filter('[budget][greater_than]=1')],
      users: [filter(`[teams][in][0]=${ids.web}`), filter('[email][like]=lead'), filter(`[roles][in][0]=${ids.editor}`)],
    }
    // What the scoped user may not read: the roles and capabilities of other users,
    // the budget of a team, and the notes of a post outside a team they edit in.
    const hiddenFromLead = [
      'users?sort=roles',
      'users?sort=capabilities',
      `users?${filters.users[2]}`,
      'teams?sort=budget',
      `teams?${filters.teams[0]}`,
      'posts?sort=internalNotes',
    ]
    const addresses: string[] = []
    for (const [slug, sorts] of Object.entries(columns)) {
      // The panel searches in the field a collection uses as its title.
      const title = (app.payload.collections[slug].config.admin as { useAsTitle?: string }).useAsTitle ?? 'id'
      addresses.push(
        `${slug}?limit=10`,
        `${slug}?where[${title}][like]=a`,
        ...sorts.map((sort) => `${slug}?sort=${sort}`),
        ...(filters[slug] ?? []).map((query) => `${slug}?${query}`),
      )
    }
    expect(addresses).toHaveLength(69)
    const unexpected: string[] = []
    for (const [name, token] of Object.entries(tokens)) {
      for (const address of addresses) {
        const response = await rest(app, 'GET', `/${address}`, { token })
        const expected = name === 'lead' && hiddenFromLead.includes(address) ? 400 : 200
        if (response.status !== expected) {
          unexpected.push(`${name}: ${address} answered ${response.status} ${response.json?.errors?.[0]?.message ?? ''}`)
        }
      }
    }
    expect(unexpected).toEqual([])
  })
})
