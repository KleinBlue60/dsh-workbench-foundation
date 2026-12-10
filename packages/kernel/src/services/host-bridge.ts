import type { IncomingMessage } from 'node:http'
import { Context, Service } from 'cordis'
import type { WebSocket } from 'ws'
import {
  HOST_BRIDGE_PROTOCOL_VERSION,
  type HostBridgeAuthHandshake,
  type HostBridgeCapabilities,
  type HostBridgeEventFrame,
  type HostBridgeEventTopic,
  type HostBridgeRpcMethod,
  type HostBridgeRpcRequest,
  type HostBridgeRpcResponse,
  type HostBridgeWireFrame,
} from '@workbench/shared'
import './auth-pairing.js'
import './server.js'
import './logger.js'

declare module 'cordis' {
  interface Context {
    hostBridge: HostBridgeService
  }
}

export class HostBridgeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'HostBridgeError'
    this.code = code
  }
}

export interface HostBridgeTransport {
  send(frame: HostBridgeRpcRequest): void
  onMessage(handler: (frame: HostBridgeRpcResponse | HostBridgeEventFrame) => void): () => void
  onClose?(handler: () => void): () => void
  close?(): void
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export type HostBridgeEventHandler<T = unknown> = (payload: T) => void
export type HostBridgeConnectionHandler = (connected: boolean, capabilities?: HostBridgeCapabilities) => void

/**
 * Kernel-side endpoint of `HostBridgeProtocol` (`comp-host-bridge`).
 *
 * Accepts authenticated WebSocket connections from DSH Host's `comp-dsh-host-proxy`
 * on `/host-bridge` (or an attached in-process transport in unit tests), verifies the
 * 256-bit launch token during both HTTP upgrade and `host-bridge:hello` handshake,
 * and exposes typed RPC + event streaming without leaking DSH concepts into the kernel.
 */
export class HostBridgeService extends Service {
  static inject = ['server', 'authPairing', 'workbenchLogger']

  private activeSocket: WebSocket | null = null
  private activeTransport: HostBridgeTransport | null = null
  private transportDisposers: Array<() => void> = []
  private authenticated = false
  private capabilities: HostBridgeCapabilities | null = null
  private reqSeq = 0
  private pendingCalls = new Map<string, PendingCall>()
  private eventHandlers = new Map<HostBridgeEventTopic, Set<HostBridgeEventHandler>>()
  private connectionHandlers = new Set<HostBridgeConnectionHandler>()

  constructor(ctx: Context) {
    super(ctx, 'hostBridge')

    ctx.server.onHostBridgeConnection((socket, req) => this.handleWsConnection(socket, req))

    ctx.effect(() => () => this.disposeConnections(), 'hostBridge.dispose()')
  }

  isConnected(): boolean {
    return this.authenticated && (this.activeSocket?.readyState === 1 || this.activeTransport !== null)
  }

  getCapabilities(): HostBridgeCapabilities | null {
    return this.capabilities ? { ...this.capabilities, availableSlots: [...this.capabilities.availableSlots] } : null
  }

  onEvent<T = unknown>(topic: HostBridgeEventTopic, handler: HostBridgeEventHandler<T>): () => void {
    return this.ctx.effect(() => {
      let set = this.eventHandlers.get(topic)
      if (!set) {
        set = new Set()
        this.eventHandlers.set(topic, set)
      }
      const wrapped = handler as HostBridgeEventHandler
      set.add(wrapped)
      return () => {
        set?.delete(wrapped)
      }
    }, `hostBridge.onEvent(${topic})`)
  }

  onConnectionChange(handler: HostBridgeConnectionHandler): () => void {
    return this.ctx.effect(() => {
      this.connectionHandlers.add(handler)
      return () => {
        this.connectionHandlers.delete(handler)
      }
    }, 'hostBridge.onConnectionChange()')
  }

