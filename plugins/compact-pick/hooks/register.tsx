/**
 * compact-pick: you choose what survives a compaction.
 *
 * When the conversation is about to be compacted (the engine at its auto-compact threshold, or your
 * `/compact` with nothing after it), the compaction waits. A fork of the main chat names the 3 to 5 topics
 * the conversation covered, a picker pane lists them, and you tick the ones to keep. The compaction then
 * runs with instructions to keep those in full detail and condense the rest to a line each.
 *
 *   - `/compact-pick` opens the picker now and compacts on your pick;
 *   - `/compact-pick 1 3` compacts at once, keeping topics 1 and 3 of the latest list;
 *   - `/compact-pick all` compacts as the engine would;
 *   - `/compact-pick at 300k` sets the auto-compact window through Claude Code's own `/autocompact`
 *     (`at auto` puts the model's default back; `at` alone says where it stands).
 *
 * In the picker: 1-5 tick a topic, c compacts, a keeps all, x or Esc is "not now": the compaction is
 * skipped and the engine asks again once the context has grown a little more.
 *
 * The picker is one grid of cells, painted the same in the terminal and the desktop app. Where no pane
 * can be placed (a terminal narrower than an unasked pane needs, VS Code, mobile), the same question
 * comes in Claude Code's own question dialog, which takes up to four topics as options and the rest as
 * typed numbers.
 *
 * Never held: a subagent's own compaction, a `/compact` with instructions, a plugin's compaction, and an
 * auto-compaction once the context is within 5% of the model's window, where waiting could fail the turn.
 * The engine's ahead-of-time summary (`precompute`) is skipped, since it would be made without your pick.
 *
 * Reaches: model.fork (the topics), session.usage, session.compact, the pane, ui.ask (its fallback),
 * command.run of autocompact.
 */
import { atom, read, update } from 'claude-code'
import type { BoxProps, ButtonProps, ClientProps, ElementConstructor, EngineInterface, PaneOpenArgs, Register, SessionCompactInput, TextProps } from 'claude-code'

import type { LastTopics, Pick, PickTrigger, Topic } from '../types'
import type { CellsProps } from './cells.ts'
import { nextRetry } from './retry.ts'
import type { Retries } from './retry.ts'
import { ACTIONS, TOPICS_PROMPT, instructionsFor, parseCommand, parseKeep, parseTopics, pickGrid, tokens, topicList } from './topics.ts'

export const PANE = 'compact-pick'
/** How close to the model's window an auto-compaction may come before it runs without asking. */
export const LIMIT_SHARE = 0.95
/** After "not now", how much the context grows (a share of the window) before the engine's next compaction asks again. */
export const POSTPONE_SHARE = 0.05

const pickA = atom({ plugin: 'compact-pick', key: 'pick' } as const, null as Pick | null)
const lastA = atom({ plugin: 'compact-pick', key: 'last' } as const, null as LastTopics | null)

type Ui = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
  Client?: ElementConstructor<ClientProps>
}

type Measure = { tokens?: number; window?: number; threshold?: number }

/** How a pick ended: topics to keep, every topic (the engine's own compaction), not now, another pick still open, or no topics to pick from. */
type Choice = { kind: 'keep'; topics: Topic[]; keep: number[] } | { kind: 'all' } | { kind: 'later' } | { kind: 'busy' } | { kind: 'none'; why: string }

// Module state: lost on a reload, which also drops a pick in progress (its compaction then runs as the engine's).
let waitMs = 10 * 60_000
/** While set, an auto-compaction below this many tokens is skipped without asking: the person said not now. */
let postponedBelow: number | null = null
let isPicking = false
/** `/compact-pick all`: the next `/compact` runs as the engine's, unasked. */
let passOnce = false
const gridFaults = new Set<string>()
const gridRetries = new Map<string, Retries>()

async function measure($: EngineInterface): Promise<Measure> {
  const u = await $.session.usage({ breakdown: 'summary' }).catch(() => null)
  if (!u) return {}
  return { tokens: u.context.tokens, window: u.context.window, threshold: u.context.breakdown?.autoCompactThreshold }
}

/** The conversation's topics, named by a fork of the main chat, which reads it from the prompt cache. */
async function readTopics($: EngineInterface): Promise<{ topics: Topic[] } | { why: string }> {
  const fork = await $.model.fork({ prompt: TOPICS_PROMPT }).catch((err: unknown) => ({ isAnswered: false as const, reason: String(err) }))
  if (!fork.isAnswered) return { why: `the topics could not be read (${fork.reason})` }
  const topics = parseTopics(fork.text)
  if (topics.length < 2) return { why: 'the conversation has too few topics to pick from' }
  const at = await $.clock.now()
  await update($, lastA, () => ({ topics, at }))
  return { topics }
}

