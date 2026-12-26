import {
  loadNativeIroh,
  type IrohRelayMode,
  type NativeIrohTunnelClientInstance,
  type NativePathInfo,
  type NativeTunnelClientEvent,
  type NativeTunnelClientInfo,
} from './native-loader.js'
import {
  TCP_TUNNEL_ALPN,
  decodeIrohTicket,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from './ticket.js'

export interface IrohTunnelClientOptions {
  ticket: string
  secretKeyHex?: string
  secretKeyPath?: string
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

export type IrohTunnelClientEventKind = 'connected' | 'reconnecting' | 'stopped' | 'error'

export interface IrohTunnelClientEvent {
  kind: IrohTunnelClientEventKind
  attempt?: number
  reason?: string
}

export type IrohTunnelClientInfo = NativeTunnelClientInfo

function toTunnelEvent(raw: NativeTunnelClientEvent): IrohTunnelClientEvent | undefined {
  if (
    raw.kind === 'connected' ||
    raw.kind === 'reconnecting' ||
    raw.kind === 'stopped' ||
    raw.kind === 'error'
  ) {
    return {
      kind: raw.kind,
      attempt: raw.attempt,
      reason: raw.reason,
    }
  }
  return undefined
}

/**
 * Bidirectional TCP-over-QUIC tunnel client using ALPN `workbench/tcp-tunnel/v1`.
 * Keeps a local loopback listener bound continuously while reconnecting the
 * underlying QUIC connection with exponential backoff on network drops.
 */
export class IrohTunnelClient {
  private readonly options: IrohTunnelClientOptions
  private readonly ticket: string
  private readonly secretKeyHex: string
  private readonly eventHandlers = new Set<(event: IrohTunnelClientEvent) => void>()
  private native?: NativeIrohTunnelClientInstance
  private _localEndpointId = ''
  private _remoteEndpointId = ''
  private _localHost = ''
  private _localPort = 0
  private startPromise?: Promise<IrohTunnelClientInfo>
  private lifecycleEpoch = 0

  constructor(options: IrohTunnelClientOptions) {
    const decoded = decodeIrohTicket(options.ticket)
    if (decoded.alpn !== TCP_TUNNEL_ALPN) {
      throw new Error(
        `INVALID_TUNNEL_ALPN: expected "${TCP_TUNNEL_ALPN}", got "${decoded.alpn}"`,
      )
    }
    this.options = options
    this.ticket = options.ticket.trim()
    this.secretKeyHex =
      options.secretKeyHex?.trim().toLowerCase() ?? loadOrCreateSecretKeyHex(options.secretKeyPath)
    try {
      this._localEndpointId = deriveEndpointIdFromSecretKeyHex(this.secretKeyHex)
    } catch {
      // Invalid secretKeyHex fails deterministically in start()
    }
  }

  get localEndpointId(): string {
    return this._localEndpointId
  }

  get remoteEndpointId(): string {
    return this._remoteEndpointId
  }

  get localHost(): string {
    return this._localHost
  }

  get localPort(): number {
    return this._localPort
  }

  onEvent(handler: (event: IrohTunnelClientEvent) => void): () => void {
    this.eventHandlers.add(handler)
    return () => {
      this.eventHandlers.delete(handler)
    }
  }

  async start(): Promise<IrohTunnelClientInfo> {
    if (this.native) {
      return {
        localEndpointId: this._localEndpointId,
        remoteEndpointId: this._remoteEndpointId,
        localHost: this._localHost,
        localPort: this._localPort,
      }
    }
    if (this.startPromise) return this.startPromise

    const myEpoch = ++this.lifecycleEpoch
    const run = (async (): Promise<IrohTunnelClientInfo> => {
      const { NativeIrohTunnelClient } = loadNativeIroh()
      const native = new NativeIrohTunnelClient({
        secretKeyHex: this.secretKeyHex,
        ticket: this.ticket,
        localHost: this.options.localHost ?? '127.0.0.1',
        localPort: this.options.localPort ?? 0,
        relayMode: this.options.relayMode ?? 'default',
        relayUrls: this.options.relayUrls,
        reconnect: this.options.reconnect ?? true,
        reconnectInitialDelayMs: this.options.reconnectInitialDelayMs,
        reconnectMaxDelayMs: this.options.reconnectMaxDelayMs,
        maxReconnectAttempts: this.options.maxReconnectAttempts,
        idleTimeoutMs: this.options.idleTimeoutMs,
        maxConcurrentStreams: this.options.maxConcurrentStreams,
        stopOnForbidden: this.options.stopOnForbidden,
      })

      native.setEventHandler((raw) => {
        if (!raw || myEpoch !== this.lifecycleEpoch) return
        const evt = toTunnelEvent(raw)
        if (!evt) return
        for (const handler of this.eventHandlers) {
          try {
            handler(evt)
          } catch {
            // Ignore listener errors
          }
        }
      })

      const info = await native.start()
      if (myEpoch !== this.lifecycleEpoch) {
        await native.stop().catch(() => {})
        throw new Error('IrohTunnelClient stopped during start')
      }

      this.native = native
      this._localEndpointId = info.localEndpointId
      this._remoteEndpointId = info.remoteEndpointId
      this._localHost = info.localHost
      this._localPort = info.localPort
      return info
    })()

    this.startPromise = run
    try {
      return await run
    } finally {
      if (this.startPromise === run) {
        this.startPromise = undefined
      }
    }
  }

  async isConnected(): Promise<boolean> {
    if (!this.native) return false
    return this.native.isConnected()
  }

  async getPathInfo(): Promise<NativePathInfo | undefined> {
    if (!this.native?.getPathInfo) return undefined
    const info = await this.native.getPathInfo()
    return info ?? undefined
  }

  async networkChange(): Promise<void> {
    if (!this.native?.networkChange) return
    await this.native.networkChange()
  }

  async stop(): Promise<void> {
    this.lifecycleEpoch += 1
    this.startPromise = undefined
    const native = this.native
    this.native = undefined
    if (native) {
      await native.stop().catch(() => {})
    }
  }
}
