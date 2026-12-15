import { expect, test } from 'claude-code/testing'

import { plain } from '../hooks/cells.ts'
import { instructionsFor, parseCommand, parseKeep, parseTokens, parseTopics, pickGrid, tokens } from '../hooks/topics.ts'

const TOPICS = [
  { title: 'Auto-compact control mod', gist: 'session.compact hook holds it; picker pane' },
  { title: 'Delegator line wrapping', gist: 'separate session fixes it' },
  { title: 'BIR JSON receipts', gist: 'VATable totals still off by rounding' },
]

test('topics come from JSON, or from numbered lines when the model ignored the shape', () => {
  const json = 'Sure.\n{"topics":[{"title":"A","gist":"a"},{"title":" B ","gist":""},{"title":"","gist":"dropped"}]}'
  expect(parseTopics(json)).toEqual([
    { title: 'A', gist: 'a' },
    { title: 'B', gist: '' },
  ])
  expect(parseTopics('1. **Mod design** - picker pane\n2) Tests — mocks\n- Docs: README')).toEqual([
    { title: 'Mod design', gist: 'picker pane' },
    { title: 'Tests', gist: 'mocks' },
    { title: 'Docs', gist: 'README' },
  ])
  const many = JSON.stringify({ topics: Array.from({ length: 8 }, (_, i) => ({ title: `T${i}`, gist: '' })) })
  expect(parseTopics(many)).toHaveLength(5)
  expect(parseTopics('no topics here')).toEqual([])
})

test('typed topic numbers: spaces, commas and ranges, in range, once each', () => {
  expect(parseKeep('1 3', 5)).toEqual([1, 3])
  expect(parseKeep('3,1,3', 5)).toEqual([1, 3])
  expect(parseKeep('2-4', 5)).toEqual([2, 3, 4])
  expect(parseKeep('0 6 9', 5)).toEqual([])
})

test('token counts as typed', () => {
  expect(parseTokens('300k')).toBe(300_000)
  expect(parseTokens('0.4m')).toBe(400_000)
  expect(parseTokens('250000')).toBe(250_000)
  expect(parseTokens('lots')).toBe(null)
  expect(tokens(412_345)).toBe('412k')
  expect(tokens(1_000_000)).toBe('1M')
})

test('the command reads a pick, a keep, all, and a threshold within what /autocompact takes', () => {
  expect(parseCommand('')).toEqual({ kind: 'pick' })
  expect(parseCommand(' 1 3 ')).toEqual({ kind: 'keep', text: '1 3' })
  expect(parseCommand('ALL')).toEqual({ kind: 'all' })
  expect(parseCommand('at 300k')).toEqual({ kind: 'at', value: 300_000 })
  expect(parseCommand('at auto')).toEqual({ kind: 'at', value: 'auto' })
  expect(parseCommand('at')).toEqual({ kind: 'at', value: null })
  expect(parseCommand('at 50k').kind).toBe('bad')
  expect(parseCommand('at 2m').kind).toBe('bad')
  expect(parseCommand('please').kind).toBe('bad')
})

test('instructions keep the chosen topics in full and condense the rest', () => {
  const text = instructionsFor(TOPICS, [1, 3], 'mention the PR number')
  expect(text).toContain('Preserve these topics in full detail')
  expect(text).toContain('1. Auto-compact control mod (session.compact hook holds it; picker pane)')
  expect(text).toContain('3. BIR JSON receipts')
  expect(text).toContain('Condense these other topics to at most one line each')
  expect(text).toContain('2. Delegator line wrapping')
  expect(text.endsWith('mention the PR number')).toBe(true)
  expect(instructionsFor(TOPICS, [1, 2, 3])).not.toContain('Condense')
})

test('the picker fits every width, ticks what is chosen, and binds a key to each topic', () => {
  for (const width of [30, 48, 80, 120, 160]) {
    const g = pickGrid({ topics: TOPICS, chosen: [2], trigger: 'auto', tokens: 412_000, threshold: 400_000 }, width)
    const rows = plain(g)
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(width)
    expect(rows.find(r => r.includes('Delegator'))?.startsWith('[✓] 2')).toBe(true)
    expect(rows.find(r => r.includes('Auto-compact control'))?.startsWith('[ ] 1')).toBe(true)
    expect(g.keys).toMatchObject({ '1': 't1', '2': 't2', '3': 't3', c: 'go', a: 'all', x: 'later' })
  }
  const wide = plain(pickGrid({ topics: TOPICS, chosen: [1, 3], trigger: 'auto', tokens: 412_000, threshold: 400_000 }, 100))
  expect(wide[0]).toContain('COMPACT · auto-compact · keep which topics?')
  expect(wide[0]?.trimEnd().endsWith('412k of 400k')).toBe(true)
  expect(wide.at(-1)).toContain('c compact, keep 1 3')
  const none = plain(pickGrid({ topics: TOPICS, chosen: [], trigger: 'manual' }, 100))
  expect(none.at(-1)).toContain('c compact, pick a topic')
})

test('a gist longer than two rows ends its second row in …', () => {
  const long = { title: 'HTTP/2 multiplexing vs keep-alive', gist: 'Explained sequential reuse vs interleaved streams; TCP head-of-line blocking remains, which HTTP/3 over QUIC removes' }
  const rows = plain(pickGrid({ topics: [long, TOPICS[1]!], chosen: [], trigger: 'manual' }, 48))
  const gist = rows.slice(rows.findIndex(r => r.includes('HTTP/2')) + 1, rows.findIndex(r => r.includes('HTTP/2')) + 3)
  expect(gist[0]).toContain('Explained sequential')
  expect(gist[1]?.trimEnd().endsWith('…')).toBe(true)
  expect(rows.some(r => r.includes('QUIC removes'))).toBe(false)
  for (const r of rows) expect(r.length).toBeLessThanOrEqual(48)
})
