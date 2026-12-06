/**
 * `@workbench/dsh-bridge` — Host half.
 *
 * Owns the lifecycle of the DSH Workbench base (a separate Cordis v4 process served
 * from `packages/kernel/dist/cli.js`) for the DSH Host that loads this plugin:
 *
 * - adopts an already listening workbench instead of fighting over the port;
 * - otherwise spawns it through `ctx.effect`, receives its one-time 256-bit launch
 *   token over IPC (never via URL query), and releases the child process tree cleanly
 *   on unload/dispose;
 * - publishes read-only status & CSRF-protected POST restart routes on DSH's own web
 *   origin for the Client half;
 * - optionally starts a same-machine embed proxy that injects auth headers and the
 *   theme bridge into the framed standalone view (see `embed-proxy.js`).
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createEmbedProxy } from './embed-proxy.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/** `<base>/packages/dsh-bridge` -> `<base>` */
const WORKSPACE_ROOT = resolve(HERE, '..', '..')
const DEFAULT_CLI = resolve(WORKSPACE_ROOT, 'packages', 'kernel', 'dist', 'cli.js')

/** RT-03: Must strictly exceed kernel cli.ts 6000ms fail-safe timer. */
const GRACEFUL_SHUTDOWN_MS = 7000
const BRIDGE_CSRF_HEADER = 'x-workbench-bridge'

export const name = 'workbench-dsh-bridge'

const DEFAULTS = {
  /** Interface the workbench base listens on. */
  host: '127.0.0.1',
  /** Port of the workbench base itself. */
  port: 3090,
  /** Absolute path of the workbench CLI entry. Defaults to this package's monorepo. */
  cliPath: DEFAULT_CLI,
  /** Node executable used to run the CLI; empty means `node` from PATH. */
  nodePath: '',
  /** Spawn the base when nothing is listening yet. */
  autoStart: true,
  /** How long to wait for the freshly spawned base to answer. */
  startupTimeoutMs: 25000,
  /** Start the embed proxy that carries the DSH theme and auth header into the framed page. */
  embedProxy: true,
  /** Embed proxy port; 0 means `port + 1`. */
  embedPort: 0,
  /** Let the embed proxy drive the workbench light/dark theme. */
  themeSync: true,
  /** DSH origin path of the status document consumed by the Client half. */
  statusPath: '/workbench-bridge/status',
  /** DSH origin path that restarts a managed base. */
  restartPath: '/workbench-bridge/restart',
  /** Number of captured log lines kept for diagnostics. */
  logLines: 40,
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

  const controller = createController({ cfg, state, log })
  const started = controller.start()

  ctx.effect(() => {
    void started
    return () => controller.dispose()
  }, 'workbench-dsh-bridge: workbench base lifecycle')

  // `ctx.inject` activates only where the Web carrier exists (the Web app profile),
  // and unregisters the routes with the service or with this plugin.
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
          handler: async (request) => {
            const method = String(request?.method || 'GET').toUpperCase()
            if (method !== 'POST') {
              return new Response(JSON.stringify({ ok: false, error: 'Method Not Allowed' }), {
                status: 405,
                headers: {
                  allow: 'POST',
                  'content-type': 'application/json; charset=utf-8',
                  'cache-control': 'no-store',
                },
              })
            }

            // RT-01: CSRF protection via custom header + Origin / Sec-Fetch-Site validation
            const csrfCheck = verifyRestartCsrf(request)
            if (!csrfCheck.ok) {
              return new Response(
                JSON.stringify({ ok: false, restarted: false, error: csrfCheck.error }),
                {
                  status: 403,
                  headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'no-store',
                  },
                },
              )
            }

            const result = await controller.restart()
            // RT-14: External adopted instances are not managed -> return 409 Conflict
            if (result.reason === 'external-not-managed') {
              return jsonResponse(
                {
                  ...publicStatus(state),
                  restarted: false,
                  reason: 'external-not-managed',
                },
                409,
              )
            }
            return jsonResponse({
              ...publicStatus(state),
              restarted: Boolean(result.ok),
              ...(result.reason ? { reason: result.reason } : {}),
            })
          },
        }),
      'workbench-dsh-bridge: restart route',
    )
  })

  log.info(`bridge ready: base=${cfg.cliPath} port=${cfg.port}`)
}

