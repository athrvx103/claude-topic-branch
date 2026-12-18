import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Branch, Hit, Pending, Turn } from '../types'

const PANE = 'topic-branches'
const MARKER = /\[topic-branches tree=([\w-]+) branch=([\w-]+)\]/

// Refs must be literals in source so `claude plugin validate` can list them.
const treeId = atom({ plugin: 'topic-branches', key: 'treeId' } as const, null)
const branches = atom({ plugin: 'topic-branches', key: 'branches' } as const, [], { shape: 'branches-1' })
const remote = atom({ plugin: 'topic-branches', key: 'remote' } as const, [], { shape: 'branches-1' })
const activeId = atom({ plugin: 'topic-branches', key: 'activeId' } as const, null)
const pending = atom({ plugin: 'topic-branches', key: 'pending' } as const, null, { shape: 'pending-1' })
const query = atom({ plugin: 'topic-branches', key: 'query' } as const, '')
const hits = atom({ plugin: 'topic-branches', key: 'hits' } as const, [])
const status = atom({ plugin: 'topic-branches', key: 'status' } as const, null)

type $T = EngineInterface

const uid = () => Math.random().toString(36).slice(2, 10)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'branch'
const branchTitle = (topic: string) => clip(`Branch: ${topic}`, 59)

const USER_ORIGINS = new Set(['composer', 'sdk', 'bridge'])

// The desktop and the engine inline their own messages into prompt text, each in a
// hyphenated tag (<system-reminder>, <side-sessions-event>, <task-notification>, …),
// plain or escaped as <\~name>, and end a branch's first prompt with a shared-notes
// line. None of it is the user's words, so all of it is cut before routing.
// Plain pairs first, so an escaped pair quoted inside a plain one goes with it.
const REMINDERS = /<([a-z]+(?:-[a-z]+)+)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g
const ESCAPED_REMINDERS = /<\\~([a-z]+(?:-[a-z]+)+)>[\s\S]*?<\\~\/\1>/g
// A tag left over after the cut means the text could not be cleaned: never route it.
const LEFTOVER_TAG = /<(?:\\~)?\/?[a-z]+(?:-[a-z]+)+[\s>]/
const NOTES_TRAILER = /\n\s*Shared notes folder for this group of sessions[\s\S]*$/
const typedText = (s: string) =>
  s.replace(REMINDERS, '').replace(ESCAPED_REMINDERS, '').replace(NOTES_TRAILER, '').trim()

// Heads a question this plugin forwards to the branch that holds its topic.
const FORWARDED = 'The user asked this in another session of this topic tree; it belongs to this one.'
const FORWARD_ID = /\[topic-branches forward=([\w-]+)\]/
const forward = (id: string, q: string) =>
  `${FORWARDED} [topic-branches forward=${id}] Answer it here for the user, and do not message the other session:\n\n${q}`

/** Merge this session's branches with what other sessions of the tree stored. */
function merged(own: readonly Branch[], others: readonly Branch[]): Branch[] {
  const byId = new Map<string, Branch>()
  for (const b of [...others, ...own]) {
    const had = byId.get(b.id)
    if (!had) {
      byId.set(b.id, b)
      continue
    }
    // The session that holds a branch ('here') knows its turns; the one that
    // started it knows its desktop session id. Keep both.
    const owner = b.where === 'here' ? b : had.where === 'here' ? had : b
    const other = owner === b ? had : b
    byId.set(b.id, {
      ...other,
      ...owner,
      sessionId: owner.sessionId ?? other.sessionId,
      parentId: owner.parentId ?? other.parentId,
      turns: owner.turns.length >= other.turns.length ? owner.turns : other.turns,
    })
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt)
}

const allBranches = async ($: $T) => merged(await read($, branches), await read($, remote))
const clearPending = ($: $T) => update($, pending, () => null)
const openPane = ($: $T) => $.ui.open({ id: PANE, title: 'Topic branches' })

function resultText(r: { content: readonly unknown[] }): string {
  return r.content
    .map(c => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : ''))
    .join('\n')
}

const DECISIONS = ['same', 'drift', 'new', 'existing'] as const

type Verdict = {
  decision: (typeof DECISIONS)[number]
  topic: string
  keywords: string[]
  existingId?: string
}