/**
 * `$.ui.open` with `wait`, and `$.ui.close` with a `value`, as Claude Code 2.1.341 and later take them. An
 * older engine answers the open at once, with no `origin`: the pick then goes to the dialog.
 */
type WaitOpen = (pane: PaneOpenArgs & { wait: true }) => Promise<{ isPlaced: boolean; origin?: unknown; value?: unknown }>
type ValueClose = (pane: { id: string; value?: unknown }) => Promise<void>
const closeWith = ($: EngineInterface, value?: unknown) => ($.ui.close as ValueClose)({ id: PANE, value }).catch(() => undefined)

/** Waits for the person's pick in the pane; null when no surface draws it now, or the engine cannot wait on it. */
async function pickInPane($: EngineInterface, p: Pick): Promise<Choice | null> {
  await update($, pickA, () => p)
  const pane = { id: PANE, title: 'Compact', focus: true as const, closeOnEscape: true as const, holdToasts: true as const, rows: p.topics.length * 3 + 4 }
  const first = await $.ui.open(pane).catch(() => ({ isPlaced: false as const }))
  let closed: Awaited<ReturnType<WaitOpen>> | null = null
  if (first.isPlaced) {
    const timer = waitMs > 0 ? $.clock.after(waitMs, () => void closeWith($, { action: 'timeout' })) : null
    closed = await ($.ui.open as unknown as WaitOpen)({ ...pane, wait: true }).catch(() => null)
    timer?.cancel()
  }
  await update($, pickA, () => null)
  if (closed?.origin === undefined) {
    await closeWith($)
    return null
  }
  // The pick rides on the close: a state read in this dispatch sees the moment it began, not the ticks since.
  const { action, chosen = [] } = (closed.value ?? {}) as { action?: string; chosen?: number[] }
  if (action === ACTIONS.go && chosen.length > 0) return { kind: 'keep', topics: p.topics, keep: chosen }
  if (action === ACTIONS.all) return { kind: 'all' }
  if (action === 'timeout') {
    $.ui.log(`Nobody picked in ${Math.round(waitMs / 60_000)} min, so every topic is kept`)
    return { kind: 'all' }
  }
  return { kind: 'later' }
}

/** The same question in Claude Code's own dialog: up to four topics as options, any others as typed numbers. */
async function pickInDialog($: EngineInterface, topics: Topic[]): Promise<Choice> {
  const options = topics.slice(0, 4).map((t, i) => `${i + 1}. ${t.title}`)
  const rest = topics.slice(4).map((t, i) => `${i + 5}. ${t.title}`)
  const question = rest.length > 0 ? `Keep which topics in full? Also ${rest.join(', ')}: type numbers under Other to pick it (1 5).` : 'Keep which topics in full? The rest are condensed to a line each.'
  $.ui.log(`The conversation's topics\n${topicList(topics)}`)
  let answer: string
  try {
    answer = await $.ui.ask(question, { header: 'Compact', options, multiSelect: true })
  } catch {
    return { kind: 'later' }
  }
  const picked = options.flatMap((label, i) => (answer.includes(label) ? [i + 1] : []))
  const keep = picked.length > 0 ? picked : parseKeep(answer, topics.length)
  return keep.length > 0 ? { kind: 'keep', topics, keep } : { kind: 'later' }
}

async function choose($: EngineInterface, trigger: PickTrigger, m: Measure): Promise<Choice> {
  if (isPicking) return { kind: 'busy' }
  isPicking = true
  try {
    const got = await readTopics($)
    if ('why' in got) return { kind: 'none', why: got.why }
    const p: Pick = { topics: got.topics, chosen: [], trigger, tokens: m.tokens, threshold: m.threshold }
    return (await pickInPane($, p)) ?? (await pickInDialog($, got.topics))
  } finally {
    isPicking = false
  }
}

const keptList = (c: Extract<Choice, { kind: 'keep' }>) => c.keep.map(n => `${n}. ${c.topics[n - 1]?.title ?? ''}`).join('; ')
const sentence = (text: string) => `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}`

/**
 * What a compaction goes on with once the person has picked: the event, its instructions rewritten to keep
 * the chosen topics, or a skip. Only the main conversation's threshold and bare `/compact` wait for a pick.
 */
