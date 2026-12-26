/**
 * Four-channel wire frames for Workbench Protocol v2.
 */

import type { NodeManifest } from './capability.js'

export interface FrameError {
  code: string
  message: string
  details?: unknown
}

/* -------------------------------------------------------------------------- */
/* Handshake                                                                  */
/* -------------------------------------------------------------------------- */

export interface HelloFrame {
  type: 'hello'
  manifest: NodeManifest
  authToken?: string
}

export interface HelloAckFrame {
  type: 'hello:ack'
  ok: boolean
  protocolVersion: string
  grantedCapabilities?: string[]
  error?: FrameError
}

/* -------------------------------------------------------------------------- */
/* Channel 1: RPC Command (Request / Response)                                */
/* -------------------------------------------------------------------------- */

export interface RpcRequestFrame {
  type: 'rpc:req'
  id: string
  targetNodeId?: string
  method: string
  params?: unknown
}

export interface RpcResponseFrame {
  type: 'rpc:res'
  id: string
  ok: boolean
  data?: unknown
  error?: FrameError
}

/* -------------------------------------------------------------------------- */
/* Channel 2: Shared State Subscription                                       */
/* -------------------------------------------------------------------------- */

export interface StateSubscribeFrame {
  type: 'state:sub'
  nodeId: string
  key: string
}

export interface StateUnsubscribeFrame {
  type: 'state:unsub'
  nodeId: string
  key: string
}

export interface StateSnapshotFrame {
  type: 'state:snapshot'
  nodeId: string
  key: string
  version: number
  data: unknown
}

export interface StatePatchFrame {
  type: 'state:patch'
  nodeId: string
  key: string
  version: number
  data: unknown
}

/* -------------------------------------------------------------------------- */
/* Channel 3: Resumable Ordered Event Stream                                  */
/* -------------------------------------------------------------------------- */

export interface SyncEventEnvelope {
  channelId: string
  seq: number
  idempotencyKey: string
  topic: string
  sourceNodeId: string
  ts: number
  payload?: unknown
}

export interface EventPublishFrame {
  type: 'event:pub'
  envelope: SyncEventEnvelope
}

export interface EventResumeFrame {
  type: 'event:resume'
  channelId: string
  afterSeq: number
}

export interface EventAckFrame {
  type: 'event:ack'
  channelId: string
  seq: number
  duplicate?: boolean
}

/* -------------------------------------------------------------------------- */
/* Channel 4: High-Frequency Ephemeral Stream                                 */
/* -------------------------------------------------------------------------- */

export type StreamEncoding = 'json' | 'utf8' | 'base64'

export interface StreamDataFrame {
  type: 'stream:data'
  channelId: string
  streamId: string
  seq: number
  encoding: StreamEncoding
  payload: unknown
}

export type StreamControlAction = 'open' | 'close' | 'pause' | 'resume'

export interface StreamControlFrame {
  type: 'stream:ctrl'
  channelId: string
  streamId: string
  action: StreamControlAction
  targetNodeId?: string
  maxHz?: number
}

/* -------------------------------------------------------------------------- */
/* Heartbeat & Union                                                          */
/* -------------------------------------------------------------------------- */

export interface PingFrame {
  type: 'ping'
  ts: number
}

export interface PongFrame {
  type: 'pong'
  ts: number
}

export type WireFrame =
  | HelloFrame
  | HelloAckFrame
  | RpcRequestFrame
  | RpcResponseFrame
  | StateSubscribeFrame
  | StateUnsubscribeFrame
  | StateSnapshotFrame
  | StatePatchFrame
  | EventPublishFrame
  | EventResumeFrame
  | EventAckFrame
  | StreamDataFrame
  | StreamControlFrame
  | PingFrame
  | PongFrame
