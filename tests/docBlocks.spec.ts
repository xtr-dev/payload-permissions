import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Every TypeScript code block in the README and in docs/ has a copy in tests/recipes/,
 * which `pnpm typecheck` compiles and other tests run. This test keeps the two from
 * drifting apart: each line of a block must be a line of some file under tests/recipes/.
 *
 * Three kinds of line are not compared, because they cannot be the same in both places:
 * import lines (a block imports the published package, a copy imports `src/`), blank
 * lines, and a comment that names the file a block belongs in.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pages = ['README.md', 'docs/DESIGN.md', 'docs/guards.md', 'docs/recipes.md', 'docs/reference.md', 'docs/scopes.md']

/** The trimmed lines of every source file under tests/recipes/, generated types excepted. */
const copies = new Set(
  readdirSync(path.join(root, 'tests/recipes'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && entry.name !== 'payload-types.ts')
    .flatMap((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8').split('\n'))
    .map((line) => line.trim()),
)

const compared = (line: string): boolean =>
  line !== '' && !line.startsWith('import ') && !/^\/\/ \S+\.tsx?(?: \(.*\))?$/.test(line)

/** The lines of the `ts` and `tsx` blocks of a page that no file under tests/recipes/ has. */
const linesWithoutCopy = (page: string): string[] => {
  const missing: string[] = []
  let inBlock = false
  readFileSync(path.join(root, page), 'utf8')
    .split('\n')
    .forEach((raw, index) => {
      const line = raw.trim()
      if (!inBlock && /^```tsx?$/.test(line)) {
        inBlock = true
      } else if (inBlock && line === '```') {
        inBlock = false
      } else if (inBlock && compared(line) && !copies.has(line)) {
        missing.push(`${page}:${index + 1}: ${line}`)
      }
    })
  return missing
}

describe('the code blocks of the README and docs/', () => {
  it.each(pages)('%s: every line of every TypeScript block is in tests/recipes/', (page) => {
    expect(linesWithoutCopy(page)).toEqual([])
  })
})
