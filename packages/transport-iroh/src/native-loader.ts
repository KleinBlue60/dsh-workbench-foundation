import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface NativeServerOptions {
  secretKeyHex: string
  alpn?: string
  relayMode?: 'default' | 'disabled'
  allowedPeerIds?: string[]
  allowAnyPeer?: boolean
  maxFrameBytes?: number
}

export interface NativeServerInfo {
  endpointId: string
  ticket: string
}

export interface NativeServerEvent {
  kind: string
  connId: number
  remoteEndpointId?: string
  payload?: string
  reason?: string
}

export interface NativeClientOptions {
  secretKeyHex: string
  ticket: string
  relayMode?: 'default' | 'disabled'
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

export interface NativeIrohServerInstance {
  setEventHandler(onEvent: (event: NativeServerEvent) => void): void
  start(): Promise<NativeServerInfo>
  allowPeer(endpointId: string): Promise<void>
  revokePeer(endpointId: string): Promise<void>
  listAllowedPeers(): Promise<string[]>
  sendFrame(connId: number, payload: string): Promise<void>
  closeConnection(connId: number, code: number, reason: string): Promise<void>
  stop(): Promise<void>
}

export interface NativeIrohClientInstance {
  setEventHandler(onEvent: (event: NativeClientEvent) => void): void
  connect(): Promise<NativeClientInfo>
  sendFrame(payload: string): Promise<void>
  close(code?: number, reason?: string): Promise<void>
}

export interface NativeTransportIrohModule {
  NativeIrohServer: new (options: NativeServerOptions) => NativeIrohServerInstance
  NativeIrohClient: new (options: NativeClientOptions) => NativeIrohClientInstance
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
