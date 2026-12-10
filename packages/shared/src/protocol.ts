import type {
  SyncAppendRequest,
  SyncAppendResult,
  SyncEventEnvelope,
  SyncResumeRequest,
} from './contracts.js'
import type {
  ClientEntryDescriptor,
  LogEntry,
  PluginNodeInfo,
  StorageNamespaceSnapshot,
  SystemOverviewState,
} from './plugin.js'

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
}

/**
 * Extensible state key registry. Plugins augment via `declare module '@workbench/shared'`.
 */
export interface WorkbenchStateRegistry extends SystemStateMap {}

export interface RpcContractShape<P = unknown, R = unknown> {
  params: P
  result: R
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
  'sync:append': {
    params: SyncAppendRequest
    result: SyncAppendResult
  }
  'sync:resume': {
    params: SyncResumeRequest
    result: SyncEventEnvelope[]
  }
}

/**
 * Extensible RPC contract registry. Plugins augment via `declare module '@workbench/shared'`.
 */
export interface WorkbenchRpcRegistry extends BuiltinRpcContracts {}

export type RpcParamsFor<M extends string> = M extends keyof WorkbenchRpcRegistry
  ? WorkbenchRpcRegistry[M]['params']
  : unknown

export type RpcResultFor<M extends string> = M extends keyof WorkbenchRpcRegistry
  ? WorkbenchRpcRegistry[M]['result']
  : unknown