/* ------------------------------------------------------------------ lifecycle */

function createController({ cfg, state, log }) {
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null
  let proxy = null
  let launchToken = ''
  let starting = null
  let restarting = null
  let stopping = null
  let disposePromise = null
  let spawnSettled = false
  let disposed = false
  let exitHook = null

  const setPhase = (phase) => {
    state.phase = phase
  }

  async function start() {
    if (disposed) return { ok: false, reason: 'disposed' }
    if (state.running) return { ok: true }
    if (starting) return starting

    starting = (async () => {
      setPhase('probing')
      state.error = ''

      const probe = await probeWorkbench(cfg.host, cfg.port)
      if (disposed) return { ok: false, reason: 'disposed' }

      if (probe.up && probe.isWorkbench) {
        state.mode = 'external'
        state.running = true
        state.error = ''
        state.frameUrl = `http://${cfg.host}:${cfg.port}/`
        log.info(`adopted the workbench already listening on ${cfg.host}:${cfg.port}`)
        await startProxy()
        if (disposed) {
          closeProxy()
          return { ok: false, reason: 'disposed' }
        }
        setPhase('ready')
        return { ok: true }
      }
      if (probe.up && !probe.isWorkbench) {
        state.mode = 'blocked'
        state.error = `端口 ${cfg.port} 已被其它服务占用（不是工作台基座），已停止自动拉起。`
        setPhase('error')
        return { ok: false, reason: 'port-occupied' }
      }
      if (!cfg.autoStart) {
        state.mode = 'stopped'
        state.error = `工作台基座未运行，且 autoStart 已关闭。`
        setPhase('error')
        return { ok: false, reason: 'autostart-off' }
      }
      if (!existsSync(cfg.cliPath)) {
        state.mode = 'blocked'
        state.error = `找不到工作台基座入口：${cfg.cliPath}。请先执行 pnpm build，或在配置里改 cliPath。`
        setPhase('error')
        return { ok: false, reason: 'missing-cli' }
      }
      if (disposed) return { ok: false, reason: 'disposed' }

      setPhase('spawning')
      launchToken = ''
      spawnChild()
      const ready = await waitHealthy()

      // RT-02: Always reap leaked child process if disposed or waitHealthy timed out/failed
      if (disposed) {
        await stopChild()
        return { ok: false, reason: 'disposed' }
      }
      if (!ready) {
        await stopChild()
        state.error =
          state.error ||
          `工作台基座在 ${Math.round(cfg.startupTimeoutMs / 1000)}s 内没有响应 ${cfg.host}:${cfg.port}。`
        setPhase('error')
        return { ok: false, reason: 'timeout' }
      }

      state.mode = 'managed'
      state.running = true
      state.error = ''
      state.frameUrl = `http://${cfg.host}:${cfg.port}/`
      await startProxy()
      if (disposed) {
        closeProxy()
        await stopChild()
        return { ok: false, reason: 'disposed' }
      }
      setPhase('ready')
      log.info(`spawned the workbench base (pid ${state.pid}) on ${cfg.host}:${cfg.port}`)
      return { ok: true }
    })()
      .catch(async (error) => {
        await stopChild().catch(() => {})
        state.error = String(error?.message || error)
        setPhase('error')
        log.error('bridge start failed', error)
        return { ok: false, reason: 'exception' }
      })
      .finally(() => {
        starting = null
      })

    return starting
  }

  function spawnChild() {
    // Ordered launcher candidates: configured nodePath, PATH `node`, DSH_NODE_EXECUTABLE, process.execPath.
    const candidates = nodeCandidates(cfg)
    let index = 0
    spawnSettled = false

    const targetEmbedPort = cfg.embedProxy
      ? cfg.embedPort && cfg.embedPort > 0
        ? cfg.embedPort
        : cfg.port + 1
      : 0

    const attempt = () => {
      if (disposed) {
        spawnSettled = true
        return
      }
      if (index >= candidates.length) {
        spawnSettled = true
        state.error =
          '未找到可用的 Node >= 22 运行时（PATH 与 DSH 运行时都不可用），请在工作台桥接配置里设置 nodePath。'
        setPhase('error')
        return
      }

      const candidate = candidates[index++]
      // RT-32: Probe Node >= 22 compatibility before committing to a candidate when fallback exists
      if (index < candidates.length && !candidateSupportsNode22(candidate)) {
        state.logs.push(
          truncateLine(
            `[bridge] ${candidate.command} 版本低于 Node 22 或不可执行，改用 ${candidates[index].command}`,
          ),
        )
        attempt()
        return
      }

      const childEnv = {
        ...process.env,
        NODE_ENV: 'production',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      }
      if (candidate.runAsNode) {
        childEnv.ELECTRON_RUN_AS_NODE = '1'
      } else {
        delete childEnv.ELECTRON_RUN_AS_NODE
      }

      const cliArgs = [cfg.cliPath, '--mode', 'prod', '--port', String(cfg.port)]
      if (targetEmbedPort > 0) {
        cliArgs.push('--allow-origin', `http://${cfg.host}:${targetEmbedPort}`)
        if (cfg.host === '127.0.0.1') {
          cliArgs.push('--allow-origin', `http://localhost:${targetEmbedPort}`)
        }
      }

      const proc = spawn(candidate.command, cliArgs, {
        cwd: WORKSPACE_ROOT,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
      child = proc
      state.pid = proc.pid ?? null
      state.startedAt = Date.now()

      let attemptStderr = ''
      captureOutput(proc.stdout, 'out')
      captureOutput(proc.stderr, 'err', (line) => {
        if (attemptStderr.length < 4096) attemptStderr += `${line}\n`
      })

      // Receive one-time 256-bit launch token over IPC (NEVER exposed in URL query or status JSON)
      proc.on('message', (msg) => {
        if (
          child === proc &&
          msg &&
          typeof msg === 'object' &&
          msg.type === 'workbench:ready' &&
          typeof msg.token === 'string' &&
          msg.token.length >= 32
        ) {
          launchToken = msg.token
        }
      })

      let failed = false
      proc.on('error', (error) => {
        if (failed) return
        failed = true
        if (child === proc) {
          child = null
          state.pid = null
        }
        if ((error?.code === 'ENOENT' || error?.code === 'EACCES') && index < candidates.length) {
          state.logs.push(
            truncateLine(
              `[bridge] ${candidate.command} 不可用（${error.code}），改用 ${candidates[index].command}`,
            ),
          )
          attempt()
          return
        }
        spawnSettled = true
        state.error = `无法启动工作台基座：${error?.message || error}`
        log.error('spawn error', error)
        setPhase('error')
      })

      proc.on('exit', (code, signal) => {
        state.logs.push(truncateLine(`[bridge] base exited code=${code} signal=${signal}`))
        if (child === proc) {
          child = null
          state.pid = null
        }
        if (!disposed && state.phase === 'spawning') {
          // RT-32: If runtime failed due to missing node:sqlite / incompatible Node version, fall back to next candidate
          if (code !== 0 && index < candidates.length && isNodeRuntimeIncompatError(attemptStderr)) {
            state.logs.push(
              truncateLine(
                `[bridge] ${candidate.command} 不兼容 Node >= 22（code=${code}），改用 ${candidates[index].command}`,
              ),
            )
            attempt()
            return
          }
          spawnSettled = true
          state.error =
            state.error ||
            `工作台基座启动即退出（code=${code}${signal ? `, signal=${signal}` : ''}）。`
          setPhase('error')
          return
        }
        if (!disposed && state.running) {
          state.running = false
          state.mode = 'crashed'
          state.error = `工作台基座进程已退出（code=${code}${signal ? `, signal=${signal}` : ''}）。`
          setPhase('error')
        }
      })

      if (!exitHook) {
        // Belt and braces: synchronous tree kill on abrupt host exit releases the base & child trees.
        exitHook = () => forceKillSync(child)
        process.once('exit', exitHook)
      }
    }

    attempt()
  }

  function captureOutput(stream, kind, onLine) {
    if (!stream) return
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue
        onLine?.(line)
        state.logs.push(truncateLine(kind === 'err' ? `[err] ${line}` : line))
      }
      if (state.logs.length > cfg.logLines) {
        state.logs.splice(0, state.logs.length - cfg.logLines)
      }
    })
    stream.on('error', () => {})
  }

  async function waitHealthy() {
    const deadline = Date.now() + cfg.startupTimeoutMs
    while (Date.now() < deadline) {
      if (disposed) return false
      if (!child && spawnSettled) {
        // The child exited (or all launcher candidates failed) before answering; fail fast.
        return false
      }
      const probe = await probeWorkbench(cfg.host, cfg.port, 1500)
      if (disposed) return false
      if (probe.up && probe.isWorkbench) return true
      await sleep(300)
    }
    return false
  }

  function closeProxy() {
    if (!proxy) return
    const current = proxy
    proxy = null
    try {
      current.close()
    } catch {}
  }

  async function startProxy() {
    if (!cfg.embedProxy || disposed) return
    if (proxy) {
      if (state.embedPort) {
        state.themeSync = Boolean(cfg.themeSync)
        state.frameUrl = `http://${cfg.host}:${state.embedPort}/`
      }
      return
    }
    const embedPort = cfg.embedPort && cfg.embedPort > 0 ? cfg.embedPort : cfg.port + 1
    const result = await createEmbedProxy({
      listenHost: cfg.host,
      listenPort: embedPort,
      upstreamHost: cfg.host,
      upstreamPort: cfg.port,
      themeSync: cfg.themeSync,
      getAuthToken: () => launchToken,
    })
    // RT-02: If dispose() ran while embed-proxy was binding, close it immediately
    if (disposed) {
      if (result.ok) {
        try {
          result.server.close()
        } catch {}
      }
      return
    }
    if (!result.ok) {
      state.themeSync = false
      state.logs.push(truncateLine(`[bridge] embed proxy unavailable: ${result.error}`))
      log.warn('embed proxy unavailable, falling back to a direct frame', result.error)
      return
    }
    proxy = result.server
    state.embedPort = result.port
    state.themeSync = Boolean(cfg.themeSync)
    state.frameUrl = `http://${cfg.host}:${result.port}/`
    log.info(`embed proxy listening on ${cfg.host}:${result.port}`)
  }

  async function terminateChild(current, gracefulMs) {
    if (exitHook) {
      process.removeListener('exit', exitHook)
      exitHook = null
    }
    if (!current || !isAlive(current)) return

    let signaledGracefully = false
    if (typeof current.send === 'function' && current.connected) {
      try {
        current.send({ type: 'workbench:shutdown' })
        signaledGracefully = true
      } catch {}
    }
    // On POSIX, also send SIGTERM as a fallback when IPC is unavailable.
    // On Windows, NEVER send SIGTERM because Node maps it to TerminateProcess(),
    // which skips cli.js graceful cleanup and orphans child process trees.
    if (process.platform !== 'win32' && !signaledGracefully) {
      try {
        current.kill('SIGTERM')
        signaledGracefully = true
      } catch {}
    }

    if (signaledGracefully) {
      const exited = await waitExit(current, gracefulMs)
      if (exited) return
    }

    forceKill(current)
    await waitExit(current, 2500)
  }

  async function restart() {
    if (disposed) return { ok: false, reason: 'disposed' }
    if (restarting) return restarting

    restarting = (async () => {
      log.info('restart requested')
      if (starting) {
        await starting.catch(() => {})
      }
      if (disposed) return { ok: false, reason: 'disposed' }

      // RT-14: Refuse to falsely report success when connected to an unmanaged external process
      if (state.mode === 'external' && !child) {
        log.warn('restart rejected: connected to an unmanaged external workbench instance')
        return { ok: false, reason: 'external-not-managed' }
      }

      setPhase('restarting')
      state.running = false
      await stopChild()
      if (disposed) return { ok: false, reason: 'disposed' }
      state.mode = 'stopped'
      state.error = ''
      state.logs.length = 0
      return start()
    })().finally(() => {
      restarting = null
    })

    return restarting
  }

  async function stopChild(gracefulMs = GRACEFUL_SHUTDOWN_MS) {
    if (stopping) return stopping
    const current = child
    stopping = (async () => {
      try {
        await terminateChild(current, gracefulMs)
      } finally {
        if (child === current) {
          child = null
          state.pid = null
        }
        launchToken = ''
      }
    })().finally(() => {
      stopping = null
    })
    return stopping
  }

  function dispose() {
    if (disposePromise) return disposePromise
    disposed = true
    setPhase('stopped')
    state.running = false

    // RT-02: Await all in-flight start/restart/stop transitions and tear down proxy + child cleanly
    disposePromise = (async () => {
      closeProxy()
      const inFlight = [starting, restarting, stopping].filter(Boolean)
      if (inFlight.length) {
        await Promise.allSettled(inFlight)
      }
      closeProxy()
      await stopChild(GRACEFUL_SHUTDOWN_MS)
    })()

    return disposePromise
  }

  return { start, restart, dispose }
}

