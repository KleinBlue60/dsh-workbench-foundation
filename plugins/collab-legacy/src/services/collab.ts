import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { Context, Service } from 'cordis'
import '@workbench/kernel'
import type { Context as HonoContext } from 'hono'
import type {
  ApprovalPolicy,
  BlackboardHandoff,
  BlackboardPatch,
  BlackboardPinnedRef,
  CollabChannelState,
  CollabMessage,
  DirectoryEntry,
  DirectoryShortcut,
  FileReservation,
  FileReservationConflict,
  HandoffInterceptResult,
  LegacyHarnessAdapter,
  HarnessAdapterInfo,
  ListDirsResult,
  LiveBlackboard,
  McpSnippetsResult,
  MemoryBridgeHealth,
  MemoryBridgeProvider,
  MemoryCommitInput,
  MemoryCommitResult,
  MemorySearchItem,
  MessageArtifact,
  MessageKind,
  MessageStatus,
  PickDirectoryResult,
  SessionRecord,
  SessionStatus,
  WorkspaceRecord,
  WorkspaceSummary,
} from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    collab: CollabService
  }

  interface Events {
    'collab/message'(payload: { workspace: WorkspaceRecord; message: CollabMessage }): void
    'collab/before-handoff'(payload: {
      workspace: WorkspaceRecord
      message: Omit<CollabMessage, 'id' | 'status' | 'createdAt' | 'updatedAt'>
      blackboard: LiveBlackboard
    }): HandoffInterceptResult | void | Promise<HandoffInterceptResult | void>
    'collab/blackboard-updated'(payload: {
      workspaceId: string
      blackboard: LiveBlackboard
      actor?: string
    }): void
    'collab/workspace-changed'(payload: {
      action: 'created' | 'updated' | 'deleted' | 'paused' | 'resumed'
      workspaceId: string
      workspace?: WorkspaceRecord
    }): void
  }
}

export interface CreateWorkspaceInput {
  name: string
  cwd?: string
  approvalPolicy?: ApprovalPolicy
  maxHops?: number
}

export interface UpdateWorkspaceInput {
  name?: string
  cwd?: string
  approvalPolicy?: ApprovalPolicy
  maxHops?: number
  paused?: boolean
}

export interface RegisterSessionInput {
  workspaceId: string
  harness: string
  label?: string
  externalSessionId?: string
}

export interface SendMessageInput {
  workspaceId: string
  fromSessionId?: string
  fromLabel?: string
  to: string
  content: string
  kind?: MessageKind
  threadId?: string
  parentMessageId?: string
  ackRequired?: boolean
  artifacts?: MessageArtifact[]
  meta?: Record<string, unknown>
}

export interface ReplyMessageInput {
  messageId: string
  fromSessionId: string
  content: string
  ack?: boolean
  blackboardPatch?: BlackboardPatch
}

export interface ReserveFilesInput {
  workspaceId: string
  sessionId: string
  paths: string[]
  ttlSec?: number
  exclusive?: boolean
  reason?: string
}

export interface ReleaseFilesInput {
  workspaceId: string
  sessionId: string
  paths?: string[]
}

interface InboxWaiter {
  sessionId: string
  ack: boolean
  limit: number
  timer: ReturnType<typeof setTimeout>
  resolve: (result: { timedOut: boolean; messages: CollabMessage[]; blackboardVersion: number }) => void
}

