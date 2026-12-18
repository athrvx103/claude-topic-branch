# topic-branches

**Topic-aware conversation branching for Claude Code.** When a long chat drifts
from one subject to another (say, from RAG pipelines to transformer internals),
this plugin notices the shift and moves the new question into its own branch
session. Each topic keeps a clean, isolated context, and a branch-map pane beside
the chat lets you see and search every topic at a glance.

## Why

Long, multi-topic chats cause two problems:

1. **Context pollution.** Every earlier message is sent with every new question,
   so unrelated history from another topic can distract the model and degrade
   answers. It also costs more tokens.
2. **Lost answers.** Finding an earlier response means scrolling through one
   enormous transcript.

topic-branches gives each topic its own session, so the context holds only that
topic, and keeps an index of every question and answer, so you search instead of
scroll.

## Features

- **Topic-shift detection.** Each prompt is classified by a small, fast model
  (Haiku) against the current branch's topic, keywords and recent questions.
  Each prompt is one of: the **same** topic (follow-ups, clarifications), a
  **drift** (a loosely related tangent), a **new** topic (completely
  different), or an **existing** branch.
- **Automatic branching** (default). A completely new topic starts a fresh
  session holding only your question, which opens in split view. A row above
  the prompt box offers **Open branch**. A drift
  is not branched on its own: you are asked first.
- **Ask mode.** Holds every shifted prompt and lets you choose: **Branch to new
  session**, **Keep here**, or **Dismiss**.
- **Back to an earlier topic.** A question that matches an existing branch is
  sent to that branch's session instead of starting a new one. If that session
  can't be reached, you're asked rather than given a duplicate branch.
- **Branch inside a branch.** Topic shifts are detected in branch sessions too,
  so a branch can start branches of its own.
- **Branch map pane** (`/branches`). A tree of topics with the active branch
  highlighted, each with its questions and answer snippets. Click a branch to
  open its session.
- **Search.** Filters topics, questions and answers as you type. Press Enter to
  also run a full-text search over the branch sessions' transcripts.
- **Shared tree.** Branch sessions sync through the plugin's store, so every
  session in the tree shows the same map.

## Install

In a terminal Claude Code session:

```
/plugin install topic-branches --marketplace athrvx103/claude-topic-branch
```

From a shell:

```bash
claude plugin install topic-branches --marketplace athrvx103/claude-topic-branch
```

In the Claude desktop app: click **+** next to the prompt box, then **Plugins**,
then **Add marketplace** with `athrvx103/claude-topic-branch`, then
**Add plugin**.

Install it for this device (not only for one session or project), so every
session the plugin starts also runs it: otherwise a branch session can't branch
again or report back to the map.

The branch-session features (starting sessions, split view, transcript search)
use the Claude desktop app's session tools, so they work fully in the desktop
app's Code tab. In a plain terminal, detection and the branch map still work.

### In VS Code

VS Code has no desktop session tools, so there the plugin asks first. When a
prompt shifts topic, Claude's question dialog offers:

- **New session**: opens a new Claude tab with a clean context and your question
  already typed in. Review it and press Enter to send.
- **Always for this chat**: the same, without asking again in this chat.
- **Keep here**: answers it in the current chat.

A prompt that continues a branch held in another session asks **Send to that
session** or **Keep here**. The new tab is opened through the extension's own
`vscode://anthropic.claude-code/open` link, so it needs VS Code (not a fork with
another link scheme) to handle `vscode://` links. The `mode` setting does not
apply in VS Code: it always asks unless you pick **Always for this chat**.

## Settings

| Option | Values | Default | What it does |
| --- | --- | --- | --- |
| `mode` | `auto`, `ask` | `auto` | `auto`: branch completely new topics on its own and ask about loosely related ones. `ask`: ask about every shift. |

## How it works

