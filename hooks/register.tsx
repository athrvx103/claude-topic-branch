import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Branch, Hit, Pending, Turn } from '../types'

const P = 'topic-branches'
const PANE = 'topic-branches'
const MARKER = /\[topic-branches tree=([\w-]+) branch=([\w-]+)\]/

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

const USER_ORIGINS = new Set(['composer', 'sdk', 'bridge'])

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

function resultText(r: { content: readonly unknown[] }): string {
  return r.content
    .map(c => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : ''))
    .join('\n')
}

type Verdict = {
  decision: 'same' | 'new' | 'existing'
  topic: string
  keywords: string[]
  existingId?: string
}

async function classify(
  $: $T,
  text: string,
  current: Branch | undefined,
  all: readonly Branch[],
): Promise<Verdict | null> {
  const others = all
    .filter(b => b.id !== current?.id)
    .map(b => `- id=${b.id} topic="${b.topic}" keywords=${b.keywords.join(', ')}`)
    .join('\n')
  const recent = (current?.turns ?? [])
    .slice(-3)
    .map(t => `- ${clip(t.prompt, 200)}`)
    .join('\n')
  const prompt = `You route chat messages into topic branches. Reply with JSON only:
{"decision":"same"|"new"|"existing","topic":"2-5 word topic label","keywords":["3-6 short keywords"],"existingId":"id or empty"}

Current branch topic: ${current ? `"${current.topic}" (${current.keywords.join(', ')})` : '(none yet)'}
Recent messages in it:
${recent || '(none)'}

Other branches:
${others || '(none)'}

New message:
"""${clip(text, 2000)}"""

Rules:
- "same": follow-ups, clarifications, examples, "why?", "go on", fixes, closely related subtopics, or applying the current topic. When unsure, choose "same".
- "new": a DRASTIC shift to a clearly different subject whose answer would not benefit from the current branch's history (e.g. RAG pipelines -> transformer attention internals; Python packaging -> SQL tuning).
- "existing": the message clearly continues one of the Other branches; set existingId to its id.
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
        decision: { type: 'string', enum: ['same', 'new', 'existing'] },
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
    if (!['same', 'new', 'existing'].includes(v.decision)) return null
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

// A prompt the person chose to keep here: let it through once, unclassified.
let allowOnce: string | null = null
// 'auto' branches on its own; 'ask' holds the prompt and offers the choice.
let mode: 'auto' | 'ask' = 'auto'

async function ownKey($: $T) {
  return `tb:${(await read($, treeId)) ?? 'none'}:${await $.session.id()}`
}

async function persist($: $T) {
  const tree = await read($, treeId)
  if (!tree) return
  await $.store.set(await ownKey($), await read($, branches))
}

async function sync($: $T) {
  const tree = await read($, treeId)
  if (!tree) return
  const mine = await ownKey($)
  const keys = (await $.store.keys()).filter(k => k.startsWith(`tb:${tree}:`) && k !== mine)
  const lists = await Promise.all(keys.map(k => $.store.get(k)))
  const others = lists.flatMap(l => (Array.isArray(l) ? (l as Branch[]) : []))
  const before = JSON.stringify(await read($, remote))
  if (JSON.stringify(others) !== before) await update($, remote, () => others)
}

async function setBranches($: $T, fn: (list: readonly Branch[]) => Branch[]) {
  await update($, branches, fn)
  await persist($)
}

async function addTurn($: $T, branchId: string, prompt: string) {
  const at = await $.clock.now()
  await setBranches($, list =>
    list.map(b =>
      b.id === branchId ? { ...b, turns: [...b.turns, { prompt, answer: '', at }].slice(-100) } : b,
    ),
  )
}

async function newHereBranch($: $T, topic: string, keywords: string[], parentId?: string, id = uid()) {
  const b: Branch = {
    id,
    topic,
    keywords,
    parentId,
    where: 'here',
    status: 'active',
    createdAt: await $.clock.now(),
    turns: [],
  }
  await setBranches($, list => [...list.filter(x => x.id !== id), b])
  await update($, activeId, () => id)
  return b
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
  await update($, pending, () => null)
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
  const background = branchBackground(p, tree, id)
  let sessionId: string | undefined
  try {
    const r = await $.mcp.call('ccd_session', 'start_session', {
      initiation: 'user_asked',
      context: 'fresh',
      title: clip(`Branch: ${p.topic}`, 59),
      name: slug(p.topic),
      prompt: p.text,
      background,
    })
    const txt = resultText(r)
    if (r.isError) throw new Error(txt)
    sessionId = txt.match(/local_[\w-]+/)?.[0]
  } catch {
    sessionId = undefined
  }
  await update($, status, () => null)
  if (sessionId) {
    await setBranches($, list =>
      list.map(b => (b.id === id ? { ...b, sessionId, status: 'started' } : b)),
    )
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
  allowOnce = null
  await $.prompt.submit({
    text:
      `Start a new session for this question with start_session (initiation "user_asked", ` +
      `context "fresh", title "${clip(`Branch: ${p.topic}`, 59)}"), put my question below in its ` +
      `prompt verbatim, and use this as its background: ${background}\n` +
      `Do not answer it here. Then open it in split view.\n\nMy question:\n${p.text}`,
    consent: 'Branch to new session',
  })
}

async function keepHere($: $T, p: Pending) {
  await update($, pending, () => null)
  const parent = await read($, activeId)
  const b = await newHereBranch($, p.topic, p.keywords, parent ?? undefined)
  await addTurn($, b.id, p.text)
  allowOnce = p.text
  await $.prompt.submit({ text: p.text, asUser: true, consent: 'Keep here' })
}

async function continueExisting($: $T, p: Pending) {
  await update($, pending, () => null)
  const all = merged(await read($, branches), await read($, remote))
  const target = all.find(b => b.id === p.existingId)
  if (!target?.sessionId) {
    $.ui.toast('That branch has no session to send to; asking here.')
    return keepHere($, p)
  }
  await addTurn($, target.id, p.text).catch(() => undefined)
  try {
    await $.session.send({ to: { sessionId: target.sessionId }, text: p.text })
    $.ui.toast(`Sent to branch “${target.topic}”`)
  } catch {
    $.ui.toast('Could not send to that branch session.')
  }
  await openSession($, target.sessionId)
}

async function searchTranscripts($: $T, q: string) {
  await update($, query, () => q)
  if (q.trim().length < 2) return update($, hits, () => [])
  const ids = new Set(
    merged(await read($, branches), await read($, remote))
      .map(b => b.sessionId)
      .filter(Boolean),
  )
  try {
    const r = await $.mcp.call('ccd_session_mgmt', 'search_session_transcripts', {
      query: q,
      limit: 30,
    })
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
    await $.command.register({
      name: 'branches',
      description: 'Show the topic-branch map of this conversation',
    })
    if (!(await read($, treeId))) await update($, treeId, () => uid())
    $.clock.every(4000, () => void sync($).catch(() => undefined))
    void $.ui.open({ id: PANE, title: 'Topic branches' })
    return next(e)
  })

  on('command.run', { command: 'branches' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Topic branches' })
    return { text: 'Topic branches pane opened.' }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    const text = e.text.trim()
    if (!text) return next(e)

    // A branch session's first prompt carries the tree it belongs to.
    const marker = text.match(MARKER)
    if (marker) {
      await update($, treeId, () => marker[1])
      const ran = await next(e)
      const question = text.replace(MARKER, '').trim()
      void (async () => {
        const v = await classify($, question, undefined, [])
        const b = await newHereBranch($, v?.topic ?? 'Branch', v?.keywords ?? [], undefined, marker[2])
        await addTurn($, b.id, clip(question, 2000))
        await sync($)
      })().catch(() => undefined)
      return ran
    }

    if (e.origin.kind === 'plugin' && allowOnce !== null && text === allowOnce.trim()) {
      allowOnce = null
      return next(e)
    }
    if (!USER_ORIGINS.has(e.origin.kind)) return next(e)

    const own = await read($, branches)
    const all = merged(own, await read($, remote))
    const activeKey = await read($, activeId)
    const active = own.find(b => b.id === activeKey)

    // First message: it names the root branch.
    if (!active) {
      const ran = await next(e)
      void (async () => {
        const v = await classify($, text, undefined, [])
        const b = await newHereBranch($, v?.topic ?? 'Conversation', v?.keywords ?? [])
        await addTurn($, b.id, clip(text, 2000))
      })().catch(() => undefined)
      return ran
    }

    const v = await classify($, text, active, all).catch(() => null)
    if (!v || v.decision === 'same') {
      if (v && active.turns.length < 2 && v.topic && v.topic !== active.topic) {
        // Early on, let the label settle on what the branch is really about.
        await setBranches($, list =>
          list.map(b => (b.id === active.id ? { ...b, keywords: v.keywords.length ? v.keywords : b.keywords } : b)),
        )
      }
      await addTurn($, active.id, clip(text, 2000))
      return next(e)
    }

    const target = v.decision === 'existing' ? all.find(b => b.id === v.existingId) : undefined
    if (v.decision === 'existing' && (!target || target.where === 'here')) {
      // Back to a topic this session already holds: its context is here anyway.
      if (target) await update($, activeId, () => target.id)
      await addTurn($, target?.id ?? active.id, clip(text, 2000))
      return next(e)
    }

    const held: Pending = {
      kind: target ? 'existing' : 'new',
      text,
      topic: target?.topic ?? v.topic,
      keywords: v.keywords,
      fromTopic: active.topic,
      existingId: target?.id,
    }

    if (mode === 'auto') {
      if (target?.sessionId) {
        await addTurn($, target.id, clip(text, 2000))
        await $.session.send({ to: { sessionId: target.sessionId }, text })
        await update($, pending, () => ({ ...held, kind: 'moved' as const, existingId: target.sessionId }))
        void openSession($, target.sessionId)
        return { drop: `Sent to its branch “${target.topic}”, which already holds this topic.` }
      }
      const sessionId = await startBranch($, held)
      if (sessionId) {
        await update($, pending, () => ({ ...held, kind: 'moved' as const, existingId: sessionId }))
        void openSession($, sessionId)
        return {
          drop: `New topic “${held.topic}”: branched into its own session so “${active.topic}” stays out of its context.`,
        }
      }
      // Could not start a session: answer here, under a branch of this session.
      const b = await newHereBranch($, held.topic, held.keywords, active.id)
      await addTurn($, b.id, clip(text, 2000))
      $.ui.toast(`New topic “${held.topic}”: kept in this session (could not start a branch session)`)
      return next(e)
    }

    await update($, pending, () => ({
      kind: (target ? 'existing' : 'new') as Pending['kind'],
      text,
      topic: target?.topic ?? v.topic,
      keywords: v.keywords,
      fromTopic: active.topic,
      existingId: target?.id,
    }))
    void $.ui.open({ id: PANE, title: 'Topic branches' })
    return {
      drop: target
        ? `This continues the “${target.topic}” branch. Choose above the prompt box: continue there, or keep it here.`
        : `New topic: “${v.topic}” (was “${active.topic}”). Choose above the prompt box: branch it into its own session, or keep it here.`,
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId && e.answer) {
      const id = await read($, activeId)
      if (id) {
        await setBranches($, list =>
          list.map(b => {
            if (b.id !== id || !b.turns.length) return b
            const turns = [...b.turns]
            const last = turns[turns.length - 1] as Turn
            if (!last.answer) turns[turns.length - 1] = { ...last, answer: clip(e.answer, 1200) }
            return { ...b, turns }
          }),
        )
      }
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
          <Button key="undo" label="Ask here instead" onPress={() => keepHere($, p)} />
          <Button key="ok" label="OK" onPress={() => update($, pending, () => null)} />
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        <Text>
          {p.kind === 'new' ? 'New topic: ' : 'Belongs to branch: '}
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
          <Button key="dismiss" label="Dismiss" onPress={() => update($, pending, () => null)} />
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text, Input } = $.ui.resolve(e)
    const own = await read($, branches)
    const all = merged(own, await read($, remote))
    const active = await read($, activeId)
    const q = (await read($, query)).trim().toLowerCase()
    const found = await read($, hits)

    const matches = (b: Branch) =>
      !q ||
      b.topic.toLowerCase().includes(q) ||
      b.keywords.some(k => k.toLowerCase().includes(q)) ||
      b.turns.some(t => t.prompt.toLowerCase().includes(q) || t.answer.toLowerCase().includes(q))
    const turnMatches = (t: Turn) =>
      t.prompt.toLowerCase().includes(q) || t.answer.toLowerCase().includes(q)

    const ids = new Set(all.map(b => b.id))
    const children = (pid: string | undefined) =>
      all.filter(b => (pid ? b.parentId === pid : !b.parentId || !ids.has(b.parentId)))

    const rows: unknown[] = []
    const walk = (pid: string | undefined, depth: number) => {
      for (const b of children(pid)) {
        const isActive = b.id === active && b.where === 'here'
        const hit = matches(b)
        if (hit) {
          const pad = depth ? `${'   '.repeat(depth - 1)}└─ ` : ''
          const where =
            b.where === 'here'
              ? 'this session'
              : b.status === 'starting'
                ? 'starting…'
                : b.status === 'failed'
                  ? 'handed to Claude'
                  : 'own session'
          rows.push(
            <Box key={`row-${b.id}`} flexDirection="row">
              <Text dimColor>{pad}</Text>
              <Button
                key={`b-${b.id}`}
                plain
                onPress={() => (b.sessionId ? openSession($, b.sessionId) : undefined)}
              >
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
          const shown = q ? b.turns.filter(turnMatches) : isActive ? b.turns.slice(-6) : []
          for (const [i, t] of shown.slice(-6).entries()) {
            rows.push(
              <Box key={`t-${b.id}-${i}`} flexDirection="column" marginLeft={depth * 3 + 3}>
                <Text>Q: {clip(t.prompt.replace(/\s+/g, ' '), 90)}</Text>
                {t.answer ? (
                  <Text dimColor>A: {clip(t.answer.replace(/\s+/g, ' '), q ? 220 : 120)}</Text>
                ) : null}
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
          value={await read($, query)}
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
