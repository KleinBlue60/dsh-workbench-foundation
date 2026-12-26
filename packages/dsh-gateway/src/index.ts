import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createPhysicalSafetyGuard,
  formatEstopScopeKey,
  type AccessPolicy,
  type AccessRule,
  type ApprovalLedgerPort,
  type EstopLatchRecord,
  type EstopScope,
  type EstopStorePort,
  type PhysicalSafetyConfig,
  type PhysicalSafetyController,
} from '@workbench/protocol'
import { DeviceCapabilityBus } from './bus.js'
import type { BusStreamRouterOptions } from './bus-stream-router.js'
import type { BusLivenessMonitorOptions } from './bus-watchdog.js'
import { attachDshPreExecuteHooks, type DshPreExecuteListener } from './dsh-pre-execute.js'
import { DshToolBridge, type AgentToolExposureMode, type DshToolRegistryLike } from './dsh-tool-bridge.js'
import { registerIrohPairingRoutes } from './http-pairing-routes.js'
import { IrohGatewayBridge, type IrohGatewayConfig } from './iroh-gateway.js'
import { IrohPairingStore } from './iroh-pairing-store.js'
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
  irohPairingDshHome?: string
  physicalSafety?: PhysicalSafetyConfig | PhysicalSafetyController
  requireDurableLedger?: boolean
  streamBackpressure?: BusStreamRouterOptions
  liveness?: BusLivenessMonitorOptions
}

export interface DshConnectionLike {
  admit?: (req: { headers: IncomingMessage['headers']; method?: string; url?: string; transport?: string; socket?: unknown }) => Promise<unknown> | unknown
}

export interface DshWebServerLike {
  host?: string
  port?: number
  register: (opts: { kind: 'prefix' | 'exact'; path: string; auth?: 'required' | 'anonymous' | 'deny'; handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void }) => () => void
}

export interface DshLoggerLike { error?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void }

export interface DshCordisContext {
  deviceBus?: DeviceCapabilityBus
  tools?: DshToolRegistryLike
  connection?: DshConnectionLike
  webServer?: DshWebServerLike
  approvalLedger?: ApprovalLedgerPort
  estopStore?: EstopStorePort
  on?: (event: 'tools/pre-execute', listener: DshPreExecuteListener) => (() => void) | void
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
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders })
  res.end(JSON.stringify(body))
}

function reportGatewayError(ctx: DshCordisContext, scope: string, err: unknown): void {
  const msg = `[${name}] ${scope} failed:`
  try {
    if (typeof ctx.logger === 'function') {
      const scoped = ctx.logger(name)
      if (typeof scoped?.error === 'function') return void scoped.error(msg, err)
      const direct = (ctx.logger as unknown as DshLoggerLike).error
      if (typeof direct === 'function') return void direct.call(ctx.logger, msg, err)
    } else if (typeof ctx.logger?.error === 'function') {
      return void ctx.logger.error(msg, err)
    }
  } catch {
    // Fall through to console.error
  }
  console.error(msg, err)
}

function hasTokenInQuery(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    for (const key of new URL(rawUrl, 'http://dsh.invalid').searchParams.keys()) {
      if (key.toLowerCase() === 'token') return true
    }
    return false
  } catch {
    return /[?&]token(?:=|&|$)/i.test(rawUrl)
  }
}

/** Fail-closed owner peer validation (DSH 0.4.x `principal.kind === 'owner'`, 0.3.x non-empty `peer.id`). */
function isAllowedOwnerPeer(peer: unknown): boolean {
  if (typeof peer !== 'object' || peer === null || Array.isArray(peer)) return false
  if ('principal' in peer) {
    const principal = (peer as { principal?: unknown }).principal
    return typeof principal === 'object' && principal !== null && (principal as { kind?: unknown }).kind === 'owner'
  }
  const id = (peer as { id?: unknown }).id
  return typeof id === 'string' && id.trim().length > 0
}

