import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { redactSensitiveText } from './memory-outbox-worker.js'
import {
  buildMinimalEnvWhitelist,
  killProcessTree,
  resolveManagedNodeExecutable,
  type MinimalEnvOptions,
} from './process-manager.js'
import { resolveCanonicalPath } from './project-binder.js'
import { assertInsideOrEqualRoot, assertInsideRoot, sanitizePathSegment } from './worktree-manager.js'
import {
  BoardDomainError,
  type CliRunnerExecutionResult,
  type DeviceTestTarget,
  type PreviewAccessInfo,
  type PreviewKind,
  type RunnerFieldSchema,
  type RunnerSchema,
} from './types.js'

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
}

export function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_TYPES[ext] ?? 'application/octet-stream'
}

export function resolvePreviewHomesRoot(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'preview-homes')
}

/**
 * Prepares an isolated shadow `DSH_HOME` directory for a `dsh_plugin` preview
 * along with a minimal env whitelist (live model keys disabled by default).
 */
export function prepareShadowDshHome(
  previewId: string,
  options: {
    dshHome?: string
    allowLiveModelKeys?: boolean
    allowedModelKeyNames?: string[]
    useElectronAsNode?: boolean
    sourceEnv?: NodeJS.ProcessEnv
  } = {},
): { shadowDshHome: string; env: Record<string, string> } {
  const root = resolvePreviewHomesRoot(options.dshHome)
  const safeSeg = sanitizePathSegment(previewId, 'previewId')
  const shadowDshHome = assertInsideRoot(resolve(root, safeSeg), root, 'shadowDshHome')
  mkdirSync(shadowDshHome, { recursive: true })
  const env = buildMinimalEnvWhitelist({
    targetKind: 'dsh_shadow',
    shadowDshHome,
    useElectronAsNode: options.useElectronAsNode === true,
    allowLiveModelKeys: options.allowLiveModelKeys === true,
    allowedModelKeyNames: options.allowedModelKeyNames,
    sourceEnv: options.sourceEnv,
  })
  return { shadowDshHome, env }
}

