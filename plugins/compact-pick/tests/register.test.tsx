import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import type { On } from 'claude-code'

import { plain } from '../hooks/cells.ts'
import type { CellsProps } from '../hooks/cells.ts'

const TOPICS = JSON.stringify({
  topics: [
    { title: 'Auto-compact control mod', gist: 'hook holds it; picker pane' },
    { title: 'Delegator line wrapping', gist: 'separate session' },
    { title: 'BIR JSON receipts', gist: 'totals off by rounding' },
    { title: 'Release notes', gist: 'drafted' },
    { title: 'CI flakes', gist: 'retry added' },
  ],
})

const PANE = { title: 'Compact', isFocused: true, bodyColumns: 80, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 30 }, view: {} }
const MESSAGES = [{ role: 'user' as const, text: 'summary', toolUses: [] }]
const USAGE = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

type World = {
  /** The context's size the engine reports. */
  tokens: number
  /** How each surface answers a pane open: drawn, or held back as on a narrow terminal. */
  isPlaced: boolean
  /** An engine before `wait` on panes answers the waiting open at once. */
  canWait: boolean
  forks: number
  forkText: string
  opens: { wait: boolean }[]
  closes: unknown[]
  /** What each compaction core ran with. */
  compacted: { trigger: string; instructions?: string }[]
  asked: { question: string; options: string[] }[]
  answers: (string | null)[]
  logs: string[]
  commands: { command: string; args: string }[]
  /** Resolves the waiting open: what `$.ui.close` carried. */
  waiting: ((value: unknown) => void) | null
  clock: MockClock
}

function world(on: On): World {
  const w: World = { tokens: 412_000, isPlaced: true, canWait: true, forks: 0, forkText: TOPICS, opens: [], closes: [], compacted: [], asked: [], answers: [], logs: [], commands: [], waiting: null, clock: mock.clock(on, { now: Date.parse('2026-12-15T09:00:00Z') }) }
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.usage', () => ({
    value: { startedAt: 0, rateLimits: [], context: { tokens: w.tokens, window: 1_000_000, percent: Math.round(w.tokens / 10_000), breakdown: { autoCompactThreshold: 400_000 } } } as never,
  }))
  on('model.fork', () => {
    w.forks += 1
    return { value: { isAnswered: true as const, text: w.forkText, usage: USAGE, model: 'claude-opus-5-5' } as never }
  })
  on('ui.open', async ($, e) => {
    const wait = (e as { wait?: boolean }).wait === true
    w.opens.push({ wait })
    if (!w.isPlaced) return { value: { isPlaced: false as const, reason: 'opened unasked under 144 columns' } }
    if (!wait || !w.canWait) return { value: { isPlaced: true as const } }
    const value = await new Promise<unknown>(resolve => {
      w.waiting = resolve
    })
    return { value: { isPlaced: true as const, origin: { kind: 'plugin' }, value } as never }
  })
  on('ui.close', ($, e) => {
    const value = (e as { value?: unknown }).value
    w.closes.push(value)
    const waiting = w.waiting
    w.waiting = null
    waiting?.(value)
    return { value: undefined }
  })
  on('ui.log', ($, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    w.logs.push(`toast: ${e.text}`)
    return { value: undefined }
  })
  on('command.run', ($, e) => {
    w.commands.push({ command: e.command, args: e.args })
    return { text: '' }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = e.questions[0]
    if (!q) return { deny: 'no question' }
    w.asked.push({ question: q.question, options: q.options.map(o => o.label) })
    const answer = w.answers.shift()
    if (answer === undefined || answer === null) return { deny: 'The user dismissed the question.' }
    return { result: { questions: e.questions, answers: { [q.question]: answer }, annotations: {} } }
  })
  on('session.compact', ($, e) => {
    w.compacted.push({ trigger: e.trigger, instructions: e.instructions })
    return { messages: MESSAGES, tokensBefore: w.tokens, tokensAfter: 30_000 }
  })
  return w
}

/** Runs the mod's command as the person typing it would. */
const cmd = ($: Engine, args: string) => ($.command.run as unknown as (e: unknown) => Promise<{ text?: string }>)({ command: 'compact-pick', args })

declare const setTimeout: (fn: () => void, ms: number) => unknown

const start = ($: Engine) => $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })

/** Raises the engine's own compaction, as its threshold or the person's `/compact` does. */
const compact = ($: Engine, trigger: 'auto' | 'manual' | 'precompute', instructions?: string) =>
  ($.session.compact as unknown as (e: unknown) => Promise<{ skip?: string; messages?: unknown[] }>)({ trigger, messages: MESSAGES, ...(instructions ? { instructions } : {}) })

async function waitFor(isDone: () => boolean) {
  for (let i = 0; i < 100 && !isDone(); i++) await new Promise<void>(r => setTimeout(() => r(), 1))
}

/**
 * Waits until the picker's waiting open is in, so the pane can be drawn and pressed. Null where the engine
 * asked in its question dialog instead: one before waiting panes (`$.ui.open` with `wait`, 2.1.341 and
 * later) never hands `wait` on, and the tests' preset dialog answers stand in for the keys.
 */