/* --------------------------------------------------------------------- helpers */

function verifyRestartCsrf(request) {
  const headers = request?.headers
  const readHeader = (name) => {
    if (!headers) return ''
    if (typeof headers.get === 'function') return String(headers.get(name) || '')
    return String(headers[name] ?? headers[name.toLowerCase()] ?? '')
  }

  // Require explicit non-simple header so cross-site <form> or no-cors fetch cannot trigger restart
  if (readHeader(BRIDGE_CSRF_HEADER).trim() !== '1') {
    return { ok: false, error: 'Missing required X-Workbench-Bridge header' }
  }

  const secFetchSite = readHeader('sec-fetch-site').trim().toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return { ok: false, error: `Cross-site restart blocked (Sec-Fetch-Site: ${secFetchSite})` }
  }

  const origin = readHeader('origin').trim()
  if (origin) {
    try {
      const reqUrl = new URL(request.url)
      if (origin.toLowerCase() !== reqUrl.origin.toLowerCase()) {
        return { ok: false, error: `Origin mismatch (${origin} !== ${reqUrl.origin})` }
      }
    } catch {
      return { ok: false, error: 'Invalid request origin' }
    }
  }

  return { ok: true }
}

function candidateSupportsNode22(candidate) {
  try {
    const env = { ...process.env }
    if (candidate.runAsNode) env.ELECTRON_RUN_AS_NODE = '1'
    else delete env.ELECTRON_RUN_AS_NODE
    const out = execFileSync(candidate.command, ['-p', 'process.versions.node'], {
      env,
      windowsHide: true,
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const major = Number(out.split('.')[0])
    return Number.isFinite(major) && major >= 22
  } catch {
    return false
  }
}

function isNodeRuntimeIncompatError(stderrText) {
  if (!stderrText) return false
  return /node:sqlite|ERR_UNKNOWN_BUILTIN_MODULE|Unsupported engine|Cannot find module ['"]node:sqlite['"]/i.test(
    stderrText,
  )
}

function normalize(config) {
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
  cfg.autoStart = cfg.autoStart !== false
  cfg.embedProxy = cfg.embedProxy !== false
  cfg.themeSync = cfg.themeSync !== false
  cfg.cliPath = String(cfg.cliPath)
  if (!cfg.statusPath.startsWith('/')) cfg.statusPath = `/${cfg.statusPath}`
  if (!cfg.restartPath.startsWith('/')) cfg.restartPath = `/${cfg.restartPath}`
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

function httpGetText(host, port, path, timeoutMs) {
  return new Promise((resolveGet) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolveGet(value)
    }
    let request
    try {
      request = http.get({ host, port, path, timeout: timeoutMs }, (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          if (body.length < 65536) body += chunk
        })
        response.on('end', () =>
          finish({ up: true, status: response.statusCode || 0, headers: response.headers, body }),
        )
        response.on('error', () => finish({ up: true, status: 0, headers: {}, body: '' }))
      })
      request.on('timeout', () => {
        request.destroy()
        finish({ up: false, status: 0, headers: {}, body: '' })
      })
      request.on('error', () => finish({ up: false, status: 0, headers: {}, body: '' }))
    } catch {
      finish({ up: false, status: 0, headers: {}, body: '' })
    }
  })
}