export async function admitOwnerRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  preVerifiedPeer?: unknown,
): Promise<boolean> {
  if (hasTokenInQuery(req.url)) {
    writeJson(res, 400, { ok: false, code: 'TOKEN_IN_QUERY_FORBIDDEN', error: 'Token in URL query string is forbidden' })
    return false
  }
  if (preVerifiedPeer !== undefined) {
    if (!isAllowedOwnerPeer(preVerifiedPeer)) {
      writeJson(res, 403, { ok: false, code: 'FORBIDDEN_NON_OWNER', error: 'Forbidden' })
      return false
    }
    return true
  }
  if (typeof connection?.admit !== 'function') {
    writeJson(res, 503, { ok: false, code: 'ADMIT_UNAVAILABLE', error: 'admit unavailable (fail-closed)' })
    return false
  }

  let normalizedUrl: string
  try {
    normalizedUrl = new URL(req.url ?? '/', 'http://dsh.invalid').href
  } catch {
    writeJson(res, 400, { ok: false, code: 'INVALID_URL', error: 'Invalid request URL' })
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
    admission === false || admission == null || typeof admission !== 'object' ||
    ('rejection' in admission && Boolean((admission as { rejection?: unknown }).rejection))
  ) {
    const rej = typeof admission === 'object' && admission !== null ? (admission as { rejection?: unknown }).rejection : undefined
    const status = typeof rej === 'number' ? rej : 403
    writeJson(res, status, {
      ok: false,
      code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN_NON_OWNER',
      error: status === 401 ? 'Unauthorized' : 'Forbidden',
    })
    return false
  }
  if (!('peer' in admission) || !isAllowedOwnerPeer((admission as { peer?: unknown }).peer)) {
    writeJson(res, 403, { ok: false, code: 'FORBIDDEN_NON_OWNER', error: 'Forbidden' })
    return false
  }
  return true
}

export async function admitDshRequest(
  connection: DshConnectionLike | undefined, req: IncomingMessage, res: ServerResponse, preVerifiedPeer?: unknown,
): Promise<boolean> { return admitOwnerRequest(connection, req, res, preVerifiedPeer) }

function resolveService<T>(subCtx: DshCordisContext, key: 'connection' | 'approvalLedger' | 'estopStore'): T | undefined {
  try { return (subCtx.get?.(key) ?? subCtx[key]) as T | undefined } catch { return undefined }
}

function parseOptionalTenantQuery(rawUrl: string | undefined): { ok: true; tenantId?: string } | { ok: false } {
  let reqUrl: URL
  try { reqUrl = new URL(rawUrl ?? '/', 'http://127.0.0.1') } catch { return { ok: false } }
  if (!reqUrl.searchParams.has('tenantId')) return { ok: true, tenantId: undefined }
  const rawTenant = reqUrl.searchParams.get('tenantId') ?? ''
  return !rawTenant || rawTenant.includes('..') || !VALID_QUERY_TENANT_RE.test(rawTenant) ? { ok: false } : { ok: true, tenantId: rawTenant }
}

function isSafetyController(v: PhysicalSafetyConfig | PhysicalSafetyController): v is PhysicalSafetyController {
  return 'guard' in v && typeof v.guard === 'function'
}

/**
 * DSH 0.3.x / 0.4.x Cordis plugin entry.
 * NEVER exports top-level `inject` so optional host services never starve headless/CLI profiles.
 */
