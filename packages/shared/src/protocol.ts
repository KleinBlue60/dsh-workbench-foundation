import type {
  ClientEntryDescriptor,
  LogEntry,
  PluginNodeInfo,
  StorageNamespaceSnapshot,
  SystemOverviewState,
} from './plugin.js'
import type {
  ApprovalPolicy,
  BlackboardPatch,
  CollabMessage,
  FileReservation,
  FileReservationConflict,
  HarnessAdapterInfo,
  ListDirsResult,
  LiveBlackboard,
  McpSnippetsResult,
  MemoryBridgeHealth,
  MemoryCommitInput,
  MemoryCommitResult,
  MemorySearchItem,
  MessageArtifact,
  MessageKind,
  PickDirectoryResult,
  SessionRecord,
  WorkspaceRecord,
  WorkspaceSummary,
} from './collab.js'

export interface RpcRequestFrame {
  type: 'rpc:req'
  id: string
  method: string
  params?: unknown
}

export interface RpcErrorPayload {
  code: string
  message: string
  details?: unknown
}

export interface RpcResponseFrame {
  type: 'rpc:res'
  id: string
  ok: boolean
  data?: unknown
  error?: RpcErrorPayload
}

export interface StateSubscribeFrame {
  type: 'state:sub'
  key: string
}

export interface StateUnsubscribeFrame {
  type: 'state:unsub'
  key: string
}

export interface StateSnapshotFrame {
  type: 'state:snapshot'
  key: string
  version: number
  data: unknown
}

export interface StatePatchFrame {
  type: 'state:patch'
  key: string
  version: number
  data: unknown
}

export interface EntrySyncFrame {
  type: 'entry:sync'
  action: 'snapshot' | 'add' | 'remove'
  entries: ClientEntryDescriptor[]
}

export interface EventPushFrame {
  type: 'event:push'
  event: string
  payload?: unknown
}

/** High-frequency ephemeral streaming frame (never written to SQLite sync-log). */
export interface EphemeralStreamFrame {
  type: 'ephemeral:stream'
  channelId: string
  event: string
  seq?: number
  payload?: unknown
}

export interface PingFrame {
  type: 'ping'
  ts: number
}

export interface PongFrame {
  type: 'pong'
  ts: number
}

export type ClientToServerFrame =
  | RpcRequestFrame
  | StateSubscribeFrame
  | StateUnsubscribeFrame
  | PingFrame

export type ServerToClientFrame =
  | RpcResponseFrame
  | StateSnapshotFrame
  | StatePatchFrame
  | EntrySyncFrame
  | EventPushFrame
  | EphemeralStreamFrame
  | PongFrame

export type WsFrame = ClientToServerFrame | ServerToClientFrame

export interface SystemStateMap {
  'sys:overview': SystemOverviewState
  'sys:plugins': PluginNodeInfo[]
  'sys:logs': LogEntry[]
  'collab:workspaces': WorkspaceSummary[]
  'collab:adapters': HarnessAdapterInfo[]
}

export interface BuiltinRpcContracts {
  'sys:ping': {
    params: undefined
    result: { pong: true; ts: number }
  }
  'sys:plugins.list': {
    params: undefined
    result: PluginNodeInfo[]
  }
  'sys:plugins.toggle': {
    params: { id: string; enabled: boolean }
    result: PluginNodeInfo
  }
  'sys:plugins.updateConfig': {
    params: { id: string; config: Record<string, unknown> }
    result: PluginNodeInfo
  }
  'sys:plugins.reload': {
    params: { id: string }
    result: PluginNodeInfo
  }
  'sys:plugins.create': {
    params: { packageName: string; config?: Record<string, unknown>; enabled?: boolean }
    result: PluginNodeInfo
  }
  'sys:plugins.remove': {
    params: { id: string }
    result: { removed: boolean }
  }
  'sys:logs.clear': {
    params: undefined
    result: { cleared: boolean }
  }
  'sys:storage.inspect': {
    params: { namespace?: string } | undefined
    result: StorageNamespaceSnapshot[]
  }
  'sys:storage.deleteKey': {
    params: { namespace: string; key: string }
    result: { deleted: boolean }
  }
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