interface StreamingBuffer {
  messageId: string
  harness: string
  content: string
  updatedAt: number
}

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(5).toString('hex')}`
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function normalizeReservationPath(p: string): string {
  const unified = p.trim().replace(/\\/g, '/')
  return unified.replace(/^\.\//, '').replace(/\/+$/, '') || unified
}

function sanitizeCwd(raw?: string): string | undefined {
  if (raw === undefined) return undefined
  let trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  return trimmed || undefined
}

function okJson(c: HonoContext, data: unknown, status = 200) {
  return c.json({ ok: true, data }, status as 200)
}

function errJson(c: HonoContext, code: string, message: string, status = 400) {
  return c.json({ ok: false, error: { code, message } }, status as 400)
}

export class CollabService extends Service {
  static inject = ['storage', 'server', 'workbench', 'workbenchLogger', 'timer']

  private db: DatabaseSync
  private adapters = new Map<string, LegacyHarnessAdapter>()
  private memoryProviders = new Map<string, MemoryBridgeProvider>()
  private inboxWaiters = new Set<InboxWaiter>()
  private activeDispatches = new Map<string, { workspaceId: string; controller: AbortController }>()
  private streamingByWorkspace = new Map<string, Map<string, StreamingBuffer>>()

  constructor(ctx: Context) {
    super(ctx, 'collab')
    this.db = ctx.storage.rawDb
    this.initSchema()
    this.registerHttpRoutes()
    this.registerWsBindings()

    ctx.effect(() => () => {
      for (const { controller } of this.activeDispatches.values()) {
        try {
          controller.abort()
        } catch {
          // ignore
        }
      }
      this.activeDispatches.clear()

      for (const waiter of [...this.inboxWaiters]) {
        clearTimeout(waiter.timer)
        this.inboxWaiters.delete(waiter)
        waiter.resolve({ timedOut: true, messages: [], blackboardVersion: 0 })
      }
    }, 'collab.cleanup()')
  }

  private initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cwd TEXT,
        approval_policy TEXT NOT NULL DEFAULT 'auto',
        max_hops INTEGER NOT NULL DEFAULT 3,
        paused INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        harness TEXT NOT NULL,
        label TEXT NOT NULL,
        external_session_id TEXT,
        status TEXT NOT NULL DEFAULT 'online',
        last_seen_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        from_session_id TEXT NOT NULL,
        from_label TEXT NOT NULL,
        from_harness TEXT NOT NULL,
        target TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat',
        status TEXT NOT NULL DEFAULT 'queued',
        thread_id TEXT NOT NULL,
        parent_message_id TEXT,
        hop_count INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 3,
        ack_required INTEGER NOT NULL DEFAULT 0,
        acked_by TEXT NOT NULL DEFAULT '[]',
        artifacts TEXT,
        meta TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_ws_created ON messages(workspace_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_ws_thread ON messages(workspace_id, thread_id);

      CREATE TABLE IF NOT EXISTS blackboards (
        workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        version INTEGER NOT NULL DEFAULT 1,
        goal TEXT NOT NULL DEFAULT '',
        constraints_json TEXT NOT NULL DEFAULT '[]',
        variables_json TEXT NOT NULL DEFAULT '{}',
        pinned_refs_json TEXT NOT NULL DEFAULT '[]',
        handoffs_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS file_reservations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        exclusive INTEGER NOT NULL DEFAULT 1,
        reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reservations_ws_path ON file_reservations(workspace_id, path);
    `)
  }

  /* ------------------------------------------------------------------ mapping */

  private mapWorkspaceRow(row: Record<string, any>): WorkspaceRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      ...(row.cwd ? { cwd: String(row.cwd) } : {}),
      approvalPolicy: row.approval_policy === 'approve' ? 'approve' : 'auto',
      maxHops: Number(row.max_hops) || 3,
      paused: Boolean(row.paused),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private mapSessionRow(row: Record<string, any>): SessionRecord {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      harness: String(row.harness),
      label: String(row.label),
      ...(row.external_session_id ? { externalSessionId: String(row.external_session_id) } : {}),
      status: (row.status as SessionStatus) || 'online',
      lastSeenAt: Number(row.last_seen_at),
      createdAt: Number(row.created_at),
    }
  }

  private mapMessageRow(row: Record<string, any>): CollabMessage {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      fromSessionId: String(row.from_session_id),
      fromLabel: String(row.from_label),
      fromHarness: String(row.from_harness),
      to: String(row.target),
      content: String(row.content),
      kind: (row.kind as MessageKind) || 'chat',
      status: (row.status as MessageStatus) || 'queued',
      threadId: String(row.thread_id),
      ...(row.parent_message_id ? { parentMessageId: String(row.parent_message_id) } : {}),
      hopCount: Number(row.hop_count) || 0,
      maxHops: Number(row.max_hops) || 3,
      ackRequired: Boolean(row.ack_required),
      ackedBy: safeJsonParse<string[]>(row.acked_by, []),
      ...(row.artifacts ? { artifacts: safeJsonParse<MessageArtifact[]>(row.artifacts, []) } : {}),
      ...(row.meta ? { meta: safeJsonParse<Record<string, unknown>>(row.meta, {}) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  private renderBlackboardMarkdown(
    ws: WorkspaceRecord,
    data: Omit<LiveBlackboard, 'markdown'>,
  ): string {
    const lines: string[] = [
      `# Project Blackboard: ${ws.name} (v${data.version})`,
      '',
      `- **Workspace ID**: \`${ws.id}\``,
      ...(ws.cwd ? [`- **Working Directory**: \`${ws.cwd}\``] : []),
      `- **Policy**: \`${ws.approvalPolicy}\` (maxHops=${ws.maxHops}${ws.paused ? ', PAUSED' : ''})`,
      '',
      '## Goal',
      data.goal.trim() ? data.goal.trim() : '_No goal set yet._',
      '',
      '## Constraints',
    ]
    if (data.constraints.length) {
      for (const c of data.constraints) lines.push(`- ${c}`)
    } else {
      lines.push('- _None_')
    }

    lines.push('', '## Variables')
    const varKeys = Object.keys(data.variables)
    if (varKeys.length) {
      for (const k of varKeys) {
        lines.push(`- \`${k}\`: ${JSON.stringify(data.variables[k])}`)
      }
    } else {
      lines.push('- _None_')
    }

    lines.push('', '## Pinned References')
    if (data.pinnedRefs.length) {
      for (const ref of data.pinnedRefs) {
        lines.push(`- **${ref.title}** (\`${ref.ref}\`)${ref.summary ? ` — ${ref.summary}` : ''}`)
      }
    } else {
      lines.push('- _None_')
    }

    lines.push('', '## Handoffs')
    if (data.handoffs.length) {
      for (const h of data.handoffs) {
        lines.push(`- [${h.status}] ${h.from} -> ${h.to}: ${h.summary}`)
      }
    } else {
      lines.push('- _None_')
    }

    if (data.fileReservations.length) {
      lines.push('', '## Active File Reservations')
      for (const r of data.fileReservations) {
        lines.push(
          `- \`${r.path}\` held by **${r.sessionLabel || r.sessionId}** (${r.exclusive ? 'exclusive' : 'shared'})${r.reason ? ` — ${r.reason}` : ''}`,
        )
      }
    }

    return lines.join('\n')
  }

  /* ------------------------------------------------------------------ workspaces */

  listWorkspaces(): WorkspaceSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM workspaces ORDER BY updated_at DESC, created_at DESC')
      .all() as Array<Record<string, any>>

    return rows.map((row) => {
      const ws = this.mapWorkspaceRow(row)
      const sessCount = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE workspace_id = ? AND status != 'offline'")
        .get(ws.id) as { cnt: number }
      const pendingCount = this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM messages WHERE workspace_id = ? AND status IN ('pending_approval', 'circuit_broken')",
        )
        .get(ws.id) as { cnt: number }
      const unreadCount = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE workspace_id = ? AND status = 'queued'")
        .get(ws.id) as { cnt: number }
      const bbRow = this.db
        .prepare('SELECT version FROM blackboards WHERE workspace_id = ?')
        .get(ws.id) as { version: number } | undefined

      return {
        ...ws,
        activeSessions: Number(sessCount?.cnt ?? 0),
        pendingApprovals: Number(pendingCount?.cnt ?? 0),
        unreadMessages: Number(unreadCount?.cnt ?? 0),
        blackboardVersion: Number(bbRow?.version ?? 1),
      }
    })
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) as Record<string, any> | undefined
    return row ? this.mapWorkspaceRow(row) : undefined
  }

  private requireWorkspace(id: string): WorkspaceRecord {
    const ws = this.getWorkspace(id)
    if (!ws) throw new Error(`Workspace "${id}" not found`)
    return ws
  }

  inspectWorkspace(id: string) {
    const workspace = this.requireWorkspace(id)
    const sessions = this.listSessions(id)
    const blackboard = this.readBlackboard(id)
    const recentMessages = this.getChannelHistory(id, { limit: 20 })
    return { workspace, sessions, blackboard, recentMessages }
  }

  createWorkspace(input: CreateWorkspaceInput): WorkspaceRecord {
    const name = input.name?.trim()
    if (!name) throw new Error('Workspace name is required')
    const now = Date.now()
    const id = shortId('ws')
    const approvalPolicy: ApprovalPolicy = input.approvalPolicy === 'approve' ? 'approve' : 'auto'
    const maxHops = Math.max(1, Math.min(20, Number(input.maxHops) || 3))
    const cwd = sanitizeCwd(input.cwd)

    this.db
      .prepare(
        `INSERT INTO workspaces (id, name, cwd, approval_policy, max_hops, paused, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, name, cwd ?? null, approvalPolicy, maxHops, now, now)

    this.db
      .prepare(
        `INSERT INTO blackboards (workspace_id, version, goal, constraints_json, variables_json, pinned_refs_json, handoffs_json, updated_at, updated_by)
         VALUES (?, 1, '', '[]', '{}', '[]', '[]', ?, 'system')`,
      )
      .run(id, now)

    const ws = this.requireWorkspace(id)
    this.ctx.emit('collab/workspace-changed', { action: 'created', workspaceId: id, workspace: ws })
    this.refreshWorkspaceStates(id)
    return ws
  }

  updateWorkspace(id: string, patch: UpdateWorkspaceInput): WorkspaceRecord {
    const existing = this.requireWorkspace(id)
    const now = Date.now()
    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name
    const nextCwd = patch.cwd !== undefined ? sanitizeCwd(patch.cwd) : existing.cwd
    const nextPolicy: ApprovalPolicy =
      patch.approvalPolicy !== undefined
        ? patch.approvalPolicy === 'approve'
          ? 'approve'
          : 'auto'
        : existing.approvalPolicy
    const nextMaxHops =
      patch.maxHops !== undefined ? Math.max(1, Math.min(20, Number(patch.maxHops) || 3)) : existing.maxHops
    const nextPaused = patch.paused !== undefined ? patch.paused : existing.paused

    this.db
      .prepare(
        `UPDATE workspaces
         SET name = ?, cwd = ?, approval_policy = ?, max_hops = ?, paused = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextName, nextCwd ?? null, nextPolicy, nextMaxHops, nextPaused ? 1 : 0, now, id)

    if (nextPaused && !existing.paused) {
      this.abortWorkspaceDispatches(id)
    }

    const updated = this.requireWorkspace(id)
    this.ctx.emit('collab/workspace-changed', { action: 'updated', workspaceId: id, workspace: updated })
    this.refreshWorkspaceStates(id)
    return updated
  }

  deleteWorkspace(id: string): boolean {
    this.abortWorkspaceDispatches(id)
    const res = this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id)
    const deleted = Number(res.changes) > 0
    if (deleted) {
      this.streamingByWorkspace.delete(id)
      this.ctx.emit('collab/workspace-changed', { action: 'deleted', workspaceId: id })
      this.ctx.workbench.refreshState('collab:workspaces')
    }
    return deleted
  }

  pauseWorkspace(id: string): WorkspaceRecord {
    const ws = this.updateWorkspace(id, { paused: true })
    this.ctx.emit('collab/workspace-changed', { action: 'paused', workspaceId: id, workspace: ws })
    return ws
  }

  resumeWorkspace(id: string): WorkspaceRecord {
    const ws = this.updateWorkspace(id, { paused: false })
    this.ctx.emit('collab/workspace-changed', { action: 'resumed', workspaceId: id, workspace: ws })
    return ws
  }

  private abortWorkspaceDispatches(workspaceId: string) {
    for (const [dispatchId, entry] of this.activeDispatches.entries()) {
      if (entry.workspaceId === workspaceId) {
        try {
          entry.controller.abort()
        } catch {
          // ignore
        }
        this.activeDispatches.delete(dispatchId)
      }
    }
  }

  /* ------------------------------------------------------------------ sessions */

  listSessions(workspaceId?: string): SessionRecord[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare('SELECT * FROM sessions WHERE workspace_id = ? ORDER BY created_at ASC')
            .all(workspaceId)
        : this.db.prepare('SELECT * FROM sessions ORDER BY created_at ASC').all()
    ) as Array<Record<string, any>>

    return rows.map((row) => {
      const sess = this.mapSessionRow(row)
      const unread = this.computeUnreadMessagesForSession(sess).length
      return { ...sess, unreadCount: unread }
    })
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as
      | Record<string, any>
      | undefined
    if (!row) return undefined
    const sess = this.mapSessionRow(row)
    return { ...sess, unreadCount: this.computeUnreadMessagesForSession(sess).length }
  }

  private requireSession(sessionId: string): SessionRecord {
    const s = this.getSession(sessionId)
    if (!s) throw new Error(`Session "${sessionId}" not found`)
    return s
  }

  registerSession(input: RegisterSessionInput): SessionRecord {
    this.requireWorkspace(input.workspaceId)
    const harness = input.harness?.trim()
    if (!harness) throw new Error('harness is required')
    const now = Date.now()
    const label = input.label?.trim() || harness
    const externalSessionId = input.externalSessionId?.trim() || undefined

    // Reuse existing session if matching externalSessionId in same workspace + harness
    if (externalSessionId) {
      const existing = this.db
        .prepare(
          'SELECT * FROM sessions WHERE workspace_id = ? AND harness = ? AND external_session_id = ? LIMIT 1',
        )
        .get(input.workspaceId, harness, externalSessionId) as Record<string, any> | undefined
      if (existing) {
        this.db
          .prepare("UPDATE sessions SET label = ?, status = 'online', last_seen_at = ? WHERE id = ?")
          .run(label, now, existing.id)
        this.refreshWorkspaceStates(input.workspaceId)
        return this.requireSession(String(existing.id))
      }
    }

    const id = shortId('sess')
    this.db
      .prepare(
        `INSERT INTO sessions (id, workspace_id, harness, label, external_session_id, status, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'online', ?, ?)`,
      )
      .run(id, input.workspaceId, harness, label, externalSessionId ?? null, now, now)

    this.refreshWorkspaceStates(input.workspaceId)
    return this.requireSession(id)
  }

  removeSession(sessionId: string): boolean {
    const existing = this.getSession(sessionId)
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
    const removed = Number(res.changes) > 0
    if (removed && existing) {
      this.refreshWorkspaceStates(existing.workspaceId)
    }
    return removed
  }

  joinWorkspace(input: RegisterSessionInput) {
    const workspace = this.requireWorkspace(input.workspaceId)
    const session = this.registerSession(input)
    const blackboard = this.readBlackboard(input.workspaceId)
    const inbox = this.pullInbox(session.id, { ack: false, limit: 50 })
    return {
      sessionId: session.id,
      session,
      workspace,
      blackboard,
      unreadMessages: inbox.messages,
    }
  }

  /* ------------------------------------------------------------------ messages & guardrails */

  private messageMatchesSession(msg: CollabMessage, session: SessionRecord): boolean {
    if (msg.workspaceId !== session.workspaceId) return false
    if (msg.fromSessionId === session.id) return false
    if (msg.status !== 'queued' && msg.status !== 'delivered') return false
    if (msg.ackedBy.includes(session.id)) return false

    const target = msg.to.trim()
    const targetLower = target.toLowerCase()
    return (
      target === session.id ||
      targetLower === session.harness.toLowerCase() ||
      targetLower === session.label.toLowerCase() ||
      targetLower === 'all'
    )
  }

  private computeUnreadMessagesForSession(session: SessionRecord, limit = 50): CollabMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE workspace_id = ? AND status IN ('queued', 'delivered')
         ORDER BY created_at ASC`,
      )
      .all(session.workspaceId) as Array<Record<string, any>>

    const matched: CollabMessage[] = []
    for (const row of rows) {
      const msg = this.mapMessageRow(row)
      if (this.messageMatchesSession(msg, session)) {
        matched.push(msg)
        if (matched.length >= limit) break
      }
    }
    return matched
  }

  async sendMessage(input: SendMessageInput): Promise<CollabMessage> {
    const workspace = this.requireWorkspace(input.workspaceId)
    const content = input.content?.trim()
    if (!content) throw new Error('Message content is required')
    const to = input.to?.trim()
    if (!to) throw new Error('Message target (to) is required')

    const now = Date.now()
    const rawFrom = input.fromSessionId?.trim()
    let fromSessionId = 'human'
    let fromLabel = input.fromLabel?.trim() || 'Human Overseer'
    let fromHarness = 'human'

    if (rawFrom && rawFrom !== 'human' && rawFrom !== 'user') {
      const senderSession = this.requireSession(rawFrom)
      if (senderSession.workspaceId !== workspace.id) {
        throw new Error(`Session "${rawFrom}" does not belong to workspace "${workspace.id}"`)
      }
      fromSessionId = senderSession.id
      fromLabel = input.fromLabel?.trim() || senderSession.label
      fromHarness = senderSession.harness
      this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, senderSession.id)
    }

    const parentRow = input.parentMessageId
      ? (this.db.prepare('SELECT * FROM messages WHERE id = ?').get(input.parentMessageId) as
          | Record<string, any>
          | undefined)
      : undefined
    const parentMsg = parentRow ? this.mapMessageRow(parentRow) : undefined
    const threadId = input.threadId?.trim() || parentMsg?.threadId || shortId('thr')

    let hopCount = 0
    if (fromHarness !== 'human') {
      if (parentMsg) {
        hopCount = parentMsg.hopCount + 1
      } else {
        const latestRow = this.db
          .prepare('SELECT hop_count FROM messages WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at DESC LIMIT 1')
          .get(workspace.id, threadId) as { hop_count: number } | undefined
        hopCount = latestRow ? Number(latestRow.hop_count) + 1 : 1
      }
    }

    const kind: MessageKind = input.kind ?? 'chat'
    const ackRequired = Boolean(input.ackRequired ?? kind === 'handoff')
    const blackboard = this.readBlackboard(workspace.id)

    let effectiveContent = content
    let effectiveMeta: Record<string, unknown> = { ...(input.meta ?? {}) }

    // Allow Cordis plugins to intercept/modify/reject/require approval before handoff
    const intercept = await this.ctx.serial('collab/before-handoff', {
      workspace,
      message: {
        workspaceId: workspace.id,
        fromSessionId,
        fromLabel,
        fromHarness,
        to,
        content: effectiveContent,
        kind,
        threadId,
        ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
        hopCount,
        maxHops: workspace.maxHops,
        ackRequired,
        ackedBy: [],
        ...(input.artifacts ? { artifacts: input.artifacts } : {}),
        meta: effectiveMeta,
      },
      blackboard,
    })

    if (intercept?.content !== undefined) {
      effectiveContent = intercept.content
    }
    if (intercept?.meta) {
      effectiveMeta = { ...effectiveMeta, ...intercept.meta }
    }

    const toLower = to.toLowerCase()
    const isAgentToAgent = fromHarness !== 'human' && toLower !== 'human' && toLower !== 'user'

    let status: MessageStatus
    if (intercept?.action === 'reject') {
      status = 'rejected'
      effectiveMeta.rejectReason = intercept.reason || 'Rejected by handoff policy hook'
    } else if (isAgentToAgent && hopCount > workspace.maxHops) {
      status = 'circuit_broken'
      effectiveMeta.circuitBroken = true
      effectiveMeta.reason = `Hop count ${hopCount} exceeded maxHops=${workspace.maxHops}`
    } else if (
      isAgentToAgent &&
      (workspace.paused || workspace.approvalPolicy === 'approve' || intercept?.action === 'require_approval')
    ) {
      status = 'pending_approval'
      if (intercept?.reason) effectiveMeta.approvalReason = intercept.reason
    } else if (toLower === 'human' || toLower === 'user') {
      status = 'delivered'
    } else {
      status = 'queued'
    }

    const id = shortId('msg')
    this.db
      .prepare(
        `INSERT INTO messages (
          id, workspace_id, from_session_id, from_label, from_harness, target,
          content, kind, status, thread_id, parent_message_id, hop_count, max_hops,
          ack_required, acked_by, artifacts, meta, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspace.id,
        fromSessionId,
        fromLabel,
        fromHarness,
        to,
        effectiveContent,
        kind,
        status,
        threadId,
        input.parentMessageId ?? null,
        hopCount,
        workspace.maxHops,
        ackRequired ? 1 : 0,
        input.artifacts ? JSON.stringify(input.artifacts) : null,
        Object.keys(effectiveMeta).length ? JSON.stringify(effectiveMeta) : null,
        now,
        now,
      )

    if (kind === 'handoff') {
      this.updateBlackboard(
        workspace.id,
        {
          upsertHandoff: {
            id: `ho_${id}`,
            from: fromLabel,
            to,
            summary: effectiveContent.slice(0, 140),
            status,
            messageId: id,
            threadId,
          },
        },
        fromSessionId,
      )
    }

    const saved = this.getMessage(id)!
    this.ctx.emit('collab/message', { workspace, message: saved })

    if (status === 'pending_approval' || status === 'circuit_broken') {
      this.ctx.workbench.broadcast('collab:approval_needed', {
        workspaceId: workspace.id,
        messageId: saved.id,
        from: saved.fromLabel,
        to: saved.to,
        preview: saved.content.slice(0, 120),
      })
    }

    this.refreshWorkspaceStates(workspace.id)

    if (status === 'queued') {
      this.deliverMessageToWaitersAndAdapters(saved)
    }

    return saved
  }

  async replyMessage(input: ReplyMessageInput) {
    const parent = this.getMessage(input.messageId)
    if (!parent) throw new Error(`Message "${input.messageId}" not found`)

    if (input.ack !== false) {
      const acked = parent.ackedBy.includes(input.fromSessionId)
        ? parent.ackedBy
        : [...parent.ackedBy, input.fromSessionId]
      const nextStatus = parent.status === 'queued' ? 'delivered' : parent.status
      this.db
        .prepare('UPDATE messages SET acked_by = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(acked), nextStatus, Date.now(), parent.id)
    }

    let blackboardVersion = this.readBlackboard(parent.workspaceId).version
    if (input.blackboardPatch) {
      const bb = this.updateBlackboard(parent.workspaceId, input.blackboardPatch, input.fromSessionId)
      blackboardVersion = bb.version
    }

    const replyTarget = parent.fromSessionId === 'human' ? 'human' : parent.fromSessionId
    const reply = await this.sendMessage({
      workspaceId: parent.workspaceId,
      fromSessionId: input.fromSessionId,
      to: replyTarget,
      content: input.content,
      kind: 'result',
      threadId: parent.threadId,
      parentMessageId: parent.id,
      ackRequired: false,
    })

    return {
      replyMessageId: reply.id,
      blackboardVersion,
      status: reply.status,
      hopCount: reply.hopCount,
      maxHops: reply.maxHops,
    }
  }

  approveMessage(messageId: string): CollabMessage {
    const existing = this.getMessage(messageId)
    if (!existing) throw new Error(`Message "${messageId}" not found`)
    if (existing.status !== 'pending_approval' && existing.status !== 'circuit_broken') {
      throw new Error(`Message "${messageId}" is in status "${existing.status}" and cannot be approved`)
    }
    const now = Date.now()
    const nextMeta = { ...(existing.meta ?? {}), approvedAt: now, circuitBroken: false }
    // Human approval resets hop_count to 0 so the approved handoff chain can continue
    this.db
      .prepare("UPDATE messages SET status = 'queued', hop_count = 0, meta = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), now, messageId)

    this.syncHandoffStatus(existing.workspaceId, messageId, 'queued')

    const updated = this.getMessage(messageId)!
    this.refreshWorkspaceStates(existing.workspaceId)
    this.deliverMessageToWaitersAndAdapters(updated)
    return updated
  }

  rejectMessage(messageId: string, reason?: string): CollabMessage {
    const existing = this.getMessage(messageId)
    if (!existing) throw new Error(`Message "${messageId}" not found`)
    const now = Date.now()
    const nextMeta = {
      ...(existing.meta ?? {}),
      rejectedAt: now,
      ...(reason ? { rejectReason: reason } : {}),
    }
    this.db
      .prepare("UPDATE messages SET status = 'rejected', meta = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), now, messageId)

    this.syncHandoffStatus(existing.workspaceId, messageId, 'rejected')
    this.refreshWorkspaceStates(existing.workspaceId)
    return this.getMessage(messageId)!
  }

  private syncHandoffStatus(workspaceId: string, messageId: string, status: string) {
    const bb = this.readBlackboard(workspaceId)
    const idx = bb.handoffs.findIndex((h) => h.messageId === messageId)
    if (idx === -1) return
    const next = [...bb.handoffs]
    next[idx] = { ...next[idx]!, status, updatedAt: Date.now() }
    this.updateBlackboard(workspaceId, { handoffs: next }, 'human')
  }

  getMessage(id: string): CollabMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, any> | undefined
    return row ? this.mapMessageRow(row) : undefined
  }

  getChannelHistory(
    workspaceId: string,
    opts: { limit?: number; beforeId?: string; threadId?: string } = {},
  ): CollabMessage[] {
    this.requireWorkspace(workspaceId)
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50))
    let beforeTs: number | undefined
    if (opts.beforeId) {
      const refRow = this.db.prepare('SELECT created_at FROM messages WHERE id = ?').get(opts.beforeId) as
        | { created_at: number }
        | undefined
      if (refRow) beforeTs = Number(refRow.created_at)
    }

    const clauses = ['workspace_id = ?']
    const args: Array<string | number> = [workspaceId]
    if (opts.threadId) {
      clauses.push('thread_id = ?')
      args.push(opts.threadId)
    }
    if (beforeTs !== undefined) {
      clauses.push('created_at < ?')
      args.push(beforeTs)
    }

    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, any>>

    return rows.reverse().map((r) => this.mapMessageRow(r))
  }

  /* ------------------------------------------------------------------ mailbox & long-poll */

  pullInbox(sessionId: string, opts: { ack?: boolean; limit?: number } = {}) {
    const session = this.requireSession(sessionId)
    const now = Date.now()
    this.db.prepare("UPDATE sessions SET last_seen_at = ?, status = 'online' WHERE id = ?").run(now, sessionId)

    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 50))
    const messages = this.computeUnreadMessagesForSession(session, limit)

    if (opts.ack && messages.length) {
      const stmt = this.db.prepare('UPDATE messages SET acked_by = ?, status = ?, updated_at = ? WHERE id = ?')
      for (const m of messages) {
        const nextAcked = m.ackedBy.includes(sessionId) ? m.ackedBy : [...m.ackedBy, sessionId]
        const nextStatus: MessageStatus = m.status === 'queued' ? 'delivered' : m.status
        stmt.run(JSON.stringify(nextAcked), nextStatus, now, m.id)
        m.ackedBy = nextAcked
        m.status = nextStatus
      }
      this.refreshWorkspaceStates(session.workspaceId)
    }

    const bb = this.readBlackboard(session.workspaceId)
    return {
      messages,
      blackboardVersion: bb.version,
    }
  }

  async waitMessage(
    sessionId: string,
    timeoutSec = 30,
    ack = false,
  ): Promise<{ timedOut: boolean; messages: CollabMessage[]; blackboardVersion: number }> {
    const session = this.requireSession(sessionId)
    const immediate = this.pullInbox(sessionId, { ack })
    if (immediate.messages.length > 0) {
      return { timedOut: false, ...immediate }
    }

    const clampedSec = Math.max(1, Math.min(60, Number(timeoutSec) || 30))
    return await new Promise((resolveWait) => {
      const waiter: InboxWaiter = {
        sessionId: session.id,
        ack,
        limit: 50,
        timer: setTimeout(() => {
          this.inboxWaiters.delete(waiter)
          const bb = this.readBlackboard(session.workspaceId)
          resolveWait({ timedOut: true, messages: [], blackboardVersion: bb.version })
        }, clampedSec * 1000),
        resolve: resolveWait,
      }
      this.inboxWaiters.add(waiter)
    })
  }

  private deliverMessageToWaitersAndAdapters(message: CollabMessage) {
    let deliveredToWaiter = false
    for (const waiter of [...this.inboxWaiters]) {
      const session = this.getSession(waiter.sessionId)
      if (!session) continue
      if (this.messageMatchesSession(message, session)) {
        clearTimeout(waiter.timer)
        this.inboxWaiters.delete(waiter)
        const pulled = this.pullInbox(waiter.sessionId, { ack: waiter.ack, limit: waiter.limit })
        waiter.resolve({ timedOut: false, ...pulled })
        deliveredToWaiter = true
      }
    }

    if (!deliveredToWaiter) {
      void this.maybeDispatchPushAdapter(message)
    }
  }

  private async maybeDispatchPushAdapter(message: CollabMessage) {
    const workspace = this.getWorkspace(message.workspaceId)
    if (!workspace || workspace.paused) return

    const sessions = this.listSessions(message.workspaceId)
    const targetLower = message.to.trim().toLowerCase()
    if (targetLower === 'human' || targetLower === 'user') return

    const targetSessions = sessions.filter(
      (s) =>
        s.id !== message.fromSessionId &&
        (s.id === message.to ||
          s.harness.toLowerCase() === targetLower ||
          s.label.toLowerCase() === targetLower ||
          targetLower === 'all'),
    )

    // Choose adapters matching target harness (or target sessions)
    const candidates: Array<{ adapter: LegacyHarnessAdapter; session?: SessionRecord }> = []
    if (targetSessions.length) {
      for (const sess of targetSessions) {
        const adapter = this.adapters.get(sess.harness)
        if (adapter) candidates.push({ adapter, session: sess })
      }
    } else {
      const directAdapter = this.adapters.get(targetLower)
      if (directAdapter) candidates.push({ adapter: directAdapter })
    }

    for (const { adapter, session } of candidates) {
      if (!adapter.capabilities.canPush || typeof adapter.dispatch !== 'function') continue
      if (adapter.canPushNow && !adapter.canPushNow()) continue
      if (!adapter.canPushNow) {
        const health = await adapter.healthCheck().catch(() => ({ online: false }))
        if (!health.online) continue
      }

      const targetSession =
        session ??
        this.registerSession({
          workspaceId: workspace.id,
          harness: adapter.id,
          label: adapter.displayName,
        })

      const dispatchId = shortId('dsp')
      const streamMsgId = shortId('stream')
      const controller = new AbortController()
      this.activeDispatches.set(dispatchId, { workspaceId: workspace.id, controller })

      const wsStreamMap = this.ensureStreamingMap(workspace.id)
      const bb = this.readBlackboard(workspace.id)
      wsStreamMap.set(streamMsgId, {
        messageId: streamMsgId,
        harness: adapter.id,
        content: '',
        updatedAt: Date.now(),
      })
      this.refreshWorkspaceStates(workspace.id)

      try {
        const res = await adapter.dispatch(
          {
            dispatchId,
            workspaceId: workspace.id,
            cwd: workspace.cwd,
            sessionId: targetSession.id,
            externalSessionId: targetSession.externalSessionId,
            messageId: message.id,
            threadId: message.threadId,
            prompt: message.content,
            blackboardMarkdown: bb.markdown,
            signal: controller.signal,
          },
          {
            onChunk: (delta) => {
              const buf = wsStreamMap.get(streamMsgId)
              if (buf) {
                buf.content += delta
                buf.updatedAt = Date.now()
              }
              this.ctx.workbench.broadcast('collab:chunk', {
                workspaceId: workspace.id,
                messageId: streamMsgId,
                delta,
                done: false,
              })
            },
            onExternalSessionId: (extId) => {
              this.db
                .prepare('UPDATE sessions SET external_session_id = ? WHERE id = ?')
                .run(extId, targetSession.id)
            },
          },
        )

        wsStreamMap.delete(streamMsgId)
        this.ctx.workbench.broadcast('collab:chunk', {
          workspaceId: workspace.id,
          messageId: streamMsgId,
          delta: '',
          done: true,
        })

        if (res.ok && res.output.trim()) {
          await this.replyMessage({
            messageId: message.id,
            fromSessionId: targetSession.id,
            content: res.output,
            ack: true,
          })
        } else if (!res.ok && res.error) {
          this.ctx.workbenchLogger.warn('collab-dispatch', `Adapter "${adapter.id}" dispatch failed: ${res.error}`)
        }
      } catch (err) {
        wsStreamMap.delete(streamMsgId)
        this.ctx.workbenchLogger.warn(
          'collab-dispatch',
          `Adapter "${adapter.id}" error: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        this.activeDispatches.delete(dispatchId)
        this.refreshWorkspaceStates(workspace.id)
      }
    }
  }

  private ensureStreamingMap(workspaceId: string) {
    let map = this.streamingByWorkspace.get(workspaceId)
    if (!map) {
      map = new Map()
      this.streamingByWorkspace.set(workspaceId, map)
    }
    return map
  }

  /* ------------------------------------------------------------------ blackboard */

  readBlackboard(workspaceId: string): LiveBlackboard {
    const ws = this.requireWorkspace(workspaceId)
    this.purgeExpiredReservations(workspaceId)

    let row = this.db.prepare('SELECT * FROM blackboards WHERE workspace_id = ?').get(workspaceId) as
      | Record<string, any>
      | undefined
    if (!row) {
      const now = Date.now()
      this.db
        .prepare(
          `INSERT INTO blackboards (workspace_id, version, goal, constraints_json, variables_json, pinned_refs_json, handoffs_json, updated_at, updated_by)
           VALUES (?, 1, '', '[]', '{}', '[]', '[]', ?, 'system')`,
        )
        .run(workspaceId, now)
      row = this.db.prepare('SELECT * FROM blackboards WHERE workspace_id = ?').get(workspaceId) as Record<
        string,
        any
      >
    }

    const reservations = this.listReservations(workspaceId)
    const base: Omit<LiveBlackboard, 'markdown'> = {
      workspaceId,
      version: Number(row.version) || 1,
      goal: String(row.goal || ''),
      constraints: safeJsonParse<string[]>(row.constraints_json, []),
      variables: safeJsonParse<Record<string, unknown>>(row.variables_json, {}),
      pinnedRefs: safeJsonParse<BlackboardPinnedRef[]>(row.pinned_refs_json, []),
      handoffs: safeJsonParse<BlackboardHandoff[]>(row.handoffs_json, []),
      fileReservations: reservations,
      updatedAt: Number(row.updated_at),
      ...(row.updated_by ? { updatedBy: String(row.updated_by) } : {}),
    }
    return {
      ...base,
      markdown: this.renderBlackboardMarkdown(ws, base),
    }
  }

  updateBlackboard(workspaceId: string, patch: BlackboardPatch, actor?: string): {
    blackboard: LiveBlackboard
    version: number
    updatedFields: string[]
  } {
    const current = this.readBlackboard(workspaceId)
    const updatedFields: string[] = []
    let goal = current.goal
    let constraints = [...current.constraints]
    let variables = { ...current.variables }
    let pinnedRefs = [...current.pinnedRefs]
    let handoffs = [...current.handoffs]

    if (patch.goal !== undefined) {
      goal = String(patch.goal)
      updatedFields.push('goal')
    }
    if (patch.constraints !== undefined) {
      constraints = patch.constraints.map((c) => String(c))
      updatedFields.push('constraints')
    }
    if (patch.variables !== undefined) {
      if (patch.variablesReplace) {
        variables = { ...patch.variables }
      } else {
        for (const [k, v] of Object.entries(patch.variables)) {
          if (v === null) {
            delete variables[k]
          } else {
            variables[k] = v
          }
        }
      }
      updatedFields.push('variables')
    }
    if (patch.pinnedRefs !== undefined) {
      pinnedRefs = [...patch.pinnedRefs]
      updatedFields.push('pinnedRefs')
    }
    if (patch.addPinnedRef) {
      const refId = patch.addPinnedRef.id || shortId('ref')
      const item: BlackboardPinnedRef = {
        id: refId,
        ref: patch.addPinnedRef.ref,
        title: patch.addPinnedRef.title,
        ...(patch.addPinnedRef.kind ? { kind: patch.addPinnedRef.kind } : {}),
        ...(patch.addPinnedRef.summary ? { summary: patch.addPinnedRef.summary } : {}),
        addedBy: patch.addPinnedRef.addedBy || actor,
        addedAt: Date.now(),
      }
      pinnedRefs = [...pinnedRefs.filter((r) => r.ref !== item.ref), item]
      updatedFields.push('pinnedRefs')
    }
    if (patch.removePinnedRefId) {
      pinnedRefs = pinnedRefs.filter((r) => r.id !== patch.removePinnedRefId)
      updatedFields.push('pinnedRefs')
    }
    if (patch.handoffs !== undefined) {
      handoffs = [...patch.handoffs]
      updatedFields.push('handoffs')
    }
    if (patch.upsertHandoff) {
      const now = Date.now()
      const idx = handoffs.findIndex((h) => h.id === patch.upsertHandoff!.id)
      const entry: BlackboardHandoff = { ...patch.upsertHandoff, updatedAt: now }
      if (idx === -1) handoffs.push(entry)
      else handoffs[idx] = entry
      updatedFields.push('handoffs')
    }

    const nextVersion = current.version + 1
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE blackboards
         SET version = ?, goal = ?, constraints_json = ?, variables_json = ?,
             pinned_refs_json = ?, handoffs_json = ?, updated_at = ?, updated_by = ?
         WHERE workspace_id = ?`,
      )
      .run(
        nextVersion,
        goal,
        JSON.stringify(constraints),
        JSON.stringify(variables),
        JSON.stringify(pinnedRefs),
        JSON.stringify(handoffs),
        now,
        actor ?? null,
        workspaceId,
      )

    const blackboard = this.readBlackboard(workspaceId)
    this.ctx.emit('collab/blackboard-updated', { workspaceId, blackboard, actor })
    this.refreshWorkspaceStates(workspaceId)
    return {
      blackboard,
      version: blackboard.version,
      updatedFields: [...new Set(updatedFields)],
    }
  }

  /* ------------------------------------------------------------------ file reservations */

  private purgeExpiredReservations(workspaceId?: string) {
    const now = Date.now()
    if (workspaceId) {
      this.db.prepare('DELETE FROM file_reservations WHERE workspace_id = ? AND expires_at <= ?').run(workspaceId, now)
    } else {
      this.db.prepare('DELETE FROM file_reservations WHERE expires_at <= ?').run(now)
    }
  }

  listReservations(workspaceId: string): FileReservation[] {
    this.purgeExpiredReservations(workspaceId)
    const rows = this.db
      .prepare(
        `SELECT r.*, s.label AS session_label, s.harness AS session_harness
         FROM file_reservations r
         LEFT JOIN sessions s ON s.id = r.session_id
         WHERE r.workspace_id = ?
         ORDER BY r.created_at ASC`,
      )
      .all(workspaceId) as Array<Record<string, any>>

    return rows.map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      sessionId: String(row.session_id),
      ...(row.session_label ? { sessionLabel: String(row.session_label) } : {}),
      ...(row.session_harness ? { harness: String(row.session_harness) } : {}),
      path: String(row.path),
      exclusive: Boolean(row.exclusive),
      ...(row.reason ? { reason: String(row.reason) } : {}),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    }))
  }

  reserveFiles(input: ReserveFilesInput): {
    granted: FileReservation[]
    conflicts: FileReservationConflict[]
  } {
    this.requireWorkspace(input.workspaceId)
    const session = this.requireSession(input.sessionId)
    if (session.workspaceId !== input.workspaceId) {
      throw new Error(`Session "${input.sessionId}" does not belong to workspace "${input.workspaceId}"`)
    }

    this.purgeExpiredReservations(input.workspaceId)
    const now = Date.now()
    const ttlSec = Math.max(5, Math.min(86400, Number(input.ttlSec) || 300))
    const expiresAt = now + ttlSec * 1000
    const exclusive = input.exclusive !== false

    const active = this.listReservations(input.workspaceId)
    const granted: FileReservation[] = []
    const conflicts: FileReservationConflict[] = []

    for (const rawPath of input.paths) {
      const path = normalizeReservationPath(rawPath)
      if (!path) continue

      const existingConflict = active.find(
        (r) =>
          r.path === path &&
          r.sessionId !== session.id &&
          (r.exclusive || exclusive),
      )

      if (existingConflict) {
        conflicts.push({
          path,
          holderSessionId: existingConflict.sessionId,
          holderLabel: existingConflict.sessionLabel,
          holderHarness: existingConflict.harness,
          exclusive: existingConflict.exclusive,
          expiresAt: existingConflict.expiresAt,
          reason: existingConflict.reason,
        })
        continue
      }

      const ownExisting = active.find((r) => r.path === path && r.sessionId === session.id)
      const resId = ownExisting?.id || shortId('res')
      if (ownExisting) {
        this.db
          .prepare('UPDATE file_reservations SET exclusive = ?, reason = ?, expires_at = ? WHERE id = ?')
          .run(exclusive ? 1 : 0, input.reason ?? null, expiresAt, resId)
      } else {
        this.db
          .prepare(
            `INSERT INTO file_reservations (id, workspace_id, session_id, path, exclusive, reason, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(resId, input.workspaceId, session.id, path, exclusive ? 1 : 0, input.reason ?? null, now, expiresAt)
      }

      granted.push({
        id: resId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sessionLabel: session.label,
        harness: session.harness,
        path,
        exclusive,
        ...(input.reason ? { reason: input.reason } : {}),
        createdAt: ownExisting?.createdAt ?? now,
        expiresAt,
      })
    }

    this.refreshWorkspaceStates(input.workspaceId)
    return { granted, conflicts }
  }

  releaseFiles(input: ReleaseFilesInput): { releasedCount: number } {
    this.requireWorkspace(input.workspaceId)
    let releasedCount = 0
    if (input.paths && input.paths.length > 0) {
      const stmt = this.db.prepare(
        'DELETE FROM file_reservations WHERE workspace_id = ? AND session_id = ? AND path = ?',
      )
      for (const rawPath of input.paths) {
        const path = normalizeReservationPath(rawPath)
        const res = stmt.run(input.workspaceId, input.sessionId, path)
        releasedCount += Number(res.changes)
      }
    } else {
      const res = this.db
        .prepare('DELETE FROM file_reservations WHERE workspace_id = ? AND session_id = ?')
        .run(input.workspaceId, input.sessionId)
      releasedCount = Number(res.changes)
    }
    this.refreshWorkspaceStates(input.workspaceId)
    return { releasedCount }
  }

  /* ------------------------------------------------------------------ adapters */

  registerAdapter(adapter: LegacyHarnessAdapter): () => void {
    return this.ctx.effect(() => {
      this.adapters.set(adapter.id, adapter)
      this.ctx.workbench.refreshState('collab:adapters')
      return () => {
        if (this.adapters.get(adapter.id) === adapter) {
          this.adapters.delete(adapter.id)
          this.ctx.workbench.refreshState('collab:adapters')
        }
      }
    }, `collab.registerAdapter(${adapter.id})`)
  }

  async listAdapters(): Promise<HarnessAdapterInfo[]> {
    const out: HarnessAdapterInfo[] = []
    for (const adapter of this.adapters.values()) {
      let online = false
      let detail: string | undefined
      try {
        const hc = await adapter.healthCheck()
        online = hc.online
        detail = hc.detail
      } catch (err) {
        online = false
        detail = err instanceof Error ? err.message : String(err)
      }
      out.push({
        id: adapter.id,
        displayName: adapter.displayName,
        transport: adapter.transport,
        capabilities: adapter.capabilities,
        online,
        detail,
      })
    }
    return out
  }

  async testAdapter(id: string): Promise<{ id: string; online: boolean; detail?: string }> {
    const adapter = this.adapters.get(id)
    if (!adapter) {
      return { id, online: false, detail: `Adapter "${id}" is not registered` }
    }
    const res = await adapter.healthCheck()
    this.ctx.workbench.refreshState('collab:adapters')
    return { id, ...res }
  }

  /* ------------------------------------------------------------------ memory bridge */

  registerMemoryBridge(provider: MemoryBridgeProvider): () => void {
    return this.ctx.effect(() => {
      this.memoryProviders.set(provider.id, provider)
      return () => {
        if (this.memoryProviders.get(provider.id) === provider) {
          this.memoryProviders.delete(provider.id)
        }
      }
    }, `collab.registerMemoryBridge(${provider.id})`)
  }

  private getPrimaryMemoryProvider(): MemoryBridgeProvider | undefined {
    return this.memoryProviders.values().next().value
  }

  async checkMemoryHealth(): Promise<MemoryBridgeHealth> {
    const provider = this.getPrimaryMemoryProvider()
    if (!provider) {
      return { online: false, detail: 'No MemoryBridgeProvider registered' }
    }
    const hc = await provider.checkHealth()
    return {
      ...hc,
      providerId: provider.id,
      providerName: provider.name,
    }
  }

  async readMemoryDetail(ref: string): Promise<string | null> {
    const provider = this.getPrimaryMemoryProvider()
    if (!provider?.readDetail) return null
    return await provider.readDetail(ref)
  }

  async searchMemory(opts: {
    query: string
    workspaceId?: string
    scope?: 'hot' | 'cold' | 'all'
    limit?: number
  }): Promise<{ items: MemorySearchItem[]; source: string }> {
    const scope = opts.scope ?? 'all'
    const limit = Math.max(1, Math.min(50, Number(opts.limit) || 10))
    const q = opts.query.trim().toLowerCase()
    const items: MemorySearchItem[] = []

    if (scope === 'hot' || scope === 'all') {
      const targetWorkspaces = opts.workspaceId
        ? [this.requireWorkspace(opts.workspaceId)]
        : this.listWorkspaces()

      for (const ws of targetWorkspaces) {
        const bb = this.readBlackboard(ws.id)
        if (bb.goal && (!q || bb.goal.toLowerCase().includes(q) || ws.name.toLowerCase().includes(q))) {
          items.push({
            id: `bb:goal:${ws.id}`,
            source: 'live-blackboard',
            title: `[${ws.name}] Goal`,
            summary: bb.goal,
            tags: ['blackboard', 'goal'],
          })
        }
        for (const c of bb.constraints) {
          if (!q || c.toLowerCase().includes(q)) {
            items.push({
              id: `bb:constraint:${ws.id}:${items.length}`,
              source: 'live-blackboard',
              title: `[${ws.name}] Constraint`,
              summary: c,
              tags: ['blackboard', 'constraint'],
            })
          }
        }
        for (const ref of bb.pinnedRefs) {
          const hay = `${ref.title} ${ref.ref} ${ref.summary ?? ''}`.toLowerCase()
          if (!q || hay.includes(q)) {
            items.push({
              id: ref.id,
              source: 'live-blackboard',
              title: ref.title,
              summary: ref.summary || ref.ref,
              pageRef: ref.ref.startsWith('mem://') ? ref.ref : undefined,
              path: !ref.ref.startsWith('mem://') ? ref.ref : undefined,
              tags: ['blackboard', 'pinned'],
            })
          }
        }
      }
    }

    const provider = this.getPrimaryMemoryProvider()
    if ((scope === 'cold' || scope === 'all') && provider) {
      try {
        const cold = await provider.search({
          text: opts.query,
          workspaceId: opts.workspaceId,
          limit,
        })
        items.push(...cold)
      } catch (err) {
        this.ctx.workbenchLogger.warn(
          'collab-memory',
          `Cold memory search failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    const sliced = items.slice(0, limit)
    const source = provider ? `blackboard+${provider.id}` : 'blackboard-only'
    return { items: sliced, source }
  }

  async commitMemory(input: MemoryCommitInput): Promise<MemoryCommitResult & { target: string }> {
    this.requireWorkspace(input.workspaceId)
    const provider = this.getPrimaryMemoryProvider()
    if (!provider) {
      return {
        id: shortId('mem_offline'),
        status: 'offline',
        target: 'none',
      }
    }
    const result = await provider.commit(input)
    return {
      ...result,
      target: provider.id,
    }
  }

  /* ------------------------------------------------------------------ snippets & state snapshots */

  getMcpSnippets(): McpSnippetsResult {
    const baseUrl = this.ctx.server.baseUrl
    const mcpHttpUrl = `${baseUrl}/mcp`
    const here = dirname(fileURLToPath(import.meta.url))
    const workspaceRoot = this.ctx.server.config.workspaceRoot
    const cliPath = resolve(workspaceRoot, 'packages', 'kernel', 'dist', 'cli.js')
    const cliSrcPath = resolve(here, '..', 'cli.ts')
    const resolvedCli = cliPath.endsWith('.js') ? cliPath : cliSrcPath

    return {
      baseUrl,
      mcpHttpUrl,
      cliPath: resolvedCli,
      dshHttpConfig: {
        mcpServers: {
          'dsh-workbench': {
            type: 'http',
            url: mcpHttpUrl,
          },
        },
      },
      workbuddyStdioConfig: {
        mcpServers: {
          'dsh-workbench': {
            command: 'node',
            args: [resolvedCli, 'mcp-stdio', '--url', baseUrl, '--harness', 'workbuddy'],
          },
        },
      },
      cliExamples: [
        `node "${resolvedCli}" ws list --url ${baseUrl}`,
        `node "${resolvedCli}" msg send --ws <wsId> --to workbuddy --text "请开始处理任务" --url ${baseUrl}`,
        `node "${resolvedCli}" mcp-stdio --url ${baseUrl} --harness workbuddy`,
      ],
    }
  }

  getChannelState(workspaceId: string): CollabChannelState {
    const ws = this.requireWorkspace(workspaceId)
    const messages = this.getChannelHistory(workspaceId, { limit: 100 })
    const streamMap = this.streamingByWorkspace.get(workspaceId)
    const streaming: CollabChannelState['streaming'] = {}
    if (streamMap) {
      for (const [k, v] of streamMap.entries()) {
        streaming[k] = { ...v }
      }
    }
    const pendingApprovals = messages.filter(
      (m) => m.status === 'pending_approval' || m.status === 'circuit_broken',
    )
    return {
      workspaceId,
      paused: ws.paused,
      approvalPolicy: ws.approvalPolicy,
      maxHops: ws.maxHops,
      messages,
      streaming,
      pendingApprovals,
    }
  }

  private refreshWorkspaceStates(workspaceId: string) {
    this.ctx.workbench.refreshState('collab:workspaces')
    this.ctx.workbench.refreshState(`collab:ws:${workspaceId}:channel`)
    this.ctx.workbench.refreshState(`collab:ws:${workspaceId}:sessions`)
    this.ctx.workbench.refreshState(`collab:ws:${workspaceId}:blackboard`)
  }

  /* ------------------------------------------------------------------ WS state & RPC */

  private registerWsBindings() {
    this.ctx.workbench.provideState('collab:workspaces', () => this.listWorkspaces())
    this.ctx.workbench.provideState('collab:adapters', () => this.listAdapters())

    this.ctx.workbench.providePatternState('collab:ws:', (key) => {
      const rest = key.slice('collab:ws:'.length)
      const sepIdx = rest.lastIndexOf(':')
      if (sepIdx <= 0) return null
      const workspaceId = rest.slice(0, sepIdx)
      const kind = rest.slice(sepIdx + 1)
      if (!this.getWorkspace(workspaceId)) return null
      if (kind === 'channel') return this.getChannelState(workspaceId)
      if (kind === 'sessions') return this.listSessions(workspaceId)
      if (kind === 'blackboard') return this.readBlackboard(workspaceId)
      return null
    })

    this.ctx.workbench.rpc('collab:workspace.create', (params: CreateWorkspaceInput) =>
      this.createWorkspace(params),
    )
    this.ctx.workbench.rpc(
      'collab:workspace.update',
      (params: UpdateWorkspaceInput & { id: string }) => {
        const { id, ...rest } = params
        return this.updateWorkspace(id, rest)
      },
    )
    this.ctx.workbench.rpc('collab:workspace.delete', ({ id }: { id: string }) => ({
      deleted: this.deleteWorkspace(id),
    }))
    this.ctx.workbench.rpc('collab:workspace.pause', ({ id }: { id: string }) =>
      this.pauseWorkspace(id),
    )
    this.ctx.workbench.rpc('collab:workspace.resume', ({ id }: { id: string }) =>
      this.resumeWorkspace(id),
    )
    this.ctx.workbench.rpc('collab:session.register', (params: RegisterSessionInput) =>
      this.registerSession(params),
    )
    this.ctx.workbench.rpc('collab:session.remove', ({ sessionId }: { sessionId: string }) => ({
      removed: this.removeSession(sessionId),
    }))
    this.ctx.workbench.rpc('collab:message.send', (params: SendMessageInput) =>
      this.sendMessage(params),
    )
    this.ctx.workbench.rpc('collab:message.approve', ({ messageId }: { messageId: string }) =>
      this.approveMessage(messageId),
    )
    this.ctx.workbench.rpc(
      'collab:message.reject',
      ({ messageId, reason }: { messageId: string; reason?: string }) =>
        this.rejectMessage(messageId, reason),
    )
    this.ctx.workbench.rpc(
      'collab:blackboard.update',
      ({ workspaceId, patch, actor }: { workspaceId: string; patch: BlackboardPatch; actor?: string }) =>
        this.updateBlackboard(workspaceId, patch, actor).blackboard,
    )
    this.ctx.workbench.rpc(
      'collab:blackboard.pinRef',
      (params: { workspaceId: string; ref: string; title: string; kind?: string; summary?: string; actor?: string }) =>
        this.updateBlackboard(
          params.workspaceId,
          {
            addPinnedRef: {
              ref: params.ref,
              title: params.title,
              kind: params.kind,
              summary: params.summary,
            },
          },
          params.actor || 'human',
        ).blackboard,
    )
    this.ctx.workbench.rpc(
      'collab:blackboard.unpinRef',
      ({ workspaceId, refId, actor }: { workspaceId: string; refId: string; actor?: string }) =>
        this.updateBlackboard(workspaceId, { removePinnedRefId: refId }, actor || 'human').blackboard,
    )
    this.ctx.workbench.rpc('collab:blackboard.exportMarkdown', ({ workspaceId }: { workspaceId: string }) => {
      const bb = this.readBlackboard(workspaceId)
      return { markdown: bb.markdown, version: bb.version }
    })
    this.ctx.workbench.rpc('collab:reservation.acquire', (params: ReserveFilesInput) =>
      this.reserveFiles(params),
    )
    this.ctx.workbench.rpc('collab:reservation.release', (params: ReleaseFilesInput) =>
      this.releaseFiles(params),
    )
    this.ctx.workbench.rpc(
      'collab:memory.search',
      (params: { query: string; workspaceId?: string; scope?: 'hot' | 'cold' | 'all'; limit?: number }) =>
        this.searchMemory(params),
    )
    this.ctx.workbench.rpc('collab:memory.commit', (params: MemoryCommitInput) =>
      this.commitMemory(params),
    )
    this.ctx.workbench.rpc('collab:memory.health', () => this.checkMemoryHealth())
    this.ctx.workbench.rpc('collab:memory.readDetail', ({ ref }: { ref: string }) =>
      this.readMemoryDetail(ref).then((content) => ({ content })),
    )
    this.ctx.workbench.rpc('collab:adapter.test', ({ id }: { id: string }) =>
      this.testAdapter(id),
    )
    this.ctx.workbench.rpc('collab:mcp.getSnippets', () => this.getMcpSnippets())
    this.ctx.workbench.rpc('collab:fs.listDirs', (params?: { path?: string }) =>
      this.listDirectories(params?.path),
    )
    this.ctx.workbench.rpc('collab:fs.pickDirectory', (params?: { initialPath?: string }) =>
      this.pickDirectory(params?.initialPath),
    )
  }

  /* ------------------------------------------------------------------ local filesystem picker */

  private getAvailableDrives(): string[] {
    if (process.platform !== 'win32') return ['/']
    const drives: string[] = []
    for (let code = 65; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`
      try {
        if (existsSync(drive)) drives.push(drive)
      } catch {
        // ignore inaccessible drives
      }
    }
    return drives
  }

  private getDirectoryShortcuts(): DirectoryShortcut[] {
    const out: DirectoryShortcut[] = []
    const root = this.ctx.server.config.workspaceRoot
    if (root && existsSync(root)) {
      out.push({ label: '工作台基座', path: root })
    }
    const home = homedir()
    if (home && existsSync(home)) {
      out.push({ label: '用户主目录', path: home })
      const desktop = join(home, 'Desktop')
      if (existsSync(desktop)) {
        out.push({ label: '桌面', path: desktop })
      }
    }
    return out
  }

  listDirectories(rawPath?: string): ListDirsResult {
    const drives = this.getAvailableDrives()
    const shortcuts = this.getDirectoryShortcuts()
    const cleaned = sanitizeCwd(rawPath)

    if (!cleaned) {
      return {
        currentPath: '',
        parentPath: null,
        exists: true,
        isDirectory: true,
        drives,
        shortcuts,
        dirs: drives.map((d) => ({ name: d, path: d })),
      }
    }

    const targetPath = resolve(cleaned)
    let exists = false
    let isDirectory = false
    try {
      if (existsSync(targetPath)) {
        exists = true
        isDirectory = statSync(targetPath).isDirectory()
      }
    } catch {
      exists = false
      isDirectory = false
    }

    const parent = dirname(targetPath)
    const parentPath = parent === targetPath ? (process.platform === 'win32' ? '' : null) : parent
    const dirs: DirectoryEntry[] = []

    if (exists && isDirectory) {
      try {
        const entries = readdirSync(targetPath, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          dirs.push({
            name: entry.name,
            path: join(targetPath, entry.name),
          })
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      } catch {
        // Keep dirs empty when directory is unreadable (e.g. System Volume Information)
      }
    }

    return {
      currentPath: targetPath,
      parentPath,
      exists,
      isDirectory,
      drives,
      shortcuts,
      dirs,
    }
  }

  async pickDirectory(initialPath?: string): Promise<PickDirectoryResult> {
    if (process.platform !== 'win32') {
      return {
        cancelled: false,
        unsupported: true,
        error: 'Native dialog is only enabled on Windows; use the built-in folder browser.',
      }
    }

    const cleaned = sanitizeCwd(initialPath)
    const initialDir = cleaned && existsSync(cleaned) ? resolve(cleaned) : ''
    const escapedInitial = initialDir.replace(/'/g, "''")

    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dialog.Description = '选择项目本地工作目录 (cwd)'",
      '$dialog.ShowNewFolderButton = $true',
      ...(escapedInitial ? [`$dialog.SelectedPath = '${escapedInitial}'`] : []),
      '$res = $dialog.ShowDialog($owner)',
      '$owner.Dispose()',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {',
      '  [Console]::Out.Write($dialog.SelectedPath)',
      '}',
    ].join('; ')

    return await new Promise<PickDirectoryResult>((resolvePick) => {
      const proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', psScript],
        {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let stdout = ''
      let stderr = ''
      proc.stdout?.setEncoding('utf8')
      proc.stdout?.on('data', (chunk: string) => (stdout += chunk))
      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', (chunk: string) => (stderr += chunk))

      proc.on('error', (err) => {
        resolvePick({
          cancelled: false,
          unsupported: true,
          error: err.message,
        })
      })

      proc.on('close', (code) => {
        const picked = stdout.trim()
        if (picked) {
          resolvePick({ cancelled: false, path: picked })
        } else if (code === 0) {
          resolvePick({ cancelled: true })
        } else {
          resolvePick({
            cancelled: false,
            unsupported: true,
            error: stderr.trim() || `Folder dialog exited with code ${code}`,
          })
        }
      })
    })
  }

  /* ------------------------------------------------------------------ HTTP REST (Layer 4) */

  private registerHttpRoutes() {
    const app = this.ctx.server.app

    const param = (c: HonoContext, key: string): string => {
      const value = c.req.param(key)
      if (!value) throw new Error(`Missing route parameter "${key}"`)
      return value
    }

    const wrap =
      (fn: (c: HonoContext) => Promise<Response> | Response) =>
      async (c: HonoContext): Promise<Response> => {
        try {
          return await fn(c)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const status = /not found/i.test(msg) ? 404 : 400
          return errJson(c, status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', msg, status)
        }
      }

    // Workspaces
    app.get('/api/workspaces', wrap((c) => okJson(c, this.listWorkspaces())))
    app.post(
      '/api/workspaces',
      wrap(async (c) => {
        const body = (await c.req.json()) as CreateWorkspaceInput
        return okJson(c, this.createWorkspace(body), 201)
      }),
    )
    app.get(
      '/api/workspaces/:id',
      wrap((c) => okJson(c, this.inspectWorkspace(param(c, 'id')))),
    )
    app.patch(
      '/api/workspaces/:id',
      wrap(async (c) => {
        const body = (await c.req.json()) as UpdateWorkspaceInput
        return okJson(c, this.updateWorkspace(param(c, 'id'), body))
      }),
    )
    app.delete(
      '/api/workspaces/:id',
      wrap((c) => {
        const deleted = this.deleteWorkspace(param(c, 'id'))
        if (!deleted) return errJson(c, 'NOT_FOUND', 'Workspace not found', 404)
        return okJson(c, { deleted: true })
      }),
    )

    // Sessions
    app.get(
      '/api/sessions',
      wrap((c) => okJson(c, this.listSessions(c.req.query('ws') || undefined))),
    )
    app.get(
      '/api/workspaces/:id/sessions',
      wrap((c) => {
        const wsId = param(c, 'id')
        this.requireWorkspace(wsId)
        return okJson(c, this.listSessions(wsId))
      }),
    )
    app.post(
      '/api/workspaces/:id/sessions',
      wrap(async (c) => {
        const body = (await c.req.json()) as Omit<RegisterSessionInput, 'workspaceId'>
        return okJson(
          c,
          this.registerSession({ ...body, workspaceId: param(c, 'id') }),
          201,
        )
      }),
    )
    app.delete(
      '/api/sessions/:sessionId',
      wrap((c) => {
        const removed = this.removeSession(param(c, 'sessionId'))
        if (!removed) return errJson(c, 'NOT_FOUND', 'Session not found', 404)
        return okJson(c, { removed: true })
      }),
    )

    // Messages
    app.get(
      '/api/workspaces/:id/messages',
      wrap((c) =>
        okJson(
          c,
          this.getChannelHistory(param(c, 'id'), {
            limit: Number(c.req.query('limit')) || 50,
            beforeId: c.req.query('beforeId') || undefined,
            threadId: c.req.query('threadId') || undefined,
          }),
        ),
      ),
    )
    app.post(
      '/api/workspaces/:id/messages',
      wrap(async (c) => {
        const body = (await c.req.json()) as Omit<SendMessageInput, 'workspaceId'>
        const msg = await this.sendMessage({ ...body, workspaceId: param(c, 'id') })
        return okJson(c, msg, 201)
      }),
    )
    app.post(
      '/api/messages/:id/reply',
      wrap(async (c) => {
        const body = (await c.req.json()) as Omit<ReplyMessageInput, 'messageId'>
        const res = await this.replyMessage({ ...body, messageId: param(c, 'id') })
        return okJson(c, res)
      }),
    )
    app.post(
      '/api/messages/:id/approve',
      wrap((c) => okJson(c, this.approveMessage(param(c, 'id')))),
    )
    app.post(
      '/api/messages/:id/reject',
      wrap(async (c) => {
        let reason: string | undefined
        try {
          const body = (await c.req.json()) as { reason?: string }
          reason = body?.reason
        } catch {
          // empty body is valid
        }
        return okJson(c, this.rejectMessage(param(c, 'id'), reason))
      }),
    )

    // Session inbox (non-blocking or long-polling)
    app.get(
      '/api/sessions/:sessionId/inbox',
      wrap(async (c) => {
        const sessionId = param(c, 'sessionId')
        const waitSec = Number(c.req.query('wait') || 0)
        const ack = c.req.query('ack') === '1' || c.req.query('ack') === 'true'
        const limit = Number(c.req.query('limit') || 50)
        if (waitSec > 0) {
          const res = await this.waitMessage(sessionId, waitSec, ack)
          return okJson(c, res)
        }
        const pulled = this.pullInbox(sessionId, { ack, limit })
        return okJson(c, { timedOut: false, ...pulled })
      }),
    )

    // Blackboard & File Reservations
    app.get(
      '/api/workspaces/:id/blackboard',
      wrap((c) => okJson(c, this.readBlackboard(param(c, 'id')))),
    )
    app.patch(
      '/api/workspaces/:id/blackboard',
      wrap(async (c) => {
        const body = (await c.req.json()) as { patch?: BlackboardPatch; actor?: string } & BlackboardPatch
        const patch = body.patch ?? body
        const result = this.updateBlackboard(param(c, 'id'), patch, body.actor)
        return okJson(c, result)
      }),
    )
    app.post(
      '/api/workspaces/:id/reservations',
      wrap(async (c) => {
        const body = (await c.req.json()) as Omit<ReserveFilesInput, 'workspaceId'>
        return okJson(
          c,
          this.reserveFiles({ ...body, workspaceId: param(c, 'id') }),
        )
      }),
    )
    app.delete(
      '/api/workspaces/:id/reservations',
      wrap(async (c) => {
        const body = (await c.req.json()) as Omit<ReleaseFilesInput, 'workspaceId'>
        return okJson(
          c,
          this.releaseFiles({ ...body, workspaceId: param(c, 'id') }),
        )
      }),
    )

    // Memory bridge
    app.get(
      '/api/memory/search',
      wrap(async (c) => {
        const query = c.req.query('q') ?? ''
        const workspaceId = c.req.query('ws') || undefined
        const scope = (c.req.query('scope') as 'hot' | 'cold' | 'all' | undefined) || 'all'
        const limit = Number(c.req.query('limit')) || 10
        return okJson(c, await this.searchMemory({ query, workspaceId, scope, limit }))
      }),
    )
    app.post(
      '/api/memory/commit',
      wrap(async (c) => {
        const body = (await c.req.json()) as MemoryCommitInput
        return okJson(c, await this.commitMemory(body))
      }),
    )
    app.get(
      '/api/memory/health',
      wrap(async (c) => okJson(c, await this.checkMemoryHealth())),
    )
    app.get(
      '/api/memory/detail',
      wrap(async (c) => {
        const ref = c.req.query('ref') || ''
        return okJson(c, { content: await this.readMemoryDetail(ref) })
      }),
    )

    // Adapters
    app.get(
      '/api/adapters',
      wrap(async (c) => okJson(c, await this.listAdapters())),
    )
    app.post(
      '/api/adapters/:id/test',
      wrap(async (c) => okJson(c, await this.testAdapter(param(c, 'id')))),
    )

    // Local directory browser & picker
    app.get(
      '/api/fs/list-dirs',
      wrap((c) => okJson(c, this.listDirectories(c.req.query('path') || undefined))),
    )
    app.post(
      '/api/fs/pick-directory',
      wrap(async (c) => {
        let initialPath: string | undefined
        try {
          const body = (await c.req.json()) as { initialPath?: string }
          initialPath = body?.initialPath
        } catch {
          // empty body ok
        }
        return okJson(c, await this.pickDirectory(initialPath))
      }),
    )
  }
}
