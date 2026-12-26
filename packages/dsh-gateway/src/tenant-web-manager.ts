import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, resolve, sep } from 'node:path'

export interface DshCommandSpec {
  command: string
  argsPrefix: string[]
  env?: Record<string, string>
}

export interface TenantWebInstanceConfig {
  tenantId: string
  dshHome?: string
  port?: number
  trustedHosts?: string[]
  extraArgs?: string[]
  env?: Record<string, string>
  readyTimeoutMs?: number
}

export interface TenantWebPublicStatus {
  tenantId: string
  host: '127.0.0.1'
  port: number
  pid?: number
  state: 'starting' | 'running' | 'stopped' | 'error'
  error?: string
}

export interface TenantWebInstanceStatus extends TenantWebPublicStatus {
  dshHome: string
  url?: string
  token?: string
}

export interface TenantWebManagerOptions {
  baseHomeDir: string
  dshCommand?: DshCommandSpec
  startupTimeoutMs?: number
}

const TENANT_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const READY_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(\/[^\s"'<>]*)?/i
const READY_URL_COMPLETE_PARTIAL_RE =
  /(https?:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(\/[^\s"'<>]*)?)(?=\s)/i
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000
const MAX_STREAM_BUFFER_CHARS = 64 * 1024

const MINIMAL_HOST_ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'NODE_ENV', 'NO_COLOR', 'FORCE_COLOR', 'CI',
])

export function validateTenantIdSegment(tenantId: string): string {
  const trimmed = tenantId.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    !TENANT_SEGMENT_RE.test(trimmed) ||
    trimmed.includes('..')
  ) {
    throw new Error(
      `INVALID_TENANT_ID: "${tenantId}" must match ${TENANT_SEGMENT_RE.source} without ".."`,
    )
  }
  return trimmed
}

function validatePortRange(port: number, allowZero: boolean): number {
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
    throw new Error(
      `INVALID_TUNNEL_PORT: port must be an integer in ${allowZero ? '0' : '1'}..65535, got ${port}`,
    )
  }
  return port
}

/**
 * Ensures `extraArgs` cannot override the loopback-only `--host 127.0.0.1` binding.
 */
function assertSafeExtraArgs(extraArgs: readonly string[]): void {
  for (const arg of extraArgs) {
    if (
      arg === '--host' ||
      arg.startsWith('--host=') ||
      arg === '-H' ||
      arg === '--no-open' ||
      arg === '--port' ||
      arg.startsWith('--port=')
    ) {
      throw new Error(
        `UNSAFE_TENANT_WEB_ARG: "${arg}" cannot be overridden in extraArgs (use config.port / loopback-only binding)`,
      )
    }
  }
}

/**
 * Parses a Windows `dsh.cmd` batch shim into a direct Electron/Node invocation
 * without spawning a shell.
 */
export function parseDshCmdShim(cmdContent: string, cmdDir: string): DshCommandSpec {
  const normalizedDir = cmdDir.endsWith(sep) ? cmdDir : `${cmdDir}${sep}`
  const expandDp0 = (raw: string): string =>
    resolve(raw.replace(/%~dp0/gi, normalizedDir))

  const exposeMatch = cmdContent.match(
    /"([^"]+\.exe)"\s+--expose-internals\s+"([^"]+\.js)"/i,
  )
  if (exposeMatch?.[1] && exposeMatch[2]) {
    const env: Record<string, string> = {}
    if (/ELECTRON_RUN_AS_NODE=1/i.test(cmdContent)) {
      env.ELECTRON_RUN_AS_NODE = '1'
    }
    return {
      command: expandDp0(exposeMatch[1]),
      argsPrefix: ['--expose-internals', expandDp0(exposeMatch[2])],
      env: Object.keys(env).length > 0 ? env : undefined,
    }
  }

  const plainMatch = cmdContent.match(/"([^"]+\.exe)"\s+"([^"]+\.js)"/i)
  if (plainMatch?.[1] && plainMatch[2]) {
    const env: Record<string, string> = {}
    if (/ELECTRON_RUN_AS_NODE=1/i.test(cmdContent)) {
      env.ELECTRON_RUN_AS_NODE = '1'
    }
    return {
      command: expandDp0(plainMatch[1]),
      argsPrefix: [expandDp0(plainMatch[2])],
      env: Object.keys(env).length > 0 ? env : undefined,
    }
  }

  throw new Error('DSH_SHIM_PARSE_FAILED: unable to locate runtime executable and cli.js in dsh.cmd')
}

export function resolveDshCommand(): DshCommandSpec {
  const pathEnv = process.env.PATH ?? ''
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const candidates = process.platform === 'win32' ? ['dsh.cmd', 'dsh.bat', 'dsh'] : ['dsh']

  for (const dir of dirs) {
    for (const file of candidates) {
      const full = resolve(dir, file)
      if (!existsSync(full)) continue
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
        const content = readFileSync(full, 'utf8')
        return parseDshCmdShim(content, dirname(full))
      }
      return { command: full, argsPrefix: [] }
    }
  }

  throw new Error('DSH_CLI_NOT_FOUND: could not locate dsh executable on PATH')
}

