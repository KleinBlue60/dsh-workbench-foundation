import WebSocket from 'ws'
import {
  validateWireFrame,
  type TransportChannel,
  type TransportSendOptions,
  type WireFrame,
} from '@workbench/protocol'

export interface WsClientTransportOptions {
  url: string
  authToken?: string
  useSubprotocolAuth?: boolean
  maxPayloadBytes?: number
  closeTimeoutMs?: number
  origin?: string
}

export const WORKBENCH_WS_SUBPROTOCOL = 'workbench.v2' as const

const DEFAULT_MAX_PAYLOAD = 4 * 1024 * 1024
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000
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

/**
 * Authenticated WebSocket TransportChannel for remote nodes and cross-process links.
 * Auth token is passed via Authorization Bearer header or RFC 6455 subprotocols
 * ['workbench.v2', 'wb-token.<token>'] (NEVER URL query).
 * Fails closed on malformed JSON, binary frames, or invalid wire frames.
 */
export class WsClientTransport implements TransportChannel {
  readonly kind = 'websocket'

  private readonly url: string
  private readonly authToken?: string
  private readonly useSubprotocolAuth: boolean
  private readonly maxPayloadBytes: number
  private readonly closeTimeoutMs: number
  private readonly origin?: string
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private ws?: WebSocket
  private closed = false
  private closing = false

  constructor(options: WsClientTransportOptions) {
    const parsedUrl = new URL(options.url)
    for (const key of parsedUrl.searchParams.keys()) {
      if (key.toLowerCase() === 'token') {
        throw new Error('TOKEN_IN_QUERY_FORBIDDEN: pass authToken via options.authToken, not URL query')
      }
    }
    this.url = options.url
    this.authToken = options.authToken
    this.useSubprotocolAuth = Boolean(options.useSubprotocolAuth)
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
    this.origin = options.origin
  }

  get negotiatedProtocol(): string | undefined {
    return this.ws?.protocol || undefined
  }

  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0
  }

  getBufferedBytes(): number {
    return this.ws?.bufferedAmount ?? 0
  }

  async open(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return

    const headers: Record<string, string> = {}
    const protocols: string[] = []

    if (this.authToken) {
      if (this.useSubprotocolAuth) {
        protocols.push(WORKBENCH_WS_SUBPROTOCOL, `wb-token.${this.authToken}`)
      } else {
        headers.Authorization = `Bearer ${this.authToken}`
      }
    }
    if (this.origin) {
      headers.Origin = this.origin
    }

    this.closed = false
    this.closing = false

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url, protocols.length > 0 ? protocols : undefined, {
        headers,
        maxPayload: this.maxPayloadBytes,
      })
      this.ws = ws

      const onOpen = () => {
        ws.off('error', onOpenErr)
        ws.off('unexpected-response', onUnexpectedResponse)
        resolve()
      }
      const onOpenErr = (err: Error) => {
        ws.off('open', onOpen)
        ws.off('unexpected-response', onUnexpectedResponse)
        reject(err)
      }
      const onUnexpectedResponse = (_req: unknown, res: { statusCode?: number; resume?: () => void }) => {
        ws.off('open', onOpen)
        ws.off('error', onOpenErr)
        res.resume?.()
        ws.terminate()
        reject(new Error(`Unexpected server response: ${res.statusCode ?? 0}`))
      }

      ws.once('open', onOpen)
      ws.once('error', onOpenErr)
      ws.once('unexpected-response', onUnexpectedResponse)

      ws.on('message', (data, isBinary) => {
        if (this.closed || this.closing) return
        if (isBinary) {
          this.failProtocol(1007, 'INVALID_JSON: binary WebSocket frames are not allowed')
          return
        }
        const text = typeof data === 'string' ? data : data.toString('utf8')
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          this.failProtocol(1007, 'INVALID_JSON: malformed JSON frame')
          return
        }
        const res = validateWireFrame(parsed)
        if (!res.ok || !res.value) {
          this.failProtocol(1008, `INVALID_FRAME: ${res.error ?? 'invalid wire frame'}`)
          return
        }
        for (const handler of this.frameHandlers) {
          try {
            handler(res.value)
          } catch {
            // Isolate frame listener errors from transport loop
          }
        }
      })

      ws.on('close', (_code, reasonBuf) => {
        this.emitClose(reasonBuf ? reasonBuf.toString('utf8') : 'ws-closed')
      })

      ws.on('error', () => {
        // Errors after open are followed by 'close'
      })
    })
  }

  private failProtocol(wsCode: 1007 | 1008, reason: string): void {
    if (this.closed || this.closing) return
    this.closing = true
    const safeReason = truncateCloseReason(reason)
    this.emitClose(safeReason)
    try {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        this.ws.close(wsCode, safeReason)
      }
    } catch {
      try {
        this.ws?.terminate()
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private emitClose(reason?: string) {
    if (this.closed) return
    this.closed = true
    for (const handler of this.closeHandlers) {
      try {
        handler(reason)
      } catch {
        // Ignore listener errors
      }
    }
  }

  async send(frame: WireFrame, _opts?: TransportSendOptions): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WsClientTransport is not open')
    }
    const payload = JSON.stringify(frame)
    await new Promise<void>((resolve, reject) => {
      this.ws?.send(payload, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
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
    const ws = this.ws
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      this.emitClose('closed')
      return
    }
    this.closing = true
    await new Promise<void>((resolve) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          ws.terminate()
        } catch {
          // Ignore terminate errors
        }
        finish()
      }, this.closeTimeoutMs)
      timer.unref?.()

      ws.once('close', finish)
      try {
        ws.close(1000, 'normal closure')
      } catch {
        try {
          ws.terminate()
        } catch {
          // Ignore
        }
        finish()
      }
    })
    this.emitClose('closed')
  }
}
