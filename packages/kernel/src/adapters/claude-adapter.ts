import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from 'cordis'
import type {
  ApprovalDecisionInput,
  ApprovalRequestEvent,
  AssistantTextEvent,
  CreateSessionInput,
  ExecutionPermission,
  HarnessAdapter,
  HarnessProfile,
  HarnessSessionRef,
  SessionRunState,
  SessionStateChangeEvent,
} from '@workbench/shared'
import '../services/cli-runner.js'
import '../services/logger.js'
import '../components/sandbox.js'
import type { HarnessProfileService } from '../components/harness-profile.js'
import type { SessionRouterService } from '../components/session-router.js'
import { resolveCommandPath } from '../services/cli-runner.js'
import {
  ClaudeHookBridge,
  evaluateClaudeToolPolicy,
  type ClaudePreToolUsePayload,
} from './claude-hook-bridge.js'

declare module 'cordis' {
  interface Context {
    claudeAdapter: ClaudeAdapterService
  }
}

export const CLAUDE_AVATAR_COLOR = '#C15F3C'

export const CLAUDE_AVATAR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20M4.93 4.93l14.14 14.14M2 12h20M4.93 19.07L19.07 4.93"/></svg>'

export const CLAUDE_HARNESS_PROFILE: HarnessProfile = {
  harnessId: 'claude',
  displayName: 'Claude Code',
  enabled: true,
  avatarIcon: CLAUDE_AVATAR_SVG,
  avatarColor: CLAUDE_AVATAR_COLOR,
}

export interface ClaudeAdapterConfig {
  claudeBin?: string
  defaultEnv?: Record<string, string>
  hookTimeoutMs?: number
}

interface ClaudeSessionRecord {
  sessionId: string
  title?: string
  cwd: string
  effectivePermission: ExecutionPermission
  runState: SessionRunState
  allowedPaths: string[]
  env: Record<string, string>
  hookSecret: string
  settingsPath: string
  allowSessionInBounds: boolean
  hasRemoteSession: boolean
  activeProcId?: string
  activeTurnId?: string
  activeRequestId?: string
  cancelledCurrentTurn?: boolean
  updatedAt: number
}

export function resolveClaudeBinary(explicitPath?: string): string | null {
  const candidates: string[] = []
  if (explicitPath?.trim()) candidates.push(explicitPath.trim())
  if (process.env.CLAUDE_BIN?.trim()) candidates.push(process.env.CLAUDE_BIN.trim())

  for (const cand of candidates) {
    const resolved = resolveCommandPath(cand)
    if (resolved) return resolved
  }

  const fromPath = resolveCommandPath('claude')
  if (fromPath) return fromPath

  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  if (home) {
    const extDir = join(home, '.vscode', 'extensions')
    if (existsSync(extDir)) {
      try {
        const matches = readdirSync(extDir)
          .filter((name) => name.startsWith('anthropic.claude-code-'))
          .sort()
          .reverse()
        for (const folder of matches) {
          const nativeBin = join(
            extDir,
            folder,
            'resources',
            'native-binary',
            process.platform === 'win32' ? 'claude.exe' : 'claude',
          )
          if (existsSync(nativeBin)) return nativeBin
        }
      } catch {
        // Ignore unreadable extensions folder
      }
    }

    const fallbacks =
      process.platform === 'win32'
        ? [
            join(home, '.local', 'bin', 'claude.exe'),
            join(process.env.LOCALAPPDATA || '', 'Programs', 'claude', 'claude.exe'),
            join(process.env.APPDATA || '', 'npm', 'claude.cmd'),
          ]
        : [join(home, '.local', 'bin', 'claude'), '/usr/local/bin/claude']
    for (const fb of fallbacks) {
      if (fb && existsSync(fb)) return fb
    }
  }

  return null
}

