import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'

const MINIMAL_OS_ENV_KEYS: ReadonlyArray<string> = [
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'PATHEXT',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'PATH',
]

const FORBIDDEN_ENV_PREFIXES: ReadonlyArray<string> = [
  'OPENAI_',
  'ANTHROPIC_',
  'DEEPSEEK_',
  'GEMINI_',
  'DSH_',
]

const FORBIDDEN_ENV_PATTERNS: ReadonlyArray<RegExp> = [
  /_API_KEY$/i,
  /_TOKEN$/i,
  /_SECRET(?:_|$)/i,
  /_PASSWORD(?:_|$)/i,
  /^GOOGLE_API_KEY$/i,
  /^ELECTRON_RUN_AS_NODE$/i,
]

const DEFAULT_MANAGED_NODE_CANDIDATES_WIN32: ReadonlyArray<string> = [
  'D:\\DEEPSEEK_HARNESS_V0.2\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe',
]

export interface ManagedNodeResolution {
  executable: string
  source: 'override' | 'env' | 'managed_dsh' | 'exec_path'
  isElectron: boolean
}

function looksLikeElectron(exePath: string): boolean {
  return /deepseek\s*harness\.exe$|electron(?:\.exe)?$/i.test(exePath)
}

/**
 * Resolves the managed Node executable (preferring DSH's bundled Node v24.x runtime
 * over Electron or arbitrary system binaries).
 */
export function resolveManagedNodeExecutable(options: {
  overridePath?: string
  extraCandidatePaths?: string[]
  sourceEnv?: NodeJS.ProcessEnv
} = {}): ManagedNodeResolution {
  const sourceEnv = options.sourceEnv ?? process.env
  const override = options.overridePath?.trim()
  if (override && existsSync(override)) {
    return { executable: override, source: 'override', isElectron: looksLikeElectron(override) }
  }

  const fromEnv = sourceEnv.DSH_MANAGED_NODE?.trim()
  if (fromEnv && existsSync(fromEnv)) {
    return { executable: fromEnv, source: 'env', isElectron: looksLikeElectron(fromEnv) }
  }

  const candidates: string[] = [...(options.extraCandidatePaths ?? [])]
  if (process.platform === 'win32') {
    candidates.push(...DEFAULT_MANAGED_NODE_CANDIDATES_WIN32)
    const localAppData = sourceEnv.LOCALAPPDATA?.trim()
    if (localAppData) {
      candidates.push(
        join(
          localAppData,
          'DeepSeekHarness',
          'resources',
          'runtime',
          'primary-runtime',
          'dependencies',
          'node',
          'bin',
          'node.exe',
        ),
      )
    }
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return { executable: candidate, source: 'managed_dsh', isElectron: looksLikeElectron(candidate) }
    }
  }

  return {
    executable: process.execPath,
    source: 'exec_path',
    isElectron: looksLikeElectron(process.execPath),
  }
}

function isForbiddenInheritedKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true
  return FORBIDDEN_ENV_PATTERNS.some((re) => re.test(upper))
}

function lookupEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key]
  const upper = key.toUpperCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v
  }
  return undefined
}

/**
 * Strips every case-variant of `ELECTRON_RUN_AS_NODE` from a browser launch environment
 * so `msedge.exe` / `chrome.exe` never boot in Node mode.
 */
export function sanitizeBrowserEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue
    if (k.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue
    out[k] = v
  }
  return out
}

export interface MinimalEnvOptions {
  targetKind?: 'generic' | 'dsh_shadow' | 'browser'
  shadowDshHome?: string
  useElectronAsNode?: boolean
  allowLiveModelKeys?: boolean
  allowedModelKeyNames?: string[]
  extraAllowedKeys?: string[]
  overrides?: Record<string, string>
  sourceEnv?: NodeJS.ProcessEnv
}

/**
 * Builds a strict minimal environment allowlist for preview subprocesses.
 * Never inherits host API keys, tokens, secrets, `DSH_*`, or `ELECTRON_RUN_AS_NODE`
 * unless explicitly opted in.
 */
export function buildMinimalEnvWhitelist(options: MinimalEnvOptions = {}): Record<string, string> {
  const sourceEnv = options.sourceEnv ?? process.env
  const targetKind = options.targetKind ?? 'generic'
  const out: Record<string, string> = {
    FORCE_COLOR: '0',
    PYTHONUTF8: '1',
  }

  for (const key of MINIMAL_OS_ENV_KEYS) {
    const val = lookupEnvCaseInsensitive(sourceEnv, key)
    if (val !== undefined) {
      out[key] = val
    }
  }

  for (const key of options.extraAllowedKeys ?? []) {
    if (!key || isForbiddenInheritedKey(key)) continue
    const val = lookupEnvCaseInsensitive(sourceEnv, key)
    if (val !== undefined) out[key] = val
  }

  if (options.allowLiveModelKeys === true && options.allowedModelKeyNames) {
    for (const key of options.allowedModelKeyNames) {
      if (!key) continue
      const val = lookupEnvCaseInsensitive(sourceEnv, key)
      if (val !== undefined) out[key] = val
    }
  }

  if (targetKind === 'dsh_shadow') {
    if (options.shadowDshHome) {
      out.DSH_HOME = options.shadowDshHome
    }
    if (options.useElectronAsNode === true) {
      out.ELECTRON_RUN_AS_NODE = '1'
    }
  }

  if (options.overrides) {
    for (const [k, v] of Object.entries(options.overrides)) {
      out[k] = v
    }
  }

  if (targetKind === 'browser') {
    return sanitizeBrowserEnv(out)
  }

  // Final defense: ensure generic subprocesses never inherit ELECTRON_RUN_AS_NODE accidentally.
  if (targetKind === 'generic') {
    return sanitizeBrowserEnv(out)
  }

  return out
}