async function classify($: $T, text: string, current: Branch | undefined, all: readonly Branch[]): Promise<Verdict | null> {
  const others = all
    .filter(b => b.id !== current?.id)
    .map(b => `- id=${b.id} topic="${b.topic}" keywords=${b.keywords.join(', ')}`)
    .join('\n')
  const recent = (current?.turns ?? [])
    .slice(-3)
    .map(t => `- ${clip(t.prompt, 200)}`)
    .join('\n')
  const prompt = `You route chat messages into topic branches. Reply with JSON only:
{"decision":"same"|"drift"|"new"|"existing","topic":"2-5 word topic label","keywords":["3-6 short keywords"],"existingId":"id or empty"}

Current branch topic: ${current ? `"${current.topic}" (${current.keywords.join(', ')})` : '(none yet)'}
Recent messages in it:
${recent || '(none)'}

Other branches:
${others || '(none)'}

New message:
"""${clip(text, 2000)}"""

Rules:
- "same": follow-ups, clarifications, examples, "why?", "go on", fixes, closely related subtopics, or applying the current topic.
- "drift": a different subject that is only loosely related to the current topic, a tangent whose answer would not use the current history (e.g. RAG pipelines -> GPU prices for model training; Python packaging -> learning Rust).
- "new": a completely different subject with no real link to the current topic (e.g. RAG pipelines -> rarest Pokemon cards; Python packaging -> company leave policy).
- Ties: between "same" and "drift" choose "same"; between "drift" and "new" choose "drift".
- "existing": the message clearly continues one of the Other branches (not the current one); set existingId to its id.
- topic/keywords describe the NEW message's subject (for "same", refine the current topic only if helpful).`
  const r = await $.model.complete({
    model: 'haiku',
    prompt,
    maxTokens: 300,
    timeoutMs: 10000,
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        decision: { type: 'string', enum: [...DECISIONS] },
        topic: { type: 'string' },
        keywords: { type: 'array', items: { type: 'string' } },
        existingId: { type: 'string' },
      },
      required: ['decision', 'topic', 'keywords', 'existingId'],
    },
  })
  if (!r.isAnswered) return null
  try {
    const m = r.text.match(/\{[\s\S]*\}/)
    const v = JSON.parse(m ? m[0] : r.text) as Verdict
    if (!DECISIONS.includes(v.decision)) return null
    return {
      decision: v.decision,
      topic: clip(String(v.topic || 'Untitled'), 48),
      keywords: Array.isArray(v.keywords) ? v.keywords.slice(0, 6).map(String) : [],
      existingId: v.existingId || undefined,
    }
  } catch {
    return null
  }
}

// 'auto' branches a completely new topic on its own and asks about a drift;
// 'ask' holds the prompt and offers the choice for both.
let mode: 'auto' | 'ask' = 'auto'

// Loop guards. A message one session sends comes back into another as a prompt:
// remember what this session routed and what arrived from other sessions, and
// never route either again, so no message can bounce between branches.
const LOOP_MS = 10 * 60 * 1000
type Seen = { key: string; at: number }
const routed: Seen[] = []
const received: Seen[] = []
const loopKey = (s: string) => typedText(s).replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 300)
function remember(list: Seen[], s: string, at: number) {
  const key = loopKey(s)
  if (!key) return
  list.push({ key, at })
  while (list.length > 50 || (list[0] && at - list[0].at > LOOP_MS)) list.shift()
}
/**
 * The same text this session routed, or a delivery it received (a long enough
 * text inside one counts too). A hit refreshes its window, so a notice that
 * keeps repeating stays recognised.
 */