async function hold($: EngineInterface, e: SessionCompactInput): Promise<SessionCompactInput | { skip: string }> {
  if (e.agentId !== undefined || e.trigger === 'plugin') return e
  if (passOnce && e.trigger === 'manual') {
    passOnce = false
    return e
  }
  if (e.trigger === 'precompute') return { skip: 'compact-pick asks you first' }
  if (e.trigger === 'manual' && (e.instructions ?? '').trim() !== '') return e
  const m = await measure($)
  if (e.trigger === 'auto') {
    const isAtLimit = m.tokens !== undefined && m.window !== undefined && m.tokens >= m.window * LIMIT_SHARE
    if (isAtLimit) {
      $.ui.log('The context is nearly at the model’s limit, so it compacts without asking')
      return e
    }
    if (postponedBelow !== null && (m.tokens ?? 0) < postponedBelow) return { skip: 'postponed: /compact-pick when you are ready' }
  }
  const c = await choose($, e.trigger === 'auto' ? 'auto' : 'manual', m)
  if (c.kind === 'none') {
    $.ui.log(`${sentence(c.why)}, so it compacts as usual`)
    return e
  }
  if (c.kind === 'busy') return { skip: 'the picker is already open' }
  if (c.kind === 'later') {
    if (e.trigger === 'auto' && m.tokens !== undefined && m.window !== undefined) postponedBelow = m.tokens + m.window * POSTPONE_SHARE
    return { skip: 'not now: /compact-pick when you are ready' }
  }
  if (c.kind === 'all') return e
  $.ui.log(`Kept in detail: ${keptList(c)}`)
  return { ...e, instructions: instructionsFor(c.topics, c.keep, e.instructions) }
}

/**
 * Runs Claude Code's own `/compact` once this command has ended (a compaction cannot run under the command
 * that asks for it): with the chosen topics as its instructions, or bare, where the picker then asks.
 */
function runCompact($: EngineInterface, instructions?: string) {
  later($, () => $.command.run({ command: 'compact', args: instructions ?? '' }), 'Could not compact')
}

/**
 * Runs a command of Claude Code's once the one running now has ended: the engine refuses a command (or a
 * compaction) from a command's own hook, since it would wait on what that hook holds.
 */
function later($: EngineInterface, run: () => Promise<unknown>, failed: string) {
  $.clock.after(0, () => void run().catch((err: unknown) => $.ui.toast(`${failed}: ${String(err).slice(0, 160)}`)))
}

async function setWindow($: EngineInterface, value: 'auto' | number | null): Promise<string> {
  if (value === null) {
    const m = await measure($)
    const at = m.threshold === undefined ? 'off' : `${tokens(m.threshold)} tokens`
    const now = m.tokens === undefined ? '' : ` The context holds ${tokens(m.tokens)}.`
    return `Auto-compact runs at ${at}.${now} /compact-pick at 300k changes it.`
  }
  // Claude Code's own command saves the window where /autocompact keeps it; it runs once this command ends.
  later($, () => $.command.run({ command: 'autocompact', args: String(value) }), `Could not set it; type /autocompact ${value}`)
  return `Setting the auto-compact window to ${value === 'auto' ? 'the model’s default' : `${tokens(value)} tokens`} with /autocompact; compact-pick asks you first when it is reached. /compact-pick at shows where it stands.`
}

/** Where the grid cannot be painted (VS Code, mobile, a surface where it failed), its actions as buttons. */
function cellsElement(ui: Ui, surface: string, p: Pick, width: number) {
  const grid = pickGrid(p, width)
  if ((surface === 'terminal' || surface === 'desktop') && !gridFaults.has(surface) && ui.Client) {
    const props: CellsProps = { rows: grid.rows, hits: grid.hits, keys: grid.keys }
    // The desktop's frame for a count of rows comes out shorter than the rows it draws and clips the last; there the region fits them.
    return <ui.Client key="compact-pick" {...(surface === 'desktop' ? {} : { height: grid.rows.length })} module="./cellsclient.tsx" props={props} width={width} />
  }
  const { Box, Text, Button } = ui
  return (
    <Box key="compact-pick" flexDirection="column">
      {grid.rows.map((row, y) => (
        <Text key={`row-${y}`} wrap="truncate">
          {row.length === 0 ? ' ' : null}
          {row.map((run, i) => (
            <Text key={`run-${y}-${i}`} mono color={run.color || undefined} dimColor={run.isDim} bold={run.isBold}>
              {run.text}
            </Text>
          ))}
        </Text>
      ))}
      {p.topics.map((t, i) => (
        <Button key={`t${i + 1}`} label={`${p.chosen.includes(i + 1) ? '✓' : ' '} ${i + 1}`} hotkey={String(i + 1)} onPress={() => undefined} />
      ))}
      <Button key="go" label="Compact" hotkey="c" onPress={() => undefined} />
      <Button key="all" label="Keep all" hotkey="a" onPress={() => undefined} />
      <Button key="later" label="Not now" hotkey="x" onPress={() => undefined} />
    </Box>
  )
}

