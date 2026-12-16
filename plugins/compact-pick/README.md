# compact-pick

You choose what survives a compaction. When Claude Code is about to compact the conversation (at its auto-compact threshold, or on a bare `/compact`), the compaction waits. A fork of the main chat names the 3 to 5 topics the conversation covered, and a picker asks which to keep. The compaction then runs with instructions to keep those topics in full detail and condense the rest to a line each.

```
┌ Compact ───────────────────────────────────────────────────────────────────────┐
│ COMPACT · auto-compact · keep which topics?                       412k of 400k │
│                                                                                │
│ [✓] 1 Auto-compact control mod                                                 │
│       session.compact hook holds the compaction; a picker pane asks which      │
│ [ ] 2 Delegator line wrapping                                                  │
│       a separate session fixes the code pane wrap                              │
│ [✓] 3 BIR JSON receipts                                                        │
│       VATable totals off by rounding; check passes now                         │
│                                                                                │
│ c compact, keep 1 3   a keep all   x not now                                   │
└────────────────────────────────────────────────────────────────────────────────┘
```

The picker is one grid of cells, drawn the same in the terminal and the desktop app. VS Code and mobile get the same rows as text, with buttons for its keys.

## Install

Tick it in the `mods` script (see the [repository README](../../README.md)), or in Claude Code:

```
/plugin install compact-pick --marketplace hyperbola-bear/claude-mods
```

Then start a new session.

## Use

Click a topic to tick it, or click the picker once and use its keys. A pane beside the chat only takes keys after a click; until then they go to the prompt.

| | |
|---|---|
| **1** to **5** | tick or untick a topic |
| **c** | compact, keeping the ticked topics in full |
| **a** | keep every topic: Claude Code's own compaction |
| **x** or **Esc** | not now: the compaction is skipped. An auto-compaction asks again once the context has grown by another 5% of the window |
| `/compact-pick` | pick now and compact |
| `/compact-pick 1 3` | compact at once, keeping topics 1 and 3 of the latest list |
| `/compact-pick all` | compact as Claude Code would, without asking |
| `/compact-pick at 300k` | set the auto-compact window, through Claude Code's own `/autocompact` (100k to 1M tokens; `at auto` puts the model's default back). It is saved to your settings, as `/autocompact` saves it |
| `/compact-pick at` | say where auto-compaction runs now, and how full the context is |

`/compact keep the PR number` (with instructions) is never held: you already said what to keep.

## What it never holds

- A compaction once the context is within 5% of the model's window: waiting there could fail the turn.
- A subagent's own compaction, and one another mod starts.
- Claude Code's ahead-of-time summary is skipped instead, since it would be made without your pick.

## When the picker can't be drawn

The pane needs Claude Code 2.1.341 or later, which can hold a compaction while a pane waits. An older Claude Code, or a terminal too narrow for a pane opened on its own (under 144 columns for an auto-compaction), asks the same question in Claude Code's own question dialog instead. That dialog takes up to four options, so a fifth topic is named in the question and picked by typing its number under Other (`1 5`). The topics are also written to the transcript, so `/compact-pick 1 5` works after it.

The picker waits 10 minutes by default, then keeps every topic so an unattended run isn't stuck. **Minutes the picker waits** in `/config` changes it; 0 waits until you answer.

## How it works

- The `session.compact` hook holds the auto and bare manual compactions, and rewrites their `instructions` with the topics you chose.
- The topics come from `$.model.fork`: one tool-less question over the session's own transcript, read from the prompt cache.
- `/compact-pick` hands its compaction to Claude Code's `/compact`, because a command cannot compact under itself.
- Every model call is billed to the session, as the topics fork is.

## Develop

```
claude plugin validate plugins/compact-pick && claude plugin test plugins/compact-pick
```

The tests pass on engines with and without waiting panes. On an older engine they take the dialog route.