function seen(s: string, at: number) {
  const key = loopKey(s)
  const hit =
    routed.find(r => at - r.at < LOOP_MS && r.key === key) ??
    received.find(r => at - r.at < LOOP_MS && (r.key === key || (key.length >= 40 && r.key.includes(key))))
  if (hit) hit.at = at
  return !!key && !!hit
}
// The desktop's own wording for a relayed message or notice, at the start of a prompt.
const RELAYED = /^(?:the session ".*?" you started \(local_|none of the sessions you started|another claude session sent)|\[topic-branches forward=/i

async function ownKey($: $T) {
  return `tb:${(await read($, treeId)) ?? 'none'}:${await $.session.id()}`
}

async function persist($: $T) {
  if (!(await read($, treeId))) return
  // Best effort: a store failure must not make the hook's fallback answer a prompt twice.
  await $.store.set(await ownKey($), await read($, branches)).catch(() => undefined)
}

async function sync($: $T) {
  const tree = await read($, treeId)
  if (!tree) return
  const mine = await ownKey($)
  const keys = (await $.store.keys()).filter(k => k.startsWith(`tb:${tree}:`) && k !== mine)
  const lists = await Promise.all(keys.map(k => $.store.get(k)))
  const others = lists.flatMap(l => (Array.isArray(l) ? (l as Branch[]) : []))
  if (JSON.stringify(others) !== JSON.stringify(await read($, remote))) await update($, remote, () => others)
}

async function setBranches($: $T, fn: (list: readonly Branch[]) => Branch[]) {
  await update($, branches, fn)
  await persist($)
}

/** Rewrites the one branch with this id, leaving the rest as they are. */
const patchBranch = ($: $T, id: string, fn: (b: Branch) => Branch) =>
  setBranches($, list => list.map(b => (b.id === id ? fn(b) : b)))

async function addTurn($: $T, branchId: string, prompt: string) {
  const at = await $.clock.now()
  await patchBranch($, branchId, b => ({ ...b, turns: [...b.turns, { prompt, answer: '', at }].slice(-100) }))
}

async function newHereBranch($: $T, topic: string, keywords: string[], parentId?: string, id = uid()) {
  const createdAt = await $.clock.now()
  const address = await $.session.id()
  const b: Branch = { id, topic, keywords, parentId, address, where: 'here', status: 'active', createdAt, turns: [] }
  await setBranches($, list => [...list.filter(x => x.id !== id), b])
  await update($, activeId, () => id)
  return b
}

/** A first prompt: make it the root branch now, so a quick second prompt or answer finds it. */
async function rootBranch($: $T, text: string, fallback: string, id?: string) {
  const b = await newHereBranch($, fallback, [], undefined, id)
  await addTurn($, b.id, clip(text, 2000))
  return b.id
}

/** Lets the classifier name a root branch once its turn is under way. */
async function nameBranch($: $T, id: string, text: string) {
  const v = await classify($, text, undefined, [])
  if (v) await patchBranch($, id, b => ({ ...b, topic: v.topic, keywords: v.keywords }))
}

async function openSession($: $T, sessionId: string) {
  try {
    await $.mcp.call('ccd_window', 'open_session_in', { session_id: sessionId, target: 'split' })
  } catch {
    $.ui.toast('Open that branch from the sidebar.')
  }
}

/** Starts a fresh session for the pending question; its id, or undefined. */
async function startBranch($: $T, p: Pending): Promise<string | undefined> {
  const tree = await read($, treeId)
  const parent = await read($, activeId)
  const id = uid()
  const at = await $.clock.now()
  await clearPending($)
  await update($, status, () => `Starting branch “${p.topic}”…`)
  await setBranches($, list => [
    ...list,
    {
      id,
      topic: p.topic,
      keywords: p.keywords,
      parentId: parent ?? undefined,
      where: 'remote',
      status: 'starting',
      createdAt: at,
      turns: [{ prompt: p.text, answer: '', at }],
    },
  ])
  let sessionId: string | undefined
  try {
    const r = await $.mcp.call('ccd_session', 'start_session', {
      initiation: 'user_asked',
      context: 'fresh',
      title: branchTitle(p.topic),
      name: slug(p.topic),
      prompt: p.text,
      background: branchBackground(p, tree, id),
    })
    const txt = resultText(r)
    if (r.isError) throw new Error(txt)
    sessionId = txt.match(/local_[\w-]+/)?.[0]
  } catch {
    // Fail open: no session id; handled below.
  }
  await update($, status, () => null)
  if (sessionId) {
    await patchBranch($, id, b => ({ ...b, sessionId, status: 'started' }))
    return sessionId
  }
  await setBranches($, list => list.filter(b => b.id !== id))
  return undefined
}

function branchBackground(p: Pending, tree: string | null, id: string) {
  return (
    `This session is a topic branch. The user's conversation moved from "${p.fromTopic}" to ` +
    `"${p.topic}", so this question was split into its own session on purpose: earlier, ` +
    `unrelated topics are kept out of the context. Answer it as a fresh conversation.` +
    (tree ? ` [topic-branches tree=${tree} branch=${id}]` : '')
  )
}

async function branchOut($: $T, p: Pending) {
  const sessionId = await startBranch($, p)
  if (sessionId) {
    $.ui.toast(`Branched “${p.topic}” into its own session`)
    await openSession($, sessionId)
    return
  }
  // The mod could not start the session itself: hand the same request to
  // Claude in this session, as the person's press.
  const background = branchBackground(p, await read($, treeId), uid())
  await $.prompt.submit({
    text:
      `Start a new session for this question with start_session (initiation "user_asked", ` +
      `context "fresh", title "${branchTitle(p.topic)}"), put my question below in its ` +
      `prompt verbatim, and use this as its background: ${background}\n` +
      `Do not answer it here. Then open it in split view.\n\nMy question:\n${p.text}`,
    consent: 'Branch to new session',
  })
}

async function keepHere($: $T, p: Pending) {
  await clearPending($)
  const parent = await read($, activeId)
  const b = await newHereBranch($, p.topic, p.keywords, parent ?? undefined)
  await addTurn($, b.id, p.text)
  // Plugin-origin prompts skip classification (not in USER_ORIGINS), so this goes straight through.
  await $.prompt.submit({ text: p.text, asUser: true, consent: 'Keep here' })
}

/** Whether an address (or a text holding one) names another session of this topic tree. */
async function inTree($: $T, to: string) {
  await sync($).catch(() => undefined)
  const all = await allBranches($)
  const t = to.toLowerCase()
  const ids = all.flatMap(b => [b.sessionId, b.address]).filter((x): x is string => !!x).map(x => x.toLowerCase())
  // Names only of branches another session holds: start_session names those after their topic.
  const names = all.filter(b => b.where === 'remote').map(b => slug(b.topic))
  return ids.some(id => t.includes(id)) || names.includes(t)
}

/**
 * Forwards a question to the session that holds a branch: by its desktop id
 * (local_..., the SendMessage tool's own spelling) when known, else by the
 * session id it stored itself. True only when delivered.
 */
function sendTo($: $T, b: Branch, text: string): Promise<boolean> {
  const to = b.sessionId ?? (b.address ? { sessionId: b.address } : undefined)
  if (!to) return Promise.resolve(false)
  return $.session.send({ to, text: forward(b.id, text) }).then(r => r.isDelivered, () => false)
}

async function continueExisting($: $T, p: Pending) {
  await clearPending($)
  const target = (await allBranches($)).find(b => b.id === p.existingId)
  if (!target || !(await sendTo($, target, p.text))) {
    $.ui.toast('That branch session is not reachable now; asking here.')
    return keepHere($, p)
  }
  await addTurn($, target.id, p.text).catch(() => undefined)
  $.ui.toast(`Sent to branch “${target.topic}”`)
  if (target.sessionId) await openSession($, target.sessionId)
}

// VS Code has none of the desktop's session tools (start_session, open_session_in).
// There the plugin asks in Claude's own question dialog, and opens a new Claude tab
// through the extension's link, vscode://anthropic.claude-code/open?prompt=…, which
// starts a fresh session with the question typed in, for the user to send.

/** True in a VS Code session: drawn there, and not in the desktop app, whose tools branch. */
async function onVsCode($: $T) {
  const surfaces = await $.session.surfaces()
  return surfaces.includes('vscode') && !surfaces.includes('desktop')
}

const NEW_TAB = 'New session'
const ALWAYS = 'Always for this chat'
const KEEP = 'Keep here'
const SEND = 'Send to that session'
// Set when the user picks "Always for this chat": later new topics open without asking.
let alwaysNewTab = false

/** The new tab's prompt: the question, after the tree marker its first prompt reads. */
function vsCodePrompt(p: Pending, tree: string, id: string) {
  return (
    `The conversation moved from "${p.fromTopic}" to "${p.topic}", so this question opened in a ` +
    `new session with a clean context. [topic-branches tree=${tree} branch=${id}]\nTask:\n${p.text}`
  )
}

/** Opens a new Claude tab with `prompt` typed in; true when the link was handed to the system. */
async function openVsCodeTab($: $T, prompt: string) {
  const uri = `vscode://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`
  const { sysname } = await $.session.machine()
  const argv =
    sysname === 'Darwin'
      ? ['open', uri]
      : sysname === 'Windows_NT'
        ? ['rundll32', 'url.dll,FileProtocolHandler', uri]
        : ['xdg-open', uri]
  const r = await $.process.run(argv, { timeoutMs: 10000 })
  return r.exitCode === 0
}

/** Records the branch as held by the new tab and opens it; the record is undone if nothing opens. */
async function vsCodeBranch($: $T, p: Pending) {
  const tree = (await read($, treeId)) ?? uid()
  const parent = await read($, activeId)
  const id = uid()
  const at = await $.clock.now()
  await setBranches($, list => [
    ...list,
    {
      id,
      topic: p.topic,
      keywords: p.keywords,
      parentId: parent ?? undefined,
      where: 'remote',
      status: 'started',
      createdAt: at,
      turns: [{ prompt: p.text, answer: '', at }],
    },
  ])
  const opened = await openVsCodeTab($, vsCodePrompt(p, tree, id)).catch(() => false)
  if (!opened) await setBranches($, list => list.filter(b => b.id !== id))
  return opened
}

async function searchTranscripts($: $T, q: string) {
  await update($, query, () => q)
  if (q.trim().length < 2) return update($, hits, () => [])
  const ids = new Set((await allBranches($)).map(b => b.sessionId).filter(Boolean))
  try {
    const r = await $.mcp.call('ccd_session_mgmt', 'search_session_transcripts', { query: q, limit: 30 })
    const lines = resultText(r).split('\n').filter(l => l.trim())
    const found: Hit[] = []
    for (const line of lines) {
      const id = line.match(/local_[\w-]+/)?.[0]
      if (id && ids.has(id)) found.push({ sessionId: id, snippet: clip(line, 220) })
    }
    await update($, hits, () => found.slice(0, 12))
  } catch {
    await update($, hits, () => [])
  }
}

export const register: Register = (on, options) => {
  mode = options.mode === 'ask' ? 'ask' : 'auto'

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'branches', description: 'Show the topic-branch map of this conversation' })
    if (!(await read($, treeId))) await update($, treeId, () => uid())
    $.clock.every(4000, () => void sync($).catch(() => undefined))
    void openPane($)
    return next(e)
  })

  on('command.run', { command: 'branches' }, async $ => {
    await openPane($)
    return { text: 'Topic branches pane opened.' }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    const own = await read($, branches)
    const activeKey = await read($, activeId)
    const active = own.find(b => b.id === activeKey)

    // A question another session of the tree forwarded here (read before notices are
    // stripped, in case the desktop wraps the delivery as one): file it under the
    // branch it was sent for, and answer it. Into a running turn it is not recorded,
    // or turn.complete would pair the running answer with it.
    const fwd = e.text.indexOf(FORWARDED)
    if (fwd >= 0) {
      const id = e.text.match(FORWARD_ID)?.[1]
      const into = own.find(b => b.id === id && b.where === 'here') ?? active
      if (into && !e.turnId) {
        const q = e.text.slice(fwd).split('\n\n').slice(1).join('\n\n').replace(/<(?:\\~)?\/[a-z]+(?:-[a-z]+)+>[\s\S]*$/, '').trim()
        await update($, activeId, () => into.id)
        await addTurn($, into.id, clip(q || e.text, 2000))
      }
      return next(e)
    }
    // Desktop peer deliveries arrive as isMeta: past the forward check, they are not the user's.
    if (e.isMeta) return next(e)

    // What the user typed, without the desktop's inlined notices. A prompt that
    // is only a notice (e.g. "your branch finished a turn"), or one whose notice
    // could not be cut cleanly, is never routed.
    const text = typedText(e.text)
    if (!text || LEFTOVER_TAG.test(text)) return next(e)

    // A branch session's first prompt carries the tree it belongs to. Only a first
    // prompt counts: a quoted answer or our own fallback prompt can echo a marker.
    const marker = e.origin.kind === 'plugin' || own.length ? null : text.match(MARKER)
    if (marker) {
      await update($, treeId, () => marker[1])
      // Our background precedes the question, which follows "Task:".
      const after = text.slice((marker.index ?? 0) + marker[0].length).replace(/^\s*Task:\s*/i, '').trim()
      const question = clip(after || text.replace(MARKER, '').trim(), 2000)
      // Until the classifier names it, use the topic the starting session gave it.
      const given = text.match(/ to "([^"]+)", so this question/)?.[1]
      const id = await rootBranch($, question, given ? clip(given, 48) : 'Branch', marker[2])
      const ran = await next(e)
      void nameBranch($, id, question).then(() => sync($)).catch(() => undefined)
      return ran
    }

    if (!USER_ORIGINS.has(e.origin.kind)) return next(e)
    // A delivery or notice, or text this session already routed: answer, never route again.
    const now = await $.clock.now()
    if (RELAYED.test(text) || seen(text, now)) return next(e)
    if ((await read($, pending))?.kind === 'moved') await clearPending($)

    // First message: it becomes the root branch.
    if (!active) {
      const id = await rootBranch($, clip(text, 2000), 'Conversation')
      const ran = await next(e)
      void nameBranch($, id, text).catch(() => undefined)
      return ran
    }

    const all = merged(own, await read($, remote))
    const v = await classify($, text, active, all).catch(() => null)
    if (!v || v.decision === 'same') {
      if (v && active.turns.length < 2 && v.topic !== active.topic) {
        // Early on, let the label settle on what the branch is really about.
        await patchBranch($, active.id, b => ({ ...b, topic: v.topic, keywords: v.keywords.length ? v.keywords : b.keywords }))
      }
      await addTurn($, active.id, clip(text, 2000))
      return next(e)
    }

    // `where` is relative to the session that stored a branch, so "held here"
    // must come from this session's own list, never from the merged one.
    const isHere = (b: Branch) => own.some(x => x.id === b.id && x.where === 'here')
    // A new or drifted topic named like an existing branch is that branch: never a
    // second session for it. Prefer one held here, then one that can be reached.
    const named = all
      .filter(b => b.id !== active.id && b.topic.toLowerCase() === v.topic.toLowerCase())
      .sort((a, b) => Number(isHere(b)) - Number(isHere(a)) || Number(!!(b.sessionId ?? b.address)) - Number(!!(a.sessionId ?? a.address)))[0]
    const target = v.decision === 'existing' ? all.find(b => b.id === v.existingId) : named
    const heldHere = target && isHere(target)
    // Nowhere to send it (an older branch with no address): answer here, under that topic.
    // One still starting is asked about below instead of copied.
    const unreachable = target && !target.sessionId && !target.address && target.status !== 'starting'
    if ((v.decision === 'existing' && !target) || heldHere || unreachable) {
      if (heldHere) await update($, activeId, () => target.id)
      const b = target && !heldHere ? await newHereBranch($, target.topic, target.keywords, active.id) : undefined
      await addTurn($, b?.id ?? target?.id ?? active.id, clip(text, 2000))
      return next(e)
    }

    const held: Pending = {
      kind: target ? 'existing' : 'new',
      text,
      topic: target?.topic ?? v.topic,
      keywords: v.keywords,
      fromTopic: active.topic,
      existingId: target?.id,
      drift: (!target && v.decision === 'drift') || undefined,
    }

    // VS Code: ask once in Claude's dialog (unless "Always for this chat" was picked),
    // then open a new tab, send to the branch's session, or answer here.
    if (await onVsCode($)) {
      const choice =
        alwaysNewTab && !target
          ? NEW_TAB
          : await $.ui
              .ask(
                target
                  ? `This continues the “${target.topic}” branch, held in another session. Send it there?`
                  : `${held.drift ? 'Different' : 'New'} topic: “${held.topic}” (this chat is about “${active.topic}”). Open it in a new session with a clean context?`,
                { header: 'Topic shift', options: target ? [SEND, KEEP] : [NEW_TAB, ALWAYS, KEEP] },
              )
              .catch(() => KEEP)
      if (choice === SEND && target) {
        if (await sendTo($, target, text)) {
          remember(routed, text, now)
          await addTurn($, target.id, clip(text, 2000))
          return { drop: `Sent to its branch “${target.topic}”, which already holds this topic.` }
        }
        $.ui.toast('That session is not reachable now; answering here.')
      }
      if (choice === NEW_TAB || choice === ALWAYS) {
        if (choice === ALWAYS) alwaysNewTab = true
        if (await vsCodeBranch($, held)) {
          remember(routed, text, now)
          return {
            drop: `New topic “${held.topic}” opened in a new Claude tab with a clean context. Review it there and press Enter to send.`,
          }
        }
        $.ui.toast('Could not open a new Claude tab; answering here.')
      }
      // Keep here, a closed dialog, or nothing could open: answer in this chat under its own branch.
      const b = await newHereBranch($, held.topic, held.keywords, active.id)
      await addTurn($, b.id, clip(text, 2000))
      return next(e)
    }
    const ask = async () => {
      await update($, pending, () => held)
      void openPane($)
      return {
        drop: target
          ? `This continues the “${target.topic}” branch. Choose above the prompt box: continue there, or keep it here.`
          : `${held.drift ? 'Different topic' : 'New topic'}: “${v.topic}” (was “${active.topic}”). Choose above the prompt box: branch it into its own session, or keep it here.`,
      }
    }

    // Auto branches only a completely new topic or a reachable earlier branch; a drift is asked.
    if (mode === 'ask' || held.drift) return ask()

    const movedTo = async (sessionId: string | undefined, drop: string) => {
      await update($, pending, () => ({ ...held, kind: 'moved' as const, existingId: sessionId }))
      if (sessionId) void openSession($, sessionId)
      return { drop }
    }
    if (target) {
      // Never start a second session for a topic that has one: if it is not reachable, ask.
      if (!(await sendTo($, target, text))) return ask()
      remember(routed, text, now)
      await addTurn($, target.id, clip(text, 2000))
      return movedTo(target.sessionId, `Sent to its branch “${target.topic}”, which already holds this topic.`)
    }
    const sessionId = await startBranch($, held)
    if (sessionId) {
      remember(routed, text, now)
      return movedTo(
        sessionId,
        `New topic “${held.topic}”: branched into its own session so “${active.topic}” stays out of its context.`,
      )
    }
    // Could not start a session: answer here, under a branch of this session.
    const b = await newHereBranch($, held.topic, held.keywords, active.id)
    await addTurn($, b.id, clip(text, 2000))
    $.ui.toast(`New topic “${held.topic}”: kept in this session (could not start a branch session)`)
    return next(e)
  }).catch(($, e, next) => next(e))

  // Every message from another session is remembered, so its text is never routed as a question.
  on('session.receive', async ($, e, next) => {
    remember(received, e.text, await $.clock.now())
    return next(e)
  })

  // The model may not message the other sessions of this tree: each branch answers its own
  // user, and a relay between them is how a question loops. The plugin's own sends pass.
  on('session.send', async ($, e, next) => {
    if (e.origin.kind !== 'model') return next(e)
    if (await inTree($, e.to)) {
      return {
        isDelivered: false as const,
        reason: 'topic-branches: branch sessions answer the user themselves; do not message other branches of this conversation.',
      }
    }
    return next(e)
  })

  // The desktop's own messaging tool goes around session.send: hold it to the same rule.
  on('tool.call', async ($, e, next) => {
    if (!/^mcp__ccd_session\w*__send/.test(e.tool) || !(await inTree($, JSON.stringify(e)))) return next(e)
    return { deny: 'topic-branches: branch sessions answer the user themselves; do not message other branches of this conversation.' }
  })

  on('turn.complete', async ($, e, next) => {
    const id = !e.agentId && e.answer ? await read($, activeId) : null
    if (id) {
      await patchBranch($, id, b => {
        const last = b.turns.at(-1)
        if (!last || last.answer) return b
        return { ...b, turns: [...b.turns.slice(0, -1), { ...last, answer: clip(e.answer, 1200) }] }
      })
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const p = await read($, pending)
    const s = await read($, status)
    if (!p && !s) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    if (!p) return <Text dimColor>{s ?? ''}</Text>
    if (p.kind === 'moved') {
      const sid = p.existingId
      return (
        <Box flexDirection="row" gap={1}>
          <Text>
            Branched to <Text bold>{p.topic}</Text>
            <Text dimColor> · “{clip(p.text, 50)}”</Text>
          </Text>
          {sid ? <Button key="open" label="Open branch" onPress={() => openSession($, sid)} /> : null}
          <Button key="ok" label="OK" onPress={() => clearPending($)} />
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        <Text>
          {p.kind === 'existing' ? 'Belongs to branch: ' : p.drift ? 'Different topic: ' : 'New topic: '}
          <Text bold>{p.topic}</Text>
          <Text dimColor> (was {p.fromTopic}) · “{clip(p.text, 60)}”</Text>
        </Text>
        <Box flexDirection="row" gap={1}>
          {p.kind === 'new' ? (
            <Button key="branch" label="Branch to new session" onPress={() => branchOut($, p)} />
          ) : (
            <Button key="existing" label="Continue in that branch" onPress={() => continueExisting($, p)} />
          )}
          <Button key="keep" label="Keep here" onPress={() => keepHere($, p)} />
          <Button key="dismiss" label="Dismiss" onPress={() => clearPending($)} />
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text, Input } = $.ui.resolve(e)
    const own = await read($, branches)
    const all = merged(own, await read($, remote))
    // Held by this session, judged from its own list: merged `where` is the storer's view.
    const here = new Set(own.filter(b => b.where === 'here').map(b => b.id))
    const active = await read($, activeId)
    const typed = await read($, query)
    const q = typed.trim().toLowerCase()
    const found = await read($, hits)

    const turnMatches = (t: Turn) =>
      t.prompt.toLowerCase().includes(q) || t.answer.toLowerCase().includes(q)
    const matches = (b: Branch) =>
      !q ||
      b.topic.toLowerCase().includes(q) ||
      b.keywords.some(k => k.toLowerCase().includes(q)) ||
      b.turns.some(turnMatches)

    const ids = new Set(all.map(b => b.id))
    const children = (pid: string | undefined) =>
      all.filter(b => (pid ? b.parentId === pid : !b.parentId || !ids.has(b.parentId)))

    const rows: unknown[] = []
    const walk = (pid: string | undefined, depth: number) => {
      for (const b of children(pid)) {
        const isActive = b.id === active && here.has(b.id)
        if (matches(b)) {
          const pad = depth ? `${'   '.repeat(depth - 1)}└─ ` : ''
          const where = here.has(b.id) ? 'this session' : b.status === 'starting' ? 'starting…' : 'own session'
          rows.push(
            <Box key={`row-${b.id}`} flexDirection="row">
              <Text dimColor>{pad}</Text>
              <Button key={`b-${b.id}`} plain onPress={() => (b.sessionId ? openSession($, b.sessionId) : undefined)}>
                <Text bold={isActive} color={isActive ? 'green' : undefined}>
                  {isActive ? '● ' : '○ '}
                  {b.topic}
                </Text>
                <Text dimColor>
                  {' '}
                  · {b.turns.length} Q · {where}
                </Text>
              </Button>
            </Box>,
          )
          const shown = q ? b.turns.filter(turnMatches) : isActive ? b.turns : []
          for (const [i, t] of shown.slice(-6).entries()) {
            rows.push(
              <Box key={`t-${b.id}-${i}`} flexDirection="column" marginLeft={depth * 3 + 3}>
                <Text>Q: {clip(t.prompt.replace(/\s+/g, ' '), 90)}</Text>
                {t.answer ? <Text dimColor>A: {clip(t.answer.replace(/\s+/g, ' '), q ? 220 : 120)}</Text> : null}
              </Box>,
            )
          }
        }
        walk(b.id, depth + 1)
      }
    }
    walk(undefined, 0)

    return (
      <Box flexDirection="column" gap={1}>
        <Input
          key="search"
          placeholder="Search topics, questions, answers…"
          submitLabel="search transcripts"
          value={typed}
          onInput={v => void update($, query, () => v)}
          onSubmit={v => void searchTranscripts($, v)}
        />
        {all.length === 0 ? (
          <Text dimColor>No branches yet. Ask something and it becomes the root topic.</Text>
        ) : rows.length === 0 ? (
          <Text dimColor>Nothing matches “{q}”.</Text>
        ) : (
          <Box flexDirection="column">{rows as never}</Box>
        )}
        {found.length > 0 && (
          <Box flexDirection="column">
            <Text bold>In branch transcripts</Text>
            {found.map((hit, i) => {
              const b = all.find(x => x.sessionId === hit.sessionId)
              return (
                <Button key={`h-${i}`} plain onPress={() => openSession($, hit.sessionId)}>
                  <Text>{b?.topic ?? hit.sessionId}</Text>
                  <Text dimColor> {hit.snippet}</Text>
                </Button>
              )
            })}
          </Box>
        )}
        <Text dimColor>
          Branches share no context. Click a branch to open its session; Enter in search also
          searches the branch sessions' full transcripts.
        </Text>
      </Box>
    )
  })
}
