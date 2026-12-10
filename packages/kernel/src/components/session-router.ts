import { Context, Service } from 'cordis'
import {
  type ApprovalRequestEvent,
  type AssistantTextEvent,
  type DeclarativeStepFlow,
  type ExecutionPermission,
  type HandoffPolicy,
  type HarnessAdapter,
  type HarnessSessionRef,
  type SessionRunState,
  type UserQuestionEvent,
} from '@workbench/shared'
import '../services/workbench.js'
import '../services/sync-log.js'
import './permission.js'
import './sandbox.js'
import './handoff.js'
import './rule-pack.js'
import type { SandboxHandle, SandboxIsolationMode } from './sandbox.js'
import type { StepPermissionEvaluation } from './permission.js'
import type { HandoffResult } from './handoff.js'
import {
  currentSyncOriginPlatform,
  executeDeclarativeFlow,
  type ExecuteFlowOptions,
  type FlowExecutionResult,
} from './session-flow.js'

export type { ExecuteFlowOptions, FlowExecutionResult, StepExecutionResult } from './session-flow.js'

declare module 'cordis' {
  interface Context {
    sessionRouter: SessionRouterService
  }
}

export interface SessionRouterConfig {
  debounceMs?: number
}

export interface ManagedSessionRecord {
  managedSessionId: string
  harnessId: string
  adapterSessionId: string
  channelId: string
  title?: string
  isolation: SandboxIsolationMode
  sourceCwd?: string
  effectiveCwd?: string
  workspaceId?: string
  sandboxId?: string
  effectivePermission: ExecutionPermission
  runState: SessionRunState
  createdAt: number
}

export interface CreateManagedSessionInput {
  harnessId: string
  title?: string
  isolation: SandboxIsolationMode
  cwd?: string
  workspaceId?: string
  sessionRequestedPermission?: ExecutionPermission
  reuseNodeModules?: boolean
  copyEnvFiles?: string[]
  setupCommand?: string
  allocatePort?: boolean
  reuseNativeWorktree?: boolean
  env?: Record<string, string>
  channelId?: string
}

export interface TurnCompletionResult {
  sessionId: string
  adapterSessionId: string
  turnId: string
  fullText: string
  completed: boolean
  permissionEval?: StepPermissionEvaluation
}

interface PendingTurnItem {
  requestId: string
  preferredTurnId: string
  text: string
  permissionEval?: StepPermissionEvaluation
  resolveTurnId: (turnId: string) => void
  resolveCompletion: (result: TurnCompletionResult) => void
  rejectCompletion: (err: Error) => void
}

interface ActiveTurnDispatch {
  item: PendingTurnItem
  turnId: string
  textAcc: string
  lastSeq: number
  settled: boolean
}

interface SessionRuntimeState {
  record: ManagedSessionRecord
  sandbox?: SandboxHandle
  queue: PendingTurnItem[]
  activeDispatch: ActiveTurnDispatch | null
  debounceTimer?: ReturnType<typeof setTimeout>
}

/**
 * `comp-session-router` — Central session registry, `turnId`-correlated streaming router,
 * Busy-Aware idle debounce queue, `@` forwarding, and multi-session isolated relay orchestrator.
 */
export class SessionRouterService extends Service {
  static inject = ['workbench', 'syncLog', 'permission', 'sandbox', 'handoff', 'rulePack']

  private readonly debounceMs: number
  private adapters = new Map<string, { adapter: HarnessAdapter; disposers: Array<() => void> }>()
  private sessions = new Map<string, SessionRuntimeState>()
  private adapterToManaged = new Map<string, string>()
  private seq = 0

  constructor(ctx: Context, config: SessionRouterConfig = {}) {
    super(ctx, 'sessionRouter')
    this.debounceMs = Math.max(0, config.debounceMs ?? 20)

    ctx.effect(() => () => {
      void this.disposeAll()
    }, 'sessionRouter.disposeAll()')
  }