function runExecFile(
  file: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          return
        }
        const e = err as { code?: number | string }
        resolve({
          ok: false,
          code: typeof e.code === 'number' ? e.code : null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? err.message ?? ''),
        })
      },
    )
  })
}

/**
 * Queries OS process start timestamps (Unix epoch ms) in a single batched call per platform.
 * Used with `(pid, processStartedAt)` to avoid killing recycled PIDs during orphan reclamation.
 */
export async function batchQueryProcessStartTimes(
  pids: readonly number[],
): Promise<Map<number, number | null>> {
  const result = new Map<number, number | null>()
  const validPids = Array.from(
    new Set(pids.filter((p) => Number.isInteger(p) && p > 0)),
  )
  for (const pid of validPids) {
    result.set(pid, null)
  }
  if (validPids.length === 0) return result

  if (process.platform === 'win32') {
    const pidList = validPids.join(',')
    const psScript = [
      `$ids = @(${pidList})`,
      `foreach ($id in $ids) {`,
      `  try {`,
      `    $p = [System.Diagnostics.Process]::GetProcessById($id)`,
      `    $ms = [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`,
      `    Write-Output "$id=$ms"`,
      `  } catch {`,
      `    Write-Output "$id=null"`,
      `  }`,
      `}`,
    ].join('; ')
    const res = await runExecFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      7_000,
    )
    if (res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const m = /^(\d+)=(\d+|null)$/.exec(line.trim())
        if (!m?.[1] || !m[2]) continue
        const pid = Number(m[1])
        result.set(pid, m[2] === 'null' ? null : Number(m[2]))
      }
    }
    return result
  }

  // POSIX fallback
  for (const pid of validPids) {
    const res = await runExecFile('ps', ['-o', 'lstart=', '-p', String(pid)], 3_000)
    if (!res.ok) {
      result.set(pid, null)
      continue
    }
    const text = res.stdout.trim()
    const parsed = text ? Date.parse(text) : Number.NaN
    result.set(pid, Number.isFinite(parsed) ? parsed : null)
  }
  return result
}

export async function queryProcessStartTimeMs(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const map = await batchQueryProcessStartTimes([pid])
  return map.get(pid) ?? null
}

/**
 * Verifies that an observed OS process matches a recorded `(pid, processStartedAt)` identity.
 */
export function isSameProcess(
  recordedStartedAtMs: number | null,
  observedStartedAtMs: number | null,
  toleranceMs = 5_000,
): boolean {
  if (observedStartedAtMs === null || !Number.isFinite(observedStartedAtMs)) return false
  if (recordedStartedAtMs === null || !Number.isFinite(recordedStartedAtMs)) return false
  return Math.abs(observedStartedAtMs - recordedStartedAtMs) <= toleranceMs
}

export function isLoopbackPortOpen(
  port: number,
  host = '127.0.0.1',
  timeoutMs = 400,
): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    let settled = false
    const done = (open: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    const socket = createConnection({ host, port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

export async function waitForPortReleased(
  port: number,
  timeoutMs = 5_000,
  host = '127.0.0.1',
): Promise<boolean> {
  const deadline = Date.now() + Math.max(200, timeoutMs)
  while (Date.now() <= deadline) {
    const open = await isLoopbackPortOpen(port, host, 250)
    if (!open) return true
    await new Promise((r) => setTimeout(r, 80))
  }
  return !(await isLoopbackPortOpen(port, host, 250))
}

export interface KillProcessTreeResult {
  killed: boolean
  alreadyExited: boolean
  portReleased: boolean
}

/**
 * Terminates a full process tree safely:
 * - Windows: `taskkill /PID <pid> /T /F` (never plain `child.kill()` which leaks children).
 * - POSIX: process group `-pid` then `pid`.
 * - Optionally waits for a bound loopback port to be released.
 */
export async function killProcessTree(
  pid: number,
  options: { verifyPort?: number | null; portWaitTimeoutMs?: number } = {},
): Promise<KillProcessTreeResult> {
  let killed = false
  let alreadyExited = false

  if (!Number.isInteger(pid) || pid <= 0) {
    alreadyExited = true
  } else if (process.platform === 'win32') {
    const res = await runExecFile('taskkill', ['/PID', String(pid), '/T', '/F'], 10_000)
    if (res.ok) {
      killed = true
    } else {
      const combined = `${res.stdout}\n${res.stderr}`
      if (res.code === 128 || /not found|no running instance|没有找到/i.test(combined)) {
        alreadyExited = true
      }
    }
  } else {
    try {
      process.kill(-pid, 'SIGTERM')
      killed = true
    } catch {
      try {
        process.kill(pid, 'SIGTERM')
        killed = true
      } catch {
        alreadyExited = true
      }
    }
    if (killed) {
      await new Promise((r) => setTimeout(r, 150))
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Process already exited after SIGTERM
        }
      }
    }
  }

  let portReleased = true
  if (typeof options.verifyPort === 'number' && options.verifyPort > 0) {
    portReleased = await waitForPortReleased(options.verifyPort, options.portWaitTimeoutMs ?? 5_000)
  }

  return { killed, alreadyExited, portReleased }
}

export interface ProcessControlAdapter {
  queryStartTimes(pids: readonly number[]): Promise<Map<number, number | null>>
  killTree(
    pid: number,
    options?: { verifyPort?: number | null; portWaitTimeoutMs?: number },
  ): Promise<KillProcessTreeResult>
  waitForPortReleased(port: number, timeoutMs?: number): Promise<boolean>
}

export const defaultProcessControlAdapter: ProcessControlAdapter = {
  queryStartTimes: batchQueryProcessStartTimes,
  killTree: killProcessTree,
  waitForPortReleased,
}