/**
 * Terminates a process and its entire descendant tree.
 * On Windows uses async `taskkill /PID <pid> /T /F` to avoid leaking Electron/Node grandchildren.
 */
export async function killProcessTree(pid: number | undefined, child?: ChildProcess): Promise<void> {
  if (!pid || pid <= 0) return

  if (process.platform === 'win32') {
    const taskkillFailed = await new Promise<boolean>((done) => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000 },
        (err) => done(Boolean(err)),
      )
    })
    if (taskkillFailed && child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already exited
      }
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 1000)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          done()
        })
      })
    }
    return
  }

  const sendPosixSignal = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal)
      return true
    } catch {
      try {
        process.kill(pid, signal)
        return true
      } catch {
        return false
      }
    }
  }

  if (!sendPosixSignal('SIGTERM')) {
    return
  }
  await new Promise<void>((done) => {
    const timer = setTimeout(() => {
      sendPosixSignal('SIGKILL')
      done()
    }, 1500)
    timer.unref?.()
    if (child) {
      child.once('exit', () => {
        clearTimeout(timer)
        done()
      })
    } else {
      done()
    }
  })
}

/**
 * Safely deletes a directory tree after explicitly unlinking any symlinks/junctions
 * so Windows NTFS junctions can never be traversed into source directories.
 */
export function cleanupDirectorySafe(dirPath: string): void {
  if (!existsSync(dirPath)) return
  let stat
  try {
    stat = lstatSync(dirPath)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    unlinkSync(dirPath)
    return
  }
  if (!stat.isDirectory()) {
    rmSync(dirPath, { force: true })
    return
  }
  for (const entry of readdirSync(dirPath)) {
    const childPath = resolve(dirPath, entry)
    try {
      const childStat = lstatSync(childPath)
      if (childStat.isSymbolicLink()) {
        unlinkSync(childPath)
      } else if (childStat.isDirectory()) {
        cleanupDirectorySafe(childPath)
      } else {
        rmSync(childPath, { force: true })
      }
    } catch {
      // Ignore transient ENOENT during recursive teardown
    }
  }
  rmSync(dirPath, { recursive: true, force: true })
}

