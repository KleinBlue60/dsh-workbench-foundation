import {
  PROTOCOL_VERSION,
  validateWireFrame,
  type TransportChannel,
  type TransportEndpoint,
  type TransportSendOptions,
  type WireFrame,
} from '@workbench/protocol'
import {
  loadNativeIroh,
  type IrohRelayMode,
  type NativeIrohServerInstance,
  type NativePathInfo,
  type NativePendingPairing,
  type NativeServerEvent,
} from './native-loader.js'
import {
  DEFAULT_IROH_ALPN,
  TCP_TUNNEL_ALPN,
  loadOrCreateSecretKeyHex,
  normalizeEndpointId,
} from './ticket.js'

const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_CLOSE_REASON_BYTES = 120

function truncateCloseReason(reason: string): string {
  const buf = Buffer.from(reason, 'utf8')
  if (buf.length <= MAX_CLOSE_REASON_BYTES) return reason
  let end = MAX_CLOSE_REASON_BYTES
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

export interface IrohServerTunnelOptions {
  enabled?: boolean
  alpn?: string
  maxStreamsPerPeer?: number
  idleTimeoutMs?: number
  peerTargets?: Record<string, number>
}

export interface IrohServerEndpointOptions {
  secretKeyHex?: string
  secretKeyPath?: string
  alpn?: string
  relayMode?: IrohRelayMode
  relayUrls?: string[]
  allowedPeerIds?: string[]
  allowAnyPeer?: boolean
  maxFrameBytes?: number
  tunnel?: IrohServerTunnelOptions
}

export class IrohServerTransportChannel implements TransportChannel {
  readonly kind = 'iroh'
  readonly connId: number
  readonly remoteEndpointId: string

  private readonly native: NativeIrohServerInstance
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private closed = false
  private closing = false
  private handshakeCompleted = false
  private sendChain: Promise<void> = Promise.resolve()
  private closePromise?: Promise<void>

  constructor(native: NativeIrohServerInstance, connId: number, remoteEndpointId: string) {
    this.native = native
    this.connId = connId
    this.remoteEndpointId = remoteEndpointId
  }

  /** @internal */
  handleIncomingPayload(raw: string): void {
    if (this.closed || this.closing) return

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.failProtocol(1007, 'INVALID_JSON', 'Malformed JSON frame')
      return
    }

    const res = validateWireFrame(parsed)
    if (!res.ok || !res.value) {
      this.failProtocol(1008, 'INVALID_FRAME', res.error ?? 'Invalid wire frame')
      return
    }

    for (const handler of this.frameHandlers) {
      handler(res.value)
    }
  }

  /** @internal */
  handleRemoteClose(reason?: string): void {
    this.emitClose(reason ?? 'iroh-closed')
  }

  private failProtocol(closeCode: 1007 | 1008, code: string, message: string): void {
    if (this.closed || this.closing) return
    this.closing = true
    const reason = truncateCloseReason(`${code}: ${message}`)

    this.closePromise = this.sendChain
      .catch(() => {})
      .then(async () => {
        if (!this.handshakeCompleted) {
          const ackPayload = JSON.stringify({
            type: 'hello:ack',
            ok: false,
            protocolVersion: PROTOCOL_VERSION,
            error: { code, message },
          })
          await this.native.sendFrame(this.connId, ackPayload).catch(() => {})
        }
        await this.native.closeConnection(this.connId, closeCode, reason).catch(() => {})
      })
    this.emitClose(reason)
  }

  private emitClose(reason?: string): void {
    if (this.closed) return
    this.closed = true
    for (const handler of this.closeHandlers) {
      try {
        handler(reason)
      } catch {
        // Ignore close listener errors
      }
    }
  }

  async send(frame: WireFrame, opts?: TransportSendOptions): Promise<void> {
    if (this.closed || this.closing) {
      throw new Error('IrohServerTransportChannel is closed')
    }
    const payload = JSON.stringify(frame)
    const priority = opts?.priority ?? 'control'
    if (priority === 'telemetry') {
      await this.native.sendFrame(this.connId, payload, 'telemetry')
      return
    }
    const run = this.sendChain
      .catch(() => {})
      .then(async () => {
        await this.native.sendFrame(this.connId, payload, 'control')
        if (frame.type === 'hello:ack' && frame.ok === true) {
          this.handshakeCompleted = true
        }
      })
    this.sendChain = run.catch(() => {})
    return run
  }

  async getPathInfo(): Promise<NativePathInfo | undefined> {
    if (this.closed || !this.native.getConnectionPathInfo) return undefined
    const info = await this.native.getConnectionPathInfo(this.connId)
    return info ?? undefined
  }

  onFrame(handler: (frame: WireFrame) => void): () => void {
    this.frameHandlers.add(handler)
    return () => {
      this.frameHandlers.delete(handler)
    }
  }

  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler)
    return () => {
      this.closeHandlers.delete(handler)
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    if (this.closed) return
    this.closing = true
    this.emitClose('closed')
    this.closePromise = this.sendChain
      .catch(() => {})
      .then(() => this.native.closeConnection(this.connId, 1000, 'normal closure').catch(() => {}))
    return this.closePromise
  }
}

