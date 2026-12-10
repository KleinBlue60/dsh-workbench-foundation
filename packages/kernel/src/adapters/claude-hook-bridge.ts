import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ApprovalDecisionInput, ExecutionPermission } from '@workbench/shared'
import { checkPathWithinRoot } from '../components/sandbox-paths.js'

export interface ClaudePreToolUsePayload {
  session_id?: string
  cwd?: string
  prompt_id?: string
  permission_mode?: string
  hook_event_name?: string
  tool_name: string
  tool_input?: Record<string, unknown>
  tool_use_id?: string
}

export interface ClaudePolicyDecision {
  action: 'allow' | 'deny' | 'approve'
  isOutOfBounds: boolean
  targetPaths: string[]
  command?: string
  reason: string
}

export interface PendingHookApproval {
  requestId: string
  sessionId: string
  toolName: string
  targetPaths: string[]
  command?: string
  isOutOfBounds: boolean
  resolve: (decision: 'allow' | 'deny', reason: string) => void
  timer: ReturnType<typeof setTimeout>
}

export type PreToolUseEvaluator = (
  sessionId: string,
  payload: ClaudePreToolUsePayload,
) => Promise<{ decision: 'allow' | 'deny'; reason: string }>

export const CLAUDE_READONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'ToolSearch',
  'ListAgents',
])

const PATH_INPUT_KEYS = [
  'file_path',
  'path',
  'target_file',
  'notebook_path',
  'destination',
  'source',
  'dir_path',
  'directory',
  'cwd',
  'working_directory',
]

