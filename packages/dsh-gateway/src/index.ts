import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AccessPolicy, AccessRule } from '@workbench/protocol'
import { DeviceCapabilityBus } from './bus.js'
import { DshToolBridge, type AgentToolExposureMode, type DshToolRegistryLike } from './dsh-tool-bridge.js'
import { IrohGatewayBridge, type IrohGatewayConfig } from './iroh-gateway.js'
import { StdioNodeHost, type StdioNodeSpec } from './stdio-host.js'
import { WsGatewayServer } from './ws-gateway.js'

export interface GatewayPluginConfig {
  wsEnabled?: boolean
  host?: string
  port?: number
  authToken?: string
  allowedOrigins?: string[]
  agentToolMode?: AgentToolExposureMode
  accessRules?: AccessRule[]
  stdioNodes?: StdioNodeSpec[]
  iroh?: IrohGatewayConfig
}

export interface DshConnectionLike {
  admit?: (req: {
    headers: IncomingMessage['headers']
    method?: string
    url?: string
    transport?: string
    socket?: unknown
  }) => Promise<unknown> | unknown
}

export interface DshWebServerLike {
  register: (opts: {
    kind: 'prefix' | 'exact'
    path: string
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
  }) => () => void
}

export interface DshLoggerLike {
  error?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  info?: (...args: unknown[]) => void
}

export interface DshCordisContext {
  deviceBus?: DeviceCapabilityBus
  tools?: DshToolRegistryLike
  connection?: DshConnectionLike
  webServer?: DshWebServerLike
  get?: (name: string) => unknown
  logger?: ((scope?: string) => DshLoggerLike) | DshLoggerLike
  provide?: (name: string, value: unknown) => void
  inject: (deps: string[], callback: (subCtx: DshCordisContext) => void) => void
  effect?: (factory: () => () => void) => void
}

export const name = 'workbench-device-gateway'

function reportGatewayError(ctx: DshCordisContext, scope: string, err: unknown): void {
  const message = `[${name}] ${scope} failed:`
  try {
    if (typeof ctx.logger === 'function') {
      const scoped = ctx.logger(name)
      if (typeof scoped?.error === 'function') {
        scoped.error(message, err)
        return
      }
      const directError = (ctx.logger as unknown as DshLoggerLike).error
      if (typeof directError === 'function') {
        directError.call(ctx.logger, message, err)
        return
      }
    } else if (typeof ctx.logger?.error === 'function') {
      ctx.logger.error(message, err)
      return
    }
  } catch {
    // Fall through to console.error if host logger throws
  }
  console.error(message, err)
}

function isNonOwnerPeer(peer: unknown): boolean {
  if (typeof peer !== 'object' || peer === null || !('principal' in peer)) return false
  const principal = (peer as { principal?: unknown }).principal
  if (typeof principal !== 'object' || principal === null) return true
  return (principal as { kind?: unknown }).kind !== 'owner'
}

/**
 * Fail-closed DSH connection admission helper.
 * Rejects `{ rejection: 401 | 403 }` (truthy object trap!), `false`, `null`, missing `admit`,
 * or non-owner principals (`dsh 0.4.x` multi-principal remote access).
 */
export async function admitDshRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (typeof connection?.admit !== 'function') {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'admit unavailable (fail-closed)' }))
    return false
  }

  const admission = await connection.admit({
    headers: req.headers,
    method: req.method,
    url: req.url,
    transport: 'http',
    socket: req.socket,
  })
  if (
    admission === false ||
    admission == null ||
    (typeof admission === 'object' && 'rejection' in admission && Boolean((admission as { rejection?: unknown }).rejection))
  ) {
    const rejectionVal =
      typeof admission === 'object' && admission !== null
        ? (admission as { rejection?: unknown }).rejection
        : undefined
    const status = typeof rejectionVal === 'number' ? rejectionVal : 403
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: status === 401 ? 'Unauthorized' : 'Forbidden' }))
    return false
  }
  if (typeof admission === 'object' && 'peer' in admission && isNonOwnerPeer((admission as { peer?: unknown }).peer)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'Forbidden' }))
    return false
  }

  return true
}

/**
 * DSH 0.3.0 Cordis plugin entry.
 * Does NOT export top-level `inject` so optional host services never starve headless/CLI profiles.
 */
export function apply(ctx: DshCordisContext, config: GatewayPluginConfig = {}): void {
  const policy: AccessPolicy = {
    rules: config.accessRules ?? [],
    allowWildcardAll: false,
  }
  const bus = new DeviceCapabilityBus({ policy })
  if (typeof ctx.provide === 'function') {
    ctx.provide('deviceBus', bus)
  } else {
    ctx.deviceBus = bus
  }

  const stdioHost = new StdioNodeHost(bus)
  const wsServer = config.wsEnabled
    ? new WsGatewayServer(bus, {
        host: config.host,
        port: config.port,
        authToken: config.authToken,
        allowedOrigins: config.allowedOrigins,
      })
    : undefined

  for (const spec of config.stdioNodes ?? []) {
    void stdioHost.startNode(spec).catch(() => {
      // Node startup errors are isolated to that node
    })
  }
  if (wsServer) {
    void wsServer.start().catch(() => {})
  }
  const irohBridge = config.iroh?.enabled ? new IrohGatewayBridge(bus, config.iroh) : undefined
  if (irohBridge) {
    void irohBridge.start().catch((err) => {
      reportGatewayError(ctx, 'irohBridge.start', err)
    })
  }

  ctx.effect?.(() => () => {
    void stdioHost.stopAll()
    void wsServer?.stop()
    void irohBridge?.stop()
    void bus.dispose()
  })

  ctx.inject(['tools'], (subCtx) => {
    if (!subCtx.tools) return
    const bridge = new DshToolBridge(bus, subCtx.tools, config.agentToolMode ?? 'lazy')
    const dispose = bridge.start()
    subCtx.effect?.(() => dispose)
  })

  ctx.inject(['webServer', 'connection', 'connection.authentication'], (subCtx) => {
    if (!subCtx.webServer) return
    const dispose = subCtx.webServer.register({
      kind: 'prefix',
      path: '/api/workbench-gateway/nodes',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer !== undefined) {
          if (isNonOwnerPeer(peer)) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'Forbidden' }))
            return
          }
        } else {
          let conn: DshConnectionLike | undefined
          try {
            conn = (subCtx.get?.('connection') ?? subCtx.connection) as DshConnectionLike | undefined
          } catch {
            conn = undefined
          }
          const admitted = await admitDshRequest(conn, req, res)
          if (!admitted) return
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        const tenantParam = reqUrl.searchParams.get('tenantId') ?? undefined
        const body: Record<string, unknown> = { ok: true, nodes: bus.listNodes(tenantParam) }
        if (irohBridge) {
          body.iroh = irohBridge.getStatus()
        }
        res.end(JSON.stringify(body))
      },
    })
    subCtx.effect?.(() => dispose)
  })
}

export * from './bus.js'
export * from './tenant-scope.js'
export * from './tenant-web-manager.js'
export * from './stdio-host.js'
export * from './ws-gateway.js'
export * from './iroh-gateway.js'
export * from './dsh-tool-bridge.js'
