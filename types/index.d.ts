export type Turn = { prompt: string; answer: string; at: number }

export type Branch = {
  id: string
  topic: string
  keywords: string[]
  parentId?: string
  /** Desktop session id of the session that holds this branch, once known. */
  sessionId?: string
  /** The holding session's own $.session.id(), for $.session.send when no desktop id is known. */
  address?: string
  /** 'here': lives in this session. 'remote': another session holds it. */
  where: 'here' | 'remote'
  status: 'active' | 'starting' | 'started'
  createdAt: number
  turns: Turn[]
}

export type Pending = {
  kind: 'new' | 'existing' | 'moved'
  text: string
  topic: string
  keywords: string[]
  fromTopic: string
  existingId?: string
  /** A loosely related shift: asked about even in auto mode. */
  drift?: true
}

export type Hit = { sessionId: string; snippet: string }

declare module 'claude-code' {
  interface PluginState {
    'topic-branches': {
      treeId: string | null
      branches: Shaped<Branch[]>
      remote: Shaped<Branch[]>
      activeId: string | null
      pending: Shaped<Pending | null>
      query: string
      hits: Hit[]
      status: string | null
    }
  }
}
