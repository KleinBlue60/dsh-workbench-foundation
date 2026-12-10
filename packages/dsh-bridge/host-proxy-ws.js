/**
 * Authenticated WebSocket tunnel connecting DSH Host (`comp-dsh-host-proxy`) to
 * the independent Kernel process (`HostBridgeService` at `/host-bridge`).
 *
 * Uses Node >= 22 built-in `WebSocket` with `wb-token.<launchToken>` subprotocol
 * (NEVER puts launch tokens in URL query strings).
 */

const WS_OPEN = 1

/**
 * @param {{
 *   getTarget: () => { host?: string, port?: number, token?: string } | null,
 *   getCapabilities: () => import('@workbench/shared').HostBridgeCapabilities,
 *   onRequest: (method: import('@workbench/shared').HostBridgeRpcMethod, params: any) => Promise<unknown>,
 *   onHandshakeAck?: (frame: import('@workbench/shared').HostBridgeHelloAckFrame) => void,
 *   log?: { info?: (...args: any[]) => void, warn?: (...args: any[]) => void, error?: (...args: any[]) => void },
 *   WebSocketImpl?: typeof WebSocket,
 * }} options
 */
export function createHostBridgeTunnel({
  getTarget,
  getCapabilities,
  onRequest,
  onHandshakeAck,
  log,
  WebSocketImpl = globalThis.WebSocket,
}) {
  let socket = null
  let authenticated = false
  let disposed = false
  let reconnectTimer = null
  let attempt = 0

  function clearReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer) return
    const target = getTarget()
    if (!target || !target.token) return
    const delay = Math.min(3000, 150 * Math.pow(1.6, Math.min(attempt, 6)))
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void connect()
    }, delay)
    reconnectTimer.unref?.()
  }

  function closeSocket() {
    authenticated = false
    clearReconnect()
    const current = socket
    socket = null
    if (current) {
      try {
        current.close()
      } catch {}
    }
  }

  /** @param {import('@workbench/shared').HostBridgeWireFrame} frame */
  function sendJson(frame) {
    if (!socket || socket.readyState !== WS_OPEN) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  async function handleIncoming(rawData) {
    let frame
    try {
      const text = typeof rawData === 'string' ? rawData : String(rawData)
      frame = JSON.parse(text)
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return

    if (frame.type === 'host-bridge:hello-ack') {
      if (frame.ok) {
        authenticated = true
        attempt = 0
        try {
          onHandshakeAck?.(frame)
        } catch {}
      } else {
        authenticated = false
        log?.warn?.(`host-bridge handshake rejected: ${frame.error || 'unknown'}`)
        closeSocket()
      }
      return
    }

    if (frame.type === 'host-bridge:req' && typeof frame.id === 'string' && frame.method) {
      try {
        const data = await onRequest(frame.method, frame.params)
        sendJson({
          type: 'host-bridge:res',
          id: frame.id,
          ok: true,
          data,
        })
      } catch (err) {
        const code = typeof err?.code === 'string' ? err.code : 'HOST_BRIDGE_ERROR'
        const message = err instanceof Error ? err.message : String(err)
        sendJson({
          type: 'host-bridge:res',
          id: frame.id,
          ok: false,
          error: { code, message },
        })
      }
    }
  }

  function connect() {
    if (disposed) return
    const target = getTarget()
    if (!target || !target.token || !target.host || !target.port) return
    const launchToken = target.token
    if (typeof WebSocketImpl !== 'function') {
      log?.warn?.('global WebSocket unavailable; host-bridge tunnel skipped')
      return
    }

    closeSocket()
    const wsUrl = `ws://${target.host}:${target.port}/host-bridge`
    let ws
    try {
      ws = new WebSocketImpl(wsUrl, ['workbench.v1', `wb-token.${launchToken}`])
    } catch (err) {
      log?.warn?.('failed to open host-bridge WS', err?.message || err)
      scheduleReconnect()
      return
    }
    socket = ws

    ws.addEventListener('open', () => {
      if (socket !== ws || disposed) {
        try {
          ws.close()
        } catch {}
        return
      }
      sendJson({
        type: 'host-bridge:hello',
        handshake: {
          token: launchToken,
          hostCapabilities: getCapabilities(),
        },
      })
    })

    ws.addEventListener('message', (ev) => {
      if (socket !== ws || disposed) return
      void handleIncoming(ev?.data)
    })

    ws.addEventListener('close', () => {
      if (socket === ws) {
        socket = null
        authenticated = false
        scheduleReconnect()
      }
    })

    ws.addEventListener('error', () => {
      // close event handles cleanup and reconnect
    })
  }

  /**
   * @param {import('@workbench/shared').HostBridgeEventTopic} event
   * @param {unknown} payload
   */
  function emitEvent(event, payload) {
    if (!authenticated || disposed) return false
    return sendJson({
      type: 'host-bridge:event',
      event,
      payload,
    })
  }

  function dispose() {
    disposed = true
    closeSocket()
  }

  return {
    connect,
    disconnect: closeSocket,
    emitEvent,
    dispose,
    isAuthenticated: () => authenticated,
  }
}
