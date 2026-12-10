/**
 * Legacy collaboration domain types and RPC/State augmentations scoped strictly
 * inside `@workbench/plugin-collab-legacy` (decoupled from `@workbench/shared`).
 */

export interface AbortSignalLike {
  readonly aborted: boolean
  readonly reason?: unknown
  addEventListener(type: 'abort', listener: (...args: unknown[]) => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: (...args: unknown[]) => void): void
  throwIfAborted?: () => void
}

export type ApprovalPolicy = 'auto' | 'approve'

export interface WorkspaceRecord {
  id: string
  name: string
  cwd?: string
  approvalPolicy: ApprovalPolicy
  maxHops: number
  paused: boolean
  createdAt: number
  updatedAt: number
}

export interface WorkspaceSummary extends WorkspaceRecord {
  activeSessions: number
  pendingApprovals: number
  unreadMessages: number
  blackboardVersion: number
}

export type SessionStatus = 'online' | 'busy' | 'idle' | 'offline'

export interface SessionRecord {
  id: string
  workspaceId: string
  harness: string
  label: string
  externalSessionId?: string
  status: SessionStatus
  lastSeenAt: number
  createdAt: number
  unreadCount?: number
}

export type MessageKind = 'chat' | 'handoff' | 'result' | 'system' | 'approval'

export type MessageStatus =
  | 'delivered'
  | 'queued'
  | 'pending_approval'
  | 'running'
  | 'completed'
  | 'rejected'
  | 'circuit_broken'
  | 'failed'

export interface MessageArtifact {
  name: string
  path?: string
  uri?: string
  summary?: string
}

export interface CollabMessage {
  id: string
  workspaceId: string
  fromSessionId: string
  fromLabel: string
  fromHarness: string
  to: string
  content: string
  kind: MessageKind
  status: MessageStatus
  threadId: string
  parentMessageId?: string
  hopCount: number
  maxHops: number
  ackRequired: boolean
  ackedBy: string[]
  artifacts?: MessageArtifact[]
  meta?: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface BlackboardPinnedRef {
  id: string
  ref: string
  title: string
  kind?: string
  summary?: string
  addedBy?: string
  addedAt: number
}

export interface BlackboardHandoff {
  id: string
  from: string
  to: string
  summary: string
  status: string
  messageId?: string
  threadId?: string
  updatedAt: number
}

export interface FileReservation {
  id: string
  workspaceId: string
  sessionId: string
  sessionLabel?: string
  harness?: string
  path: string
  exclusive: boolean
  reason?: string
  createdAt: number
  expiresAt: number
}

export interface FileReservationConflict {
  path: string
  holderSessionId: string
  holderLabel?: string
  holderHarness?: string
  exclusive: boolean
  expiresAt: number
  reason?: string
}

export interface LiveBlackboard {
  workspaceId: string
  version: number
  goal: string
  constraints: string[]
  variables: Record<string, unknown>
  pinnedRefs: BlackboardPinnedRef[]
  handoffs: BlackboardHandoff[]
  fileReservations: FileReservation[]
  markdown: string
  updatedAt: number
  updatedBy?: string
}

export interface BlackboardPatch {
  goal?: string
  constraints?: string[]
  variables?: Record<string, unknown>
  variablesReplace?: boolean
  pinnedRefs?: BlackboardPinnedRef[]
  addPinnedRef?: Omit<BlackboardPinnedRef, 'id' | 'addedAt'> & { id?: string }
  removePinnedRefId?: string
  handoffs?: BlackboardHandoff[]
  upsertHandoff?: Omit<BlackboardHandoff, 'updatedAt'>
}

export interface CollabChannelState {
  workspaceId: string
  paused: boolean
  approvalPolicy: ApprovalPolicy
  maxHops: number
  messages: CollabMessage[]
  streaming: Record<string, { messageId: string; harness: string; content: string; updatedAt: number }>
  pendingApprovals: CollabMessage[]
}

export interface CollabChunkEvent {
  workspaceId: string
  messageId: string
  delta: string
  done: boolean
}

export interface CollabApprovalNeededEvent {
  workspaceId: string
  messageId: string
  from: string
  to: string
  preview: string
}

export type HarnessTransport = 'mcp-mailbox' | 'acp' | 'cli-exec' | 'http-api' | 'host-native'

export interface HarnessCapabilities {
  canPush: boolean
  canPull: boolean
  canStream: boolean
  canListSessions: boolean
  canResumeSession: boolean
}

export interface HarnessAdapterInfo {
  id: string
  displayName: string
  transport: HarnessTransport
  capabilities: HarnessCapabilities
  online: boolean
  detail?: string
}

export interface DispatchRequest {
  dispatchId: string
  workspaceId: string
  cwd?: string
  sessionId: string
  externalSessionId?: string
  messageId: string
  threadId?: string
  prompt: string
  blackboardMarkdown: string
  signal: AbortSignalLike
}

export interface DispatchHooks {
  onChunk: (delta: string) => void
  onExternalSessionId?: (extId: string) => void
  onMeta?: (meta: Record<string, unknown>) => void
}

export interface DispatchResult {
  ok: boolean
  output: string
  externalSessionId?: string
  error?: string
}

export interface LegacyHarnessAdapter {
  readonly id: string
  readonly displayName: string
  readonly transport: HarnessTransport
  readonly capabilities: HarnessCapabilities
  healthCheck(): Promise<{ online: boolean; detail?: string }>
  canPushNow?(): boolean
  listExternalSessions?(cwd?: string): Promise<Array<{ id: string; title: string; updatedAt?: number }>>
  dispatch?(req: DispatchRequest, hooks: DispatchHooks): Promise<DispatchResult>
  cancel?(dispatchId: string): Promise<void>
}

export interface CliHarnessConfig {
  id: string
  displayName: string
  command: string
  argsTemplate: string[]
  inputMode: 'arg' | 'stdin'
  outputMode: 'text' | 'ndjson'
  ndjsonMap?: {
    deltaPath?: string
    sessionIdPath?: string
    donePath?: string
  }
  env?: Record<string, string>
  timeoutMs: number
}

export interface MemorySearchItem {
  id: string
  source: string
  title: string
  summary: string
  path?: string
  pageRef?: string
  tags?: string[]
}

export interface MemoryCommitInput {
  workspaceId: string
  kind: 'decision' | 'pitfall' | 'verified' | 'summary'
  title: string
  content: string
  tags?: string[]
}

export interface MemoryCommitResult {
  id: string
  status: 'published' | 'pending' | 'offline'
  reviewUrl?: string
}

export interface MemoryBridgeHealth {
  online: boolean
  detail?: string
  providerId?: string
  providerName?: string
}

export interface MemoryBridgeProvider {
  readonly id: string
  readonly name: string
  checkHealth(): Promise<{ online: boolean; detail?: string }>
  search(query: { text: string; workspaceId?: string; limit?: number }): Promise<MemorySearchItem[]>
  readDetail?(ref: string): Promise<string | null>
  commit(input: MemoryCommitInput): Promise<MemoryCommitResult>
}

export interface McpSnippetsResult {
  baseUrl: string
  mcpHttpUrl: string
  cliPath: string
  dshHttpConfig: Record<string, unknown>
  workbuddyStdioConfig: Record<string, unknown>
  cliExamples: string[]
}

export interface HandoffInterceptResult {
  action: 'require_approval' | 'reject' | 'modify'
  reason?: string
  content?: string
  meta?: Record<string, unknown>
}

export interface DirectoryEntry {
  name: string
  path: string
}

export interface DirectoryShortcut {
  label: string
  path: string
}

export interface ListDirsResult {
  currentPath: string
  parentPath: string | null
  exists: boolean
  isDirectory: boolean
  drives: string[]
  shortcuts: DirectoryShortcut[]
  dirs: DirectoryEntry[]
}

export interface PickDirectoryResult {
  cancelled: boolean
  path?: string
  unsupported?: boolean
  error?: string
}

declare module '@workbench/shared' {
  interface WorkbenchStateRegistry {
    'collab:workspaces': WorkspaceSummary[]
    'collab:adapters': HarnessAdapterInfo[]
  }