  registerAdapter(adapter: HarnessAdapter): () => void {
    return this.ctx.effect(() => {
      if (this.adapters.has(adapter.harnessId)) {
        this.unregisterAdapter(adapter.harnessId)
      }
      const disposers: Array<() => void> = [
        adapter.onAssistantText((ev) => this.handleAssistantText(adapter.harnessId, ev)),
        adapter.onStateChange((ev) => this.handleStateChange(adapter.harnessId, ev)),
        adapter.onApprovalRequest((ev) => this.handleApprovalRequest(adapter.harnessId, ev)),
      ]
      if (adapter.onUserQuestion) {
        disposers.push(adapter.onUserQuestion((ev) => this.handleUserQuestion(adapter.harnessId, ev)))
      }
      this.adapters.set(adapter.harnessId, { adapter, disposers })
      return () => {
        if (this.adapters.get(adapter.harnessId)?.adapter === adapter) {
          this.unregisterAdapter(adapter.harnessId)
        }
      }
    }, `sessionRouter.registerAdapter(${adapter.harnessId})`)
  }

  private unregisterAdapter(harnessId: string): void {
    const entry = this.adapters.get(harnessId)
    if (!entry) return
    this.adapters.delete(harnessId)
    for (const off of entry.disposers) {
      try {
        off()
      } catch {}
    }
  }

  getAdapter(harnessId: string): HarnessAdapter | undefined {
    return this.adapters.get(harnessId)?.adapter
  }

  listAdapters(): string[] {
    return [...this.adapters.keys()]
  }

  listSessions(): ManagedSessionRecord[] {
    return [...this.sessions.values()].map((s) => ({ ...s.record }))
  }

  getSession(sessionId: string): ManagedSessionRecord | undefined {
    const found = this.resolveRuntimeState(sessionId)
    return found ? { ...found.record } : undefined
  }

  async setManagedSessionPermission(
    sessionId: string,
    permission: ExecutionPermission,
  ): Promise<ManagedSessionRecord | undefined> {
    const state = this.resolveRuntimeState(sessionId)
    if (!state) return undefined
    const adapter = this.getAdapter(state.record.harnessId)
    if (adapter?.setSessionPermission) {
      await adapter.setSessionPermission(state.record.adapterSessionId, permission)
    }
    state.record.effectivePermission = permission
    return { ...state.record }
  }

  private resolveRuntimeState(sessionId: string): SessionRuntimeState | undefined {
    const direct = this.sessions.get(sessionId)
    if (direct) return direct
    for (const key of this.adapterToManaged.keys()) {
      if (key.endsWith(`::${sessionId}`)) {
        const mid = this.adapterToManaged.get(key)
        if (mid) return this.sessions.get(mid)
      }
    }
    return undefined
  }

  private adapterKey(harnessId: string, adapterSessionId: string): string {
    return `${harnessId}::${adapterSessionId}`
  }

