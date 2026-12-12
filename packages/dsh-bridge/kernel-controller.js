/**
 * Managed kernel child-process lifecycle & embed proxy controller for `@workbench/dsh-bridge`.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'

import { createEmbedProxy } from './embed-proxy.js'
import {
  candidateSupportsNode22,
  forceKill,
  forceKillSync,
  isAlive,
  isNodeRuntimeIncompatError,
  meetsDsh023NodeBaseline,
  nodeCandidates,
  probeCandidateNodeVersion,
  sleep,
  truncateLine,
  waitExit,
} from './process-tree.js'

/** RT-03: Must strictly exceed kernel cli.ts 6000ms fail-safe timer. */
export const GRACEFUL_SHUTDOWN_MS = 7000
const MAX_AUTO_RECOVERIES = 5
const HEALTHY_STREAK_RESET_MS = 30000

export function createController({ cfg, state, log, workspaceRoot, onLaunchToken }) {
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
  let crashStreak = 0
  /** @type {number | string | null} */
  let lastExitCode = null
  /** @type {string | null} */
  let lastExitSignal = null
  let spawnFailureKind = ''
  /** @type {ReturnType<typeof setTimeout> | null} */
  let recoveryTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let externalWatchTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let healthyResetTimer = null

  const clearWatchdogs = () => {
    if (recoveryTimer) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
    if (externalWatchTimer) {
      clearTimeout(externalWatchTimer)
      externalWatchTimer = null
    }
    if (healthyResetTimer) {
      clearTimeout(healthyResetTimer)
      healthyResetTimer = null
    }
  }

  const scheduleHealthyReset = () => {
    if (healthyResetTimer) clearTimeout(healthyResetTimer)
    healthyResetTimer = setTimeout(() => {
      healthyResetTimer = null
      if (state.running && state.mode === 'managed') {
        crashStreak = 0
      }
    }, HEALTHY_STREAK_RESET_MS)
    healthyResetTimer.unref?.()
  }

  const startExternalWatchdog = () => {
    if (externalWatchTimer) clearTimeout(externalWatchTimer)
    const intervalMs = Math.max(200, Number(cfg.healthCheckMs) || 5000)
    const tick = async () => {
      externalWatchTimer = null
      if (disposed || state.mode !== 'external' || !state.running) return
      const probe = await probeWorkbench(cfg.host, cfg.port, 1500)
      if (disposed || state.mode !== 'external') return
      if (probe.up && probe.isWorkbench) {
        externalWatchTimer = setTimeout(() => void tick(), intervalMs)
        externalWatchTimer.unref?.()
        return
      }
      log.warn(`external workbench on ${cfg.host}:${cfg.port} went offline`)
      state.running = false
      if (cfg.autoStart) {
        state.mode = 'stopped'
        state.error = ''
        setPhase('restarting')
        log.info('promoting bridge from offline external mode to managed mode')
        void start()
      } else {
        state.mode = 'stopped'
        state.error = `外部工作台基座（${cfg.host}:${cfg.port}）已停止运行。`
        setPhase('error')
      }
    }
    externalWatchTimer = setTimeout(() => void tick(), intervalMs)
    externalWatchTimer.unref?.()
  }

  const scheduleCrashRecovery = (code, signal) => {
    if (disposed || !cfg.autoStart || crashStreak >= MAX_AUTO_RECOVERIES) {
      state.running = false
      state.mode = 'crashed'
      state.error = `工作台基座进程已退出（code=${code}${signal ? `, signal=${signal}` : ''}）。`
      setPhase('error')
      return
    }
    crashStreak += 1
    const baseMs = Math.max(50, Number(cfg.crashRestartBaseMs) || 1000)
    const delayMs = Math.min(8000, baseMs * Math.pow(2, crashStreak - 1))
    state.running = false
    state.mode = 'crashed'
    state.error = `工作台基座进程意外退出（code=${code}${signal ? `, signal=${signal}` : ''}），将在 ${delayMs}ms 后自动拉起（第 ${crashStreak}/${MAX_AUTO_RECOVERIES} 次）。`
    setPhase('restarting')
    state.logs.push(
      truncateLine(
        `[bridge] base crashed (code=${code}, signal=${signal}); auto-recovering in ${delayMs}ms (${crashStreak}/${MAX_AUTO_RECOVERIES})`,
      ),
    )
    log.warn(`workbench base crashed, auto-recovering in ${delayMs}ms (attempt ${crashStreak}/${MAX_AUTO_RECOVERIES})`)
    if (recoveryTimer) clearTimeout(recoveryTimer)
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (!disposed) void start()
    }, delayMs)
    recoveryTimer.unref?.()
  }

  const setPhase = (phase) => {
    state.phase = phase
  }

  const updateLaunchToken = (token, readyHost, readyPort) => {
    launchToken = token || ''
    try {
      onLaunchToken?.(
        launchToken
          ? { token: launchToken, host: readyHost || cfg.host, port: readyPort || cfg.port }
          : null,
      )
    } catch {}
  }

  const adoptExternal = () => {
    // External instances do not share an IPC launchToken with this bridge:
    // connect directly to the kernel's same-origin URL (cookie auth + postMessage theme sync)
    // instead of routing through an unauthenticated embed-proxy port (which would trigger WS 403 loops).
    closeProxy()
    crashStreak = 0
    state.mode = 'external'
    state.running = true
    state.error = ''
    state.embedPort = null
    state.themeSync = false
    state.frameUrl = `http://${cfg.host}:${cfg.port}/`
    log.info(`adopted the workbench already listening on ${cfg.host}:${cfg.port}`)
    setPhase('ready')
    startExternalWatchdog()
    return { ok: true }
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
        return adoptExternal()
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
      updateLaunchToken('', cfg.host, cfg.port)
      spawnChild()
      const ready = await waitHealthy()

      // RT-02: Always reap leaked child process if disposed or waitHealthy timed out/failed
      if (disposed) {
        await stopChild()
        return { ok: false, reason: 'disposed' }
      }
      if (!ready) {
        await stopChild()
        if (disposed) return { ok: false, reason: 'disposed' }
        const reprobe = await probeWorkbench(cfg.host, cfg.port, 1500)
        if (disposed) return { ok: false, reason: 'disposed' }
        if (reprobe.up && reprobe.isWorkbench) {
          return adoptExternal()
        }
        if (crashStreak > 0 && !stopping && !restarting && spawnFailureKind !== 'no-runtime') {
          scheduleCrashRecovery(lastExitCode, lastExitSignal)
          return { ok: false, reason: 'crash-recovery-retry' }
        }
        state.error =
          state.error ||
          `工作台基座在 ${Math.round(cfg.startupTimeoutMs / 1000)}s 内没有响应 ${cfg.host}:${cfg.port}。`
        setPhase('error')
        return { ok: false, reason: 'timeout' }
      }

      await startProxy()
      if (disposed) {
        closeProxy()
        await stopChild()
        return { ok: false, reason: 'disposed' }
      }
      if (!child || !isAlive(child)) {
        closeProxy()
        await stopChild()
        state.running = false
        if (disposed) return { ok: false, reason: 'disposed' }
        const reprobe = await probeWorkbench(cfg.host, cfg.port, 1500)
        if (disposed) return { ok: false, reason: 'disposed' }
        if (reprobe.up && reprobe.isWorkbench) {
          return adoptExternal()
        }
        if (!stopping && !restarting) {
          scheduleCrashRecovery(lastExitCode, lastExitSignal)
          return { ok: false, reason: 'crashed-during-proxy-start' }
        }
        setPhase('error')
        return { ok: false, reason: 'crashed-during-proxy-start' }
      }

      state.mode = 'managed'
      state.running = true
      state.error = ''
      if (!proxy) {
        state.frameUrl = `http://${cfg.host}:${cfg.port}/`
      }
      setPhase('ready')
      scheduleHealthyReset()
      log.info(`spawned the workbench base (pid ${state.pid}) on ${cfg.host}:${cfg.port}`)
      return { ok: true }
    })()
      .catch(async (error) => {
        closeProxy()
        await stopChild().catch(() => {})
        if (disposed) return { ok: false, reason: 'disposed' }
        if (crashStreak > 0 && !stopping && !restarting) {
          scheduleCrashRecovery('ERR', null)
          return { ok: false, reason: 'crash-recovery-retry' }
        }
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
    const candidates = nodeCandidates(cfg)
    let index = 0
    spawnSettled = false
    lastExitCode = null
    lastExitSignal = null
    spawnFailureKind = ''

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
        spawnFailureKind = 'no-runtime'
        state.error =
          '未找到可用的 Node >= 22 运行时（PATH 与 DSH 运行时都不可用），请在工作台桥接配置里设置 nodePath。'
        return
      }

      const candidate = candidates[index++]
      // RT-32: Probe Node >= 22 compatibility before committing when fallback exists
      if (index < candidates.length && !candidateSupportsNode22(candidate)) {
        state.logs.push(
          truncateLine(
            `[bridge] ${candidate.command} 版本低于 Node 22 或不可执行，改用 ${candidates[index].command}`,
          ),
        )
        attempt()
        return
      }

      // C8 forward diagnostic: note whether selected Node meets DSH v0.2.3+ (`^24.22.3 || >=26.13.1`)
      const probedVer = probeCandidateNodeVersion(candidate)
      if (probedVer && !meetsDsh023NodeBaseline(probedVer)) {
        state.logs.push(
          truncateLine(
            `[bridge] node ${probedVer} 满足仓库基线 (>=22)，提示：DSH v0.2.3+ 目标基线为 ^24.22.3 || >=26.13.1`,
          ),
        )
      }

      /** @type {NodeJS.ProcessEnv} */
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
        cwd: workspaceRoot,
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
      proc.on('message', (rawMsg) => {
        const msg = /** @type {Record<string, any> | null} */ (
          rawMsg && typeof rawMsg === 'object' ? rawMsg : null
        )
        if (
          child === proc &&
          msg &&
          msg.type === 'workbench:ready' &&
          typeof msg.token === 'string' &&
          msg.token.length >= 32
        ) {
          updateLaunchToken(msg.token, msg.host, msg.port)
        }
      })

      let failed = false
      proc.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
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
        spawnFailureKind =
          error?.code === 'ENOENT' || error?.code === 'EACCES' ? 'no-runtime' : 'spawn-error'
        lastExitCode = error?.code || 'ERR'
        lastExitSignal = null
        state.error = `无法启动工作台基座：${error?.message || error}`
        log.error('spawn error', error)
        if (!disposed && state.phase !== 'spawning' && state.running && !stopping && !restarting) {
          scheduleCrashRecovery(lastExitCode, null)
        }
      })

      proc.on('exit', (code, signal) => {
        state.logs.push(truncateLine(`[bridge] base exited code=${code} signal=${signal}`))
        if (child === proc) {
          child = null
          state.pid = null
          updateLaunchToken('', cfg.host, cfg.port)
        }
        lastExitCode = code
        lastExitSignal = signal
        if (!disposed && state.phase === 'spawning') {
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
          spawnFailureKind = 'early-exit'
          state.error =
            state.error ||
            `工作台基座启动即退出（code=${code}${signal ? `, signal=${signal}` : ''}）。`
          return
        }
        if (!disposed && state.running && !stopping && !restarting) {
          scheduleCrashRecovery(code, signal)
        }
      })

      if (!exitHook) {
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
    const preferredPort = cfg.embedPort && cfg.embedPort > 0 ? cfg.embedPort : cfg.port + 1
    let result = await createEmbedProxy({
      listenHost: cfg.host,
      listenPort: preferredPort,
      upstreamHost: cfg.host,
      upstreamPort: cfg.port,
      themeSync: cfg.themeSync,
      getAuthToken: () => launchToken,
    })
    // Auto-fallback to an OS-assigned free loopback port if default `port + 1` is occupied
    // (e.g. DSH Desktop and DSH Web running concurrently on the same machine).
    if (!result.ok && !(cfg.embedPort && cfg.embedPort > 0) && !disposed) {
      state.logs.push(
        truncateLine(
          `[bridge] embed proxy port ${preferredPort} unavailable (${result.error}), retrying on ephemeral port`,
        ),
      )
      result = await createEmbedProxy({
        listenHost: cfg.host,
        listenPort: 0,
        upstreamHost: cfg.host,
        upstreamPort: cfg.port,
        themeSync: cfg.themeSync,
        getAuthToken: () => launchToken,
      })
    }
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
    // Never send SIGTERM on Windows (maps to TerminateProcess, skipping cli.js cleanup)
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

      clearWatchdogs()
      crashStreak = 0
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
        updateLaunchToken('', cfg.host, cfg.port)
      }
    })().finally(() => {
      stopping = null
    })
    return stopping
  }

  function dispose() {
    if (disposePromise) return disposePromise
    disposed = true
    clearWatchdogs()
    setPhase('stopped')
    state.running = false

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

  return {
    start,
    restart,
    dispose,
    getLaunchToken: () => launchToken,
  }
}

export function httpGetText(host, port, path, timeoutMs) {
  return new Promise((resolveGet) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolveGet(value)
    }
    try {
      const request = http.get({ host, port, path, timeout: timeoutMs }, (response) => {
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

export async function probeWorkbench(host, port, timeoutMs = 1500) {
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
  const server = String(root.headers?.server || '')
  return {
    up: true,
    isWorkbench: /DSH\s*Workbench/i.test(root.body) || /workbench/i.test(server),
  }
}
