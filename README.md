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
  Follow-ups, clarifications and related subtopics stay put. Only a drastic shift
  counts as a new topic, and when unsure it stays put.
- **Automatic branching** (default). A new topic starts a fresh session holding
  only your question, which opens in split view. A row above the prompt box
  offers **Open branch** and **Ask here instead** (undo).
- **Ask mode.** Holds the prompt and lets you choose: **Branch to new session**,
  **Keep here**, or **Dismiss**.
- **Back to an earlier topic.** A question that matches an existing branch is
  routed to that branch's session instead of starting a new one.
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
/plugin install topic-branches --marketplace <your-github-username>/topic-branches
```

From a shell:

```bash
claude plugin install topic-branches --marketplace <your-github-username>/topic-branches
```

In the Claude desktop app: click **+** next to the prompt box, then **Plugins**,
then **Add marketplace** with `<your-github-username>/topic-branches`, then
**Add plugin**.

The branch-session features (starting sessions, split view, transcript search)
use the Claude desktop app's session tools, so they work fully in the desktop
app's Code tab. In a plain terminal, detection and the branch map still work.

## Settings

| Option | Values | Default | What it does |
| --- | --- | --- | --- |
| `mode` | `auto`, `ask` | `auto` | Branch new topics on its own, or ask first. |

## How it works

```
prompt ──► prompt.submit hook ──► Haiku classifier ──► same / new / existing
                                                        │
             same ──► record turn in active branch ──► answer here
             new  ──► start fresh session (question only) ──► open in split view
             existing ──► send to that branch's session
turn.complete ──► store answer snippet for the branch index
ui.render ──► branch-map pane + action row above the prompt box
```

- **Hooks module:** `hooks/register.tsx` (TypeScript + JSX), on the Claude Code
  plugin hooks API.
- **Classification:** `$.model.complete` with a JSON schema for structured output,
  a bias toward "same", a 10-second timeout, and fail-open behavior (any error
  lets the prompt through unchanged).
- **Isolation:** a mod cannot remove messages a thread has already sent, so real
  isolation comes from separate sessions started with an empty context.
- **State:** typed session state (`types/index.d.ts`) for the UI, plus a
  per-session store key per tree, which other sessions poll and merge.

## Cost

The plugin is free (MIT). Each prompt makes one small Haiku call, billed to your
own Claude usage like any model call. Isolated branches often send *fewer* tokens
than one long mixed-topic thread.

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