export function buildClaudePermissionArgs(permission: ExecutionPermission): string[] {
  switch (permission) {
    case 'readonly':
      return ['--permission-mode', 'plan', '--tools', 'Read,Glob,Grep']
    case 'ask':
      return ['--permission-mode', 'manual', '--permission-prompts', 'none']
    case 'auto':
      return ['--permission-mode', 'bypassPermissions']
  }
}

/**
 * `comp-adapter-claude` — Kernel-side `HarnessAdapter` hosting Claude Code CLI
 * subprocesses with `--session-id` / `--resume`, L2 permission-matrix enforcement,
 * synchronous `PreToolUse` Hook interception, and `respondApproval` feedback.
 *
 * NOTE (C4/C9): L2 Hook interception is best-effort protocol/Hook containment against
 * accidental misoperation, not OS-level adversarial sandboxing.
 */
export class ClaudeAdapterService extends Service implements HarnessAdapter {
  static inject = ['procRunner', 'sandbox', 'workbenchLogger']

  readonly harnessId = 'claude'

  private sessions = new Map<string, ClaudeSessionRecord>()
  private textListeners = new Set<(ev: AssistantTextEvent) => void>()
  private stateListeners = new Set<(ev: SessionStateChangeEvent) => void>()
  private approvalListeners = new Set<(ev: ApprovalRequestEvent) => void>()
  private hookBridge: ClaudeHookBridge
  private claudeBinOverride?: string
  private defaultEnv: Record<string, string>
  private seq = 0

  constructor(ctx: Context, config: ClaudeAdapterConfig = {}) {
    super(ctx, 'claudeAdapter')
    this.claudeBinOverride = config.claudeBin
    this.defaultEnv = { ...(config.defaultEnv ?? {}) }
    this.hookBridge = new ClaudeHookBridge(
      (sessionId, payload) => this.handlePreToolUse(sessionId, payload),
      config.hookTimeoutMs ?? 280_000,
    )

    ctx.effect(() => () => {
      void this.disposeAll()
    }, 'claudeAdapter.disposeAll()')

    ctx.inject(['sessionRouter'], (scoped) => {
      const router = (scoped as unknown as { sessionRouter?: SessionRouterService }).sessionRouter
      if (!router || typeof router.registerAdapter !== 'function') return
      return router.registerAdapter(this)
    })

    ctx.inject(['harnessProfile'], (scoped) => {
      const hp = (scoped as unknown as { harnessProfile?: HarnessProfileService }).harnessProfile
      if (!hp || typeof hp.get !== 'function') return
      if (!hp.get(this.harnessId)) {
        void hp.upsert({ ...CLAUDE_HARNESS_PROFILE })
      }
    })
  }

  configure(config: ClaudeAdapterConfig): void {
    if (config.claudeBin !== undefined) this.claudeBinOverride = config.claudeBin
    if (config.defaultEnv !== undefined) this.defaultEnv = { ...config.defaultEnv }
    if (config.hookTimeoutMs !== undefined) this.hookBridge.setHookTimeoutMs(config.hookTimeoutMs)
  }

  getResolvedBinary(): string | null {
    return resolveClaudeBinary(this.claudeBinOverride)
  }

  async listSessions(): Promise<HarnessSessionRef[]> {
    return [...this.sessions.values()].map((s) => this.toSessionRef(s))
  }

