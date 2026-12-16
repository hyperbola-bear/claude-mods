// compact-pick's types: the topics a compaction is about to summarize, and the person's pick among them.

/** One thread of the conversation, as a fork of the main chat named it. */
export type Topic = {
  /** At most about six words. */
  title: string
  /** What was decided or is still open, in a line; may be empty. */
  gist: string
}

/** What started the pick: the engine at its threshold, or a bare `/compact` (`/compact-pick` runs one). */
export type PickTrigger = 'auto' | 'manual'

/** The picker as it stands: open while a compaction waits for it. */
export type Pick = {
  topics: Topic[]
  /** The topic numbers to keep in full, counted from 1. */
  chosen: number[]
  trigger: PickTrigger
  /** The context's size when the pick began, and the auto-compact threshold, when the engine said. */
  tokens?: number
  threshold?: number
}

/** The latest topics, kept so `/compact-pick 1 3` can name them after the picker has closed. */
export type LastTopics = { topics: Topic[]; at: number }

declare module 'claude-code' {
  interface PluginState {
    'compact-pick': {
      /** The open picker; null while none is. */
      pick: Pick | null
      last: LastTopics | null
    }
  }
}
