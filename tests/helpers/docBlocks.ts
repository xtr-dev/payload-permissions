/**
 * Compares the TypeScript code blocks of a Markdown page with source files that are
 * compiled, so that a block a reader copies is code that compiles.
 *
 * A block has a copy when one file holds all of it: the lines of the block, in order
 * and with nothing between them, and every name the block imports. Indentation, blank
 * lines, a comma at the end of a line and a comment that names the file a block belongs
 * in are not compared. The comma is left out because a block often shows one entry of a
 * list, which its copy has between other entries. An
 * import is compared by what it imports and from where, because a block imports the
 * published package and a copy imports the source of it.
 *
 * A block that shows a call on its own, such as `permissionsPlugin(perms, {`, matches a
 * copy that gives the result a name or returns it: `export const plugin =
 * permissionsPlugin(perms, {`. The copy needs the name to be compiled and run.
 *
 * A copy may hold lines that a block cannot have, such as the function a fragment is
 * written in. Such a line ends in `// not in the block` and is left out of the copy.
 *
 * The brackets of a block must be in pairs. A block that lost its first or its last
 * line is still a run of lines of its copy, and this is what gives it away.
 *
 * A block may leave lines out with a line that is only `// ...`. The parts before and
 * after it must then each be in the file in a row, in the order of the block.
 *
 * An import from a file of the reader's own project, such as `'../permissions'`, has no
 * counterpart in a copy, which declares the name itself. Its path is checked instead:
 * seen from the file the block is written for, it must lead to one of the files the
 * pages tell the reader to make (`projectFiles`). The block names its file in a first
 * line such as `// src/collections/Posts.ts`.
 *
 * A block inside a quote (`> `) or a list is a block like any other.
 */

/**
 * The files of the reader's project that the pages import from, without extension. A
 * page that introduces another file adds it here.
 */
const projectFiles: readonly string[] = [
  'src/permissions',
  'src/collections/Posts',
  'src/app/(frontend)/reports/Report',
  'src/app/(frontend)/reports/Toolbar',
]

export interface Block {
  /** The line number of the opening fence, counted from 1. */
  line: number
  lines: string[]
  page: string
}

export interface Copy {
  name: string
  text: string
}

interface Import {
  from: string
  names: string[]
  /** The module as the statement writes it. */
  specifier: string
  typeOnly: boolean
}

/**
 * Where a copy imports from, for a module that a block names differently. A relative
 * path is compared by its last part, because a copy lives in another folder than the
 * file the block is written for.
 */
const moduleOfCopy: Array<[RegExp, string]> = [
  [/(?:\.\.\/)+src\/index\.js$/, '@xtr-dev/payload-permissions'],
  [/(?:\.\.\/)+src\/exports\/client\.js$/, '@xtr-dev/payload-permissions/client'],
  [/(?:\.\.\/)+dev\/payload\.config\.js$/, '@payload-config'],
  // The README keeps its `definePermissions` call in `permissions.ts`.
  [/(?:\.\.?\/)+readme\.js$/, './permissions'],
]

const moduleName = (specifier: string): string => {
  for (const [pattern, name] of moduleOfCopy) {
    if (pattern.test(specifier)) {
      return name
    }
  }
  const plain = specifier.replace(/\.js$/, '')
  return plain.startsWith('.') ? `./${plain.split('/').pop()}` : plain
}

const isImport = (line: string): boolean => /^import\s/.test(line)
const endsImport = (line: string): boolean => / from ['"]/.test(line) || /^import ['"]/.test(line)

/** The import statements of a text, with a default import under the name `default as <name>`. */
const importsOf = (text: string): Import[] => {
  const statements: string[] = []
  let current: string | undefined
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (current === undefined && isImport(line)) {
      current = line
    } else if (current !== undefined) {
      // The rest of an import statement that is written over several lines.
      current += ` ${line}`
    }
    if (current !== undefined && endsImport(line)) {
      statements.push(current)
      current = undefined
    }
  }
  return statements.flatMap((statement) => {
    const from = /from ['"]([^'"]+)['"]/.exec(statement)
    if (!from) {
      return []
    }
    const typeOnly = statement.startsWith('import type ')
    const clause = statement.slice(typeOnly ? 'import type '.length : 'import '.length, from.index)
    const braces = /\{([^}]*)\}/.exec(clause)
    const defaultName = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim()
    return {
      from: moduleName(from[1]),
      specifier: from[1],
      names: [
        ...(defaultName ? [`default as ${defaultName}`] : []),
        ...(braces ? braces[1].split(',').map((name) => name.trim()).filter(Boolean) : []),
      ],
      typeOnly,
    }
  })
}