export class IrohServerEndpoint implements TransportEndpoint {
  readonly kind = 'iroh'

  private readonly options: IrohServerEndpointOptions
  private readonly secretKeyHex: string
  private readonly channels = new Map<number, IrohServerTransportChannel>()
  private readonly channelHandlers = new Set<(channel: IrohServerTransportChannel) => void>()
  private native?: NativeIrohServerInstance
  private _endpointId = ''
  private _ticket = ''
  private _tunnelTicket?: string
  private startPromise?: Promise<void>
  private lifecycleEpoch = 0

  constructor(options: IrohServerEndpointOptions = {}) {
    this.options = options
    this.secretKeyHex =
      options.secretKeyHex?.trim().toLowerCase() ?? loadOrCreateSecretKeyHex(options.secretKeyPath)
  }

  get endpointId(): string {
    return this._endpointId
  }

  get ticket(): string {
    return this._ticket
  }

  get tunnelTicket(): string | undefined {
    return this._tunnelTicket
  }

  onChannel(handler: (channel: IrohServerTransportChannel) => void): () => void {
    this.channelHandlers.add(handler)
    return () => {
      this.channelHandlers.delete(handler)
    }
  }

  async start(): Promise<void> {
    if (this.native) return
    if (this.startPromise) return this.startPromise

    const myEpoch = ++this.lifecycleEpoch
    const run = (async () => {
      const { NativeIrohServer } = loadNativeIroh()
      const tunnelOpts = this.options.tunnel
      const peerTunnelTargets = tunnelOpts?.peerTargets
        ? Object.entries(tunnelOpts.peerTargets).map(([endpointId, targetPort]) => ({
            endpointId: normalizeEndpointId(endpointId),
            targetPort,
          }))
        : undefined
      const native = new NativeIrohServer({
        secretKeyHex: this.secretKeyHex,
        alpn: this.options.alpn ?? DEFAULT_IROH_ALPN,
        relayMode: this.options.relayMode ?? 'default',
        relayUrls: this.options.relayUrls,
        allowedPeerIds: this.options.allowedPeerIds?.map(normalizeEndpointId),
        allowAnyPeer: this.options.allowAnyPeer ?? false,
        maxFrameBytes: this.options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
        tunnelEnabled: tunnelOpts?.enabled ?? false,
        tunnelAlpn: tunnelOpts?.alpn ?? TCP_TUNNEL_ALPN,
        tunnelMaxStreamsPerPeer: tunnelOpts?.maxStreamsPerPeer,
        tunnelIdleTimeoutMs: tunnelOpts?.idleTimeoutMs,
        peerTunnelTargets,
      })

      native.setEventHandler((event) => {
        if (!event || myEpoch !== this.lifecycleEpoch) return
        this.handleNativeEvent(native, event)
      })

      const info = await native.start()
      if (myEpoch !== this.lifecycleEpoch) {
        await native.stop().catch(() => {})
        return
      }
      this.native = native
      this._endpointId = info.endpointId
      this._ticket = info.ticket
      this._tunnelTicket = info.tunnelTicket ?? undefined
    })()

    this.startPromise = run
    try {
      await run
    } finally {
      if (this.startPromise === run) {
        this.startPromise = undefined
      }
    }
  }