  /**
   * Attach an in-process transport (used in deterministic tests without spawning DSH Electron).
   */
  attachTransport(transport: HostBridgeTransport, capabilities: HostBridgeCapabilities): () => void {
    this.teardownActiveConnection('Replaced by new host bridge transport')
    this.activeTransport = transport
    this.authenticated = true
    this.capabilities = { ...capabilities, availableSlots: [...capabilities.availableSlots] }

    const offMsg = transport.onMessage((frame) => {
      if (frame.type === 'host-bridge:res') {
        this.resolvePendingCall(frame)
      } else if (frame.type === 'host-bridge:event') {
        this.dispatchEvent(frame.event, frame.payload)
      }
    })
    this.transportDisposers.push(offMsg)
    if (transport.onClose) {
      this.transportDisposers.push(
        transport.onClose(() => {
          if (this.activeTransport === transport) {
            this.teardownActiveConnection('Host bridge transport closed')
          }
        }),
      )
    }
    this.notifyConnectionChange(true)

    return () => {
      if (this.activeTransport === transport) {
        this.teardownActiveConnection('Host bridge transport detached')
      }
    }
  }

  async call<P = unknown, R = unknown>(
    method: HostBridgeRpcMethod,
    params?: P,
    timeoutMs = 15000,
  ): Promise<R> {
    if (!this.isConnected()) {
      throw new HostBridgeError(
        'HOST_BRIDGE_DISCONNECTED',
        `Cannot invoke "${method}": DSH host bridge is not connected`,
      )
    }

    const id = `hb_${++this.reqSeq}_${Date.now()}`
    const frame: HostBridgeRpcRequest<P> = {
      type: 'host-bridge:req',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }

    return await new Promise<R>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        if (this.pendingCalls.delete(id)) {
          rejectCall(new HostBridgeError('HOST_BRIDGE_TIMEOUT', `HostBridge RPC "${method}" timed out`))
        }
      }, timeoutMs)
      timer.unref?.()

      this.pendingCalls.set(id, {
        resolve: resolveCall as (v: unknown) => void,
        reject: rejectCall,
        timer,
      })

