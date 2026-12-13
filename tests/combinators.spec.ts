import type { Access, AccessArgs, AccessResult, Where } from 'payload'

import { describe, expect, it, vi } from 'vitest'

import { allOf, anyOf, firstOf } from '../src/index.js'

const args = {} as AccessArgs
const W1: Where = { team: { equals: 1 } }
const W2: Where = { author: { equals: 2 } }
const fixed = (result: AccessResult): Access => () => result
const run = (access: Access) => access(args)

// The truth tables of docs/DESIGN.md, row by row.
describe('anyOf', () => {
  it.each<[string, AccessResult[], AccessResult]>([
    ['true or false', [true, false], true],
    ['false or true', [false, true], true],
    ['true or where', [true, W1], true],
    ['where or true', [W1, true], true],
    ['false or false', [false, false], false],
    ['false or where', [false, W1], W1],
    ['where or false', [W1, false], W1],
    ['where or where', [W1, W2], { or: [W1, W2] }],
    ['nothing', [], false],
  ])('%s', async (_name, inputs, expected) => {
    expect(await run(anyOf(...inputs.map(fixed)))).toEqual(expected)
  })

  it('keeps the documents of a later where, which firstOf drops', async () => {
    expect(await run(anyOf(fixed(W1), fixed(W2)))).toEqual({ or: [W1, W2] })
    expect(await run(firstOf(fixed(W1), fixed(W2)))).toEqual(W1)
  })
})

describe('allOf', () => {
  it.each<[string, AccessResult[], AccessResult]>([
    ['true and true', [true, true], true],
    ['true and false', [true, false], false],
    ['false and true', [false, true], false],
    ['false and where', [false, W1], false],
    ['where and false', [W1, false], false],
    ['true and where', [true, W1], W1],
    ['where and true', [W1, true], W1],
    ['where and where', [W1, W2], { and: [W1, W2] }],
    ['nothing', [], false],
  ])('%s', async (_name, inputs, expected) => {
    expect(await run(allOf(...inputs.map(fixed)))).toEqual(expected)
  })

  it('does not call the functions after a refusal', async () => {
    const later = vi.fn(() => true)
    expect(await run(allOf(fixed(false), later))).toBe(false)
    expect(later).not.toHaveBeenCalled()
  })

  it('treats a missing result as a refusal', async () => {
    expect(await run(allOf(fixed(undefined as unknown as boolean), fixed(true)))).toBe(false)
  })
})

describe('firstOf', () => {
  it.each<[string, AccessResult[], AccessResult]>([
    ['false then true', [false, true], true],
    ['false then where', [false, W1], W1],
    ['where then true', [W1, true], W1],
    ['true then where', [true, W1], true],
    ['false then false', [false, false], false],
    ['nothing', [], false],
  ])('%s', async (_name, inputs, expected) => {
    expect(await run(firstOf(...inputs.map(fixed)))).toEqual(expected)
  })

  it('does not call the functions after the one that decides', async () => {
    const later = vi.fn(() => true)
    await run(firstOf(fixed(W1), later))
    expect(later).not.toHaveBeenCalled()
  })
})