  async createManagedSession(input: CreateManagedSessionInput): Promise<ManagedSessionRecord> {
    const adapter = this.getAdapter(input.harnessId)
    if (!adapter) {
      throw new Error(`No HarnessAdapter registered for "${input.harnessId}"`)
    }
    if (input.workspaceId && input.cwd) {
      throw new Error('CreateManagedSessionInput enforces workspaceId XOR cwd mutual exclusivity')
    }
    if (!input.workspaceId && !input.cwd) {
      throw new Error('CreateManagedSessionInput requires workspaceId or cwd')
    }

    const managedSessionId = `ms_${input.harnessId}_${++this.seq}_${Date.now().toString(36)}`
    const channelId = input.channelId || `session:${managedSessionId}`
    const effectivePermission = this.ctx.permission.resolveSessionCeiling({
      sessionId: managedSessionId,
      harnessId: input.harnessId,
      sessionRequested: input.sessionRequestedPermission,
    })

    let sandbox: SandboxHandle | undefined
    if (input.cwd) {
      sandbox = await this.ctx.sandbox.prepareSandbox({
        sessionId: managedSessionId,
        sourceCwd: input.cwd,
        isolation: input.isolation,
        reuseNodeModules: input.reuseNodeModules,
        copyEnvFiles: input.copyEnvFiles,
        setupCommand: input.setupCommand,
        allocatePort: input.allocatePort,
      })
    }

    let createdRef: HarnessSessionRef
    try {
      const target = input.workspaceId
        ? { workspaceId: input.workspaceId }
        : { cwd: sandbox?.effectiveCwd ?? input.cwd! }

      const mergedEnv =
        sandbox?.env || input.env ? { ...(sandbox?.env ?? {}), ...(input.env ?? {}) } : undefined

      createdRef = await adapter.createSession({
        ...target,
        ...(input.title ? { title: input.title } : {}),
        permission: effectivePermission,
        ...(mergedEnv ? { env: mergedEnv } : {}),
        ...(sandbox?.allowedPaths ? { allowedPaths: sandbox.allowedPaths } : {}),
        ...(input.reuseNativeWorktree !== undefined
          ? { reuseNativeWorktree: input.reuseNativeWorktree }
          : {}),
      })
    } catch (err) {
      if (sandbox) {
        await this.ctx.sandbox.cleanupSandbox(sandbox.sandboxId).catch(() => {})
      }
      throw err
    }

    const record: ManagedSessionRecord = {
      managedSessionId,
      harnessId: input.harnessId,
      adapterSessionId: createdRef.sessionId,
      channelId,
      ...(input.title ? { title: input.title } : {}),
      isolation: input.isolation,
      ...(input.cwd ? { sourceCwd: input.cwd } : {}),
      effectiveCwd: sandbox?.effectiveCwd ?? createdRef.workspacePath ?? input.cwd,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(sandbox ? { sandboxId: sandbox.sandboxId } : {}),
      effectivePermission: createdRef.effectivePermission ?? effectivePermission,
      runState: createdRef.runState ?? 'idle',
      createdAt: Date.now(),
    }

    const state: SessionRuntimeState = {
      record,
      sandbox,
      queue: [],
      activeDispatch: null,
    }
    this.sessions.set(managedSessionId, state)
    this.adapterToManaged.set(
      this.adapterKey(input.harnessId, createdRef.sessionId),
      managedSessionId,
    )

    this.ctx.syncLog.append({
      channelId,
      componentId: 'comp-session-router',
      type: 'session.created',
      originPlatform: currentSyncOriginPlatform(),
      actorId: `harness:${input.harnessId}`,
      idempotencyKey: `session-created:${managedSessionId}`,
      payload: {
        managedSessionId,
        adapterSessionId: createdRef.sessionId,
        isolation: input.isolation,
        effectiveCwd: record.effectiveCwd,
        effectivePermission: record.effectivePermission,
      },
    })

    return { ...record }
  }

  enqueueTurn(input: {
    sessionId: string
    text: string
    requestId?: string
    stepPermission?: ExecutionPermission
    humanApprovedStepLevel?: ExecutionPermission
  }): {
    requestId: string
    queued: boolean
    permissionEval?: StepPermissionEvaluation
    turnId: Promise<string>
    completion: Promise<TurnCompletionResult>
  } {
    const state = this.resolveRuntimeState(input.sessionId)
    if (!state) {
      throw new Error(`Unknown managed session "${input.sessionId}"`)
    }

    let permissionEval: StepPermissionEvaluation | undefined
    if (input.stepPermission) {
      permissionEval = this.ctx.permission.evaluateStepPermission({
        sessionId: state.record.managedSessionId,
        harnessId: state.record.harnessId,
        stepPermission: input.stepPermission,
        sessionRequested: state.record.effectivePermission,
        humanApprovedStepLevel: input.humanApprovedStepLevel,
      })
    }

    const requestId = input.requestId || `turn_req_${++this.seq}_${Date.now().toString(36)}`
    const preferredTurnId = `turn_${++this.seq}_${Date.now().toString(36)}`
    const willQueue = Boolean(state.activeDispatch || state.record.runState !== 'idle' || state.queue.length > 0)

    let resolveTurnId!: (id: string) => void
    let resolveCompletion!: (res: TurnCompletionResult) => void
    let rejectCompletion!: (err: Error) => void

    const turnIdPromise = new Promise<string>((r) => {
      resolveTurnId = r
    })
    const completionPromise = new Promise<TurnCompletionResult>((res, rej) => {
      resolveCompletion = res
      rejectCompletion = rej
    })

    state.queue.push({
      requestId,
      preferredTurnId,
      text: input.text,
      permissionEval,
      resolveTurnId,
      resolveCompletion,
      rejectCompletion,
    })

    this.scheduleDrain(state)

    return {
      requestId,
      queued: willQueue,
      permissionEval,
      turnId: turnIdPromise,
      completion: completionPromise,
    }
  }