function isLoopbackHost(rawHost?: string): boolean {
  if (!rawHost) return false
  const hostname = rawHost.split(':')[0]?.trim().toLowerCase() ?? ''
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

function makeShortSubdomainId(previewId: string): string {
  const cleaned = previewId.toLowerCase().replace(/[^a-z0-9]/g, '')
  return (cleaned.slice(-8) || 'preview').padStart(4, '0')
}

/**
 * Computes safe preview access URLs honoring `--public-url` (http/https) and optional
 * desktop `s-<shortId>.localhost` isolated-site mode when accessing via `127.0.0.1`.
 */
export function resolvePreviewAccessUrl(options: {
  previewId: string
  capToken: string
  apiPrefix: string
  kind: PreviewKind
  round: number
  artifactHash: string | null
  deviceTestTarget: DeviceTestTarget
  publicUrl?: string
  localPort?: number
  requestHost?: string
  enableDesktopSubdomain?: boolean
}): PreviewAccessInfo {
  const cleanPrefix = options.apiPrefix.endsWith('/')
    ? options.apiPrefix.slice(0, -1)
    : options.apiPrefix
  const sandboxPath = `${cleanPrefix}/preview-sandbox/${options.capToken}`

  let originBase = ''
  if (options.publicUrl?.trim()) {
    let parsed: URL
    try {
      parsed = new URL(options.publicUrl.trim())
    } catch {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid publicUrl: "${options.publicUrl}"`,
        400,
      )
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `publicUrl must use http: or https: protocol, got "${parsed.protocol}"`,
        400,
      )
    }
    originBase = parsed.origin
  } else if (
    options.localPort &&
    options.localPort > 0 &&
    (!options.requestHost || isLoopbackHost(options.requestHost))
  ) {
    originBase = `http://127.0.0.1:${options.localPort}`
  }

  let desktopSubdomainUrl: string | null = null
  const useSubdomain =
    options.enableDesktopSubdomain !== false &&
    typeof options.localPort === 'number' &&
    options.localPort > 0 &&
    (!options.requestHost || isLoopbackHost(options.requestHost))
  if (useSubdomain) {
    const shortId = makeShortSubdomainId(options.previewId)
    desktopSubdomainUrl = `http://s-${shortId}.localhost:${options.localPort}${sandboxPath}/`
  }

  const hashShort = (options.artifactHash ?? 'pending').slice(0, 6)
  const url = originBase ? `${originBase}${sandboxPath}/` : `${sandboxPath}/`

  return {
    previewId: options.previewId,
    kind: options.kind,
    sandboxPath,
    url,
    desktopSubdomainUrl,
    openTarget: '_blank',
    rel: 'noopener noreferrer',
    hmrEnabled: false,
    round: options.round,
    artifactHashShort: hashShort,
    banner: `v${options.round} · ${hashShort} · 无热更新`,
    deviceTestTarget: options.deviceTestTarget,
  }
}

function assertNoControlChars(value: string, fieldName: string): void {
  if (/[\x00\r\n]/.test(value)) {
    throw new BoardDomainError(
      'RUNNER_VALIDATION_FAILED',
      `Field "${fieldName}" contains forbidden control characters`,
      400,
    )
  }
}

function validateFieldValue(field: RunnerFieldSchema, raw: unknown): string | number | boolean {
  if (field.type === 'string') {
    if (typeof raw !== 'string') {
      throw new BoardDomainError('RUNNER_VALIDATION_FAILED', `Field "${field.name}" must be a string`, 400)
    }
    assertNoControlChars(raw, field.name)
    return raw
  }
  if (field.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new BoardDomainError(
        'RUNNER_VALIDATION_FAILED',
        `Field "${field.name}" must be a finite number`,
        400,
      )
    }
    if (field.min !== undefined && raw < field.min) {
      throw new BoardDomainError(
        'RUNNER_VALIDATION_FAILED',
        `Field "${field.name}" must be >= ${field.min}`,
        400,
      )
    }
    if (field.max !== undefined && raw > field.max) {
      throw new BoardDomainError(
        'RUNNER_VALIDATION_FAILED',
        `Field "${field.name}" must be <= ${field.max}`,
        400,
      )
    }
    return raw
  }
  if (field.type === 'boolean') {
    if (typeof raw !== 'boolean') {
      throw new BoardDomainError('RUNNER_VALIDATION_FAILED', `Field "${field.name}" must be a boolean`, 400)
    }
    return raw
  }
  if (field.type === 'select') {
    if (typeof raw !== 'string') {
      throw new BoardDomainError('RUNNER_VALIDATION_FAILED', `Field "${field.name}" must be a string`, 400)
    }
    assertNoControlChars(raw, field.name)
    if (!field.options || !field.options.includes(raw)) {
      throw new BoardDomainError(
        'RUNNER_VALIDATION_FAILED',
        `Field "${field.name}" must be one of: ${(field.options ?? []).join(', ')}`,
        400,
      )
    }
    return raw
  }
  throw new BoardDomainError('RUNNER_VALIDATION_FAILED', `Unsupported field type for "${field.name}"`, 400)
}

/**
 * Validates declarative `runnerSchema` inputs and produces a pure argv array
 * with ZERO shell interpolation. Supports zero-arg (`fields: []`) one-click runs.
 */
export function validateAndBuildCliArgv(
  schema: RunnerSchema,
  input: Record<string, unknown> = {},
): string[] {
  const fieldMap = new Map<string, RunnerFieldSchema>()
  for (const field of schema.fields) {
    fieldMap.set(field.name, field)
  }

  for (const key of Object.keys(input)) {
    if (!fieldMap.has(key)) {
      throw new BoardDomainError(
        'RUNNER_VALIDATION_FAILED',
        `Unknown runner input field: "${key}"`,
        400,
      )
    }
  }

  const argv: string[] = []
  for (const field of schema.fields) {
    const raw = Object.prototype.hasOwnProperty.call(input, field.name)
      ? input[field.name]
      : field.defaultValue
    if (raw === undefined || raw === null) {
      if (field.required) {
        throw new BoardDomainError(
          'RUNNER_VALIDATION_FAILED',
          `Missing required runner field: "${field.name}"`,
          400,
        )
      }
      continue
    }

    const val = validateFieldValue(field, raw)
    const flag = field.flag?.trim() || (field.positional ? null : `--${field.name}`)
    if (flag) {
      assertNoControlChars(flag, `${field.name}.flag`)
    }

    if (field.type === 'boolean') {
      if (val === true && flag) {
        argv.push(flag)
      }
    } else if (flag) {
      argv.push(flag, String(val))
    } else {
      argv.push(String(val))
    }
  }

  return argv
}

/**
 * Executes a `cli_or_api` deliverable safely with `shell: false`, minimal env whitelist,
 * hard timeout (10–30s default window, clamped [500, 30000]ms), tree kill on timeout,
 * streaming output truncation, and secret redaction.
 */
export async function executeCliRunner(options: {
  executable: string
  baseArgs?: string[]
  schema: RunnerSchema
  input?: Record<string, unknown>
  cwd: string
  timeoutMs?: number
  maxOutputBytes?: number
  envOptions?: MinimalEnvOptions
}): Promise<CliRunnerExecutionResult> {
  const argv = validateAndBuildCliArgv(options.schema, options.input ?? {})
  const fullArgs = [...(options.baseArgs ?? []), ...argv]
  const rawTimeout = options.timeoutMs ?? options.schema.timeoutMs ?? 15_000
  const timeoutMs = Math.max(500, Math.min(30_000, rawTimeout))
  const maxOutputBytes = Math.max(1024, Math.min(512 * 1024, options.maxOutputBytes ?? options.schema.maxOutputBytes ?? 65_536))
  const env = buildMinimalEnvWhitelist({
    targetKind: 'generic',
    ...(options.envOptions ?? {}),
  })

  const startedAt = Date.now()
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let capturedBytes = 0
  let truncated = false
  let timedOut = false

  const appendChunk = (target: Buffer[], chunk: Buffer | string): void => {
    if (capturedBytes >= maxOutputBytes) {
      truncated = true
      return
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    const remaining = maxOutputBytes - capturedBytes
    if (buf.byteLength > remaining) {
      target.push(buf.subarray(0, remaining))
      capturedBytes = maxOutputBytes
      truncated = true
    } else {
      target.push(buf)
      capturedBytes += buf.byteLength
    }
  }

  return await new Promise<CliRunnerExecutionResult>((resolveResult) => {
    const child = spawn(options.executable, fullArgs, {
      cwd: options.cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = redactSensitiveText(Buffer.concat(stdoutChunks).toString('utf8'))
      const stderr = redactSensitiveText(Buffer.concat(stderrChunks).toString('utf8'))
      resolveResult({
        ok: !timedOut && exitCode === 0,
        exitCode,
        signal,
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
        argv,
        stdout,
        stderr,
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) {
        void killProcessTree(child.pid).finally(() => finish(null, 'SIGKILL'))
      } else {
        finish(null, 'SIGKILL')
      }
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (c: Buffer) => appendChunk(stdoutChunks, c))
    child.stderr?.on('data', (c: Buffer) => appendChunk(stderrChunks, c))
    child.once('error', (err) => {
      appendChunk(stderrChunks, err.message)
      finish(1, null)
    })
    child.once('close', (code, signal) => finish(code, signal))
  })
}

export interface SafeStaticFileResult {
  filePath: string
  contentType: string
  size: number
}

/**
 * Resolves a sanitized POSIX subpath inside `rootDir` while blocking symlink/junction escapes
 * via `realpathSync` verification against the real root directory.
 */
const FORBIDDEN_CLI_EXECUTABLES = new Set([
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'wsl',
  'wsl.exe',
  'cscript.exe',
  'wscript.exe',
  'mshta.exe',
])

const FORBIDDEN_CLI_FLAG_NAMES = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--env-file',
  '--env-file-if-exists',
  '-c',
  '/c',
  '/k',
  '-command',
  '-encodedcommand',
  '-enc',
])

const ALLOWED_NODE_PRE_SCRIPT_FLAGS = new Set([
  '--no-warnings',
  '--enable-source-maps',
  '--no-deprecation',
])

function isPathInsideAnyRoot(candidatePath: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (!root) continue
    try {
      assertInsideOrEqualRoot(candidatePath, root, 'path')
      return true
    } catch {
      // Try next allowed root
    }
  }
  return false
}

function isManagedNodeExecutable(candidateExe: string): boolean {
  const normCmp = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const resolved = normCmp(resolveCanonicalPath(candidateExe))
  const managed = normCmp(resolveCanonicalPath(resolveManagedNodeExecutable().executable))
  const current = normCmp(resolveCanonicalPath(process.execPath))
  return resolved === managed || resolved === current
}

/**
 * Enforces SEC-02 command sandboxing for `cli_or_api` preview runners:
 * - `executable` must be managed Node or a file strictly inside `allowedRoots` (never a shell).
 * - `baseArgs` forbids eval/require/import/shell injection flags and requires Node script targets inside `allowedRoots`.
 * - `cwd` must resolve inside `allowedRoots` (NO `process.cwd()` fallback).
 */
export function validateCliPreviewCommand(input: {
  executable: string
  baseArgs?: readonly string[]
  cwd: string | null | undefined
  allowedRoots: readonly string[]
}): { executable: string; baseArgs: string[]; cwd: string } {
  const exe = input.executable.trim()
  if (!exe || /[\x00\r\n]/.test(exe)) {
    throw new BoardDomainError(
      'PREVIEW_COMMAND_FORBIDDEN',
      'cli_or_api runner executable is missing or contains forbidden characters',
      403,
    )
  }
  const exeBase = exe.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''
  if (FORBIDDEN_CLI_EXECUTABLES.has(exeBase)) {
    throw new BoardDomainError(
      'PREVIEW_COMMAND_FORBIDDEN',
      `Shell executable "${exeBase}" is forbidden for preview runners`,
      403,
    )
  }

  const roots = input.allowedRoots.filter((r) => Boolean(r && r.trim()))
  if (roots.length === 0) {
    throw new BoardDomainError(
      'PREVIEW_COMMAND_FORBIDDEN',
      'No registered project or worktree root available to sandbox cli_or_api runner',
      403,
    )
  }

  const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
  if (!rawCwd || /[\x00\r\n]/.test(rawCwd) || !isPathInsideAnyRoot(rawCwd, roots)) {
    throw new BoardDomainError(
      'PREVIEW_COMMAND_FORBIDDEN',
      'cli_or_api runner cwd must reside within the registered project or worktree root',
      403,
    )
  }
  const safeCwd = resolveCanonicalPath(rawCwd)

  const isNode = isManagedNodeExecutable(exe)
  const exeInsideRoot = isAbsolute(exe) && existsSync(exe) && isPathInsideAnyRoot(exe, roots)
  if (!isNode && !exeInsideRoot) {
    throw new BoardDomainError(
      'PREVIEW_COMMAND_FORBIDDEN',
      'cli_or_api executable must be managed Node or a verified workspace binary',
      403,
    )
  }

  const cleanArgs: string[] = []
  let sawScriptArg = false
  for (const rawArg of input.baseArgs ?? []) {
    const arg = String(rawArg)
    if (/[\x00\r\n]/.test(arg)) {
      throw new BoardDomainError(
        'PREVIEW_COMMAND_FORBIDDEN',
        'cli_or_api baseArgs contains forbidden control characters',
        403,
      )
    }
    if (isNode && !sawScriptArg) {
      if (arg === '--' || arg === '-') {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          `Argument "${arg}" is forbidden before Node preview script argument`,
          403,
        )
      }
      if (arg.startsWith('-')) {
        if (!ALLOWED_NODE_PRE_SCRIPT_FLAGS.has(arg)) {
          throw new BoardDomainError(
            'PREVIEW_COMMAND_FORBIDDEN',
            `Node flag "${arg}" is forbidden before preview script argument`,
            403,
          )
        }
        cleanArgs.push(arg)
        continue
      }
      if (!arg.trim()) {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          'Node preview script argument must be a non-empty file path',
          403,
        )
      }
      const candidateScript = isAbsolute(arg) ? arg : resolve(safeCwd, arg)
      if (!isPathInsideAnyRoot(candidateScript, roots)) {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          'Node preview script argument must reside within registered project or worktree root',
          403,
        )
      }
      let lstat: ReturnType<typeof lstatSync>
      try {
        lstat = lstatSync(candidateScript)
      } catch {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          'Node preview script must exist on disk inside registered project or worktree root',
          403,
        )
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          'Node preview script must be a regular non-symlink file',
          403,
        )
      }
      let realScript: string
      try {
        realScript = realpathSync(candidateScript)
      } catch {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          'Node preview script realpath could not be verified',
          403,
        )
      }
      if (!isPathInsideAnyRoot(realScript, roots)) {
        throw new BoardDomainError(
          'PREVIEW_COMMAND_FORBIDDEN',
          'Node preview script realpath escapes registered project or worktree root',
          403,
        )
      }
      sawScriptArg = true
      cleanArgs.push(realScript)
      continue
    }

    const lower = arg.toLowerCase()
    const flagPart = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower
    if (!isNode && FORBIDDEN_CLI_FLAG_NAMES.has(flagPart)) {
      throw new BoardDomainError(
        'PREVIEW_COMMAND_FORBIDDEN',
        `Flag "${flagPart}" is forbidden in cli_or_api preview baseArgs`,
        403,
      )
    }
    cleanArgs.push(arg)
  }
  if (isNode && !sawScriptArg) {
    throw new BoardDomainError(
      'PREVIEW_COMMAND_FORBIDDEN',
      'Managed Node cli_or_api preview runner must specify a workspace script path in baseArgs',
      403,
    )
  }

  return {
    executable: resolveCanonicalPath(exe),
    baseArgs: cleanArgs,
    cwd: safeCwd,
  }
}