async function picker($: Engine, w: World) {
  const asked = w.asked.length
  await waitFor(() => w.waiting !== null || w.asked.length > asked)
  if (w.waiting === null) return null
  const ui = await $.ui.mount({ plugin: 'compact-pick', surface: 'terminal', component: 'Pane', requestId: 'compact-pick', props: PANE })
  const rows = async () => plain(((await ui.find({ type: 'Client', key: 'compact-pick' }))?.props.props as CellsProps | undefined) ?? { rows: [] }).map(r => r.trimEnd())
  return { ui, rows }
}

test('an auto-compaction waits for the pick, then keeps the chosen topics in full', async ($, on) => {
  const w = world(on)
  await start($)
  w.answers = ['1. Auto-compact control mod, 3. BIR JSON receipts']
  const done = compact($, 'auto')
  const shown = await picker($, w)
  if (shown) {
    const { ui, rows } = shown
    expect((await rows())[0]).toContain('COMPACT · auto-compact · keep which topics?')
    expect((await rows())[0]).toContain('412k of 400k')
    expect(w.compacted).toEqual([])
    await ui.key({ key: '1' })
    await ui.key({ key: '3' })
    expect((await rows()).find(r => r.includes('BIR'))?.startsWith('[✓] 3')).toBe(true)
    await ui.key({ key: 'c' })
    await done
    await ui.unmount()
    expect(w.closes).toEqual([{ action: 'go', chosen: [1, 3] }])
    expect(w.asked).toEqual([])
  }
  const r = await done

  expect(r.skip).toBe(undefined)
  expect(w.compacted).toHaveLength(1)
  expect(w.compacted[0]?.trigger).toBe('auto')
  const said = w.compacted[0]?.instructions ?? ''
  expect(said).toContain('Preserve these topics in full detail')
  expect(said).toContain('1. Auto-compact control mod')
  expect(said).toContain('3. BIR JSON receipts')
  expect(said).toMatch(/Condense[^]*2\. Delegator line wrapping/)
  expect(w.forks).toBe(1)
  // The transcript already labels the line with the plugin, so the text does not name it again.
  expect(w.logs).toContain('Kept in detail: 1. Auto-compact control mod; 3. BIR JSON receipts')
})

test('"not now" skips the compaction and the engine’s next tries until the context grows', async ($, on) => {
  const w = world(on)
  await start($)
  w.answers = [null, '1 2 3 4 5']
  const first = compact($, 'auto')
  const shown = await picker($, w)
  if (shown) {
    const { ui } = shown
    await ui.key({ key: 'x' })
    await first
    await ui.unmount()
  }
  expect((await first).skip).toContain('not now')

  w.tokens = 420_000
  expect((await compact($, 'auto')).skip).toContain('postponed')
  expect(w.forks).toBe(1)

  // Past 5% of the window more, it asks again.
  w.tokens = 470_000
  const again = compact($, 'auto')
  const second = await picker($, w)
  if (second) {
    await second.ui.key({ key: 'a' })
    await again
    await second.ui.unmount()
    expect(w.compacted.at(-1)?.instructions).toBe(undefined)
  }
  expect((await again).skip).toBe(undefined)
  expect(w.forks).toBe(2)
})

test('never held: a /compact with instructions, a subagent, the engine near its limit; precompute is skipped', async ($, on) => {
  const w = world(on)
  await start($)
  await compact($, 'manual', 'keep the PR')
  expect(w.compacted.at(-1)).toEqual({ trigger: 'manual', instructions: 'keep the PR' })
  await ($.session.compact as unknown as (e: unknown) => Promise<unknown>)({ trigger: 'auto', messages: MESSAGES, agentId: 'agent-1' })
  expect(w.compacted).toHaveLength(2)
  w.tokens = 960_000
  await compact($, 'auto')
  expect(w.compacted).toHaveLength(3)
  expect(w.logs.some(l => l.includes('nearly at the model’s limit'))).toBe(true)
  expect((await compact($, 'precompute')).skip).toBeDefined()
  expect(w.compacted).toHaveLength(3)
  expect(w.forks).toBe(0)
})

test('where the pane cannot be drawn, the question comes in the dialog: four topics, the fifth typed', async ($, on) => {
  const w = world(on)
  w.isPlaced = false
  w.answers = ['2. Delegator line wrapping, 4. Release notes']
  await start($)
  const r = await compact($, 'manual')
  expect(r.skip).toBe(undefined)
  expect(w.asked[0]?.options).toEqual(['1. Auto-compact control mod', '2. Delegator line wrapping', '3. BIR JSON receipts', '4. Release notes'])
  expect(w.asked[0]?.question).toContain('5. CI flakes')
  expect(w.compacted[0]?.instructions).toMatch(/full detail[^\n]*\n2\. Delegator[^\n]*\n4\. Release notes/)
  expect(w.logs.some(l => l.includes('5. CI flakes'))).toBe(true)

  // Typed under Other.
  w.answers = ['1 5']
  await compact($, 'manual')
  expect(w.compacted[1]?.instructions).toMatch(/full detail[^\n]*\n1\. Auto-compact[^\n]*\n5\. CI flakes/)
})