  async sendTurnAndWait(input: {
    sessionId: string
    text: string
    requestId?: string
    stepPermission?: ExecutionPermission
    humanApprovedStepLevel?: ExecutionPermission
  }): Promise<TurnCompletionResult> {
    const queued = this.enqueueTurn(input)
    return await queued.completion
  }

  private scheduleDrain(state: SessionRuntimeState): void {
    if (state.activeDispatch || state.record.runState !== 'idle' || state.queue.length === 0) {
      return
    }
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer)
    }
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = undefined
      void this.drainNext(state)
    }, this.debounceMs)
    state.debounceTimer.unref?.()
  }

  private async drainNext(state: SessionRuntimeState): Promise<void> {
    if (state.activeDispatch || state.record.runState !== 'idle' || state.queue.length === 0) {
      return
    }
    const adapter = this.getAdapter(state.record.harnessId)
    if (!adapter) {
      const item = state.queue.shift()!
      item.rejectCompletion(new Error(`Adapter "${state.record.harnessId}" unavailable`))
      return
    }

    const item = state.queue.shift()!
    if (
      item.permissionEval &&
      item.permissionEval.effective !== state.record.effectivePermission &&
      adapter.setSessionPermission
    ) {
      try {
        await adapter.setSessionPermission(state.record.adapterSessionId, item.permissionEval.effective)
        state.record.effectivePermission = item.permissionEval.effective
      } catch {
        // Non-fatal if adapter rejects dynamic downgrade
      }
    }

    const dispatch: ActiveTurnDispatch = {
      item,
      turnId: item.preferredTurnId,
      textAcc: '',
      lastSeq: 0,
      settled: false,
    }
    state.activeDispatch = dispatch
    state.record.runState = 'busy'

    try {
      const ack = await adapter.enqueuePrompt({
        sessionId: state.record.adapterSessionId,
        text: item.text,
        requestId: item.requestId,
        turnId: item.preferredTurnId,
      })
      if (ack.turnId && ack.turnId !== dispatch.turnId) {
        dispatch.turnId = ack.turnId
      }
      item.resolveTurnId(dispatch.turnId)

      this.ctx.syncLog.append({
        channelId: state.record.channelId,
        componentId: 'comp-session-router',
        type: 'turn.started',
        originPlatform: currentSyncOriginPlatform(),
        actorId: `harness:${state.record.harnessId}`,
        idempotencyKey: `turn-started:${dispatch.turnId}`,
        payload: {
          turnId: dispatch.turnId,
          requestId: item.requestId,
          sessionId: state.record.managedSessionId,
        },
      })
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      if (state.activeDispatch === dispatch && !dispatch.settled) {
        dispatch.settled = true
        state.activeDispatch = null
        state.record.runState = 'idle'
        item.resolveTurnId(dispatch.turnId)
        item.rejectCompletion(error)
        this.scheduleDrain(state)
      }
    }
  }

  private handleAssistantText(harnessId: string, ev: AssistantTextEvent): void {
    const managedId = this.adapterToManaged.get(this.adapterKey(harnessId, ev.sessionId))
    if (!managedId) return
    const state = this.sessions.get(managedId)
    if (!state) return

    // Ephemeral WS streaming only — STRICTLY never written to SQLite sync_events (C2)
    this.ctx.workbench.publishEphemeral(
      state.record.channelId,
      'assistant.text-delta',
      ev,
      ev.seq,
    )

    const dispatch = state.activeDispatch
    if (!dispatch || dispatch.settled) return

    // Prevent stale/mismatched turnId events from closing the wrong queued turn
    if (ev.turnId && ev.turnId !== dispatch.turnId) {
      if (ev.requestId && ev.requestId === dispatch.item.requestId) {
        dispatch.turnId = ev.turnId
      } else {
        return
      }
    }

    if (typeof ev.delta === 'string') {
      dispatch.textAcc += ev.delta
    }
    dispatch.lastSeq = Math.max(dispatch.lastSeq, ev.seq)

    if (ev.completed) {
      dispatch.settled = true
      const fullText = ev.fullText ?? dispatch.textAcc
      state.activeDispatch = null
      state.record.runState = 'idle'

      this.ctx.syncLog.append({
        channelId: state.record.channelId,
        componentId: 'comp-session-router',
        type: 'turn.completed',
        originPlatform: currentSyncOriginPlatform(),
        actorId: `harness:${harnessId}`,
        idempotencyKey: `turn-completed:${dispatch.turnId}`,
        payload: {
          turnId: dispatch.turnId,
          sessionId: state.record.managedSessionId,
          textLength: fullText.length,
          seq: dispatch.lastSeq,
        },
      })

      dispatch.item.resolveCompletion({
        sessionId: state.record.managedSessionId,
        adapterSessionId: state.record.adapterSessionId,
        turnId: dispatch.turnId,
        fullText,
        completed: true,
        permissionEval: dispatch.item.permissionEval,
      })

      this.scheduleDrain(state)
    }
  }

  private handleStateChange(
    harnessId: string,
    ev: { sessionId: string; state: SessionRunState; error?: string },
  ): void {
    const managedId = this.adapterToManaged.get(this.adapterKey(harnessId, ev.sessionId))
    if (!managedId) return
    const state = this.sessions.get(managedId)
    if (!state) return
    state.record.runState = ev.state
    if (ev.state === 'idle') {
      this.scheduleDrain(state)
    }
  }

  private handleApprovalRequest(harnessId: string, ev: ApprovalRequestEvent): void {
    const managedId = this.adapterToManaged.get(this.adapterKey(harnessId, ev.sessionId))
    if (!managedId) return
    const state = this.sessions.get(managedId)
    if (!state) return

    state.record.runState = 'waiting_approval'
    let isOutOfBounds = ev.isOutOfBounds ?? false
    if (!isOutOfBounds && state.sandbox && Array.isArray(ev.targetPaths)) {
      for (const tp of ev.targetPaths) {
        const check = this.ctx.sandbox.checkPathAccess(state.sandbox.sandboxId, tp)
        if (check.isOutOfBounds) {
          isOutOfBounds = true
          break
        }
      }
    }

    this.ctx.syncLog.append({
      channelId: state.record.channelId,
      componentId: 'comp-session-router',
      type: 'approval.requested',
      originPlatform: currentSyncOriginPlatform(),
      actorId: `harness:${harnessId}`,
      idempotencyKey: `approval-req:${ev.requestId}`,
      payload: {
        ...ev,
        isOutOfBounds,
        managedSessionId: state.record.managedSessionId,
      },
    })
  }

  private handleUserQuestion(harnessId: string, ev: UserQuestionEvent): void {
    const managedId = this.adapterToManaged.get(this.adapterKey(harnessId, ev.sessionId))
    if (!managedId) return
    const state = this.sessions.get(managedId)
    if (!state) return

    state.record.runState = 'waiting_user_question'
    this.ctx.syncLog.append({
      channelId: state.record.channelId,
      componentId: 'comp-session-router',
      type: 'user.question',
      originPlatform: currentSyncOriginPlatform(),
      actorId: `harness:${harnessId}`,
      idempotencyKey: `user-question:${ev.requestId}`,
      payload: {
        ...ev,
        managedSessionId: state.record.managedSessionId,
      },
    })
  }

  async forwardMention(input: {
    fromSessionId: string
    toSessionId: string
    instruction: string
    summaryText?: string
    handoffPolicy?: HandoffPolicy
    stepId?: string
  }): Promise<{ handoff: HandoffResult; result: TurnCompletionResult }> {
    const fromState = this.resolveRuntimeState(input.fromSessionId)
    const toState = this.resolveRuntimeState(input.toSessionId)
    if (!fromState || !toState) {
      throw new Error('Both fromSessionId and toSessionId must be registered managed sessions')
    }

    const handoff = await this.ctx.handoff.deliver({
      fromStepId: input.stepId || fromState.record.managedSessionId,
      fromSessionId: fromState.record.managedSessionId,
      sourceCwd: fromState.record.effectiveCwd,
      targetCwd: toState.record.effectiveCwd,
      summaryText: input.summaryText ?? input.instruction,
      policy: input.handoffPolicy,
    })

    this.ctx.syncLog.append({
      channelId: toState.record.channelId,
      componentId: 'comp-handoff',
      type: 'handoff.delivered',
      originPlatform: currentSyncOriginPlatform(),
      actorId: `session:${fromState.record.managedSessionId}`,
      idempotencyKey: `handoff:${handoff.fromStepId}->${toState.record.managedSessionId}`,
      payload: {
        fromSessionId: fromState.record.managedSessionId,
        toSessionId: toState.record.managedSessionId,
        mode: handoff.mode,
        copiedFiles: handoff.copiedFiles,
        gitExcluded: handoff.gitExcluded,
      },
    })

    const promptText = [
      `[@relay from ${fromState.record.managedSessionId}]`,
      handoff.handoffDir ? `Handoff Dir (readonly): ${handoff.handoffDir}` : '',
      handoff.summaryText ? `Context Summary:\n${handoff.summaryText}` : '',
      `Task:\n${input.instruction}`,
    ]
      .filter(Boolean)
      .join('\n\n')

    const result = await this.sendTurnAndWait({
      sessionId: toState.record.managedSessionId,
      text: promptText,
    })
    return { handoff, result }
  }

  async executeFlow(
    flowInput: DeclarativeStepFlow,
    options: ExecuteFlowOptions,
  ): Promise<FlowExecutionResult> {
    return await executeDeclarativeFlow(this.ctx, this, flowInput, options)
  }

  async disposeSession(sessionId: string): Promise<boolean> {
    const state = this.resolveRuntimeState(sessionId)
    if (!state) return false

    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer)
      state.debounceTimer = undefined
    }
    while (state.queue.length) {
      const pending = state.queue.shift()!
      pending.rejectCompletion(new Error(`Session "${state.record.managedSessionId}" disposed`))
    }
    if (state.activeDispatch && !state.activeDispatch.settled) {
      state.activeDispatch.settled = true
      state.activeDispatch.item.rejectCompletion(
        new Error(`Session "${state.record.managedSessionId}" disposed`),
      )
      state.activeDispatch = null
    }

    const adapter = this.getAdapter(state.record.harnessId)
    if (adapter) {
      await adapter.disposeSession(state.record.adapterSessionId).catch(() => {})
    }
    if (state.sandbox) {
      await this.ctx.sandbox.cleanupSandbox(state.sandbox.sandboxId).catch(() => {})
    }

    this.sessions.delete(state.record.managedSessionId)
    this.adapterToManaged.delete(
      this.adapterKey(state.record.harnessId, state.record.adapterSessionId),
    )
    return true
  }

  private async disposeAll(): Promise<void> {
    for (const id of [...this.sessions.keys()]) {
      await this.disposeSession(id).catch(() => {})
    }
    for (const harnessId of [...this.adapters.keys()]) {
      this.unregisterAdapter(harnessId)
    }
  }
}