function extractShellPaths(command: string): string[] {
  const found: string[] = []
  // Strip HTTP(S) URLs so they are not misclassified as POSIX paths
  const sanitized = command.replace(/https?:\/\/[^\s"'`]+/gi, ' ')

  const winAbs = sanitized.match(/[A-Za-z]:[/\\][^\s"'`;&|<>()]+/g)
  if (winAbs) found.push(...winAbs)

  const traversal = sanitized.match(/(?:^|[\s"'=<>])(\.\.(?:[/\\][^\s"'`;&|<>()]*)?)/g)
  if (traversal) {
    for (const m of traversal) {
      found.push(m.replace(/^[\s"'=<>]+/, ''))
    }
  }

  const homePaths = sanitized.match(/(?:^|[\s"'=<>])(~(?:[/\\][^\s"'`;&|<>()]*)?)/g)
  if (homePaths) {
    for (const m of homePaths) {
      found.push(m.replace(/^[\s"'=<>]+/, ''))
    }
  }

  const posixAbs = sanitized.match(/(?:^|[\s"'=<>])(\/[a-zA-Z0-9._-]+(?:\/[^\s"'`;&|<>()]+)*)/g)
  if (posixAbs) {
    for (const m of posixAbs) {
      found.push(m.replace(/^[\s"'=<>]+/, ''))
    }
  }

  return found
}

export function extractToolTargetPaths(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  baseDir: string,
): { targetPaths: string[]; command?: string } {
  const input = toolInput ?? {}
  const rawPaths: string[] = []

  for (const key of PATH_INPUT_KEYS) {
    const val = input[key]
    if (typeof val === 'string' && val.trim()) {
      rawPaths.push(val.trim())
    }
  }
  for (const arrKey of ['paths', 'files']) {
    const val = input[arrKey]
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) rawPaths.push(item.trim())
      }
    }
  }

  let command: string | undefined
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const cmd = typeof input.command === 'string' ? input.command : typeof input.script === 'string' ? input.script : ''
    if (cmd.trim()) {
      command = cmd.trim()
      rawPaths.push(...extractShellPaths(command))
    }
  }

  const resolved = rawPaths.map((p) => {
    if (p.startsWith('~')) return p
    return isAbsolute(p) ? resolve(p) : resolve(baseDir, p)
  })
  return {
    targetPaths: [...new Set(resolved)],
    ...(command ? { command } : {}),
  }
}

export function isPathInAllowedRoots(candidatePath: string, allowedPaths: string[]): boolean {
  if (!candidatePath || candidatePath.startsWith('~')) return false
  if (allowedPaths.length === 0) return false
  return allowedPaths.some((root) => checkPathWithinRoot(root, candidatePath).allowed)
}

/**
 * Evaluates L2 protocol/Hook-layer tool policy for Claude Code.
 *
 * NOTE (C4/C9): L2 is explicitly a best-effort protocol/Hook guardrail against model
 * misoperation and accidental boundary escapes — NOT OS-level adversarial containment.
 */
export function evaluateClaudeToolPolicy(input: {
  permission: ExecutionPermission
  allowedPaths: string[]
  sessionCwd: string
  allowSessionInBounds: boolean
  toolName: string
  toolInput?: Record<string, unknown>
  hookCwd?: string
}): ClaudePolicyDecision {
  const baseDir = resolve(input.hookCwd || input.sessionCwd)
  const { targetPaths, command } = extractToolTargetPaths(input.toolName, input.toolInput, baseDir)

  const baseAllowed = isPathInAllowedRoots(baseDir, input.allowedPaths)
  const pathEscape = targetPaths.some((tp) => !isPathInAllowedRoots(tp, input.allowedPaths))
  const isOutOfBounds = !baseAllowed || pathEscape
  const isReadonlyTool = CLAUDE_READONLY_TOOLS.has(input.toolName)

  if (input.permission === 'readonly') {
    if (!isReadonlyTool) {
      return {
        action: 'deny',
        isOutOfBounds,
        targetPaths,
        ...(command ? { command } : {}),
        reason: `L2 readonly policy denies non-readonly tool "${input.toolName}"`,
      }
    }
    if (isOutOfBounds) {
      return {
        action: 'deny',
        isOutOfBounds: true,
        targetPaths,
        ...(command ? { command } : {}),
        reason: `L2 readonly policy denies access outside allowed paths`,
      }
    }
    return {
      action: 'allow',
      isOutOfBounds: false,
      targetPaths,
      ...(command ? { command } : {}),
      reason: 'Read-only workspace inspection permitted',
    }
  }

  if (isOutOfBounds) {
    return {
      action: 'approve',
      isOutOfBounds: true,
      targetPaths,
      ...(command ? { command } : {}),
      reason: `L2 boundary intercepted out-of-bounds target for "${input.toolName}"`,
    }
  }

  if (input.permission === 'auto') {
    return {
      action: 'allow',
      isOutOfBounds: false,
      targetPaths,
      ...(command ? { command } : {}),
      reason: 'In-bounds execution permitted under auto mode',
    }
  }

  // permission === 'ask'
  if (isReadonlyTool || input.allowSessionInBounds) {
    return {
      action: 'allow',
      isOutOfBounds: false,
      targetPaths,
      ...(command ? { command } : {}),
      reason: isReadonlyTool
        ? 'In-bounds read-only inspection permitted'
        : 'In-bounds execution permitted by allow_session grant',
    }
  }

  return {
    action: 'approve',
    isOutOfBounds: false,
    targetPaths,
    ...(command ? { command } : {}),
    reason: `Tool "${input.toolName}" requires synchronous human approval under ask mode`,
  }
}

const HOOK_CLIENT_SOURCE = `const [,, sessionId, hookSecret, hookUrl] = process.argv
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const raw = Buffer.concat(chunks).toString('utf8')
try {
  const res = await fetch(hookUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-wb-session-id': sessionId,
      'x-wb-hook-secret': hookSecret,
    },
    body: raw || '{}',
  })
  const data = await res.json()
  if (data && data.stdout) {
    process.stdout.write(JSON.stringify(data.stdout))
  }
  if (data && data.stderr) {
    process.stderr.write(String(data.stderr))
  }
  process.exit(typeof data?.exitCode === 'number' ? data.exitCode : 0)
} catch (err) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'L2 PreToolUse bridge unavailable: ' + (err?.message || String(err)),
    },
  }))
  process.exit(0)
}
`

function secretMatches(expected: string, actual: string | undefined): boolean {
  if (!actual) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/**
 * Loopback PreToolUse Hook bridge for Claude Code CLI (`comp-adapter-claude`).
 * Keeps kernel master `launchToken` isolated from child CLI environments by
 * issuing per-session hook secrets on a dedicated `127.0.0.1` HTTP server.
 */
export class ClaudeHookBridge {
  private server: Server | null = null
  private port = 0
  private tempRoot: string | null = null
  private hookScriptPath: string | null = null
  private sessionSecrets = new Map<string, string>()
  private pendingApprovals = new Map<string, PendingHookApproval>()
  private evaluator: PreToolUseEvaluator
  private hookTimeoutMs: number

  constructor(evaluator: PreToolUseEvaluator, hookTimeoutMs = 280_000) {
    this.evaluator = evaluator
    this.hookTimeoutMs = hookTimeoutMs
  }

  setHookTimeoutMs(ms: number): void {
    this.hookTimeoutMs = Math.max(1000, ms)
  }

  async ensureStarted(): Promise<{ port: number; hookScriptPath: string; tempRoot: string }> {
    if (!this.tempRoot || !existsSync(this.tempRoot)) {
      this.tempRoot = mkdtempSync(join(tmpdir(), 'wb-claude-hooks-'))
      this.hookScriptPath = join(this.tempRoot, 'pretooluse-hook.mjs')
      writeFileSync(this.hookScriptPath, HOOK_CLIENT_SOURCE, 'utf8')
    }

    if (!this.server) {
      this.server = createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      await new Promise<void>((resolveStart, rejectStart) => {
        this.server!.once('error', rejectStart)
        this.server!.listen(0, '127.0.0.1', () => {
          this.server!.off('error', rejectStart)
          const addr = this.server!.address() as { port: number }
          this.port = addr.port
          resolveStart()
        })
      })
    }

    return {
      port: this.port,
      hookScriptPath: this.hookScriptPath!,
      tempRoot: this.tempRoot,
    }
  }

  async provisionSessionSettings(sessionId: string, hookSecret: string): Promise<string> {
    const { port, hookScriptPath, tempRoot } = await this.ensureStarted()
    this.sessionSecrets.set(sessionId, hookSecret)

    const sessDir = join(tempRoot, sessionId)
    mkdirSync(sessDir, { recursive: true })
    const settingsPath = join(sessDir, 'settings.json')
    const hookUrl = `http://127.0.0.1:${port}/pre-tool-use`
    const command = [process.execPath, hookScriptPath, sessionId, hookSecret, hookUrl]
      .map((part) => JSON.stringify(part))
      .join(' ')

    const timeoutSec = Math.max(10, Math.ceil(this.hookTimeoutMs / 1000) + 10)
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: '.*',
                hooks: [
                  {
                    type: 'command',
                    command,
                    timeout: timeoutSec,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    )
    return settingsPath
  }

  waitForApprovalResolution(input: {
    requestId: string
    sessionId: string
    toolName: string
    targetPaths: string[]
    command?: string
    isOutOfBounds: boolean
  }): Promise<{ decision: 'allow' | 'deny'; reason: string }> {
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(input.requestId)) {
          resolvePromise({
            decision: 'deny',
            reason: `Approval request "${input.requestId}" timed out after ${this.hookTimeoutMs}ms`,
          })
        }
      }, this.hookTimeoutMs)
      timer.unref?.()

      this.pendingApprovals.set(input.requestId, {
        requestId: input.requestId,
        sessionId: input.sessionId,
        toolName: input.toolName,
        targetPaths: input.targetPaths,
        ...(input.command ? { command: input.command } : {}),
        isOutOfBounds: input.isOutOfBounds,
        resolve: (decision, reason) => {
          clearTimeout(timer)
          resolvePromise({ decision, reason })
        },
        timer,
      })
    })
  }

  resolvePending(
    requestId: string,
    decision: ApprovalDecisionInput['decision'],
    reason?: string,
  ): { applied: boolean; pending?: PendingHookApproval } {
    const pending = this.pendingApprovals.get(requestId)
    if (!pending) return { applied: false }
    this.pendingApprovals.delete(requestId)
    const hookDecision = decision === 'deny' ? 'deny' : 'allow'
    const finalReason =
      reason ||
      (hookDecision === 'allow' ? `Approved (${decision})` : 'Denied by approval gate')
    pending.resolve(hookDecision, finalReason)
    return { applied: true, pending }
  }

  rejectSessionPending(sessionId: string, reason: string): void {
    for (const [reqId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.sessionId === sessionId) {
        this.pendingApprovals.delete(reqId)
        pending.resolve('deny', reason)
      }
    }
  }

  cleanupSession(sessionId: string): void {
    this.rejectSessionPending(sessionId, 'Session disposed')
    this.sessionSecrets.delete(sessionId)
    if (this.tempRoot) {
      const sessDir = join(this.tempRoot, sessionId)
      if (existsSync(sessDir)) {
        try {
          rmSync(sessDir, { recursive: true, force: true })
        } catch {}
      }
    }
  }

  async dispose(): Promise<void> {
    for (const [reqId, pending] of [...this.pendingApprovals.entries()]) {
      this.pendingApprovals.delete(reqId)
      pending.resolve('deny', 'ClaudeHookBridge disposed')
    }
    this.sessionSecrets.clear()
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise<void>((r) => {
        srv.close(() => r())
        srv.closeAllConnections?.()
      })
    }
    if (this.tempRoot && existsSync(this.tempRoot)) {
      try {
        rmSync(this.tempRoot, { recursive: true, force: true })
      } catch {}
      this.tempRoot = null
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/pre-tool-use') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Not found' }))
      return
    }

    const sessionId = String(req.headers['x-wb-session-id'] || '')
    const hookSecret = String(req.headers['x-wb-hook-secret'] || '')
    const expected = this.sessionSecrets.get(sessionId)
    if (!expected || !secretMatches(expected, hookSecret)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized hook caller' }))
      return
    }

    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    let payload: ClaudePreToolUsePayload
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as ClaudePreToolUsePayload
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }))
      return
    }

    try {
      const result = await this.evaluator(sessionId, payload)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: result.decision,
              permissionDecisionReason: result.reason,
            },
          },
        }),
      )
    } catch (err) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: `Hook evaluation failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          },
        }),
      )
    }
  }
}
