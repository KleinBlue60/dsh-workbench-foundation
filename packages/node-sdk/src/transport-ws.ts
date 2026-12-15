import WebSocket from 'ws'
import { validateWireFrame, type TransportChannel, type WireFrame } from '@workbench/protocol'

export interface WsClientTransportOptions {
  url: string
  authToken?: string
  useSubprotocolAuth?: boolean
  maxPayloadBytes?: number
  origin?: string
}

const DEFAULT_MAX_PAYLOAD = 4 * 1024 * 1024

/**
 * Authenticated WebSocket TransportChannel for remote nodes and cross-process links.
 * Auth token is passed via Authorization Bearer header or wb-token.<token> subprotocol (NEVER URL query).
 */
export class WsClientTransport implements TransportChannel {
  readonly kind = 'websocket'

  private readonly url: string
  private readonly authToken?: string
  private readonly useSubprotocolAuth: boolean
  private readonly maxPayloadBytes: number
  private readonly origin?: string
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private ws?: WebSocket
  private closed = false

  constructor(options: WsClientTransportOptions) {
    const parsedUrl = new URL(options.url)
    if (parsedUrl.searchParams.has('token')) {
      throw new Error('TOKEN_IN_QUERY_FORBIDDEN: pass authToken via options.authToken, not URL query')
    }
    this.url = options.url
    this.authToken = options.authToken
    this.useSubprotocolAuth = Boolean(options.useSubprotocolAuth)
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD
    this.origin = options.origin
  }

  async open(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return

    const headers: Record<string, string> = {}
    const protocols: string[] = []

    if (this.authToken) {
      if (this.useSubprotocolAuth) {
        protocols.push(`wb-token.${this.authToken}`)
      } else {
        headers.Authorization = `Bearer ${this.authToken}`
      }
    }
    if (this.origin) {
      headers.Origin = this.origin
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url, protocols.length > 0 ? protocols : undefined, {
        headers,
        maxPayload: this.maxPayloadBytes,
      })
      this.ws = ws

      const onOpen = () => {
        ws.off('error', onOpenErr)
        resolve()
      }
      const onOpenErr = (err: Error) => {
        ws.off('open', onOpen)
        reject(err)
      }

      ws.once('open', onOpen)
      ws.once('error', onOpenErr)

      ws.on('message', (data) => {
        const text = typeof data === 'string' ? data : data.toString('utf8')
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          return
        }
        const res = validateWireFrame(parsed)
        if (!res.ok || !res.value) return
        for (const handler of this.frameHandlers) {
          handler(res.value)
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

  async send(frame: WireFrame): Promise<void> {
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
    if (!this.ws) {
      this.emitClose('closed')
      return
    }
    if (this.ws.readyState === WebSocket.CLOSED) {
      this.emitClose('closed')
      return
    }
    await new Promise<void>((resolve) => {
      this.ws?.once('close', () => resolve())
      this.ws?.close(1000, 'normal closure')
    })
    this.emitClose('closed')
  }
}