function isSubPath(parentDir: string, candidatePath: string): boolean {
  const normParent = parentDir.toLowerCase()
  const normChild = candidatePath.toLowerCase()
  if (normChild === normParent) return false
  const withSep = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`
  return normChild.startsWith(withSep)
}

/**
 * Builds a strict minimal allowlisted environment for a tenant `dsh web` process.
 * Never clones arbitrary host `process.env` secrets (`DSH_*`, `OPENAI_*`, API keys, etc.).
 */
export function buildMinimalEnvWhitelist(
  dshHome: string,
  spec: DshCommandSpec,
  extraEnv?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue
    if (!MINIMAL_HOST_ENV_ALLOWLIST.has(k.toUpperCase())) continue
    env[k] = v
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k.toUpperCase() === 'DSH_HOME') continue
      env[k] = v
    }
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (k.toUpperCase() === 'DSH_HOME') continue
      env[k] = v
    }
  }
  // Always pin DSH_HOME last so no override can escape tenant process isolation.
  env.DSH_HOME = dshHome
  return env
}

function toPublicStatus(status: TenantWebInstanceStatus): TenantWebPublicStatus {
  const out: TenantWebPublicStatus = {
    tenantId: status.tenantId,
    host: status.host,
    port: status.port,
    state: status.state,
  }
  if (status.pid !== undefined) out.pid = status.pid
  if (status.error !== undefined) out.error = status.error
  return out
}

function capTailBuffer(buf: string): string {
  return buf.length > MAX_STREAM_BUFFER_CHARS ? buf.slice(-MAX_STREAM_BUFFER_CHARS) : buf
}

interface ManagedTenantProcess {
  status: TenantWebInstanceStatus
  child?: ChildProcess
  startPromise?: Promise<TenantWebInstanceStatus>
  aborted: boolean
  abortStart?: () => void
}

/**
 * Orchestrates one isolated `dsh web` child process per tenant with its own
 * dedicated `DSH_HOME` directory and loopback-only binding (`127.0.0.1:<port>`).
 */
export class TenantWebManager {
  private readonly baseHomeDir: string
  private readonly dshCommand?: DshCommandSpec
  private readonly startupTimeoutMs: number
  private readonly instances = new Map<string, ManagedTenantProcess>()
  private readonly usedHomes = new Map<string, string>()

  constructor(options: TenantWebManagerOptions) {
    if (!options.baseHomeDir?.trim()) {
      throw new Error('INVALID_BASE_HOME_DIR: baseHomeDir must be non-empty')
    }
    this.baseHomeDir = resolve(options.baseHomeDir)
    this.dshCommand = options.dshCommand
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  }

  private resolveTenantHome(tenantId: string, explicitHome?: string): string {
    if (explicitHome !== undefined) {
      const absHome = resolve(explicitHome)
      mkdirSync(absHome, { recursive: true })
      const realHome = realpathSync(absHome)
      this.assertUniqueHome(tenantId, realHome)
      return realHome
    }
    mkdirSync(this.baseHomeDir, { recursive: true })
    const realBase = realpathSync(this.baseHomeDir)
    const candidate = resolve(realBase, tenantId)
    mkdirSync(candidate, { recursive: true })
    const realCandidate = realpathSync(candidate)
    if (!isSubPath(realBase, realCandidate)) {
      throw new Error(
        `TENANT_HOME_ESCAPE: resolved DSH_HOME "${realCandidate}" escapes baseHomeDir "${realBase}"`,
      )
    }
    this.assertUniqueHome(tenantId, realCandidate)
    return realCandidate
  }

  private assertUniqueHome(tenantId: string, realHome: string): void {
    const key = realHome.toLowerCase()
    const existingOwner = this.usedHomes.get(key)
    if (existingOwner && existingOwner !== tenantId) {
      throw new Error(
        `DUPLICATE_TENANT_DSH_HOME: "${realHome}" is already assigned to tenant "${existingOwner}"`,
      )
    }
    this.usedHomes.set(key, tenantId)
  }

  async startTenant(cfg: TenantWebInstanceConfig): Promise<TenantWebInstanceStatus> {
    const tenantId = validateTenantIdSegment(cfg.tenantId)
    const existing = this.instances.get(tenantId)
    if (existing?.status.state === 'running') {
      return { ...existing.status }
    }
    if (existing?.startPromise) {
      return existing.startPromise
    }

    const requestedPort = validatePortRange(cfg.port ?? 0, true)
    const extraArgs = cfg.extraArgs ?? []
    assertSafeExtraArgs(extraArgs)

    const dshHome = this.resolveTenantHome(tenantId, cfg.dshHome)
    const spec = this.dshCommand ?? resolveDshCommand()
    if (!isAbsolute(spec.command) && !spec.command.includes(sep)) {
      // Allow bare command names resolved via PATH when explicitly passed
    }

    const args = [
      ...spec.argsPrefix,
      'web',
      '--no-open',
      '--host',
      '127.0.0.1',
      '--port',
      String(requestedPort),
    ]
    const effectiveTrustedHosts =
      cfg.trustedHosts !== undefined ? cfg.trustedHosts : ['iroh-tunnel.invalid']
    for (const host of effectiveTrustedHosts) {
      const trimmed = host.trim()
      if (trimmed) {
        args.push('--trusted-host', trimmed)
      }
    }
    args.push(...extraArgs)

    const entry: ManagedTenantProcess = {
      status: {
        tenantId,
        dshHome,
        host: '127.0.0.1',
        port: requestedPort,
        state: 'starting',
      },
      aborted: false,
    }
    this.instances.set(tenantId, entry)

    const startupTimeout = cfg.readyTimeoutMs ?? this.startupTimeoutMs

    const run = (async (): Promise<TenantWebInstanceStatus> => {
      let child: ChildProcess | undefined
      try {
        if (entry.aborted) {
          throw new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" was stopped before spawn`)
        }

        child = spawn(spec.command, args, {
          cwd: dshHome,
          env: buildMinimalEnvWhitelist(dshHome, spec, cfg.env),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
        entry.child = child
        entry.status.pid = child.pid

        if (entry.aborted) {
          throw new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" was stopped during startup`)
        }

        const ready = await new Promise<{ port: number; url: string; token?: string }>(
          (resolveReady, rejectReady) => {
            let settled = false
            let stdoutBuf = ''
            let stderrBuf = ''
            let stderrTail = ''

            const timer = setTimeout(() => {
              if (settled) return
              settled = true
              rejectReady(
                new Error(
                  `TENANT_WEB_START_TIMEOUT: tenant "${tenantId}" did not report ready URL within ${startupTimeout}ms${stderrTail ? ` (${stderrTail.slice(-300)})` : ''}`,
                ),
              )
            }, startupTimeout)
            timer.unref?.()

            entry.abortStart = () => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              rejectReady(
                new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" stopped during startup`),
              )
            }

            const resolveFromMatch = (fullUrl: string, portStr: string) => {
              const actualPort = Number.parseInt(portStr, 10)
              if (!Number.isInteger(actualPort) || actualPort < 1 || actualPort > 65535) return
              if (requestedPort > 0 && actualPort !== requestedPort) {
                settled = true
                clearTimeout(timer)
                rejectReady(
                  new Error(
                    `TENANT_WEB_PORT_MISMATCH: expected ${requestedPort}, got ${actualPort}`,
                  ),
                )
                return
              }
              let token: string | undefined
              try {
                const parsed = new URL(fullUrl)
                token = parsed.searchParams.get('token') ?? undefined
              } catch {
                // Keep URL without token if unparseable
              }
              settled = true
              clearTimeout(timer)
              resolveReady({ port: actualPort, url: fullUrl, token })
            }

            const checkCompleteLine = (line: string) => {
              if (settled) return
              const match = line.match(READY_URL_RE)
              if (match?.[0] && match[1]) {
                resolveFromMatch(match[0], match[1])
              }
            }

            const checkPartialLine = (partial: string) => {
              if (settled) return
              // Only match a partial buffer if whitespace explicitly terminates the URL,
              // preventing truncation of ?token=... split across TCP/pipe chunks.
              const match = partial.match(READY_URL_COMPLETE_PARTIAL_RE)
              if (match?.[1] && match[2]) {
                resolveFromMatch(match[1], match[2])
              }
            }

            const consumeChunk = (chunk: Buffer, isStderr: boolean) => {
              if (settled) return
              const text = chunk.toString('utf8')
              if (isStderr) {
                stderrTail = (stderrTail + text).slice(-1000)
                stderrBuf = capTailBuffer(stderrBuf + text)
                const lines = stderrBuf.split(/\r?\n/)
                stderrBuf = capTailBuffer(lines.pop() ?? '')
                for (const line of lines) checkCompleteLine(line)
                if (stderrBuf) checkPartialLine(stderrBuf)
              } else {
                stdoutBuf = capTailBuffer(stdoutBuf + text)
                const lines = stdoutBuf.split(/\r?\n/)
                stdoutBuf = capTailBuffer(lines.pop() ?? '')
                for (const line of lines) checkCompleteLine(line)
                if (stdoutBuf) checkPartialLine(stdoutBuf)
              }
            }

            child!.stdout?.on('data', (buf: Buffer) => consumeChunk(buf, false))
            child!.stderr?.on('data', (buf: Buffer) => consumeChunk(buf, true))

            child!.once('error', (err) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              rejectReady(err)
            })
            child!.once('exit', (code, signal) => {
              if (entry.child === child) {
                entry.child = undefined
                if (entry.status.state === 'running') {
                  entry.status.state = 'stopped'
                }
              }
              if (settled) return
              settled = true
              clearTimeout(timer)
              rejectReady(
                new Error(
                  `TENANT_WEB_EXITED: tenant "${tenantId}" exited early (code=${String(code)}, signal=${String(signal)})${stderrTail ? ` ${stderrTail.slice(-300)}` : ''}`,
                ),
              )
            })
          },
        )

        if (entry.aborted) {
          throw new Error(`TENANT_WEB_STOPPED: tenant "${tenantId}" stopped before ready transition`)
        }

        entry.status.port = ready.port
        entry.status.url = ready.url
        entry.status.token = ready.token
        entry.status.state = 'running'
        return { ...entry.status }
      } catch (err) {
        entry.status.state = entry.aborted ? 'stopped' : 'error'
        entry.status.error = err instanceof Error ? err.message : String(err)
        if (child?.pid) {
          await killProcessTree(child.pid, child)
        }
        entry.child = undefined
        throw err
      } finally {
        entry.abortStart = undefined
      }
    })()

    entry.startPromise = run
    try {
      return await run
    } finally {
      if (entry.startPromise === run) {
        entry.startPromise = undefined
      }
    }
  }

  getTenantStatus(tenantId: string): TenantWebInstanceStatus | undefined {
    const entry = this.instances.get(tenantId)
    return entry ? { ...entry.status } : undefined
  }

  getTenantPort(tenantId: string): number | undefined {
    const entry = this.instances.get(tenantId)
    if (!entry || entry.status.state !== 'running') return undefined
    return entry.status.port
  }

  listPublicStatuses(): TenantWebPublicStatus[] {
    return Array.from(this.instances.values()).map((entry) => toPublicStatus(entry.status))
  }

  async stopTenant(tenantId: string): Promise<void> {
    const entry = this.instances.get(tenantId)
    if (!entry) return
    entry.aborted = true
    const inflightStart = entry.startPromise
    inflightStart?.catch(() => {})
    entry.abortStart?.()
    this.instances.delete(tenantId)
    this.usedHomes.delete(entry.status.dshHome.toLowerCase())

    const child = entry.child
    entry.child = undefined
    if (child?.pid) {
      await killProcessTree(child.pid, child)
    }
    if (inflightStart) {
      await inflightStart.catch(() => {})
    }
    entry.status.state = 'stopped'
    entry.status.token = undefined
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.instances.keys())
    await Promise.all(ids.map((id) => this.stopTenant(id)))
  }
}
