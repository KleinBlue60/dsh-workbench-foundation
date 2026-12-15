/**
 * `@workbench/dsh-bridge` — Host half (`comp-bridge-dsh` + `comp-dsh-host-proxy`).
 *
 * Owns the lifecycle of the DSH Workbench kernel (`packages/kernel/dist/cli.js`),
 * publishes `/workbench-bridge/{status,restart}` routes on DSH's web origin,
 * manages the optional embed proxy, and wires `comp-dsh-host-proxy` to the
 * authenticated `/host-bridge` WebSocket endpoint once `workbench:ready` delivers
 * the 256-bit launch token over Node IPC.
 */

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  checkConnectionAdmission,
  createBridgeSlotsHandler,
  sendNodeJson,
  verifyBridgeCsrf,
} from './bridge-api.js'
import { registerDshHostProxy } from './host-proxy.js'
import { createController } from './kernel-controller.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/** `<base>/packages/dsh-bridge` -> `<base>` */
const WORKSPACE_ROOT = resolve(HERE, '..', '..')
const DEFAULT_CLI = resolve(WORKSPACE_ROOT, 'packages', 'kernel', 'dist', 'cli.js')

export const name = 'workbench-dsh-bridge'

const DEFAULTS = {
  host: '127.0.0.1',
  port: 3090,
  cliPath: DEFAULT_CLI,
  nodePath: '',
  dbPath: '',
  autoStart: true,
  startupTimeoutMs: 25000,
  embedProxy: true,
  embedPort: 0,
  themeSync: true,
  statusPath: '/workbench-bridge/status',
  restartPath: '/workbench-bridge/restart',
  slotsPath: '/workbench-bridge/slots',
  logLines: 40,
  healthCheckMs: 5000,
  crashRestartBaseMs: 1000,
}

export function apply(ctx, config) {
  const cfg = normalize(config)
  const log = createLogger(ctx)
  const state = {
    phase: 'idle',
    mode: 'stopped',
    running: false,
    error: '',
    port: cfg.port,
    frameUrl: '',
    themeSync: false,
    embedPort: null,
    cliPath: cfg.cliPath,
    workspaceRoot: WORKSPACE_ROOT,
    pid: null,
    startedAt: null,
    logs: [],
  }

  let activeBridgeTarget = null
  const hostProxy = registerDshHostProxy(ctx, { log })
  const controller = createController({
    cfg,
    state,
    log,
    workspaceRoot: WORKSPACE_ROOT,
    onLaunchToken: (target) => {
      activeBridgeTarget = target && target.token ? target : null
      hostProxy.setTarget(target)
    },
  })
  const started = controller.start()

  ctx.effect(() => {
    void started
    return () => {
      activeBridgeTarget = null
      return controller.dispose()
    }
  }, 'workbench-dsh-bridge: workbench base lifecycle')

  // `ctx.inject` activates only where `webServer` exists (Web/Desktop profile),
  // and unregisters routes cleanly on unload/dispose.
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(
      () =>
        scoped.webServer.register({
          kind: 'exact',
          path: cfg.statusPath,
          resource: async () => jsonResponse(publicStatus(state)),
        }),
      'workbench-dsh-bridge: status route',
    )
    scoped.effect(
      () =>
        scoped.webServer.register({
          kind: 'exact',
          path: cfg.restartPath,
          handler: async (req, res, peer) => {
            const method = String(req?.method || 'GET').toUpperCase()
            if (method !== 'POST') {
              sendNodeJson(res, { ok: false, error: 'Method Not Allowed' }, 405, { allow: 'POST' })
              return
            }

            const admit = await checkConnectionAdmission(ctx.get?.('connection') ?? null, req, peer)
            if (!admit.ok) {
              sendNodeJson(res, { ok: false, restarted: false, error: admit.error }, admit.status || 403)
              return
            }

            // RT-01: CSRF protection via custom header + Origin / Sec-Fetch-Site validation
            const csrfCheck = verifyBridgeCsrf(req)
            if (!csrfCheck.ok) {
              sendNodeJson(res, { ok: false, restarted: false, error: csrfCheck.error }, 403)
              return
            }

            const result = await controller.restart()
            // RT-14: External adopted instances are not managed -> return 409 Conflict
            if (result.reason === 'external-not-managed') {
              sendNodeJson(
                res,
                {
                  ...publicStatus(state),
                  restarted: false,
                  reason: 'external-not-managed',
                },
                409,
              )
              return
            }
            sendNodeJson(res, {
              ...publicStatus(state),
              restarted: Boolean(result.ok),
              ...(result.reason ? { reason: result.reason } : {}),
            })
          },
        }),
      'workbench-dsh-bridge: restart route',
    )
    scoped.effect(
      () =>
        scoped.webServer.register({
          kind: 'prefix',
          path: cfg.slotsPath,
          handler: createBridgeSlotsHandler({
            slotsPrefix: cfg.slotsPath,
            getTarget: () => activeBridgeTarget,
            getConnection: () => ctx.get?.('connection') ?? null,
            state,
          }),
        }),
      'workbench-dsh-bridge: slots api proxy route',
    )
  })

  log.info(`bridge ready: base=${cfg.cliPath} port=${cfg.port}`)
}

export function normalize(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const cfg = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = raw[key]
    if (value !== undefined && value !== null && value !== '') {
      cfg[key] = value
    }
  }
  cfg.port = Number(cfg.port) || DEFAULTS.port
  cfg.embedPort = Number(cfg.embedPort) || 0
  cfg.startupTimeoutMs = Number(cfg.startupTimeoutMs) || DEFAULTS.startupTimeoutMs
  cfg.logLines = Math.max(10, Number(cfg.logLines) || DEFAULTS.logLines)
  cfg.healthCheckMs = Math.max(200, Number(cfg.healthCheckMs) || DEFAULTS.healthCheckMs)
  cfg.crashRestartBaseMs = Math.max(50, Number(cfg.crashRestartBaseMs) || DEFAULTS.crashRestartBaseMs)
  cfg.autoStart = cfg.autoStart !== false
  cfg.embedProxy = cfg.embedProxy !== false
  cfg.themeSync = cfg.themeSync !== false
  cfg.cliPath = String(cfg.cliPath)
  cfg.dbPath = typeof cfg.dbPath === 'string' ? cfg.dbPath.trim() : ''
  if (!cfg.statusPath.startsWith('/')) cfg.statusPath = `/${cfg.statusPath}`
  if (!cfg.restartPath.startsWith('/')) cfg.restartPath = `/${cfg.restartPath}`
  if (!cfg.slotsPath.startsWith('/')) cfg.slotsPath = `/${cfg.slotsPath}`
  cfg.slotsPath = cfg.slotsPath.replace(/\/+$/, '') || '/workbench-bridge/slots'
  return cfg
}

function publicStatus(state) {
  return {
    ok: state.running,
    phase: state.phase,
    mode: state.mode,
    running: state.running,
    error: state.error,
    port: state.port,
    frameUrl: state.frameUrl,
    themeSync: state.themeSync,
    embedPort: state.embedPort,
    cliPath: state.cliPath,
    pid: state.pid,
    logs: state.logs.slice(-15),
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function createLogger(ctx) {
  let sink = null
  try {
    if (typeof ctx?.logger === 'function') {
      const candidate = ctx.logger('workbench-dsh-bridge')
      if (candidate && typeof candidate.info === 'function') sink = candidate
    }
  } catch {}
  const emit = (level, args) => {
    try {
      if (sink) sink[level](...args)
      else console[level === 'info' ? 'log' : level](...args)
    } catch {}
  }
  return {
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
  }
}