export function resolveSafeStaticFile(
  rootDir: string,
  sanitizedSubpath: string,
): SafeStaticFileResult | null {
  if (!existsSync(rootDir)) {
    throw new BoardDomainError('PREVIEW_UNAVAILABLE', 'Preview static root is unavailable', 404)
  }
  const realRoot = realpathSync(rootDir)
  const relCandidate = sanitizedSubpath.replace(/^\/+/, '') || 'index.html'
  let target = resolve(realRoot, relCandidate)

  const checkWithinRealRoot = (absCandidate: string): string => {
    const rel = relative(realRoot, absCandidate)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new BoardDomainError(
        'INVALID_PREVIEW_PATH',
        'Preview path escapes allowed root boundary',
        403,
      )
    }
    return absCandidate
  }

  checkWithinRealRoot(target)
  if (!existsSync(target)) return null

  let realTarget = realpathSync(target)
  checkWithinRealRoot(realTarget)

  const st = statSync(realTarget)
  if (st.isDirectory()) {
    target = join(realTarget, 'index.html')
    if (!existsSync(target)) return null
    realTarget = realpathSync(target)
    checkWithinRealRoot(realTarget)
  }

  const finalStat = statSync(realTarget)
  if (!finalStat.isFile()) return null

  return {
    filePath: realTarget,
    contentType: getMimeType(realTarget),
    size: finalStat.size,
  }
}

/**
 * Builds a header-injection-safe `Content-Disposition` value for `doc_media` previews.
 */
export function buildSafeContentDisposition(fileName: string, download: boolean): string {
  const mode = download ? 'attachment' : 'inline'
  const clean = fileName.replace(/[\x00-\x1f\x7f"\\/;]/g, '_').trim() || 'download'
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_') || 'download'
  const encoded = encodeURIComponent(clean)
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}