export function apply(ctx: DshCordisContext, config: GatewayPluginConfig = {}): void {
  const startedAt = Date.now()
  const policy: AccessPolicy = { rules: config.accessRules ?? [], allowWildcardAll: false }

  let injectedLedger: ApprovalLedgerPort | undefined
  let injectedEstopStore: EstopStorePort | undefined
  const pendingMemoryLatches = new Map<
    string,
    { scope?: EstopScope; reason: string; latchedBy: string; nowMs: number }
  >()

  const delegatedEstopStore: EstopStorePort = {
    latch: (input) => {
      if (injectedEstopStore) return injectedEstopStore.latch(input)
      const scopeKey = formatEstopScopeKey(input.scope)
      const nowMs = input.nowMs ?? Date.now()
      pendingMemoryLatches.set(scopeKey, {
        scope: input.scope,
        reason: input.reason,
        latchedBy: input.latchedBy,
        nowMs,
      })
      return {
        scopeKey,
        tenantId: input.scope?.tenantId ?? 'default',
        nodeId: input.scope?.nodeId ?? null,
        latched: true,
        reason: input.reason,
        latchedBy: input.latchedBy,
        latchedAtMs: nowMs,
      }
    },
    reset: (input) => {
      if (injectedEstopStore) return injectedEstopStore.reset(input)
      const scopeKey = formatEstopScopeKey(input.scope)
      const existing = pendingMemoryLatches.get(scopeKey)
      if (!existing) return null
      pendingMemoryLatches.delete(scopeKey)
      return {
        scopeKey,
        tenantId: existing.scope?.tenantId ?? 'default',
        nodeId: existing.scope?.nodeId ?? null,
        latched: false,
        reason: existing.reason,
        latchedBy: existing.latchedBy,
        latchedAtMs: existing.nowMs,
        resetBy: input.resetBy,
        resetAtMs: input.nowMs ?? Date.now(),
      }
    },
    isLatched: (scope) => {
      if (injectedEstopStore) return injectedEstopStore.isLatched(scope)
      if (pendingMemoryLatches.has('global')) return true
      if (
        scope?.tenantId !== undefined &&
        pendingMemoryLatches.has(formatEstopScopeKey({ tenantId: scope.tenantId }))
      ) {
        return true
      }
      return pendingMemoryLatches.has(formatEstopScopeKey(scope))
    },
    listActiveLatches: (tenantId) => {
      if (injectedEstopStore) return injectedEstopStore.listActiveLatches(tenantId)
      const out: EstopLatchRecord[] = []
      for (const [scopeKey, entry] of pendingMemoryLatches.entries()) {
        const recTenant = entry.scope?.tenantId ?? 'default'
        if (tenantId !== undefined && scopeKey !== 'global' && recTenant !== tenantId) continue
        out.push({
          scopeKey,
          tenantId: recTenant,
          nodeId: entry.scope?.nodeId ?? null,
          latched: true,
          reason: entry.reason,
          latchedBy: entry.latchedBy,
          latchedAtMs: entry.nowMs,
        })
      }
      return out
    },
  }

  const physicalSafety: PhysicalSafetyController | undefined = config.physicalSafety
    ? isSafetyController(config.physicalSafety)
      ? config.physicalSafety
      : createPhysicalSafetyGuard({
          ...config.physicalSafety,
          estopStore: config.physicalSafety.estopStore ?? delegatedEstopStore,
        })
    : undefined

  const bus = new DeviceCapabilityBus({
    policy,
    physicalSafety,
    streamBackpressure: config.streamBackpressure,
    liveness: config.liveness,
  })
  if (typeof ctx.provide === 'function') ctx.provide('deviceBus', bus)
  else ctx.deviceBus = bus

  const transportErrors: { stdio: Record<string, string>; ws?: string; iroh?: string } = { stdio: {} }
  const stdioHost = new StdioNodeHost(bus)
  const wsServer = config.wsEnabled
    ? new WsGatewayServer(bus, {
        host: config.host, port: config.port, authToken: config.authToken, adminToken: config.adminToken,
        nodeTokens: config.nodeTokens, allowedOrigins: config.allowedOrigins, allowedHosts: config.allowedHosts,
      })
    : undefined
  const irohPairingStore = config.iroh?.enabled
    ? (config.iroh.pairingStore ?? new IrohPairingStore({ dshHome: config.irohPairingDshHome }))
    : undefined
  const irohBridge =
    config.iroh?.enabled && irohPairingStore
      ? new IrohGatewayBridge(bus, config.iroh, undefined, irohPairingStore)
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

  ctx.inject(['approvalLedger', 'estopStore'], (subCtx) => {
    injectedLedger = resolveService<ApprovalLedgerPort>(subCtx, 'approvalLedger')
    injectedEstopStore = resolveService<EstopStorePort>(subCtx, 'estopStore')
    if (injectedEstopStore) {
      const store = injectedEstopStore
      const buffered = Array.from(pendingMemoryLatches.values())
      pendingMemoryLatches.clear()
      void (async () => {
        for (const entry of buffered) {
          const res = store.latch(entry)
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            await res
          }
        }
        if (physicalSafety) {
          await physicalSafety.syncFromStore()
        }
      })().catch((err) => reportGatewayError(ctx, 'physicalSafety.syncFromStore', err))
    }
    subCtx.effect?.(() => () => {
      injectedLedger = undefined
      injectedEstopStore = undefined
    })
  })

  ctx.inject(['tools'], (subCtx) => {
    if (!subCtx.tools) return
    const bridge = new DshToolBridge(bus, subCtx.tools, config.agentToolMode ?? 'lazy')
    const disposeBridge = bridge.start()
    const disposePreExec = attachDshPreExecuteHooks(subCtx, {
      bus,
      bridge,
      physicalSafety,
      getApprovalLedger: () => injectedLedger,
      getEstopStore: () => injectedEstopStore,
      requireDurableLedger: config.requireDurableLedger,
    })
    subCtx.effect?.(() => () => {
      disposePreExec()
      disposeBridge()
    })
  })

  ctx.inject(['webServer', 'connection', 'connection.authentication'], (subCtx) => {
    if (!subCtx.webServer) return
    const disposeHealth = subCtx.webServer.register({
      kind: 'exact',
      path: '/api/workbench-gateway/health',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!(await admitOwnerRequest(resolveService<DshConnectionLike>(subCtx, 'connection'), req, res, peer))) return
        const connectedNodes = bus.listNodes()
        const byTransport: Record<string, number> = {}
        for (const node of connectedNodes) byTransport[node.transportKind] = (byTransport[node.transportKind] ?? 0) + 1
        const irohStatus = irohBridge?.getStatus()
        const irohError = irohStatus?.error ?? transportErrors.iroh
        writeJson(res, 200, {
          ok: true,
          uptimeMs: Math.max(0, Date.now() - startedAt),
          registryVersion: bus.registryVersion,
          nodes: { total: connectedNodes.length, byTransport },
          transports: {
            stdio: { configured: (config.stdioNodes ?? []).length, errors: { ...transportErrors.stdio } },
            ws: { enabled: Boolean(wsServer), port: wsServer?.port ?? null, ...(transportErrors.ws ? { error: transportErrors.ws } : {}) },
            iroh: irohBridge
              ? { enabled: true, ready: Boolean(irohStatus?.endpointId), ...(irohError ? { error: irohError } : {}) }
              : { enabled: false },
          },
        })
      },
    })

    const disposePairing =
      irohBridge && irohPairingStore
        ? registerIrohPairingRoutes({
            webServer: subCtx.webServer,
            connection: () => resolveService<DshConnectionLike>(subCtx, 'connection'),
            store: irohPairingStore,
            irohController: irohBridge,
          })
        : undefined

    const disposeNodes = subCtx.webServer.register({
      kind: 'prefix',
      path: '/api/workbench-gateway/nodes',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!(await admitOwnerRequest(resolveService<DshConnectionLike>(subCtx, 'connection'), req, res, peer))) return
        const tenantQuery = parseOptionalTenantQuery(req.url)
        if (!tenantQuery.ok) {
          return writeJson(res, 400, { ok: false, code: 'INVALID_TENANT_ID', error: 'Invalid tenantId query parameter' })
        }
        const etag = `"v${bus.registryVersion}:${tenantQuery.tenantId ?? '*'}"`
        if (req.headers?.['if-none-match'] === etag && !irohBridge) {
          res.writeHead(304, { 'Cache-Control': 'no-store', ETag: etag })
          return void res.end()
        }
        const body: Record<string, unknown> = { ok: true, nodes: bus.listNodes(tenantQuery.tenantId) }
        if (irohBridge) body.iroh = irohBridge.getStatus()
        writeJson(res, 200, body, { ETag: etag })
      },
    })

    subCtx.effect?.(() => () => {
      disposePairing?.()
      disposeHealth()
      disposeNodes()
    })
  })
}

export * from './bus.js'
export * from './bus-state-events.js'
export * from './bus-stream-router.js'
export * from './bus-watchdog.js'
export * from './dsh-pre-execute.js'
export * from './http-pairing-routes.js'
export * from './iroh-pairing-store.js'
export * from './tenant-scope.js'
export * from './tenant-web-manager.js'
export * from './stdio-host.js'
export * from './ws-gateway.js'
export * from './iroh-gateway.js'
export * from './dsh-tool-bridge.js'