```
prompt ──► prompt.submit hook ──► Haiku classifier ──► same / new / existing
                                                        │
             same ──► record turn in active branch ──► answer here
             drift ──► hold the prompt, ask: branch or keep here
             new  ──► start fresh session (question only) ──► open in split view
             existing ──► send to that branch's session (ask if unreachable)
turn.complete ──► store answer snippet for the branch index
ui.render ──► branch-map pane + action row above the prompt box
```

- **Hooks module:** `hooks/register.tsx` (TypeScript + JSX), on the Claude Code
  plugin hooks API.
- **Classification:** `$.model.complete` with a JSON schema for structured output,
  four outcomes (same, drift, new, existing), a 10-second timeout, and fail-open behavior (any error
  lets the prompt through unchanged).
- **Isolation:** a mod cannot remove messages a thread has already sent, so real
  isolation comes from separate sessions started with an empty context.
- **State:** typed session state (`types/index.d.ts`) for the UI, plus a
  per-session store key per tree, which other sessions poll and merge.

### Inside `hooks/register.tsx`

`hooks/hooks.json` loads one module, `hooks/register.tsx`. Its "hooks" are
handlers for Claude Code plugin events, not React hooks: there is no `useState`
or `useEffect`. JSX is used only to draw the plugin's UI.

**State.** `atom`s hold what the plugin keeps between events: the tree id, this
session's branches, branches stored by other sessions, the active branch, a
question waiting for the user's choice, search text and results, and a status line.

**Classifier.** `classify()` sends the message, the current topic and the other
branches to Haiku and gets back `same`, `drift`, `new` or `existing`.

**Event handlers:**

| Event | What it does |
| --- | --- |
| `session.start` | Registers `/branches`, creates a tree id, syncs with other sessions every 4 seconds, opens the pane |
| `prompt.submit` | Routes each message (below) |
| `session.receive` | Remembers every message from another session, so it is never routed again |
| `session.send`, `tool.call` | Stops Claude from messaging other branches itself, so a question cannot bounce between sessions |
| `turn.complete` | Saves Claude's answer on the active branch's last question |
| `ui.render` `AbovePrompt` | Draws the "New topic: … Branch to new session / Keep here / Dismiss" bar |
| `ui.render` `Pane` | Draws the branch tree (`○ topic · N Q · where`) and the search box |

**How `prompt.submit` routes a message:**

1. Cuts text the system inlined, such as `<system-reminder>` blocks. A message
   that is only such a notice passes through unrouted.
2. The first message of a branch session carries the `[topic-branches tree=… branch=…]`
   marker: the session joins that tree and the question becomes its root branch.
3. The first message of an ordinary chat becomes the root topic.
4. Anything else goes to the classifier:
   - `same`: recorded on the current branch and answered here.
   - `new` or `existing`: a fresh session is started (desktop app), or the
     question is forwarded to the session that already holds the topic.
   - `drift`: held, and the user is asked what to do.
5. In VS Code, which has no session tools, Claude's question dialog offers
   *New session / Always for this chat / Keep here*. A new session opens as a
   new Claude tab through `vscode://anthropic.claude-code/open?prompt=…`.
6. Returning `{ drop: "…" }` keeps Claude from answering in this chat and shows
   that text instead; `next(e)` lets the message through as usual.

**Loop guards.** Sessions message each other, and each message arrives as a new
prompt. For 10 minutes the plugin remembers what it routed and what it received,
and routes neither again.

**JSX.** Only the two `ui.render` handlers use it. They build the bar and the
pane from `Box`, `Text`, `Button` and `Input`, taken from `$.ui.resolve(e)`.
Each handler returns the UI for one render; none is a React component with hooks.

## Cost

The plugin is free (MIT). Each prompt makes one small Haiku call, billed to your
own Claude usage like any model call. Isolated branches often send *fewer* tokens
than one long mixed-topic thread.

## Estimated token savings

In a plain chat API, every request re-sends the whole conversation, so input
tokens grow roughly with the square of the number of turns. Splitting a
conversation into T topic branches cuts the history part to about 1/T.

