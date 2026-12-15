import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import type { Copy } from './helpers/docBlocks.js'

import { blocksOf, missingFrom } from './helpers/docBlocks.js'

/**
 * Every TypeScript code block in the README, CONTRIBUTING.md and docs/ has a copy in
 * tests/recipes/, which `pnpm typecheck` compiles and other tests run. This test keeps
 * the two from drifting apart: one file under tests/recipes/ must hold the whole block.
 * What "the whole block" means is in tests/helpers/docBlocks.ts.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pages = [
  'README.md',
  'CONTRIBUTING.md',
  ...readdirSync(path.join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => `docs/${name}`),
]

/** Every source file under tests/recipes/, generated types excepted. */
const copies: Copy[] = readdirSync(path.join(root, 'tests/recipes'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && entry.name !== 'payload-types.ts')
  .map((entry) => ({
    name: path.relative(root, path.join(entry.parentPath, entry.name)),
    text: readFileSync(path.join(entry.parentPath, entry.name), 'utf8'),
  }))

const blocks = (page: string, markdown = readFileSync(path.join(root, page), 'utf8')) => blocksOf(page, markdown)
const withoutCopy = (page: string, markdown?: string): string[] =>
  blocks(page, markdown).flatMap((block) => missingFrom(block, copies) ?? [])

describe('the code blocks of the README, CONTRIBUTING.md and docs/', () => {
  it.each(pages)('%s: every TypeScript block is in one file of tests/recipes/, whole and in order', (page) => {
    expect(withoutCopy(page)).toEqual([])
  })

  it('finds the blocks at all', () => {
    expect(blocks('README.md').length).toBeGreaterThan(10)
    expect(blocks('docs/guards.md').length).toBeGreaterThan(2)
  })
})

/**
 * The comparison itself, tried on the README with one change at a time. Each change
 * leaves every line of the block a line of some copy, so a comparison of single lines
 * would pass all of them.
 */
describe('a block that differs from its copy', () => {
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
  const lines = readme.split('\n')
  /** The first block of the README with an import and at least six lines of code. */
  const block = blocks('README.md').find(
    (candidate) =>
      candidate.lines.some((line) => /^import .* from '@xtr-dev\/payload-permissions'/.test(line)) &&
      candidate.lines.filter((line) => line.trim() !== '' && !line.startsWith('import ')).length >= 6,
  )!
  /** Index in `lines` of the block's code lines, imports and blank lines left out. */
  const code = block.lines
    .map((line, offset) => ({ index: block.line + offset, line }))
    .filter(({ line }) => line.trim() !== '' && !line.startsWith('import '))
  const changed = (change: (copy: string[]) => void): string[] => {
    const copy = [...lines]
    change(copy)
    return withoutCopy('README.md', copy.join('\n'))
  }

  it('is reported when a line is deleted', () => {
    const failures = changed((copy) => copy.splice(code[2].index, 1))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain(`README.md:${block.line}`)
  })

  it('is reported when its first or its last line of code is deleted', () => {
    // What is left is still a run of lines of the copy. Its brackets are not in pairs.
    expect(changed((copy) => copy.splice(code[0].index, 1))).toHaveLength(1)
    expect(changed((copy) => copy.splice(code[code.length - 1].index, 1))).toHaveLength(1)
  })

  it('is reported when a line is moved', () => {
    const failures = changed((copy) => {
      const [moved] = copy.splice(code[1].index, 1)
      copy.splice(code[3].index, 0, moved)
    })
    expect(failures).toHaveLength(1)
  })

  it('is reported when the closing line moves up or is lost, which would hide the blocks after it', () => {
    const end = block.line + block.lines.length
    expect(lines[end].trim()).toBe('```')
    expect(() =>
      changed((copy) => {
        const [fence] = copy.splice(end, 1)
        copy.splice(code[2].index, 0, fence)
      }),
    ).toThrow(/the line after a code block must be empty/)
    expect(() => changed((copy) => copy.splice(end, 1))).toThrow(/a code block opens inside the block/)
  })

  it('is reported when a line of another block of the same copy takes the place of one', () => {
    const other = blocks('README.md').find((candidate) => candidate.line !== block.line && candidate.lines.length > 3)!
    const borrowed = other.lines.find((line) => line.trim() !== '' && !line.startsWith('import ') && !block.lines.includes(line))!
    expect(changed((copy) => (copy[code[2].index] = borrowed))).toHaveLength(1)
  })

  it('is reported when an import changes: another name, another module, or a type import made a value import', () => {
    const index = block.line + block.lines.findIndex((line) => /from '@xtr-dev\/payload-permissions'/.test(line))
    const original = lines[index]
    const name = /\{\s*(\w+)/.exec(original)![1]
    for (const replacement of [
      original.replace(name, 'somethingElse'),
      original.replace("'@xtr-dev/payload-permissions'", "'@xtr-dev/payload-permissions/client'"),
      original.replace("'@xtr-dev/payload-permissions'", "'payload'"),
    ]) {
      expect(replacement).not.toBe(original)
      const failures = changed((copy) => (copy[index] = replacement))
      expect(failures, replacement).toHaveLength(1)
      expect(failures[0]).toContain('does not import')
    }
  })

  it('is reported when an import from a file of the project changes its path', () => {
    const index = lines.findIndex((line) => line.includes("from './collections/Posts'"))
    expect(index).toBeGreaterThan(0)
    for (const [from, to] of [
      ["'./collections/Posts'", "'./collections/Post'"],
      ["'./collections/Posts'", "'../collections/Posts'"],
      ["'./collections/Posts'", "'./Posts'"],
    ]) {
      const failures = changed((copy) => (copy[index] = copy[index].replace(from, to)))
      expect(failures, to).toHaveLength(1)
      expect(failures[0], to).toContain('not a file the pages tell the reader to make')
    }
    const deeper = lines.findIndex((line) => line.includes("from '../permissions'"))
    expect(deeper).toBeGreaterThan(0)
    expect(changed((copy) => (copy[deeper] = copy[deeper].replace("'../permissions'", "'./permissions'")))).toHaveLength(1)
    // Without the line that names the file, the path cannot be checked.
    const page = ['```ts', "import { perms } from './permissions'", '', 'export const access = perms.crud', '```', ''].join('\n')
    expect(withoutCopy('page.md', page)[0]).toContain('does not say which file it is')
  })

  it('is found inside a quote, and a line of code that begins with > is left as it is', () => {
    const quoted = ['> Note.', '>', '> ```ts', '> const answer: number = notInAnyCopy()', '> ```', '>', '> More.'].join('\n')
    expect(withoutCopy('page.md', quoted)).toHaveLength(1)
    const nested = ['> > ```ts', '> > const answer: number = notInAnyCopy()', '> > ```', ''].join('\n')
    expect(withoutCopy('page.md', nested)).toHaveLength(1)
    const [block] = blocksOf('page.md', ['```tsx', '<Gate', '  cap="posts:read"', '>', '```', ''].join('\n'))
    expect(block.lines).toEqual(['<Gate', '  cap="posts:read"', '>'])
  })

  it('is found behind a `typescript` fence and behind tildes as well', () => {
    for (const fence of ['```typescript', '~~~ts', '~~~tsx', '````ts']) {
      const closing = fence.replace(/[a-z]+$/, '')
      const page = ['Text.', '', fence, 'const answer: number = notInAnyCopy()', closing, ''].join('\n')
      expect(withoutCopy('page.md', page), fence).toHaveLength(1)
    }
    // Other languages are not compared.
    expect(withoutCopy('page.md', ['```sh', 'pnpm test', '```'].join('\n'))).toEqual([])
  })
})