  private handleNativeEvent(native: NativeIrohServerInstance, event: NativeServerEvent): void {
    switch (event.kind) {
      case 'connected': {
        const channel = new IrohServerTransportChannel(
          native,
          event.connId,
          event.remoteEndpointId ?? '',
        )
        this.channels.set(event.connId, channel)
        for (const handler of this.channelHandlers) {
          handler(channel)
        }
        break
      }
      case 'frame': {
        const channel = this.channels.get(event.connId)
        if (channel && typeof event.payload === 'string') {
          channel.handleIncomingPayload(event.payload)
        }
        break
      }
      case 'closed': {
        const channel = this.channels.get(event.connId)
        if (channel) {
          this.channels.delete(event.connId)
          channel.handleRemoteClose(event.reason)
        }
        break
      }
      default:
        break
    }
  }

  async allowPeer(endpointId: string): Promise<void> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    await this.native.allowPeer(normalizeEndpointId(endpointId))
  }

  async revokePeer(endpointId: string): Promise<void> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    await this.native.revokePeer(normalizeEndpointId(endpointId))
  }

  async listAllowedPeers(): Promise<string[]> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    return this.native.listAllowedPeers()
  }

  async openPairingWindow(token: string, ttlMs = 60_000): Promise<string> {
    if (!this.native?.openPairingWindow) {
      throw new Error('IrohServerEndpoint is not started or pairing window unavailable')
    }
    return this.native.openPairingWindow(token, ttlMs)
  }

  closePairingWindow(): void {
    this.native?.closePairingWindow?.()
  }

  listPendingPairings(): NativePendingPairing[] {
    if (!this.native?.listPendingPairings) return []
    return this.native.listPendingPairings()
  }

  async getConnectionPathInfo(connId: number): Promise<NativePathInfo | undefined> {
    if (!this.native?.getConnectionPathInfo) return undefined
    const info = await this.native.getConnectionPathInfo(connId)
    return info ?? undefined
  }

  async setPeerTunnelTarget(endpointId: string, targetPort: number): Promise<void> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new Error(`INVALID_TUNNEL_PORT: port must be an integer in 1..65535, got ${targetPort}`)
    }
    await this.native.setPeerTunnelTarget(normalizeEndpointId(endpointId), targetPort)
  }

  async clearPeerTunnelTarget(endpointId: string): Promise<void> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    await this.native.clearPeerTunnelTarget(normalizeEndpointId(endpointId))
  }

  async getPeerTunnelTarget(endpointId: string): Promise<number | undefined> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    const val = await this.native.getPeerTunnelTarget(normalizeEndpointId(endpointId))
    return typeof val === 'number' ? val : undefined
  }

  async getActiveTunnelStreamCount(endpointId: string): Promise<number> {
    if (!this.native) throw new Error('IrohServerEndpoint is not started')
    return this.native.getActiveTunnelStreamCount(normalizeEndpointId(endpointId))
  }

  async stop(): Promise<void> {
    this.lifecycleEpoch += 1
    this.startPromise = undefined
    const native = this.native
    this.native = undefined
    const active = Array.from(this.channels.values())
    this.channels.clear()
    for (const ch of active) {
      ch.handleRemoteClose('server-stopped')
    }
    if (native) {
      await native.stop()
    }
  }
}