async function probeWorkbench(host, port, timeoutMs = 1500) {
  const health = await httpGetText(host, port, '/api/health', timeoutMs)
  if (!health.up) return { up: false, isWorkbench: false }
  if (health.status === 200) {
    try {
      const json = JSON.parse(health.body)
      if (json && json.ok === true && typeof json.port === 'number') {
        return { up: true, isWorkbench: true }
      }
    } catch {}
  }

  const root = await httpGetText(host, port, '/', timeoutMs)
  if (!root.up) return { up: false, isWorkbench: false }
  return {
    up: true,
    isWorkbench: /DSH\s*Workbench/i.test(root.body) || isWorkbenchHeader(root),
  }
}

function isWorkbenchHeader(response) {
  const server = String(response?.headers?.server || '')
  return /workbench/i.test(server)
}

function isAlive(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null
}

/**
 * Ordered launcher candidates: the configured path first, then `node` from PATH, then
 * the DSH runtime that hosts this plugin, run as Node (`ELECTRON_RUN_AS_NODE`).
 */
function nodeCandidates(cfg) {
  const list = []
  const pushUnique = (command, runAsNode) => {
    const trimmed = String(command || '').trim()
    if (!trimmed) return
    const taken = list.some((entry) => entry.command.toLowerCase() === trimmed.toLowerCase())
    if (!taken) list.push({ command: trimmed, runAsNode })
  }
  if (cfg.nodePath) pushUnique(cfg.nodePath, false)
  pushUnique('node', false)
  if (process.env.DSH_NODE_EXECUTABLE) pushUnique(process.env.DSH_NODE_EXECUTABLE, true)
  if (process.execPath) pushUnique(process.execPath, true)
  return list
}

