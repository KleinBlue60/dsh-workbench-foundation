import {
  validateWireFrame,
  type TransportChannel,
  type TransportSendOptions,
  type WireFrame,
} from '@workbench/protocol'
import {
  loadNativeIroh,
  type IrohRelayMode,
  type NativeClientEvent,
  type NativeIrohClientInstance,
  type NativePathInfo,
} from './native-loader.js'
import {
  decodeIrohTicket,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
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

export interface IrohClientTransportOptions {
  ticket: string
  secretKeyHex?: string
  secretKeyPath?: string
  relayMode?: IrohRelayMode
  relayUrls?: string[]
  maxFrameBytes?: number
}

export class IrohClientTransport implements TransportChannel {
  readonly kind = 'iroh'

  private readonly ticket: string
  private readonly secretKeyHex: string
  private readonly relayMode: IrohRelayMode
  private readonly relayUrls?: string[]
  private readonly maxFrameBytes: number
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private native?: NativeIrohClientInstance
  private _localEndpointId = ''
  private _remoteEndpointId = ''
  private closed = false
  private closing = false
  private sendChain: Promise<void> = Promise.resolve()
  private closePromise?: Promise<void>
  private openPromise?: Promise<void>
  private lifecycleEpoch = 0

  constructor(options: IrohClientTransportOptions) {
    decodeIrohTicket(options.ticket)
    this.ticket = options.ticket.trim()
    this.secretKeyHex =
      options.secretKeyHex?.trim().toLowerCase() ?? loadOrCreateSecretKeyHex(options.secretKeyPath)
    this.relayMode = options.relayMode ?? 'default'
    this.relayUrls = options.relayUrls
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    try {
      this._localEndpointId = deriveEndpointIdFromSecretKeyHex(this.secretKeyHex)
    } catch {
      // Invalid secretKeyHex will fail deterministically in open()
    }
  }

  get localEndpointId(): string {
    return this._localEndpointId
  }

  get remoteEndpointId(): string {
    return this._remoteEndpointId
  }

  async open(): Promise<void> {
    if (this.native && !this.closed && !this.closing) return
    if (this.openPromise) return this.openPromise

    const myEpoch = ++this.lifecycleEpoch
    const prevNative = this.native
    this.native = undefined
    this.closePromise = undefined
    this.closed = false
    this.closing = false
    this.sendChain = Promise.resolve()

    const run = (async () => {
      if (prevNative) {
        await prevNative.close(1000, 'reopen').catch(() => {})
      }
      if (myEpoch !== this.lifecycleEpoch) {
        throw new Error('IrohClientTransport closed during open')
      }

      const { NativeIrohClient } = loadNativeIroh()
      const native = new NativeIrohClient({
        secretKeyHex: this.secretKeyHex,
        ticket: this.ticket,
        relayMode: this.relayMode,
        relayUrls: this.relayUrls,
        maxFrameBytes: this.maxFrameBytes,
      })

      native.setEventHandler((event) => {
        if (!event || myEpoch !== this.lifecycleEpoch) return
        this.handleNativeEvent(event)
      })

      const info = await native.connect()
      if (myEpoch !== this.lifecycleEpoch) {
        await native.close(1000, 'closed during open').catch(() => {})
        throw new Error('IrohClientTransport closed during open')
      }

      this.native = native
      this._localEndpointId = info.localEndpointId
      this._remoteEndpointId = info.remoteEndpointId
    })()

    this.openPromise = run
    try {
      await run
    } finally {
      if (this.openPromise === run) {
        this.openPromise = undefined
      }
    }
  }

  private handleNativeEvent(event: NativeClientEvent): void {
    if (event.kind === 'frame' && typeof event.payload === 'string') {
      if (this.closed || this.closing) return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.payload)
      } catch {
        void this.failProtocol(1007, 'INVALID_JSON: Malformed JSON frame')
        return
      }
      const res = validateWireFrame(parsed)
      if (!res.ok || !res.value) {
        void this.failProtocol(1008, `INVALID_FRAME: ${res.error ?? 'Invalid wire frame'}`)
        return
      }
      for (const handler of this.frameHandlers) {
        handler(res.value)
      }
      return
    }
    if (event.kind === 'closed') {
      this.emitClose(event.reason ?? 'iroh-closed')
    }
  }

  private async failProtocol(code: 1007 | 1008, reason: string): Promise<void> {
    if (this.closePromise) return this.closePromise
    if (this.closed || this.closing) return
    this.closing = true
    this.lifecycleEpoch += 1
    const truncated = truncateCloseReason(reason)
    this.emitClose(truncated)
    const native = this.native
    this.native = undefined
    this.closePromise = this.sendChain
      .catch(() => {})
      .then(async () => {
        if (native) {
          await native.close(code, truncated).catch(() => {})
        }
      })
    return this.closePromise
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

  private enqueueRawSend(rawPayload: string, priority: 'control' | 'telemetry' = 'control'): Promise<void> {
    const native = this.native
    if (this.closed || this.closing || !native) {
      return Promise.reject(new Error('IrohClientTransport is not open'))
    }
    if (priority === 'telemetry') {
      return native.sendFrame(rawPayload, 'telemetry')
    }
    const run = this.sendChain
      .catch(() => {})
      .then(async () => {
        await native.sendFrame(rawPayload, 'control')
      })
    this.sendChain = run.catch(() => {})
    return run
  }

  async send(frame: WireFrame, opts?: TransportSendOptions): Promise<void> {
    return this.enqueueRawSend(JSON.stringify(frame), opts?.priority ?? 'control')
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

  /**
   * Sends a raw UTF-8 string payload directly over the QUIC stream (useful for protocol conformance tests).
   */
  async sendRaw(rawPayload: string): Promise<void> {
    return this.enqueueRawSend(rawPayload)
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
    this.lifecycleEpoch += 1
    this.closing = true
    this.emitClose('closed')
    const native = this.native
    this.native = undefined
    this.closePromise = this.sendChain
      .catch(() => {})
      .then(async () => {
        if (native) {
          await native.close(1000, 'normal closure').catch(() => {})
        }
      })
    return this.closePromise
  }
}
