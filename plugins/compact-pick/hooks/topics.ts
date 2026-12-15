// Pure parts of compact-pick: the topics prompt and its answer, the command's words, the instructions a
// compaction is given, and the picker's grid. No `$` here, so the tests call each one directly.
import type { Pick, Topic } from '../types'
import { builder, cut, line, piece, runs, wrap } from './cells.ts'
import type { Grid } from './cells.ts'

export const MIN_TOPICS = 3
export const MAX_TOPICS = 5

/** The window `/autocompact` takes, in tokens. */
export const MIN_WINDOW = 100_000
export const MAX_WINDOW = 1_000_000

/** Asked of a fork of the main chat, which holds the whole conversation; no effort is named, so it reads from the cache. */
export const TOPICS_PROMPT = [
  'You have no tools here. Answer straight away, without thinking it over, and without any other text.',
  `The conversation so far is about to be compacted. List the ${MIN_TOPICS} to ${MAX_TOPICS} main topics or threads it covered, in the order they came up.`,
  'For each: a title of at most 6 words, and a gist of at most 14 words saying what was decided or what is still open.',
  'Reply with JSON alone, in this shape: {"topics":[{"title":"...","gist":"..."}]}',
].join('\n')

/** The topics in the fork's answer: JSON, or numbered lines when the model ignored the shape. Empty when none were found. */
export function parseTopics(text: string): Topic[] {
  const clean = (t: { title?: unknown; gist?: unknown }): Topic | null => {
    const title = typeof t.title === 'string' ? t.title.trim() : ''
    const gist = typeof t.gist === 'string' ? t.gist.trim() : ''
    return title === '' ? null : { title, gist }
  }
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  if (json.length > 1) {
    try {
      const parsed = JSON.parse(json) as { topics?: unknown }
      if (Array.isArray(parsed.topics)) {
        return parsed.topics
          .map(t => (t && typeof t === 'object' ? clean(t as Record<string, unknown>) : null))
          .filter((t): t is Topic => t !== null)
          .slice(0, MAX_TOPICS)
      }
    } catch {
      // Not whole JSON: read it as lines.
    }
  }
  return text
    .split('\n')
    .map(l => /^\s*(?:\d+[.)]|[-*])\s+(.+?)\s*$/.exec(l)?.[1])
    .filter((l): l is string => l !== undefined)
    .map(l => {
      const [title = '', ...rest] = l.replace(/\*\*/g, '').split(/\s+[—–-]\s+|:\s+/)
      return { title: title.trim(), gist: rest.join(' - ').trim() }
    })
    .filter(t => t.title !== '')
    .slice(0, MAX_TOPICS)
}

/** Topic numbers in what the person typed ("1 3", "1,3", "2-4"), each once, in order; out-of-range ones dropped. */
export function parseKeep(text: string, count: number): number[] {
  const out = new Set<number>()
  for (const m of text.matchAll(/(\d+)\s*-\s*(\d+)|(\d+)/g)) {
    const lo = Number(m[1] ?? m[3])
    const hi = Number(m[2] ?? m[3])
    for (let n = Math.min(lo, hi); n <= Math.max(lo, hi); n++) if (n >= 1 && n <= count) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

/** A token count as typed: `300000`, `300k`, `0.4m`. Null when it is not one. */
export function parseTokens(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km])?\s*$/i.exec(text)
  if (!m) return null
  const n = Number(m[1]) * (m[2]?.toLowerCase() === 'm' ? 1_000_000 : m[2]?.toLowerCase() === 'k' ? 1000 : 1)
  return Number.isFinite(n) ? Math.round(n) : null
}

/** `412k`, `1.2M`. */
export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

export type Command =
  | { kind: 'pick' }
  | { kind: 'keep'; text: string }
  | { kind: 'all' }
  | { kind: 'at'; value: 'auto' | number | null }
  | { kind: 'bad'; why: string }

/** What `/compact-pick <args>` asks for. */
export function parseCommand(args: string): Command {
  const a = args.trim()
  if (a === '') return { kind: 'pick' }
  if (/^all$/i.test(a)) return { kind: 'all' }
  const at = /^at(?:\s+(.*))?$/i.exec(a)
  if (at) {
    const v = (at[1] ?? '').trim()
    if (v === '') return { kind: 'at', value: null }
    if (/^auto$/i.test(v)) return { kind: 'at', value: 'auto' }
    const n = parseTokens(v)
    if (n === null) return { kind: 'bad', why: `"${v}" is not a token count: try 300k, 0.5m or auto` }
    if (n < MIN_WINDOW || n > MAX_WINDOW) return { kind: 'bad', why: `the window goes from ${tokens(MIN_WINDOW)} to ${tokens(MAX_WINDOW)} tokens` }
    return { kind: 'at', value: n }
  }
  if (/^[\d\s,-]+$/.test(a)) return { kind: 'keep', text: a }
  return { kind: 'bad', why: 'try /compact-pick, /compact-pick 1 3, /compact-pick all or /compact-pick at 300k' }
}