      try {
        if (this.activeTransport) {
          this.activeTransport.send(frame)
        } else if (this.activeSocket && this.activeSocket.readyState === 1) {
          this.activeSocket.send(JSON.stringify(frame))
        } else {
          throw new HostBridgeError('HOST_BRIDGE_DISCONNECTED', 'Host bridge socket not open')
        }
      } catch (err) {
        clearTimeout(timer)
        this.pendingCalls.delete(id)
        rejectCall(err instanceof Error ? err : new HostBridgeError('HOST_BRIDGE_SEND_FAILED', String(err)))
      }
    })
  }

  private handleWsConnection(socket: WebSocket, _req: IncomingMessage): void {
    let localAuth = false

    const sendFrame = (frame: HostBridgeWireFrame) => {
      if (socket.readyState !== 1) return
      try {
        socket.send(JSON.stringify(frame))
      } catch {
        // Ignore send errors on closing sockets
      }
    }

    const authDeadline = setTimeout(() => {
      if (!localAuth) {
        try {
          socket.close(1008, 'Handshake timeout')
        } catch {}
      }
    }, 5000)
    authDeadline.unref?.()

    socket.on('message', (raw) => {
      let frame: HostBridgeWireFrame
      try {
        frame = JSON.parse(raw.toString()) as HostBridgeWireFrame
      } catch {
        return
      }
      if (!frame || typeof frame !== 'object') return

      if (!localAuth) {
        if (frame.type !== 'host-bridge:hello') {
          sendFrame({
            type: 'host-bridge:hello-ack',
            ok: false,
            protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
            error: 'HANDSHAKE_REQUIRED',
          })
          socket.close(1008, 'Handshake required')
          return
        }
        const handshake = frame.handshake as HostBridgeAuthHandshake | undefined
        if (!handshake || !this.ctx.authPairing.isTokenValid(handshake.token)) {
          sendFrame({
            type: 'host-bridge:hello-ack',
            ok: false,
            protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
            error: 'UNAUTHORIZED',
          })
          socket.close(1008, 'Invalid launch token')
          return
        }
        clearTimeout(authDeadline)
        localAuth = true
        this.teardownActiveConnection('Replaced by newer DSH host bridge connection')
        this.activeSocket = socket
        this.authenticated = true
        this.capabilities = handshake.hostCapabilities
          ? {
              ...handshake.hostCapabilities,
              availableSlots: [...(handshake.hostCapabilities.availableSlots ?? [])],
            }
          : {
              hasPermissionPresets: false,
              hasWorktrees: false,
              hasVoiceInput: false,
              availableSlots: [],
            }
        sendFrame({
          type: 'host-bridge:hello-ack',
          ok: true,
          protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
        })
        this.ctx.workbenchLogger.info('host-bridge', 'DSH host proxy connected and authenticated')
        this.notifyConnectionChange(true)
        return
      }

      if (this.activeSocket !== socket) return
      if (frame.type === 'host-bridge:res') {
        this.resolvePendingCall(frame)
      } else if (frame.type === 'host-bridge:event') {
        this.dispatchEvent(frame.event, frame.payload)
      }
    })

    socket.on('close', () => {
      clearTimeout(authDeadline)
      if (this.activeSocket === socket) {
        this.teardownActiveConnection('DSH host bridge disconnected')
      }
    })

    socket.on('error', (err) => {
      this.ctx.workbenchLogger.warn('host-bridge', `Host bridge socket error: ${err.message}`)
    })
  }

  private resolvePendingCall(frame: HostBridgeRpcResponse): void {
    const pending = this.pendingCalls.get(frame.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingCalls.delete(frame.id)
    if (frame.ok) {
      pending.resolve(frame.data)
    } else {
      pending.reject(
        new HostBridgeError(
          frame.error?.code || 'HOST_BRIDGE_ERROR',
          frame.error?.message || 'HostBridge RPC failed',
        ),
      )
    }
  }

  private dispatchEvent(topic: HostBridgeEventTopic, payload: unknown): void {
    const handlers = this.eventHandlers.get(topic)
    if (!handlers?.size) return
    for (const handler of [...handlers]) {
      try {
        handler(payload)
      } catch (err) {
        this.ctx.workbenchLogger.warn('host-bridge', `Listener error on "${topic}"`, {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  private notifyConnectionChange(connected: boolean): void {
    const caps = connected ? this.getCapabilities() ?? undefined : undefined
    for (const handler of [...this.connectionHandlers]) {
      try {
        handler(connected, caps)
      } catch {
        // Isolate listeners
      }
    }
  }

  private teardownActiveConnection(reason: string): void {
    const wasConnected = this.authenticated
    this.authenticated = false
    this.capabilities = null

    for (const off of this.transportDisposers) {
      try {
        off()
      } catch {}
    }
    this.transportDisposers = []

    const prevTransport = this.activeTransport
    this.activeTransport = null
    if (prevTransport?.close) {
      try {
        prevTransport.close()
      } catch {}
    }

    const prevSocket = this.activeSocket
    this.activeSocket = null
    if (prevSocket) {
      try {
        prevSocket.close()
      } catch {}
    }

    for (const [id, pending] of this.pendingCalls.entries()) {
      clearTimeout(pending.timer)
      this.pendingCalls.delete(id)
      pending.reject(new HostBridgeError('HOST_BRIDGE_DISCONNECTED', reason))
    }

    if (wasConnected) {
      this.notifyConnectionChange(false)
    }
  }

  private disposeConnections(): void {
    this.teardownActiveConnection('Kernel shutting down')
    this.eventHandlers.clear()
    this.connectionHandlers.clear()
  }
}
