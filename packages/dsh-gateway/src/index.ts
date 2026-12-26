import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AccessPolicy, AccessRule } from '@workbench/protocol'
import { DeviceCapabilityBus } from './bus.js'
import { DshToolBridge, type AgentToolExposureMode, type DshToolRegistryLike } from './dsh-tool-bridge.js'
import { IrohGatewayBridge, type IrohGatewayConfig } from './iroh-gateway.js'
import { StdioNodeHost, type StdioNodeSpec } from './stdio-host.js'
import { WsGatewayServer, type WsNodeTokenEntry } from './ws-gateway.js'

export interface GatewayPluginConfig {
  wsEnabled?: boolean
  host?: string
  port?: number
  authToken?: string
  adminToken?: string
  nodeTokens?: Record<string, string> | readonly WsNodeTokenEntry[]
  allowedOrigins?: string[]
  allowedHosts?: string[]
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
  host?: string
  port?: number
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

const VALID_QUERY_TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(body))
}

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

function hasTokenInQuery(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl, 'http://dsh.invalid')
    return parsed.searchParams.has('token')
  } catch {
    return /[?&]token(?:=|&|$)/i.test(rawUrl)
  }
}

/**
 * Strict fail-closed owner peer validation:
 * - Requires a non-null plain object `peer`.
 * - If `'principal' in peer` (DSH 0.4.x): requires `peer.principal.kind === 'owner'`.
 * - If `'principal' in peer === false` (DSH 0.3.x compat): requires non-empty string `peer.id`.
 * Rejects `null`, `{}`, `{ foo: 1 }`, `{ principal: null }`, and all non-owner principals.
 */
function isAllowedOwnerPeer(peer: unknown): boolean {
  if (typeof peer !== 'object' || peer === null || Array.isArray(peer)) {
    return false
  }
  if ('principal' in peer) {
    const principal = (peer as { principal?: unknown }).principal
    if (typeof principal !== 'object' || principal === null) return false
    return (principal as { kind?: unknown }).kind === 'owner'
  }
  const id = (peer as { id?: unknown }).id
  return typeof id === 'string' && id.trim().length > 0
}

/**
 * Fail-closed owner admission helper for DSH 0.3.x & 0.4.x HTTP routes.
 * 1) Unconditionally rejects `?token=` in URL query (400 TOKEN_IN_QUERY_FORBIDDEN).
 * 2) When `preVerifiedPeer` is supplied by host `webServer`, validates owner identity fail-closed.
 * 3) Otherwise calls `connection.admit` with full HTTP context and rejects truthy `{ rejection }`,
 *    missing/malformed peer objects, or non-owner principals.
 */
export async function admitOwnerRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  preVerifiedPeer?: unknown,
): Promise<boolean> {
  if (hasTokenInQuery(req.url)) {
    writeJson(res, 400, {
      ok: false,
      code: 'TOKEN_IN_QUERY_FORBIDDEN',
      error: 'Token in URL query string is forbidden',
    })
    return false
  }

  if (preVerifiedPeer !== undefined) {
    if (!isAllowedOwnerPeer(preVerifiedPeer)) {
      writeJson(res, 403, {
        ok: false,
        code: 'FORBIDDEN_NON_OWNER',
        error: 'Forbidden',
      })
      return false
    }
    return true
  }

  if (typeof connection?.admit !== 'function') {
    writeJson(res, 503, {
      ok: false,
      code: 'ADMIT_UNAVAILABLE',
      error: 'admit unavailable (fail-closed)',
    })
    return false
  }

  let normalizedUrl: string
  try {
    normalizedUrl = new URL(req.url ?? '/', 'http://dsh.invalid').href
  } catch {
    writeJson(res, 400, {
      ok: false,
      code: 'INVALID_URL',
      error: 'Invalid request URL',
    })
    return false
  }

  const admission = await connection.admit({
    headers: req.headers,
    method: req.method,
    url: normalizedUrl,
    transport: 'http',
    socket: req.socket,
  })

  if (
    admission === false ||
    admission == null ||
    typeof admission !== 'object' ||
    ('rejection' in admission && Boolean((admission as { rejection?: unknown }).rejection))
  ) {
    const rejectionVal =
      typeof admission === 'object' && admission !== null
        ? (admission as { rejection?: unknown }).rejection
        : undefined
    const status = typeof rejectionVal === 'number' ? rejectionVal : 403
    writeJson(res, status, {
      ok: false,
      code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN_NON_OWNER',
      error: status === 401 ? 'Unauthorized' : 'Forbidden',
    })
    return false
  }

  if (!('peer' in admission) || !isAllowedOwnerPeer((admission as { peer?: unknown }).peer)) {
    writeJson(res, 403, {
      ok: false,
      code: 'FORBIDDEN_NON_OWNER',
      error: 'Forbidden',
    })
    return false
  }

  return true
}

/**
 * Backwards-compatible alias delegating to `admitOwnerRequest`.
 */
export async function admitDshRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  preVerifiedPeer?: unknown,
): Promise<boolean> {
  return admitOwnerRequest(connection, req, res, preVerifiedPeer)
}

function resolveConnection(subCtx: DshCordisContext): DshConnectionLike | undefined {
  try {
    return (subCtx.get?.('connection') ?? subCtx.connection) as DshConnectionLike | undefined
  } catch {
    return undefined
  }
}