test('an engine that cannot wait on a pane gets the dialog too', async ($, on) => {
  const w = world(on)
  w.canWait = false
  w.answers = [null]
  await start($)
  const r = await compact($, 'manual')
  expect(r.skip).toContain('not now')
  expect(w.asked).toHaveLength(1)
  expect(w.compacted).toEqual([])
})

test('/compact-pick picks under the command, then runs Claude Code’s /compact with the kept topics', async ($, on) => {
  const w = world(on)
  await start($)
  const r = await cmd($, '1 3')
  expect(r.text ?? '').toContain('Compacting, keeping 1. Auto-compact control mod; 3. BIR JSON receipts')
  await w.clock.advance(1)
  await waitFor(() => w.commands.length > 0)
  expect(w.commands[0]?.command).toBe('compact')
  expect(w.commands[0]?.args).toMatch(/full detail[^\n]*\n1\. Auto-compact[^\n]*\n3\. BIR JSON receipts/)
  // The topics just listed are named again without another fork.
  await cmd($, '2')
  expect(w.forks).toBe(1)

  // Bare: the picker opens under the command.
  w.answers = ['5']
  const picked = cmd($, '')
  const shown = await picker($, w)
  if (shown) {
    const { ui } = shown
    await ui.key({ key: '5' })
    await ui.key({ key: 'c' })
    await picked
    await ui.unmount()
  }
  expect(await picked).toEqual({ text: 'Compacting, keeping 5. CI flakes.' })
  await w.clock.advance(1)
  await waitFor(() => w.commands.length > 2)
  expect(w.commands[2]?.args).toMatch(/full detail[^\n]*\n5\. CI flakes/)

  // all: the next bare /compact runs unasked.
  await cmd($, 'all')
  await w.clock.advance(1)
  await waitFor(() => w.commands.length > 3)
  expect(w.commands[3]).toEqual({ command: 'compact', args: '' })
  await compact($, 'manual')
  expect(w.compacted).toEqual([{ trigger: 'manual', instructions: undefined }])
})

test('/compact-pick at sets the window through /autocompact, within what it takes', async ($, on) => {
  const w = world(on)
  await start($)
  const at = await cmd($, 'at 300k')
  expect(at.text ?? '').toContain('Setting the auto-compact window to 300k tokens')
  await w.clock.advance(1)
  await waitFor(() => w.commands.length > 0)
  expect(w.logs).toEqual([])
  expect(w.commands[0]).toEqual({ command: 'autocompact', args: '300000' })
  const shown = await cmd($, 'at')
  expect(shown.text ?? '').toBe('Auto-compact runs at 400k tokens. The context holds 412k. /compact-pick at 300k changes it.')
  const bad = await cmd($, 'at 20k')
  expect(bad.text ?? '').toContain('100k to 1M')
  expect(w.commands).toHaveLength(1)
})

test('the topics could not be read: the compaction runs as the engine’s', async ($, on) => {
  const w = world(on)
  w.forkText = 'nothing useful'
  await start($)
  const r = await compact($, 'manual')
  expect(r.skip).toBe(undefined)
  expect(w.compacted).toEqual([{ trigger: 'manual', instructions: undefined }])
  expect(w.logs.some(l => l.includes('too few topics'))).toBe(true)
})

test('the picker draws the same rows on the terminal and the desktop, and as text with buttons elsewhere', async ($, on) => {
  const w = world(on)
  await start($)
  w.answers = ['2, 4']
  const done = compact($, 'manual')
  const shown = await picker($, w)
  // An engine before waiting panes asks in its dialog instead (the tests above cover it): no pane to draw.
  if (!shown) {
    expect((await done).skip).toBe(undefined)
    return
  }
  await shown.ui.unmount()
  const seen: Record<string, string[]> = {}
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'compact-pick', surface, component: 'Pane', requestId: 'compact-pick', props: PANE })
    seen[surface] = plain((await ui.find({ type: 'Client', key: 'compact-pick' }))?.props.props as CellsProps)
    await ui.unmount()
  }
  expect(seen.desktop).toEqual(seen.terminal)
  for (const [surface, topic] of [['vscode', 't2'], ['mobile', 't4']] as const) {
    const ui = await $.ui.mount({ plugin: 'compact-pick', surface, component: 'Pane', requestId: 'compact-pick', props: PANE })
    expect(await ui.findAll({ type: 'Button' })).toHaveLength(8)
    await ui.press({ key: topic })
    await ui.unmount()
  }
  const ui = await $.ui.mount({ plugin: 'compact-pick', surface: 'terminal', component: 'Pane', requestId: 'compact-pick', props: PANE })
  await ui.key({ key: 'c' })
  await ui.unmount()
  expect((await done).skip).toBe(undefined)
  expect(w.compacted[0]?.instructions).toMatch(/full detail[^\n]*\n2\. Delegator[^\n]*\n4\. Release notes/)
})