**Model assumptions:** Claude Opus 5.5 at $4 / $20 per million input / output
tokens, cache reads at $0.20, cache writes at 1.25× input; a 2,000-token system
prompt; ~100 tokens per question and ~700 per answer; each question stays in its
own topic. These are modeled estimates, not measured benchmarks.

| Conversation | Input tokens (one thread) | Input tokens (branched) | Tokens saved | Input cost, no caching | Input cost, with caching |
|---|---|---|---|---|---|
| 2 topics × 10 questions | 194K | 114K | **41%** | $0.78 → $0.46 | $0.13 → $0.12 |
| 4 topics × 10 questions | 708K | 228K | **68%** | $2.83 → $0.91 | $0.31 → $0.24 |
| 5 topics × 20 questions | 4.17M | 970K | **77%** | $16.68 → $3.88 | $1.24 → $0.64 |

- **Output tokens are unchanged:** answers cost the same either way.
- **Classifier overhead is negligible:** one Claude Haiku 5.5 call per prompt,
  about $0.004 per 40 questions.
- **With prompt caching** the dollar savings are smaller (cached history is
  already cheap), and caches expire after ~5 minutes idle, so real-world savings
  usually land between the two cost columns.
- **In Claude Code** (subscription), the same tokens count toward usage limits;
  savings are proportionally lower there because of its fixed system prompt
  and tool definitions.
- **Beyond cost:** each branch sees only its own topic, which avoids
  cross-topic context pollution and keeps answers focused.

### In a coding session (VS Code or the desktop app)

A Claude Code session re-reads its whole conversation every turn. A side question
asked in a long coding chat is answered with that whole history attached, and
then rides along on every later coding turn. Branched, it starts from a fresh
session instead.

**Assumptions:** Claude Opus 5.5 at $4 per million input tokens, cache reads at
$0.20; a fresh Claude Code session starts at ~20K tokens (system prompt and
tools); each side topic stays in its own branch. Modeled estimates, not measured
benchmarks.

- **One side topic:** the coding chat is at 80K tokens; the side topic takes 3
  turns of ~2K tokens; 40 coding turns follow it.
- **Heavy day:** the coding chat is at 150K tokens; 8 side topics of 5 turns of
  ~3K tokens; 60 coding turns follow each.

| Scenario | Input tokens (kept in the chat) | Input tokens (branched) | Tokens saved | Saved, cache warm | Saved, cache cold |
|---|---|---|---|---|---|
| One side topic | 486K | 66K | **420K (86%)** | $0.08 | $1.68 |
| Typical day (5 side topics) | 2.43M | 330K | **2.1M (86%)** | $0.42 | $8.40 |
| Typical week (5 days) | 12.15M | 1.65M | **10.5M (86%)** | $2.10 | $42.00 |
| Heavy day (8 large side topics) | 13.44M | 1.04M | **12.4M (92%)** | $2.48 | $49.60 |

- **Cache cold** is the upper bound: every re-read billed at the full input price,
  as after a pause long enough for the cache to expire. **Cache warm** is the
  lower bound: working without pauses, re-reads billed at the cached price. Real
  sessions land in between.
- **A short side topic barely pays when the cache is warm:** a new session's first
  cache write (~20K tokens, about $0.10) can cancel its saving. Branching pays most
  for side topics that run several turns, or that come up in a long chat.
- **On a subscription** (Pro, Max, Team or Enterprise seats) nothing is billed per
  token: the same token savings make usage limits last longer instead.
- **Fewer compactions:** the coding chat stays ~6K–15K tokens smaller per side
  topic, so it reaches auto-compaction later and loses less detail.

## Limitations

- Earlier messages in a session can't be removed, so branching only helps from the
  moment a topic shifts.
- Branch sessions show up in the shared map only where the plugin is installed.

## How it was made

Built with Claude Code as a function-hooks plugin. The process: design under the
constraint that sent context is immutable (so isolation means separate sessions),
an LLM classifier with structured output, an event-driven UI built from the
engine's pane and prompt-row components, then iterating with `claude plugin
validate` and live hot-reloading in the desktop app.

## License

MIT. See [LICENSE](LICENSE).