function parseOptionalTenantQuery(rawUrl: string | undefined): {
  ok: true
  tenantId?: string
} | {
  ok: false
} {
  let reqUrl: URL
  try {
    reqUrl = new URL(rawUrl ?? '/', 'http://127.0.0.1')
  } catch {
    return { ok: false }
  }
  if (!reqUrl.searchParams.has('tenantId')) {
    return { ok: true, tenantId: undefined }
  }
  const rawTenant = reqUrl.searchParams.get('tenantId') ?? ''
  if (!rawTenant || rawTenant.includes('..') || !VALID_QUERY_TENANT_RE.test(rawTenant)) {
    return { ok: false }
  }
  return { ok: true, tenantId: rawTenant }
}

/**
 * DSH 0.3.x / 0.4.x Cordis plugin entry.
 * Does NOT export top-level `inject` so optional host services never starve headless/CLI profiles.
 */
export function apply(ctx: DshCordisContext, config: GatewayPluginConfig = {}): void {
  const startedAt = Date.now()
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

  const transportErrors: {
    stdio: Record<string, string>
    ws?: string
    iroh?: string
  } = { stdio: {} }

  const stdioHost = new StdioNodeHost(bus)
  const wsServer = config.wsEnabled
    ? new WsGatewayServer(bus, {
        host: config.host,
        port: config.port,
        authToken: config.authToken,
        adminToken: config.adminToken,
        nodeTokens: config.nodeTokens,
        allowedOrigins: config.allowedOrigins,
        allowedHosts: config.allowedHosts,
      })
    : undefined

  for (const spec of config.stdioNodes ?? []) {
    void stdioHost.startNode(spec).catch((err) => {
      transportErrors.stdio[spec.id] = err instanceof Error ? err.message : String(err)
      reportGatewayError(ctx, `stdioHost.startNode(${spec.id})`, err)
    })
  }
  if (wsServer) {
    void wsServer.start().catch((err) => {
      transportErrors.ws = err instanceof Error ? err.message : String(err)
      reportGatewayError(ctx, 'wsServer.start', err)
    })
  }
  const irohBridge = config.iroh?.enabled ? new IrohGatewayBridge(bus, config.iroh) : undefined
  if (irohBridge) {
    void irohBridge.start().catch((err) => {
      transportErrors.iroh = err instanceof Error ? err.message : String(err)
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

    const disposeHealth = subCtx.webServer.register({
      kind: 'exact',
      path: '/api/workbench-gateway/health',
      auth: 'required',
      handler: async (req, res, peer) => {
        const admitted = await admitOwnerRequest(resolveConnection(subCtx), req, res, peer)
        if (!admitted) return

        const connectedNodes = bus.listNodes()
        const byTransport: Record<string, number> = {}
        for (const node of connectedNodes) {
          byTransport[node.transportKind] = (byTransport[node.transportKind] ?? 0) + 1
        }
        const irohStatus = irohBridge?.getStatus()
        const irohError = irohStatus?.error ?? transportErrors.iroh

        writeJson(res, 200, {
          ok: true,
          uptimeMs: Math.max(0, Date.now() - startedAt),
          registryVersion: bus.registryVersion,
          nodes: {
            total: connectedNodes.length,
            byTransport,
          },
          transports: {
            stdio: {
              configured: (config.stdioNodes ?? []).length,
              errors: { ...transportErrors.stdio },
            },
            ws: {
              enabled: Boolean(wsServer),
              port: wsServer?.port ?? null,
              ...(transportErrors.ws ? { error: transportErrors.ws } : {}),
            },
            iroh: irohBridge
              ? {
                  enabled: true,
                  ready: Boolean(irohStatus?.endpointId),
                  ...(irohError ? { error: irohError } : {}),
                }
              : { enabled: false },
          },
        })
      },
    })

    const disposeNodes = subCtx.webServer.register({
      kind: 'prefix',
      path: '/api/workbench-gateway/nodes',
      auth: 'required',
      handler: async (req, res, peer) => {
        const admitted = await admitOwnerRequest(resolveConnection(subCtx), req, res, peer)
        if (!admitted) return

        const tenantQuery = parseOptionalTenantQuery(req.url)
        if (!tenantQuery.ok) {
          writeJson(res, 400, {
            ok: false,
            code: 'INVALID_TENANT_ID',
            error: 'Invalid tenantId query parameter',
          })
          return
        }

        const etag = `"v${bus.registryVersion}"`
        if (req.headers?.['if-none-match'] === etag && !irohBridge) {
          res.writeHead(304, {
            'Cache-Control': 'no-store',
            ETag: etag,
          })
          res.end()
          return
        }

        const body: Record<string, unknown> = {
          ok: true,
          nodes: bus.listNodes(tenantQuery.tenantId),
        }
        if (irohBridge) {
          body.iroh = irohBridge.getStatus()
        }
        writeJson(res, 200, body, { ETag: etag })
      },
    })

    subCtx.effect?.(() => () => {
      disposeHealth()
      disposeNodes()
    })
  })
}

export * from './bus.js'
export * from './bus-state-events.js'
export * from './tenant-scope.js'
export * from './tenant-web-manager.js'
export * from './stdio-host.js'
export * from './ws-gateway.js'
export * from './iroh-gateway.js'
export * from './dsh-tool-bridge.js'
