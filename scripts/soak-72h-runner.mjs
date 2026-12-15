#!/usr/bin/env node
/**
 * 72h Long-Running Stability Soak Runner for DSH Web + Workbench Bridge.
 * Strict isolation: dedicated runDir, dedicated bridge port (never 3090),
 * dedicated SQLite dbPath, never modifies ~/.dsh, never reads .env/.credentials.yaml.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOOK_DIST_PATH = path.join(WORKSPACE_ROOT, 'plugins', 'harness-compare', 'dist', 'server', 'runners', 'dsh-hook-plugin.js')

const MINIMAL_SOAK_HOOK_SOURCE = `export const name = 'hc-compare-hook'
export const inject = ['systemPrompt', 'agents', 'tools']
export function apply(ctx, config = {}) {
  const writeHc = (p) => { if (config.jsonOutput) try { process.stdout.write(JSON.stringify(p) + '\\n') } catch {} }
  writeHc({ __hc: 'hook_ready' })
  ctx.on('session/event', (_s, ev) => {
    if (!config.jsonOutput || ev?.type !== 'assistant/message') return
    const content = Array.isArray(ev.data?.message?.content) ? ev.data.message.content : []
    const text = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
    writeHc({ __hc: 'step_message', turn: ev.data?.turn, step: ev.data?.step, thinking: '', text })
  })
}
`

const ANSI_RE = /\x1b\[[0-9;]*m/g
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function redactSensitiveText(text, extraSecrets = []) {
  let out = String(text ?? '')
    .replace(/([?&](?:token|access_token|auth|api_key|key)=)[^\s&"'`<>]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(X-Workbench-Token:\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/((?:Set-Cookie|Cookie):\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, 'sk-[REDACTED]')
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
    }
  }
  return out
}

const NUMERIC_FLAGS = {
  '--duration-hours': 'durationHours',
  '--duration-minutes': 'durationMinutes',
  '--sample-interval-min': 'sampleIntervalMin',
  '--probe-interval-min': 'probeIntervalMin',
  '--sse-cycle-min': 'sseCycleMin',
  '--headless-interval-min': 'headlessIntervalMin',
  '--canary-interval-min': 'canaryIntervalMin',
  '--chaos-interval-min': 'chaosIntervalMin',
}

export function parseSoakArgs(argv = []) {
  const cfg = {
    help: false,
    durationHours: 72,
    durationMinutes: null,
    port: 13090,
    runId: '',
    runDir: '',
    sampleIntervalMin: 1,
    probeIntervalMin: 2,
    sseCycleMin: 10,
    headlessIntervalMin: 15,
    canaryIntervalMin: 360,
    chaosIntervalMin: 720,
    canaryEnabled: true,
    chaosEnabled: true,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') { cfg.help = true; continue }
    if (arg === '--no-canary') { cfg.canaryEnabled = false; continue }
    if (arg === '--no-chaos') { cfg.chaosEnabled = false; continue }

    const eq = arg.indexOf('=')
    const flag = eq !== -1 ? arg.slice(0, eq) : arg
    const readVal = () => {
      if (eq !== -1) return arg.slice(eq + 1)
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`)
      return argv[++i]
    }

    if (flag in NUMERIC_FLAGS) {
      const val = readVal()
      const n = Number(val)
      if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid numeric value for ${flag}: ${val}`)
      cfg[NUMERIC_FLAGS[flag]] = n
    } else if (flag === '--port') {
      const val = readVal()
      const p = Number(val)
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid --port: ${val}`)
      cfg.port = p
    } else if (flag === '--run-id') {
      cfg.runId = readVal().trim()
    } else if (flag === '--run-dir') {
      cfg.runDir = readVal().trim()
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (cfg.port === 3090) {
    throw new Error('Port 3090 is reserved for interactive workbench; pick an isolated soak port (default 13090).')
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  cfg.runId = cfg.runId || `soak-${stamp}-${randomBytes(2).toString('hex')}`
  cfg.runDir = cfg.runDir ? path.resolve(cfg.runDir) : path.resolve(WORKSPACE_ROOT, '.soak-runs', cfg.runId)
  cfg.durationMs = cfg.durationMinutes !== null ? Math.round(cfg.durationMinutes * 60_000) : Math.round(cfg.durationHours * 3_600_000)
  return cfg
}

export function evaluateSoakSlo(state = {}) {
  const alerts = []
  const push = (code, severity, message) => alerts.push({ code, severity, message })

  const unexpectedErrorCount = Number(state.unexpectedErrorCount ?? 0)
  if (unexpectedErrorCount > 0) push('UNEXPECTED_HTTP_ERROR', 'ALERT', `Unexpected non-chaos 5xx/403 responses: ${unexpectedErrorCount}`)

  const probeFailures = Number(state.probe?.failures ?? state.probeFailures ?? 0)
  if (probeFailures > 0) push('PROBE_FAILURE', 'ALERT', `Non-chaos bridge probe failures: ${probeFailures}`)

  const sseErrs = Number(state.sse?.unexpectedErrors ?? state.sseUnexpectedErrors ?? 0)
  if (sseErrs >= 3) push('SSE_UNEXPECTED_ERRORS', 'ALERT', `Unexpected SSE errors reached ${sseErrs}`)
  else if (sseErrs > 0) push('SSE_UNEXPECTED_ERROR', 'WARN', `Unexpected SSE errors: ${sseErrs}`)

  const baseRss = Number(state.baseline?.rssBytes ?? state.baselineRssBytes ?? 0)
  const latestRss = Number(state.latest?.rssBytes ?? state.latestRssBytes ?? 0)
  const rssDelta = latestRss - baseRss
  const rssRatio = baseRss > 0 ? latestRss / baseRss : 1
  if (rssDelta >= 512 * 1024 * 1024 || (baseRss > 0 && rssRatio >= 2.5 && rssDelta >= 128 * 1024 * 1024) || latestRss >= 2 * 1024 * 1024 * 1024) {
    push('RSS_SPIKE', 'ALERT', `RSS spike: base=${Math.round(baseRss / 1048576)}MB latest=${Math.round(latestRss / 1048576)}MB delta=+${Math.round(rssDelta / 1048576)}MB`)
  } else if (rssDelta >= 256 * 1024 * 1024 || (baseRss > 0 && rssRatio >= 1.8 && rssDelta >= 64 * 1024 * 1024)) {
    push('RSS_ELEVATED', 'WARN', `RSS elevated: delta=+${Math.round(rssDelta / 1048576)}MB (${rssRatio.toFixed(2)}x)`)
  }

  const baseHandles = Number(state.baseline?.handleCount ?? state.baselineHandleCount ?? 0)
  const latestHandles = Number(state.latest?.handleCount ?? state.latestHandleCount ?? 0)
  const handleDelta = latestHandles - baseHandles
  const handleRatio = baseHandles > 0 ? latestHandles / baseHandles : 1
  if (handleDelta >= 2000 || (baseHandles > 0 && handleRatio >= 2.5 && handleDelta >= 500)) {
    push('HANDLE_LEAK', 'ALERT', `Handle leak: base=${baseHandles} latest=${latestHandles} delta=+${handleDelta}`)
  } else if (handleDelta >= 1000 || (baseHandles > 0 && handleRatio >= 1.8 && handleDelta >= 300)) {
    push('HANDLE_ELEVATED', 'WARN', `Handle count elevated: delta=+${handleDelta} (${handleRatio.toFixed(2)}x)`)
  }

  const chaosFailures = Number(state.chaos?.failures ?? state.chaosFailures ?? 0)
  const chaosMaxMs = Number(state.chaos?.maxRecoveryMs ?? state.chaosMaxRecoveryMs ?? 0)
  if (chaosFailures > 0) push('CHAOS_RECOVERY_FAILED', 'ALERT', `Chaos recovery failed ${chaosFailures} time(s)`)
  if (chaosMaxMs >= 15000) push('CHAOS_RECOVERY_SLOW', 'ALERT', `Chaos recovery violated <15000ms SLO: max=${chaosMaxMs}ms`)

  const headlessFailures = Number(state.headless?.failures ?? state.headlessFailures ?? 0)
  if (headlessFailures > 0) push('HEADLESS_FAILURE', 'ALERT', `Headless mock verification failed ${headlessFailures} time(s)`)

  const canaryFailures = Number(state.canary?.failures ?? state.canaryFailures ?? 0)
  if (canaryFailures >= 2) push('CANARY_FAILURE', 'ALERT', `Real DSH canary failed ${canaryFailures} time(s)`)
  else if (canaryFailures === 1) push('CANARY_WARN', 'WARN', 'Real DSH canary failed once')

  const tempPatchDelta = Number(state.deltas?.tempPatchCount ?? state.tempPatchDelta ?? 0)
  if (tempPatchDelta > 50) push('TEMP_PATCH_LEAK', 'ALERT', `Temp hc-dsh-patch-*.yml leak: delta=+${tempPatchDelta}`)
  else if (tempPatchDelta > 10) push('TEMP_PATCH_GROWTH', 'WARN', `Temp hc-dsh-patch-*.yml count grew by +${tempPatchDelta}`)

  const status = alerts.some((a) => a.severity === 'ALERT') ? 'ALERT' : alerts.some((a) => a.severity === 'WARN') ? 'WARN' : 'PASS'
  return { status, alerts }
}

function quoteWindowsCmdArg(arg) {
  if (arg === '') return '""'
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

function resolveDshBinary() {
  if (process.platform === 'win32') {
    const out = execFileSync('where.exe', ['dsh'], { encoding: 'utf8', windowsHide: true })
    const cands = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && fs.existsSync(s))
    const hit = cands.find((c) => /\.(cmd|bat|exe)$/i.test(c)) ?? cands[0]
    if (!hit) throw new Error('Could not resolve `dsh` via where.exe')
    return hit
  }
  const hit = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
  if (!hit) throw new Error('Could not resolve `dsh` via which')
  return hit
}

function spawnDsh(dshBin, args, options = {}) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(path.extname(dshBin))) {
    const comspec = process.env.ComSpec || 'cmd.exe'
    const exe = /[\s"&|<>^()]/.test(dshBin) ? `"${dshBin}"` : dshBin
    const inner = [exe, ...args.map(quoteWindowsCmdArg)].join(' ')
    return spawn(comspec, ['/d', '/s', '/c', `"${inner}"`], { ...options, shell: false, windowsHide: true, windowsVerbatimArguments: true })
  }
  return spawn(dshBin, args, { ...options, shell: false, windowsHide: true })
}

async function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }).catch(() => {})
    return
  }
  try { process.kill(pid, 'SIGKILL') } catch {}
}

function appendJsonl(filePath, record, extraSecrets = []) {
  fs.appendFileSync(filePath, `${redactSensitiveText(JSON.stringify(record), extraSecrets)}\n`, 'utf8')
}

function writeJsonAtomic(filePath, data, extraSecrets = []) {
  const tmp = `${filePath}.tmp.${process.pid}`
  const body = redactSensitiveText(`${JSON.stringify(data, null, 2)}\n`, extraSecrets)
  fs.writeFileSync(tmp, body, 'utf8')
  try { fs.renameSync(tmp, filePath) } catch {
    fs.writeFileSync(filePath, body, 'utf8')
    try { fs.unlinkSync(tmp) } catch {}
  }
}

function parseSetCookies(headers) {
  const rawList = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : headers.get('set-cookie') ? String(headers.get('set-cookie')).split(/,(?=[^;=]+=)/) : []
  return rawList.map((r) => String(r).split(';')[0].trim()).filter((p) => p && p.includes('=')).join('; ')
}

function countTempHcPatches() {
  try { return fs.readdirSync(os.tmpdir()).filter((f) => /^hc-dsh-patch-.*\.yml$/i.test(f)).length } catch { return 0 }
}

function statBytesSafe(filePath) {
  try { return fs.statSync(filePath).size } catch { return 0 }
}

export async function sampleProcessTrees(dshPid, managedPid) {
  const empty = {
    dsh: { pid: dshPid || null, rssBytes: 0, handleCount: 0, processCount: 0 },
    managed: { pid: managedPid || null, rssBytes: 0, handleCount: 0, processCount: 0 },
    total: { rssBytes: 0, handleCount: 0, processCount: 0 },
  }
  if (process.platform !== 'win32') return empty
  const dshRoot = Number.isInteger(dshPid) && dshPid > 0 ? dshPid : 0
  const mgrRoot = Number.isInteger(managedPid) && managedPid > 0 ? managedPid : 0
  if (!dshRoot && !mgrRoot) return empty

  const psScript = [
    '$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,HandleCount;',
    '$byId = @{}; $children = @{};',
    'foreach ($p in $procs) { $id=[int]$p.ProcessId; $pp=[int]$p.ParentProcessId; $byId[$id]=$p; if(-not $children.ContainsKey($pp)){$children[$pp]=New-Object System.Collections.Generic.List[int]}; $children[$pp].Add($id) }',
    'function Get-TreeIds([int]$r){ $s=New-Object System.Collections.Generic.HashSet[int]; if($r -le 0 -or -not $byId.ContainsKey($r)){return ,$s}; $q=New-Object System.Collections.Generic.Queue[int]; $q.Enqueue($r); while($q.Count -gt 0){$c=$q.Dequeue(); if(-not $s.Add($c)){continue}; if($children.ContainsKey($c)){foreach($k in $children[$c]){$q.Enqueue($k)}}}; return ,$s }',
    'function Sum-Set($s){ [long]$rss=0; [long]$h=0; foreach($id in $s){$p=$byId[$id]; if($p){$rss+=[long]$p.WorkingSetSize; $h+=[long]$p.HandleCount}}; return @{rssBytes=$rss; handleCount=$h; processCount=$s.Count} }',
    `$d=Get-TreeIds ${dshRoot}; $m=Get-TreeIds ${mgrRoot}; $t=New-Object System.Collections.Generic.HashSet[int]; foreach($id in $d){[void]$t.Add([int]$id)}; foreach($id in $m){[void]$t.Add([int]$id)};`,
    '@{ dsh=(Sum-Set $d); managed=(Sum-Set $m); total=(Sum-Set $t) } | ConvertTo-Json -Compress',
  ].join(' ')

  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
    const parsed = JSON.parse(String(stdout || '').trim())
    return { dsh: { pid: dshPid || null, ...parsed.dsh }, managed: { pid: managedPid || null, ...parsed.managed }, total: parsed.total }
  } catch { return empty }
}

async function resolveHookPluginUrl(runDir) {
  if (fs.existsSync(HOOK_DIST_PATH)) {
    try {
      const mod = await import(pathToFileURL(HOOK_DIST_PATH).href)
      if (typeof mod.ensureDshHookPluginUrl === 'function') return mod.ensureDshHookPluginUrl()
    } catch {}
  }
  const fallbackPath = path.join(runDir, 'soak-hc-hook.mjs')
  if (!fs.existsSync(fallbackPath)) fs.writeFileSync(fallbackPath, MINIMAL_SOAK_HOOK_SOURCE, 'utf8')
  return pathToFileURL(fallbackPath).href
}

async function startMockSseServer() {
  const srv = http.createServer((req, res) => {
    const urlPath = (req.url || '').split('?')[0]
    if (req.method === 'POST' && urlPath.endsWith('/chat/completions')) {
      req.on('data', () => {})
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'SOAK_MOCK_OK' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => { srv.removeListener('error', rej); res() }) })
  return { server: srv, baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, close: () => new Promise((r) => srv.close(() => r())) }
}

async function runDshHeadless({ dshBin, args, stdinText, timeoutMs, envOverrides = {}, trackProc }) {
  const t0 = Date.now()
  return await new Promise((resolveRun) => {
    let settled = false, stdout = '', stderr = ''
    const proc = spawnDsh(dshBin, args, { cwd: WORKSPACE_ROOT, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...envOverrides } })
    const untrack = trackProc?.(proc)
    const finish = (res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      untrack?.()
      resolveRun({ ...res, latencyMs: Date.now() - t0 })
    }
    const timer = setTimeout(() => { void killPidTree(proc.pid); finish({ ok: false, exitCode: null, stdout, stderr, error: `Timeout after ${timeoutMs}ms` }) }, timeoutMs)
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (c) => { if (stdout.length < 65536) stdout += c })
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (c) => { if (stderr.length < 16384) stderr += c })
    proc.on('error', (err) => finish({ ok: false, exitCode: null, stdout, stderr, error: err.message }))
    proc.on('close', (code) => finish({ ok: code === 0, exitCode: code, stdout, stderr }))
    if (proc.stdin) { proc.stdin.on('error', () => {}); proc.stdin.write(stdinText); proc.stdin.end() }
  })
}

function percentile95(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
}

export async function runSoak(opts) {
  fs.mkdirSync(opts.runDir, { recursive: true })
  const dbPath = path.resolve(opts.runDir, 'workbench.db')
  const patchPath = path.join(opts.runDir, 'dsh-soak.patch.yml')
  const logPath = path.join(opts.runDir, 'dsh-web.log')
  const sessionUrlPath = path.join(opts.runDir, 'session-url.txt')
  const metricsPath = path.join(opts.runDir, 'metrics.jsonl')
  const eventsPath = path.join(opts.runDir, 'events.jsonl')
  const summaryPath = path.join(opts.runDir, 'summary.json')

  fs.writeFileSync(patchPath, `- id: workbench-dsh-bridge\n  config:\n    port: ${opts.port}\n    dbPath: ${JSON.stringify(dbPath.replace(/\\/g, '/'))}\n`, 'utf8')

  const dshBin = resolveDshBinary()
  const logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf8' })
  const secrets = [], tempPatchFiles = new Set(), activeProcs = new Set(), timers = new Set()
  let shuttingDown = false, inChaosWindow = false, sseAbortController = null, intentionalSseCycle = false, activeMockServer = null
  let dshProc = null, dshPid = null, managedPid = null, embedPort = null, origin = '', cookieHeader = ''
  let startedAt = Date.now(), baseline = null, latest = null, baselineTempPatchCount = countTempHcPatches()

  const stats = {
    probeLatencies: [], probeCount: 0, probeFailures: 0, unexpectedErrorCount: 0,
    sseFrames: 0, sseHeartbeats: 0, sseCycles: 0, sseUnexpectedErrors: 0,
    headlessRuns: 0, headlessPasses: 0, headlessFailures: 0, headlessLastLatencyMs: null,
    canaryRuns: 0, canaryPasses: 0, canaryFailures: 0, canaryLastLatencyMs: null,
    chaosRuns: 0, chaosPasses: 0, chaosFailures: 0, chaosMaxRecoveryMs: 0, chaosLastRecoveryMs: null,
  }

  const trackProc = (proc) => { activeProcs.add(proc); return () => activeProcs.delete(proc) }
  const addTimer = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn() }, ms); timers.add(t); return t }
  const bridgeHeaders = () => ({ ...(cookieHeader ? { Cookie: cookieHeader } : {}), 'X-Workbench-Bridge': '1' })

  const flushSummary = (completed = false, stopReason = undefined) => {
    const now = Date.now()
    const elapsedMs = Math.max(0, now - startedAt)
    const remainingMs = completed ? 0 : Math.max(0, opts.durationMs - elapsedMs)
    const deltas = baseline && latest
      ? { rssBytes: latest.rssBytes - baseline.rssBytes, handleCount: latest.handleCount - baseline.handleCount, dbBytes: latest.dbBytes - baseline.dbBytes, walBytes: latest.walBytes - baseline.walBytes, tempPatchCount: latest.tempPatchCount - baselineTempPatchCount }
      : { rssBytes: 0, handleCount: 0, dbBytes: 0, walBytes: 0, tempPatchCount: 0 }
    const raw = {
      runId: opts.runId, origin, port: opts.port, embedPort, managedPid, dshPid,
      startedAt: new Date(startedAt).toISOString(), updatedAt: new Date(now).toISOString(),
      durationMs: opts.durationMs, elapsedMs, remainingMs, completed, ...(stopReason ? { stopReason } : {}),
      baseline, latest, deltas,
      probe: { count: stats.probeCount, failures: stats.probeFailures, p95LatencyMs: percentile95(stats.probeLatencies) },
      sse: { frames: stats.sseFrames, heartbeats: stats.sseHeartbeats, cycles: stats.sseCycles, unexpectedErrors: stats.sseUnexpectedErrors },
      headless: { runs: stats.headlessRuns, passes: stats.headlessPasses, failures: stats.headlessFailures, lastLatencyMs: stats.headlessLastLatencyMs },
      canary: { skipped: !opts.canaryEnabled, runs: stats.canaryRuns, passes: stats.canaryPasses, failures: stats.canaryFailures, lastLatencyMs: stats.canaryLastLatencyMs },
      chaos: { skipped: !opts.chaosEnabled, runs: stats.chaosRuns, passes: stats.chaosPasses, failures: stats.chaosFailures, maxRecoveryMs: stats.chaosMaxRecoveryMs, lastRecoveryMs: stats.chaosLastRecoveryMs },
      unexpectedErrorCount: stats.unexpectedErrorCount,
    }
    const slo = evaluateSoakSlo(raw)
    const summary = { status: slo.status, alerts: slo.alerts, ...raw }
    writeJsonAtomic(summaryPath, summary, secrets)
    return summary
  }

  const runSample = async () => {
    const tree = await sampleProcessTrees(dshPid, managedPid)
    const snap = {
      ts: new Date().toISOString(), type: 'sample', elapsedMs: Math.max(0, Date.now() - startedAt),
      dsh: tree.dsh, managed: tree.managed, total: tree.total,
      rssBytes: tree.total.rssBytes, handleCount: tree.total.handleCount, processCount: tree.total.processCount,
      dbBytes: statBytesSafe(dbPath), walBytes: statBytesSafe(`${dbPath}-wal`),
      tempPatchCount: countTempHcPatches(), tempPatchDelta: 0,
    }
    snap.tempPatchDelta = snap.tempPatchCount - baselineTempPatchCount
    const point = { rssBytes: snap.rssBytes, handleCount: snap.handleCount, processCount: snap.processCount, dbBytes: snap.dbBytes, walBytes: snap.walBytes, tempPatchCount: snap.tempPatchCount }
    if (!baseline) baseline = point
    latest = point
    appendJsonl(metricsPath, snap, secrets)
    flushSummary(false)
  }

  const runProbe = async () => {
    const t0 = Date.now()
    let statusCode = 0, slotsStateCode = 0, statusLatencyMs = 0, slotsStateLatencyMs = 0, errText = ''
    try {
      const s0 = Date.now()
      const sRes = await fetch(`${origin}/workbench-bridge/status`, { headers: bridgeHeaders() })
      statusLatencyMs = Date.now() - s0
      statusCode = sRes.status
      if (sRes.ok) {
        const j = await sRes.json()
        if (j?.pid) managedPid = j.pid
        if (j?.embedPort !== undefined) embedPort = j.embedPort
      }
      const st0 = Date.now()
      const stRes = await fetch(`${origin}/workbench-bridge/slots/state`, { headers: bridgeHeaders() })
      slotsStateLatencyMs = Date.now() - st0
      slotsStateCode = stRes.status
      await stRes.text().catch(() => '')
    } catch (err) { errText = err?.message || String(err) }

    const totalMs = Date.now() - t0
    stats.probeCount += 1
    stats.probeLatencies.push(totalMs)
    if (stats.probeLatencies.length > 5000) stats.probeLatencies.shift()

    if (!inChaosWindow) {
      if (statusCode === 403 || statusCode >= 500 || slotsStateCode === 403 || slotsStateCode >= 500) stats.unexpectedErrorCount += 1
      if (errText || statusCode !== 200 || slotsStateCode !== 200) {
        stats.probeFailures += 1
        appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'probe_error', statusCode, slotsStateCode, latencyMs: totalMs, error: errText || `HTTP status=${statusCode} slots=${slotsStateCode}` }, secrets)
      }
    }
    appendJsonl(metricsPath, { ts: new Date().toISOString(), type: 'probe', elapsedMs: Math.max(0, Date.now() - startedAt), statusCode, slotsStateCode, statusLatencyMs, slotsStateLatencyMs, latencyMs: totalMs, sseFrames: stats.sseFrames, sseHeartbeats: stats.sseHeartbeats }, secrets)
    flushSummary(false)
  }

  const startSseLoop = () => {
    const connect = async () => {
      if (shuttingDown) return
      const ac = new AbortController()
      sseAbortController = ac
      try {
        const res = await fetch(`${origin}/workbench-bridge/slots/events`, { headers: { ...bridgeHeaders(), Accept: 'text/event-stream' }, signal: ac.signal })
        if (!res.ok || !res.body) {
          if (!inChaosWindow && !shuttingDown) {
            if (res.status === 403 || res.status >= 500) stats.unexpectedErrorCount += 1
            stats.sseUnexpectedErrors += 1
            appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'sse_error', status: res.status }, secrets)
          }
        } else {
          const reader = res.body.getReader(), decoder = new TextDecoder()
          let buf = ''
          while (!shuttingDown) {
            const { value, done } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            const lines = buf.split(/\r?\n/)
            buf = lines.pop() || ''
            for (const line of lines) {
              if (line.startsWith(':')) stats.sseHeartbeats += 1
              else if (line.startsWith('data:')) stats.sseFrames += 1
            }
          }
        }
      } catch (err) {
        if (!intentionalSseCycle && !shuttingDown && !inChaosWindow && err?.name !== 'AbortError') {
          stats.sseUnexpectedErrors += 1
          appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'sse_error', error: err?.message || String(err) }, secrets)
        }
      } finally {
        if (sseAbortController === ac) sseAbortController = null
        if (intentionalSseCycle) {
          intentionalSseCycle = false
          stats.sseCycles += 1
          appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'sse_cycle', frames: stats.sseFrames, heartbeats: stats.sseHeartbeats }, secrets)
          flushSummary(false)
          if (!shuttingDown) void connect()
        } else if (!shuttingDown) {
          addTimer(() => void connect(), 2000)
        }
      }
    }
    void connect()
  }

  const runHeadlessCheck = async () => {
    const tmpPatch = path.join(os.tmpdir(), `hc-soak-patch-${Date.now()}-${randomBytes(3).toString('hex')}.yml`)
    tempPatchFiles.add(tmpPatch)
    const mock = await startMockSseServer()
    activeMockServer = mock
    try {
      const hookUrl = await resolveHookPluginUrl(opts.runDir)
      const yaml = [
        '- id: session-title-llm', '  disabled: true',
        '- id: llm-pi-ai', '  config:', '    providers:', '      hc_soak_mock:',
        '        displayName: Soak Mock', '        api: openai-completions',
        `        baseURL: ${JSON.stringify(mock.baseUrl)}`, '        apiKeyEnv: HC_RUN_API_KEY',
        '        models:', '          - id: soak-mock-model', '            name: soak-mock-model',
        '- id: agent-default-model', '  config:', '    provider: hc_soak_mock', '    model: soak-mock-model',
        '- insert:', '    - id: hc-compare-hook', `      name: ${JSON.stringify(hookUrl)}`, '      config:', '        jsonOutput: true', '',
      ].join('\n')
      fs.writeFileSync(tmpPatch, yaml, 'utf8')
      const res = await runDshHeadless({
        dshBin, args: ['--profile', 'headless', '--patch', tmpPatch, '--json', '--permission-mode', 'read-only', '--approval-policy', 'never', '-'],
        stdinText: 'Reply SOAK_MOCK_OK', timeoutMs: 45000, envOverrides: { HC_RUN_API_KEY: 'soak-no-key' }, trackProc,
      })
      const ok = res.ok && res.stdout.includes('SOAK_MOCK_OK')
      stats.headlessRuns += 1
      if (ok) stats.headlessPasses += 1; else stats.headlessFailures += 1
      stats.headlessLastLatencyMs = res.latencyMs
      appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'headless', ok, exitCode: res.exitCode, latencyMs: res.latencyMs, ...(ok ? {} : { error: res.error || res.stderr.slice(0, 400) || 'Missing SOAK_MOCK_OK' }) }, secrets)
    } catch (err) {
      stats.headlessRuns += 1; stats.headlessFailures += 1
      appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'headless', ok: false, error: err?.message || String(err) }, secrets)
    } finally {
      tempPatchFiles.delete(tmpPatch)
      try { fs.unlinkSync(tmpPatch) } catch {}
      await mock.close().catch(() => {})
      if (activeMockServer === mock) activeMockServer = null
      flushSummary(false)
    }
  }

  const runCanaryCheck = async () => {
    if (!opts.canaryEnabled) return
    const res = await runDshHeadless({
      dshBin, args: ['--profile', 'headless', '--json', '--permission-mode', 'read-only', '--approval-policy', 'never', '-'],
      stdinText: 'Reply with exactly OK and nothing else.', timeoutMs: 60000, trackProc,
    })
    const ok = Boolean(res.ok && /\bOK\b/i.test(res.stdout))
    stats.canaryRuns += 1
    if (ok) stats.canaryPasses += 1; else stats.canaryFailures += 1
    stats.canaryLastLatencyMs = res.latencyMs
    appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'canary', ok, exitCode: res.exitCode, latencyMs: res.latencyMs, ...(ok ? {} : { error: res.error || res.stderr.slice(0, 400) || 'Canary did not return OK' }) }, secrets)
    flushSummary(false)
  }

  const runChaosCheck = async () => {
    if (!opts.chaosEnabled) return
    let oldPid = null
    try {
      const st = await (await fetch(`${origin}/workbench-bridge/status`, { headers: bridgeHeaders() })).json()
      if (st?.mode !== 'managed' || st?.running !== true || Number(st?.port) !== opts.port || !Number.isInteger(st?.pid) || st.pid <= 0) {
        stats.chaosRuns += 1; stats.chaosFailures += 1
        appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'chaos', ok: false, error: `Unsafe chaos precondition: mode=${st?.mode} running=${st?.running} port=${st?.port} pid=${st?.pid}` }, secrets)
        flushSummary(false)
        return
      }
      oldPid = st.pid
      inChaosWindow = true
      const t0 = Date.now()
      await killPidTree(oldPid)
      let recovered = false, newPid = null
      const deadline = Date.now() + 30000
      while (Date.now() < deadline && !shuttingDown) {
        await sleep(250)
        try {
          const r1 = await fetch(`${origin}/workbench-bridge/status`, { headers: bridgeHeaders() })
          if (r1.status !== 200) continue
          const j1 = await r1.json()
          if (j1?.mode === 'managed' && j1?.running === true && Number.isInteger(j1?.pid) && j1.pid > 0 && j1.pid !== oldPid) {
            const r2 = await fetch(`${origin}/workbench-bridge/slots/state`, { headers: bridgeHeaders() })
            if (r2.status === 200) { recovered = true; newPid = j1.pid; managedPid = newPid; break }
          }
        } catch {}
      }
      const recoveryMs = Date.now() - t0
      stats.chaosRuns += 1; stats.chaosLastRecoveryMs = recoveryMs
      if (recoveryMs > stats.chaosMaxRecoveryMs) stats.chaosMaxRecoveryMs = recoveryMs
      if (recovered) stats.chaosPasses += 1; else stats.chaosFailures += 1
      appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'chaos', ok: recovered, sloPass: recovered && recoveryMs < 15000, oldPid, newPid, recoveryMs, ...(recovered ? {} : { error: 'Timed out waiting for managed kernel recovery' }) }, secrets)
    } catch (err) {
      stats.chaosRuns += 1; stats.chaosFailures += 1
      appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'chaos', ok: false, oldPid, error: err?.message || String(err) }, secrets)
    } finally {
      inChaosWindow = false
      flushSummary(false)
    }
  }

  let shutdownPromise = null, resolveRunPromise = null
  const shutdown = (reason = 'completed') => {
    if (shutdownPromise) return shutdownPromise
    shuttingDown = true
    shutdownPromise = (async () => {
      for (const t of timers) clearTimeout(t)
      timers.clear()
      try { sseAbortController?.abort('shutdown') } catch {}
      if (activeMockServer) await activeMockServer.close().catch(() => {})
      for (const p of [...activeProcs]) await killPidTree(p.pid)
      await runSample().catch(() => {})
      await killPidTree(managedPid)
      await killPidTree(dshPid)
      for (const f of [...tempPatchFiles]) { try { fs.unlinkSync(f) } catch {} }
      const finalSummary = flushSummary(true, reason)
      try { logStream.end() } catch {}
      resolveRunPromise?.(finalSummary)
      return finalSummary
    })()
    return shutdownPromise
  }

  const onSigInt = () => void shutdown('SIGINT')
  const onSigTerm = () => void shutdown('SIGTERM')
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  try {
    dshProc = spawnDsh(dshBin, ['--profile', 'web', '--patch', patchPath, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
      cwd: WORKSPACE_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    })
    dshPid = dshProc.pid ?? null

    const entryUrl = await new Promise((resolveUrl, rejectUrl) => {
      let settled = false, buf = ''
      const startupTimer = setTimeout(() => { if (!settled) { settled = true; rejectUrl(new Error('Timed out waiting for `dsh web:` entry URL')) } }, 60000)
      const handleChunk = (chunk) => {
        const clean = String(chunk).replace(ANSI_RE, '')
        const m = /dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/i.exec(clean)
        if (m && !settled) {
          settled = true; clearTimeout(startupTimer)
          const tok = new URL(m[1]).searchParams.get('token')
          if (tok) secrets.push(tok)
          resolveUrl(m[1])
        }
        logStream.write(redactSensitiveText(clean, secrets))
      }
      dshProc.stdout?.setEncoding('utf8')
      dshProc.stdout?.on('data', (c) => { buf += c; handleChunk(c) })
      dshProc.stderr?.setEncoding('utf8')
      dshProc.stderr?.on('data', handleChunk)
      dshProc.once('error', (err) => { if (!settled) { settled = true; clearTimeout(startupTimer); rejectUrl(err) } })
      dshProc.once('exit', (code) => { if (!settled) { settled = true; clearTimeout(startupTimer); rejectUrl(new Error(`dsh web exited early with code=${code}; tail=${redactSensitiveText(buf.slice(-400), secrets)}`)) } })
    })

    fs.writeFileSync(sessionUrlPath, `${entryUrl}\n`, { encoding: 'utf8', mode: 0o600 })
    origin = new URL(entryUrl).origin

    const bootRes = await fetch(entryUrl, { redirect: 'manual' })
    cookieHeader = parseSetCookies(bootRes.headers)
    if (cookieHeader) {
      for (const kv of cookieHeader.split(';')) {
        const val = kv.split('=').slice(1).join('=').trim()
        if (val) secrets.push(val)
      }
    }

    const readyDeadline = Date.now() + 60000
    let bridgeReady = false
    while (Date.now() < readyDeadline && !shuttingDown) {
      try {
        const stRes = await fetch(`${origin}/workbench-bridge/status`, { headers: bridgeHeaders() })
        if (stRes.ok) {
          const st = await stRes.json()
          if (st?.mode === 'managed' && st?.running === true && Number.isInteger(st?.pid) && st.pid > 0) {
            managedPid = st.pid; embedPort = st.embedPort ?? null; bridgeReady = true; break
          }
        }
      } catch {}
      await sleep(300)
    }
    if (!bridgeReady) throw new Error('Workbench bridge did not reach mode=managed & running=true within 60s')

    startedAt = Date.now()
    baselineTempPatchCount = countTempHcPatches()
    await runSample()
    await runProbe()
    startSseLoop()

    const scheduleRecurring = (intervalMin, taskFn) => {
      const ms = Math.max(1000, Math.round(intervalMin * 60_000))
      const arm = () => { if (!shuttingDown) addTimer(async () => { if (!shuttingDown) { try { await taskFn() } catch {}; arm() } }, ms) }
      arm()
    }

    scheduleRecurring(opts.sampleIntervalMin, runSample)
    scheduleRecurring(opts.probeIntervalMin, runProbe)
    scheduleRecurring(opts.sseCycleMin, async () => { if (sseAbortController) { intentionalSseCycle = true; sseAbortController.abort('sse-cycle-reconnect') } })
    scheduleRecurring(opts.headlessIntervalMin, runHeadlessCheck)
    if (opts.canaryEnabled) scheduleRecurring(opts.canaryIntervalMin, runCanaryCheck)
    if (opts.chaosEnabled) scheduleRecurring(opts.chaosIntervalMin, runChaosCheck)

    console.log(redactSensitiveText(`[soak] started runId=${opts.runId} origin=${origin} port=${opts.port} dshPid=${dshPid} managedPid=${managedPid} durationMs=${opts.durationMs}`, secrets))
    return await new Promise((resolveDone) => {
      resolveRunPromise = resolveDone
      addTimer(() => void shutdown('duration-complete'), opts.durationMs)
    })
  } catch (err) {
    appendJsonl(eventsPath, { ts: new Date().toISOString(), type: 'fatal', error: err?.message || String(err) }, secrets)
    await shutdown('fatal-error')
    throw err
  } finally {
    process.removeListener('SIGINT', onSigInt)
    process.removeListener('SIGTERM', onSigTerm)
  }
}

const isDirectRun = Boolean(process.argv[1]) && (
  process.platform === 'win32'
    ? path.resolve(process.argv[1] || '').toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
    : path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
)

if (isDirectRun) {
  let opts
  try { opts = parseSoakArgs(process.argv.slice(2)) } catch (err) { console.error(`[soak] ${err.message}`); process.exit(1) }
  if (opts.help) {
    console.log('Usage: node scripts/soak-72h-runner.mjs [--duration-hours 72 | --duration-minutes N] [--port 13090] [--run-id id] [--run-dir path] [--sample-interval-min 1] [--probe-interval-min 2] [--sse-cycle-min 10] [--headless-interval-min 15] [--canary-interval-min 360] [--chaos-interval-min 720] [--no-canary] [--no-chaos]')
    process.exit(0)
  }
  runSoak(opts)
    .then((s) => { console.log(redactSensitiveText(`[soak] finished runId=${s.runId} status=${s.status} elapsedMs=${s.elapsedMs} alerts=${s.alerts.length}`)); process.exit(0) })
    .catch((err) => { console.error(redactSensitiveText(`[soak] failed: ${err?.stack || err?.message || err}`)); process.exit(1) })
}