  interface WorkbenchRpcRegistry {
    'collab:workspace.create': {
      params: { name: string; cwd?: string; approvalPolicy?: ApprovalPolicy; maxHops?: number }
      result: WorkspaceRecord
    }
    'collab:workspace.update': {
      params: { id: string; name?: string; cwd?: string; approvalPolicy?: ApprovalPolicy; maxHops?: number; paused?: boolean }
      result: WorkspaceRecord
    }
    'collab:workspace.delete': {
      params: { id: string }
      result: { deleted: boolean }
    }
    'collab:workspace.pause': {
      params: { id: string }
      result: WorkspaceRecord
    }
    'collab:workspace.resume': {
      params: { id: string }
      result: WorkspaceRecord
    }
    'collab:session.register': {
      params: { workspaceId: string; harness: string; label?: string; externalSessionId?: string }
      result: SessionRecord
    }
    'collab:session.remove': {
      params: { sessionId: string }
      result: { removed: boolean }
    }
    'collab:message.send': {
      params: {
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
      }
      result: CollabMessage
    }
    'collab:message.approve': {
      params: { messageId: string }
      result: CollabMessage
    }
    'collab:message.reject': {
      params: { messageId: string; reason?: string }
      result: CollabMessage
    }
    'collab:blackboard.update': {
      params: { workspaceId: string; patch: BlackboardPatch; actor?: string }
      result: LiveBlackboard
    }
    'collab:blackboard.pinRef': {
      params: { workspaceId: string; ref: string; title: string; kind?: string; summary?: string; actor?: string }
      result: LiveBlackboard
    }
    'collab:blackboard.unpinRef': {
      params: { workspaceId: string; refId: string; actor?: string }
      result: LiveBlackboard
    }
    'collab:blackboard.exportMarkdown': {
      params: { workspaceId: string }
      result: { markdown: string; version: number }
    }
    'collab:reservation.acquire': {
      params: { workspaceId: string; sessionId: string; paths: string[]; ttlSec?: number; exclusive?: boolean; reason?: string }
      result: { granted: FileReservation[]; conflicts: FileReservationConflict[] }
    }
    'collab:reservation.release': {
      params: { workspaceId: string; sessionId: string; paths?: string[] }
      result: { releasedCount: number }
    }
    'collab:memory.search': {
      params: { query: string; workspaceId?: string; scope?: 'hot' | 'cold' | 'all'; limit?: number }
      result: { items: MemorySearchItem[]; source: string }
    }
    'collab:memory.commit': {
      params: MemoryCommitInput
      result: MemoryCommitResult & { target: string }
    }
    'collab:memory.health': {
      params: undefined
      result: MemoryBridgeHealth
    }
    'collab:memory.readDetail': {
      params: { ref: string }
      result: { content: string | null }
    }
    'collab:adapter.test': {
      params: { id: string }
      result: { id: string; online: boolean; detail?: string }
    }
    'collab:mcp.getSnippets': {
      params: undefined
      result: McpSnippetsResult
    }
    'collab:fs.listDirs': {
      params: { path?: string } | undefined
      result: ListDirsResult
    }
    'collab:fs.pickDirectory': {
      params: { initialPath?: string } | undefined
      result: PickDirectoryResult
    }
  }
}