  async createSession(input: CreateSessionInput): Promise<HarnessSessionRef> {
    const hasWorkspaceId = Boolean(input.workspaceId)
    const hasCwd = Boolean(input.cwd)
    if (hasWorkspaceId && hasCwd) {
      throw new Error('ClaudeAdapter.createSession enforces workspaceId XOR cwd mutual exclusivity')
    }
    if (!hasCwd || !input.cwd) {
      throw new Error('ClaudeAdapter.createSession requires a local cwd (workspaceId is host-specific)')
    }

    const absCwd = resolve(input.cwd)
    const sessionId = randomUUID()
    const hookSecret = randomBytes(32).toString('hex')
    const settingsPath = await this.hookBridge.provisionSessionSettings(sessionId, hookSecret)

    const allowedPaths =
      Array.isArray(input.allowedPaths) && input.allowedPaths.length > 0
        ? input.allowedPaths.map((p) => resolve(p))
        : [absCwd]

    const record: ClaudeSessionRecord = {
      sessionId,
      ...(input.title ? { title: input.title } : {}),
      cwd: absCwd,
      effectivePermission: input.permission,
      runState: 'idle',
      allowedPaths,
      env: { ...(input.env ?? {}) },
      hookSecret,
      settingsPath,
      allowSessionInBounds: false,
      hasRemoteSession: false,
      updatedAt: Date.now(),
    }
    this.sessions.set(sessionId, record)
    return this.toSessionRef(record)
  }