function waitExit(child, timeoutMs) {
  if (!isAlive(child)) return Promise.resolve(true)
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolveExit(!isAlive(child))
    }, timeoutMs)
    timer.unref?.()
    const onExit = () => {
      clearTimeout(timer)
      resolveExit(true)
    }
    child.once('exit', onExit)
  })
}

function killWindowsTreeViaCim(pid, sync) {
  if (!Number.isInteger(pid) || pid <= 0) return
  const psScript = [
    `$root = ${pid};`,
    '$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId;',
    '$targets = New-Object System.Collections.Generic.List[int];',
    '$queue = New-Object System.Collections.Generic.Queue[int];',
    '$queue.Enqueue($root);',
    'while ($queue.Count -gt 0) {',
    '  $cur = $queue.Dequeue();',
    '  $targets.Add($cur);',
    '  foreach ($p in $all) { if ($p.ParentProcessId -eq $cur -and -not $targets.Contains($p.ProcessId)) { $queue.Enqueue([int]$p.ProcessId) } }',
    '}',
    'for ($i = $targets.Count - 1; $i -ge 0; $i--) { Stop-Process -Id $targets[$i] -Force -ErrorAction SilentlyContinue }',
  ].join(' ')
  const args = ['-NoProfile', '-NonInteractive', '-Command', psScript]
  if (sync) {
    try {
      execFileSync('powershell.exe', args, { windowsHide: true, stdio: 'ignore', timeout: 3000 })
    } catch {}
    return
  }
  try {
    const ps = spawn('powershell.exe', args, { windowsHide: true, stdio: 'ignore' })
    ps.on('error', () => {})
    ps.unref?.()
  } catch {}
}

function forceKill(child) {
  if (!isAlive(child)) return
  try {
    if (process.platform === 'win32' && child.pid) {
      const pid = child.pid
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      const fallback = () => {
        if (isAlive(child)) {
          // RT-03: CIM process tree fallback before SIGKILL so grandchildren are not orphaned
          killWindowsTreeViaCim(pid, false)
          try {
            child.kill('SIGKILL')
          } catch {}
        }
      }
      killer.on('error', fallback)
      killer.on('exit', (code) => {
        if (code !== 0) fallback()
      })
      killer.unref?.()
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

function forceKillSync(child) {
  if (!isAlive(child)) return
  try {
    if (process.platform === 'win32' && child.pid) {
      const pid = child.pid
      let taskkillOk = false
      try {
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 2500,
        })
        taskkillOk = true
      } catch {
        taskkillOk = false
      }
      if (!taskkillOk || isAlive(child)) {
        killWindowsTreeViaCim(pid, true)
      }
      if (isAlive(child)) {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

function truncateLine(line) {
  const text = String(line)
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