const fileName = /^\/\/ (\S+\.tsx?)(?: \(.*\))?$/
const namesFile = (line: string): boolean => fileName.test(line)

/** A relative module, seen from the folder of `file`, as a path from the project root. */
const projectPath = (file: string, specifier: string): string => {
  const parts = file.split('/').slice(0, -1)
  for (const part of specifier.replace(/\.[jt]sx?$/, '').split('/')) {
    if (part === '..') {
      parts.pop()
    } else if (part !== '.') {
      parts.push(part)
    }
  }
  return parts.join('/')
}

/** The lines that are compared one to one: trimmed, without blank lines and imports. */
const body = (lines: string[]): string[] => {
  const kept: string[] = []
  let inImport = false
  for (const raw of lines) {
    const line = raw.trim()
    if (inImport) {
      inImport = !endsImport(line)
    } else if (isImport(line)) {
      inImport = !endsImport(line)
    } else if (line !== '' && !namesFile(line) && !line.endsWith('// not in the block')) {
      kept.push(line.replace(/,$/, ''))
    }
  }
  return kept
}

/**
 * The blocks of a page whose fence says TypeScript: `ts`, `tsx` or `typescript`, behind
 * backticks or tildes.
 *
 * Throws when a block opens inside another or the last one is not closed. A closing
 * line that is lost would otherwise turn the text after it into a block without a
 * language, and the next TypeScript block into text that nothing compares. Throws too
 * when the line after a TypeScript block is not empty: a closing line that moved up
 * leaves the rest of the code there, as text.
 */