  async setSessionPermission(sessionId: string, permission: ExecutionPermission): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new Error(`Unknown Claude session "${sessionId}"`)
    }
    if (permission !== 'auto' && session.effectivePermission === 'auto') {
      session.allowSessionInBounds = false
    }
    if (permission === 'readonly') {
      session.allowSessionInBounds = false
    }
    session.effectivePermission = permission
    session.updatedAt = Date.now()
  }

  async enqueuePrompt(input: {
    sessionId: string
    text: string
    requestId?: string
    turnId?: string
  }): Promise<{ accepted: boolean; turnId: string }> {
    const session = this.sessions.get(input.sessionId)
    if (!session) {
      throw new Error(`Unknown Claude session "${input.sessionId}"`)
    }
    if (session.runState !== 'idle') {
      throw new Error(`Claude session "${input.sessionId}" is busy (${session.runState})`)
    }

    const claudeBin = this.getResolvedBinary()
    if (!claudeBin) {
      throw new Error('Claude Code CLI binary not found (set CLAUDE_BIN or install claude CLI)')
    }

    const turnId = input.turnId || `cturn_${++this.seq}_${Date.now().toString(36)}`
    const requestId = input.requestId
    session.activeTurnId = turnId
    session.activeRequestId = requestId
    session.cancelledCurrentTurn = false
    this.setRunState(session, 'busy')

    const extraDirs = session.allowedPaths.filter(
      (p) => p.toLowerCase() !== session.cwd.toLowerCase(),
    )
    const args: string[] = [
      '-p',
      input.text,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--settings',
      session.settingsPath,
      '--strict-mcp-config',
      ...buildClaudePermissionArgs(session.effectivePermission),
      ...(session.hasRemoteSession
        ? ['--resume', session.sessionId]
        : ['--session-id', session.sessionId]),
      ...extraDirs.flatMap((dir) => ['--add-dir', dir]),
    ]

    const procId = `claude_${session.sessionId}_${++this.seq}`
    session.activeProcId = procId

    const { proc } = this.ctx.procRunner.spawnTracked(
      claudeBin,
      args,
      {
        cwd: session.cwd,
        // Close stdin immediately so `claude -p` never stalls 3s waiting for piped stdin
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...this.defaultEnv,
          ...session.env,
        },
      },
      procId,
    )

    this.attachProcessStream(session, proc, turnId, requestId)
    return { accepted: true, turnId }
  }

  private attachProcessStream(
    session: ClaudeSessionRecord,
    proc: ReturnType<Context['procRunner']['spawnTracked']>['proc'],
    turnId: string,
    requestId?: string,
  ): void {
    let stdoutBuf = ''
    let stderrTail = ''
    let streamSeq = 0
    let textAcc = ''
    let resultText = ''
    let resultError = ''
    let sawDeltaInCurrentMsg = false
    let finalized = false

    const processLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let frame: Record<string, any>
      try {
        frame = JSON.parse(trimmed) as Record<string, any>
      } catch {
        return
      }

      if (frame.type === 'system' && frame.subtype === 'init') {
        return
      }

      if (frame.type === 'stream_event' && frame.event && typeof frame.event === 'object') {
        const ev = frame.event as Record<string, any>
        if (ev.type === 'message_start') {
          sawDeltaInCurrentMsg = false
          return
        }
        if (
          ev.type === 'content_block_delta' &&
          ev.delta?.type === 'text_delta' &&
          typeof ev.delta.text === 'string' &&
          ev.delta.text.length > 0
        ) {
          sawDeltaInCurrentMsg = true
          textAcc += ev.delta.text
          this.emitText({
            sessionId: session.sessionId,
            turnId,
            ...(requestId ? { requestId } : {}),
            seq: ++streamSeq,
            delta: ev.delta.text,
          })
        }
        return
      }

      if (frame.type === 'assistant' && !sawDeltaInCurrentMsg) {
        const blocks = frame.message?.content
        if (Array.isArray(blocks)) {
          const textChunk = blocks
            .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
            .map((b: any) => b.text)
            .join('')
          if (textChunk) {
            textAcc += textChunk
            this.emitText({
              sessionId: session.sessionId,
              turnId,
              ...(requestId ? { requestId } : {}),
              seq: ++streamSeq,
              delta: textChunk,
            })
          }
        }
        return
      }

      if (frame.type === 'result') {
        if (typeof frame.result === 'string') {
          resultText = frame.result
        }
        if (frame.is_error) {
          resultError = String(frame.result || frame.api_error || 'Claude Code error')
        } else {
          session.hasRemoteSession = true
        }
      }
    }

    const finalize = (code: number | null, procErr?: Error) => {
      if (finalized) return
      finalized = true
      if (stdoutBuf.trim()) {
        processLine(stdoutBuf)
        stdoutBuf = ''
      }
      session.activeProcId = undefined
      session.activeTurnId = undefined
      session.activeRequestId = undefined

      const fullText = textAcc || resultText
      const errMessage = session.cancelledCurrentTurn
        ? 'Turn cancelled'
        : procErr?.message ||
          resultError ||
          (code !== 0 && code !== null ? stderrTail.trim() || `Claude exited with code ${code}` : undefined)

      if (this.sessions.has(session.sessionId)) {
        session.runState = 'idle'
        session.updatedAt = Date.now()
      }

      this.emitText({
        sessionId: session.sessionId,
        turnId,
        ...(requestId ? { requestId } : {}),
        seq: ++streamSeq,
        completed: true,
        fullText,
      })

      if (this.sessions.has(session.sessionId)) {
        this.setRunState(session, 'idle', errMessage)
      }
    }

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString('utf8')
      let nl = stdoutBuf.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl)
        stdoutBuf = stdoutBuf.slice(nl + 1)
        processLine(line)
        nl = stdoutBuf.indexOf('\n')
      }
    })

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2048)
    })

    proc.once('error', (err) => {
      this.ctx.workbenchLogger.warn('claude-adapter', `Claude process error: ${err.message}`)
      finalize(1, err)
    })

    proc.once('close', (code) => {
      finalize(code)
    })
  }

  private async handlePreToolUse(
    sessionId: string,
    payload: ClaudePreToolUsePayload,
  ): Promise<{ decision: 'allow' | 'deny'; reason: string }> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      return { decision: 'deny', reason: `Unknown session "${sessionId}"` }
    }

    const policy = evaluateClaudeToolPolicy({
      permission: session.effectivePermission,
      allowedPaths: session.allowedPaths,
      sessionCwd: session.cwd,
      allowSessionInBounds: session.allowSessionInBounds,
      toolName: payload.tool_name,
      toolInput: payload.tool_input,
      hookCwd: payload.cwd,
    })

    if (policy.action === 'allow' || policy.action === 'deny') {
      return { decision: policy.action, reason: policy.reason }
    }

    // Synchronous L2 approval wait bridged to comp-approval-gate via onApprovalRequest
    const requestId = `apr_claude_${++this.seq}_${payload.tool_use_id || Date.now().toString(36)}`
    const waitPromise = this.hookBridge.waitForApprovalResolution({
      requestId,
      sessionId,
      toolName: payload.tool_name,
      targetPaths: policy.targetPaths,
      ...(policy.command ? { command: policy.command } : {}),
      isOutOfBounds: policy.isOutOfBounds,
    })

    this.setRunState(session, 'waiting_approval')
    this.emitApprovalRequest({
      sessionId,
      requestId,
      ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
      toolName: payload.tool_name,
      summary: policy.reason,
      ...(policy.targetPaths.length > 0 ? { targetPaths: policy.targetPaths } : {}),
      ...(policy.command ? { command: policy.command } : {}),
      isOutOfBounds: policy.isOutOfBounds,
    })

    return await waitPromise
  }

  async respondApproval(input: ApprovalDecisionInput): Promise<{ applied: boolean }> {
    const session = this.sessions.get(input.sessionId)
    if (!session) {
      return { applied: false }
    }
    const res = this.hookBridge.resolvePending(input.requestId, input.decision, input.reason)
    if (!res.applied) {
      return { applied: false }
    }
    if (input.decision === 'allow_session' && !res.pending?.isOutOfBounds) {
      session.allowSessionInBounds = true
    }
    if (session.activeProcId) {
      this.setRunState(session, 'busy')
    } else {
      this.setRunState(session, 'idle')
    }
    return { applied: true }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.cancelledCurrentTurn = true
    this.hookBridge.rejectSessionPending(sessionId, 'Session cancelled')
    if (session.activeProcId) {
      this.ctx.procRunner.cancel(session.activeProcId)
      session.activeProcId = undefined
    }
    this.setRunState(session, 'idle')
  }

  async disposeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    await this.cancelSession(sessionId)
    this.hookBridge.cleanupSession(sessionId)
    this.sessions.delete(sessionId)
  }

  onAssistantText(handler: (ev: AssistantTextEvent) => void): () => void {
    this.textListeners.add(handler)
    return () => {
      this.textListeners.delete(handler)
    }
  }

  onStateChange(handler: (ev: SessionStateChangeEvent) => void): () => void {
    this.stateListeners.add(handler)
    return () => {
      this.stateListeners.delete(handler)
    }
  }

  onApprovalRequest(handler: (ev: ApprovalRequestEvent) => void): () => void {
    this.approvalListeners.add(handler)
    return () => {
      this.approvalListeners.delete(handler)
    }
  }

  private toSessionRef(s: ClaudeSessionRecord): HarnessSessionRef {
    return {
      harnessId: this.harnessId,
      sessionId: s.sessionId,
      ...(s.title ? { title: s.title } : {}),
      workspacePath: s.cwd,
      effectivePermission: s.effectivePermission,
      runState: s.runState,
      updatedAt: s.updatedAt,
    }
  }

  private setRunState(session: ClaudeSessionRecord, state: SessionRunState, error?: string): void {
    session.runState = state
    session.updatedAt = Date.now()
    const ev: SessionStateChangeEvent = {
      sessionId: session.sessionId,
      state,
      ...(error ? { error } : {}),
    }
    for (const fn of [...this.stateListeners]) {
      try {
        fn(ev)
      } catch {}
    }
  }

  private emitText(ev: AssistantTextEvent): void {
    for (const fn of [...this.textListeners]) {
      try {
        fn(ev)
      } catch {}
    }
  }

  private emitApprovalRequest(ev: ApprovalRequestEvent): void {
    for (const fn of [...this.approvalListeners]) {
      try {
        fn(ev)
      } catch {}
    }
  }

  private async disposeAll(): Promise<void> {
    for (const sid of [...this.sessions.keys()]) {
      await this.disposeSession(sid).catch(() => {})
    }
    await this.hookBridge.dispose()
  }
}