async function runAction($: EngineInterface, action: unknown) {
  if (typeof action !== 'string') return
  const toggled = /^t(\d)$/.exec(action)
  if (toggled) {
    const n = Number(toggled[1])
    await update($, pickA, p => (p && n <= p.topics.length ? { ...p, chosen: p.chosen.includes(n) ? p.chosen.filter(x => x !== n) : [...p.chosen, n].sort((a, b) => a - b) } : p))
    return
  }
  const chosen = (await read($, pickA))?.chosen ?? []
  // Nothing ticked: the footer already says "pick a topic" (a toast would wait behind the picker).
  if (action === ACTIONS.go && chosen.length === 0) return
  if (action === ACTIONS.go || action === ACTIONS.all || action === ACTIONS.later) await closeWith($, { action, chosen })
}

export const register: Register = (on, options) => {
  const minutes = typeof options.waitMinutes === 'number' && options.waitMinutes >= 0 ? options.waitMinutes : 10
  waitMs = Math.round(minutes * 60_000)
  postponedBelow = null
  isPicking = false
  passOnce = false
  gridFaults.clear()
  gridRetries.clear()

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'compact-pick',
      description: 'Pick which topics a compaction keeps in full: /compact-pick, /compact-pick 1 3, /compact-pick all, /compact-pick at 300k',
      argumentHint: '[1 3 | all | at <tokens|auto>]',
    })
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const held = await hold($, e)
    if ('skip' in held) return held
    const r = await next(held)
    // A compaction that stands starts over: the old topics' numbers no longer name anything.
    if (r.skip === undefined && e.agentId === undefined && e.trigger !== 'precompute') {
      postponedBelow = null
      await update($, lastA, () => null)
    }
    return r
  })

  on('command.run', { command: 'compact-pick' }, async ($, e) => {
    const cmd = parseCommand(e.args)
    if (cmd.kind === 'bad') return { text: `${sentence(cmd.why)}.` }
    if (cmd.kind === 'at') return { text: await setWindow($, cmd.value) }
    if (cmd.kind === 'pick') {
      // Picked here, under the person's command, so the pane is drawn at any width; the /compact runs after.
      const c = await choose($, 'manual', await measure($))
      if (c.kind === 'none') return { text: `Not compacted: ${c.why}.` }
      if (c.kind === 'busy') return { text: 'The picker is already open.' }
      if (c.kind === 'later') return { text: 'Not compacted.' }
      if (c.kind === 'keep') {
        runCompact($, instructionsFor(c.topics, c.keep))
        return { text: `Compacting, keeping ${keptList(c)}.` }
      }
    }
    if (cmd.kind === 'all' || cmd.kind === 'pick') {
      passOnce = true
      runCompact($)
      return { text: 'Compacting, every topic kept.' }
    }
    let last = await read($, lastA)
    if (!last) {
      const got = await readTopics($)
      if ('why' in got) return { text: `Not compacted: ${got.why}.` }
      last = { topics: got.topics, at: await $.clock.now() }
    }
    const keep = parseKeep(cmd.text, last.topics.length)
    if (keep.length === 0) return { text: `Name topics from 1 to ${last.topics.length}:\n${topicList(last.topics)}` }
    runCompact($, instructionsFor(last.topics, keep))
    return { text: `Compacting, keeping ${keptList({ kind: 'keep', topics: last.topics, keep })}.` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui: Ui = $.ui.resolve(e)
    const p = await read($, pickA)
    const width = Math.max(30, e.props.bodyColumns)
    if (!p) return <ui.Text dimColor>No compaction is waiting. /compact-pick picks what the next one keeps.</ui.Text>
    return cellsElement(ui, e.surface, p, width)
  })

  // The buttons where no grid is drawn; answered here, since a closure belongs to one drawing.
  on('ui.press', { plugin: 'compact-pick' }, async ($, e, next) => {
    if (!/^(t\d|go|all|later)$/.test(e.element)) return next(e)
    await runAction($, e.element)
    return { element: e.element }
  })

  on('ui.message', async ($, e, next) => {
    if (e.module.endsWith('cellsclient.tsx')) await runAction($, (e.data as { action?: unknown } | null)?.action).catch(() => undefined)
    return next(e)
  })

  // Where the grid fails to draw, that surface gets text rows and buttons, and the grid another try later.
  on('ui.fault', async ($, e, next) => {
    if (e.module.endsWith('cellsclient.tsx') && !gridFaults.has(e.surface)) {
      gridFaults.add(e.surface)
      $.ui.invalidate('ui.render')
      const { wait, retries } = nextRetry(gridRetries.get(e.surface), await $.clock.now())
      gridRetries.set(e.surface, retries)
      if (wait !== null) {
        $.clock.after(wait, () => {
          gridFaults.delete(e.surface)
          $.ui.invalidate('ui.render')
        })
      }
    }
    return next(e)
  })
}

