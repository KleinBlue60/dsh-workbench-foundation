import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type IrohRelayMode = 'default' | 'custom' | 'disabled'

export interface NativeTunnelTargetEntry {
  endpointId: string
  targetPort: number
}

export interface NativeServerOptions {
  secretKeyHex: string
  alpn?: string
  relayMode?: IrohRelayMode
  relayUrls?: string[]
  allowedPeerIds?: string[]
  allowAnyPeer?: boolean
  maxFrameBytes?: number
  tunnelEnabled?: boolean
  tunnelAlpn?: string
  tunnelMaxStreamsPerPeer?: number
  tunnelIdleTimeoutMs?: number
  peerTunnelTargets?: NativeTunnelTargetEntry[]
}

export interface NativeServerInfo {
  endpointId: string
  ticket: string
  tunnelTicket?: string
}

export interface NativeServerEvent {
  kind: string
  connId: number
  remoteEndpointId?: string
  payload?: string
  reason?: string
}

export interface NativePendingPairing {
  endpointId: string
  label?: string
  receivedAtMs: number
}

export interface NativePathInfo {
  pathKind: 'direct' | 'relay' | string
  rttMs: number
}

export interface NativeClientOptions {
  secretKeyHex: string
  ticket: string
  relayMode?: IrohRelayMode
  relayUrls?: string[]
  maxFrameBytes?: number
}

export interface NativeClientInfo {
  localEndpointId: string
  remoteEndpointId: string
}

export interface NativeClientEvent {
  kind: string
  payload?: string
  reason?: string
}

export interface NativeTunnelClientOptions {
  secretKeyHex: string
  ticket: string
  localHost?: string
  localPort?: number
  relayMode?: IrohRelayMode
  relayUrls?: string[]
  reconnect?: boolean
  reconnectInitialDelayMs?: number
  reconnectMaxDelayMs?: number
  maxReconnectAttempts?: number
  idleTimeoutMs?: number
  maxConcurrentStreams?: number
  stopOnForbidden?: boolean
}

export interface NativeTunnelClientInfo {
  localEndpointId: string
  remoteEndpointId: string
  localHost: string
  localPort: number
}

export interface NativeTunnelClientEvent {
  kind: string
  attempt?: number
  reason?: string
}

export interface NativeIrohServerInstance {
  setEventHandler(onEvent: (event: NativeServerEvent) => void): void
  start(): Promise<NativeServerInfo>
  allowPeer(endpointId: string): Promise<void>
  revokePeer(endpointId: string): Promise<void>
  listAllowedPeers(): Promise<string[]>
  openPairingWindow?(token: string, ttlMs?: number): Promise<string>
  closePairingWindow?(): void
  listPendingPairings?(): NativePendingPairing[]
  getConnectionPathInfo?(connId: number): Promise<NativePathInfo | undefined | null>
  setPeerTunnelTarget(endpointId: string, targetPort: number): Promise<void>
  clearPeerTunnelTarget(endpointId: string): Promise<void>
  getPeerTunnelTarget(endpointId: string): Promise<number | undefined | null>
  getActiveTunnelStreamCount(endpointId: string): Promise<number>
  sendFrame(connId: number, payload: string, priority?: string): Promise<void>
  closeConnection(connId: number, code: number, reason: string): Promise<void>
  stop(): Promise<void>
}

export interface NativeIrohClientInstance {
  setEventHandler(onEvent: (event: NativeClientEvent) => void): void
  connect(): Promise<NativeClientInfo>
  sendFrame(payload: string, priority?: string): Promise<void>
  getPathInfo?(): Promise<NativePathInfo | undefined | null>
  networkChange?(): Promise<void>
  close(code?: number, reason?: string): Promise<void>
}

export interface NativeIrohTunnelClientInstance {
  setEventHandler(onEvent: (event: NativeTunnelClientEvent) => void): void
  start(): Promise<NativeTunnelClientInfo>
  isConnected(): Promise<boolean>
  getPathInfo?(): Promise<NativePathInfo | undefined | null>
  networkChange?(): Promise<void>
  stop(): Promise<void>
}

export interface NativeTransportIrohModule {
  NativeIrohServer: new (options: NativeServerOptions) => NativeIrohServerInstance
  NativeIrohClient: new (options: NativeClientOptions) => NativeIrohClientInstance
  NativeIrohTunnelClient: new (options: NativeTunnelClientOptions) => NativeIrohTunnelClientInstance
}

let cachedModule: NativeTransportIrohModule | undefined

function resolveNativeAddonPath(): string {
  const thisDir = dirname(fileURLToPath(import.meta.url))
  const fileName = `workbench-transport-iroh.${process.platform}-${process.arch}.node`
  const candidates = [
    // Loaded from dist/native-loader.js
    resolve(thisDir, fileName),
    // Loaded from src/native-loader.ts (Vitest)
    resolve(thisDir, '..', 'dist', fileName),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  throw new Error(
    `Native iroh addon not found for ${process.platform}-${process.arch}. Searched:\n${candidates.join('\n')}\nRun "pnpm --filter @workbench/transport-iroh build:native" to compile it.`,
  )
}

export function loadNativeIroh(): NativeTransportIrohModule {
  if (cachedModule) return cachedModule
  const addonPath = resolveNativeAddonPath()
  const req = createRequire(import.meta.url)
  cachedModule = req(addonPath) as NativeTransportIrohModule
  return cachedModule
}