export const blocksOf = (page: string, markdown: string): Block[] => {
  const blocks: Block[] = []
  const all = markdown.split('\n')
  // A quote mark in front of a line is Markdown and no part of the code. It is taken
  // off the lines of a block that opens behind one, and off no other: a line of code
  // can begin with `>` itself.
  const unquoted = (raw: string): string => raw.replace(/^\s*(?:>\s?)+/, '')
  let open: { fence: string; lines: string[]; quoted: boolean; start: number; typescript: boolean } | undefined
  all.forEach((whole, index) => {
    const raw = !open || open.quoted ? unquoted(whole) : whole
    const line = raw.trim()
    if (!open) {
      const fence = /^(`{3,}|~{3,})\s*([\w-]*)/.exec(line)
      if (fence) {
        open = {
          fence: fence[1],
          lines: [],
          quoted: raw !== whole,
          start: index + 1,
          typescript: /^(?:ts|tsx|typescript)$/i.test(fence[2]),
        }
      }
    } else if (line.startsWith(open.fence) && line.slice(open.fence.length).trim() === '') {
      if (open.typescript) {
        blocks.push({ line: open.start, lines: open.lines, page })
        if (unquoted(all[index + 1] ?? '').trim() !== '') {
          throw new Error(`${page}:${index + 2}: the line after a code block must be empty`)
        }
      }
      open = undefined
    } else if (line.startsWith(open.fence) && /^\s*\w/.test(line.slice(open.fence.length))) {
      throw new Error(`${page}:${index + 1}: a code block opens inside the block that opens on line ${open.start}`)
    } else {
      open.lines.push(raw)
    }
  })
  if (open) {
    throw new Error(`${page}:${open.start}: this code block is not closed`)
  }
  return blocks
}

const leavesOut = (line: string): boolean => line === '// ...'

const named = /^(?:(?:export\s+)?const\s+\w+\s*=\s*(?:\(\)\s*=>\s*)?|return\s+)/

/**
 * Whether a line of a copy is the line of a block. Two differences are allowed: the
 * copy gives a name to what the block writes on its own or as the default export, and
 * the copy does not export a declaration the block exports.
 */
const same = (copied: string | undefined, wanted: string): boolean =>
  copied === wanted ||
  (copied !== undefined &&
    (`export ${copied}` === wanted ||
      (named.test(copied) && copied.replace(named, '') === wanted.replace(/^export default /, ''))))

/**
 * How many lines from the start of `wanted` are found in `lines`: each part between
 * two `// ...` lines in a row, and the parts after one another. The count includes the
 * `// ...` lines passed, so it equals `wanted.length` when everything is found.
 */
const longestRun = (wanted: string[], lines: string[]): number => {
  let best = 0
  /** Tries to match `wanted` from `at` on, at or after position `from` of `lines`. */
  const match = (at: number, from: number, anywhere: boolean): void => {
    best = Math.max(best, at)
    if (at === wanted.length) {
      return
    }
    if (leavesOut(wanted[at])) {
      match(at + 1, from, true)
      return
    }
    const last = anywhere ? lines.length - 1 : from
    for (let start = from; start <= last && best < wanted.length; start++) {
      if (same(lines[start], wanted[at])) {
        let length = 1
        while (at + length < wanted.length && !leavesOut(wanted[at + length]) && same(lines[start + length], wanted[at + length])) {
          length++
        }
        const end = at + length
        if (end === wanted.length || leavesOut(wanted[end])) {
          match(end, start + length, false)
        } else {
          best = Math.max(best, end)
        }
      }
    }
  }
  match(0, 0, true)
  return best
}

/**
 * The first bracket of a block that has no partner, in words, or `undefined`. Text in
 * quotes and comments is not looked at.
 */
const unpairedBracket = (lines: string[]): string | undefined => {
  const closes: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  const open: string[] = []
  for (const line of lines) {
    const code = line
      .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '')
      .replace(/\/\/.*$/, '')
    for (const character of code) {
      if ('([{'.includes(character)) {
        open.push(character)
      } else if (character in closes && open.pop() !== closes[character]) {
        return `this block closes a bracket it does not open: ${line.trim()}`
      }
    }
  }
  return open.length > 0 ? `this block does not close every bracket it opens: ${open.join(' ')}` : undefined
}

/**
 * What keeps a block from having a copy, or `undefined` when one of the files holds
 * all of it. The answer names the file that comes closest and the first line or import
 * it does not have.
 */
export const missingFrom = (block: Block, copies: Copy[]): string | undefined => {
  const where = `${block.page}:${block.line}`
  const wanted = body(block.lines)
  const unpaired = unpairedBracket(block.lines)
  if (unpaired) {
    return `${where}: ${unpaired}`
  }
  const imports = importsOf(block.lines.map((line) => line.trim()).join('\n'))
  if (wanted.length === 0 && imports.length === 0) {
    return undefined
  }
  const relative = imports.filter(({ specifier }) => specifier.startsWith('.'))
  if (relative.length > 0) {
    const file = block.lines.map((line) => fileName.exec(line.trim())?.[1]).find(Boolean)
    if (!file) {
      return `${where}: this block imports from '${relative[0].specifier}' and does not say which file it is, in a first line such as // src/payload.config.ts`
    }
    for (const { specifier } of relative) {
      const target = projectPath(file, specifier)
      if (!projectFiles.includes(target)) {
        return `${where}: '${specifier}' in ${file} is ${target}, which is not a file the pages tell the reader to make`
      }
    }
  }
  let closest = { name: '', reason: `${where}: no copy has the first line of this block: ${wanted[0]}`, run: 0 }
  for (const copy of copies) {
    const run = longestRun(wanted, body(copy.text.split('\n')))
    if (run < wanted.length) {
      if (run > closest.run) {
        closest = {
          name: copy.name,
          reason: `${where}: ${copy.name} has the first ${run} lines of this block in a row, and then not: ${wanted[run]}`,
          run,
        }
      }
      continue
    }
    const copied = importsOf(copy.text)
    /**
     * A file of the reader's own project, such as `./permissions`, can be this copy:
     * the copy then declares the name where the block imports it.
     */
    const declares = (name: string): boolean =>
      new RegExp(`^export (?:const|function|class|type|interface) ${name.replace(/^type /, '')}\\b`, 'm').test(copy.text)
    const unmatched = imports.flatMap((wantedImport) =>
      wantedImport.names
        .filter(
          (name) =>
            !(wantedImport.from.startsWith('./') && /^[\w ]+$/.test(name) && !name.startsWith('default as ') && declares(name)) &&
            !copied.some(
              (candidate) =>
                candidate.from === wantedImport.from &&
                candidate.typeOnly === wantedImport.typeOnly &&
                candidate.names.includes(name),
            ),
        )
        .map((name) => `${wantedImport.typeOnly ? 'type ' : ''}${name} from '${wantedImport.from}'`),
    )
    if (unmatched.length === 0) {
      return undefined
    }
    closest = { name: copy.name, reason: `${where}: ${copy.name} has the lines of this block but does not import ${unmatched.join(', ')}`, run }
  }
  return closest.reason
}