const listed = (topics: readonly Topic[], ns: readonly number[]) =>
  ns.map(n => {
    const t = topics[n - 1]
    return t ? `${n}. ${t.title}${t.gist ? ` (${t.gist})` : ''}` : ''
  })

/**
 * What the summarizer is told: keep the chosen topics in full, condense the rest. `extra` is what the
 * person typed after `/compact`, kept as said. Empty `keep` means every topic, as the engine would.
 */
export function instructionsFor(topics: readonly Topic[], keep: readonly number[], extra?: string): string {
  const all = topics.map((_, i) => i + 1)
  const kept = keep.length === 0 ? all : keep
  const dropped = all.filter(n => !kept.includes(n))
  const parts = [`Preserve these topics in full detail: the decisions, the reasons, file paths, code, commands, open questions and next steps.\n${listed(topics, kept).join('\n')}`]
  if (dropped.length > 0) {
    parts.push(`Condense these other topics to at most one line each, saying only what was decided; drop any that left nothing open:\n${listed(topics, dropped).join('\n')}`)
  }
  if (extra && extra.trim() !== '') parts.push(extra.trim())
  return parts.join('\n\n')
}

/** The topics as one transcript line block, numbered so `/compact-pick 1 3` can name them. */
export function topicList(topics: readonly Topic[]): string {
  return listed(
    topics,
    topics.map((_, i) => i + 1),
  ).join('\n')
}

/** What the picker's cells and keys run. */
export const ACTIONS = { go: 'go', all: 'all', later: 'later' } as const
export const toggleAction = (n: number) => `t${n}`

/** The picker: a header, each topic with its box, and the keys. `width` is the pane's body. */
export function pickGrid(p: Pick, width: number): Grid & { keys: Record<string, string> } {
  const b = builder()
  const w = Math.max(20, width)
  const used = p.tokens === undefined ? '' : p.threshold === undefined ? `${tokens(p.tokens)} tokens` : `${tokens(p.tokens)} of ${tokens(p.threshold)}`
  const why = p.trigger === 'auto' ? 'auto-compact' : 'compact'
  const head = line(w, [piece('COMPACT', { color: 'claude', isBold: true }), piece(`· ${why} · keep which topics?`)], used ? [piece(used, { isDim: true })] : [])
  b.add(head.row, head.spans)
  b.add([])
  const keys: Record<string, string> = { c: ACTIONS.go, a: ACTIONS.all, x: ACTIONS.later }
  p.topics.forEach((t, i) => {
    const n = i + 1
    const isOn = p.chosen.includes(n)
    const box = isOn ? piece('[✓]', { color: 'success', isBold: true }, toggleAction(n)) : piece('[ ]', { isDim: true }, toggleAction(n))
    const title = line(w, [box, piece(`${n}`, { color: 'claude', isBold: true }, toggleAction(n)), piece(t.title, { isBold: isOn }, toggleAction(n))])
    b.add(title.row, title.spans)
    for (const row of gistRows(t.gist, Math.max(8, w - 6))) b.add([...runs('      '), ...row])
    keys[String(n)] = toggleAction(n)
  })
  b.add([])
  const kept = p.chosen.length === 0 ? 'pick a topic' : `keep ${p.chosen.join(' ')}`
  const foot = line(
    w,
    [
      piece(`c compact, ${kept}`, p.chosen.length === 0 ? { isDim: true } : { color: 'claude' }, p.chosen.length === 0 ? null : ACTIONS.go),
      piece('a keep all', {}, ACTIONS.all),
      piece('x not now', {}, ACTIONS.later),
    ],
    [],
    3,
  )
  b.add(foot.row, foot.spans)
  return { ...b.grid, keys }
}

/** A topic's gist in at most two rows of `width` cells, the second ending in `…` when the gist runs longer. */
function gistRows(gist: string, width: number) {
  const rows = wrap(gist, width, { isDim: true })
  if (rows.length <= 2) return rows
  const rest = rows.slice(1).map(r => r.map(x => x.text).join('')).join(' ')
  return [rows[0]!, cut(runs(rest, { isDim: true }), width)]
}
