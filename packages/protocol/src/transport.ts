/**
 * Pluggable transport abstraction for local (stdio) and remote (WebSocket / Zenoh / iroh) links.
 */

import type { WireFrame } from './frames.js'

export type FramePriority = 'control' | 'telemetry'

export interface TransportSendOptions {
  priority?: FramePriority
}

export interface TransportChannel {
  readonly kind: string
  send(frame: WireFrame, opts?: TransportSendOptions): Promise<void>
  onFrame(handler: (frame: WireFrame) => void): () => void
  onClose(handler: (reason?: string) => void): () => void
  close(): Promise<void>
}

export interface TransportEndpoint {
  readonly kind: string
  start(): Promise<void>
  stop(): Promise<void>
}
