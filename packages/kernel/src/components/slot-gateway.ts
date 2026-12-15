import { Context, Service } from 'cordis'
import {
  EXECUTION_PERMISSION_RANK,
  type AssistantTextEvent,
  type DeclarativeFlowStep,
  type DeclarativeStepFlow,
  type ExecutionPermission,
  type HarnessProfile,
} from '@workbench/shared'
import '../services/server.js'
import '../services/workbench.js'
import '../services/host-bridge.js'
import '../services/plugin-manager.js'
import { resolveCommandPath } from '../services/cli-runner.js'
import { CLAUDE_AVATAR_COLOR, CLAUDE_AVATAR_SVG, resolveClaudeBinary } from '../adapters/claude-adapter.js'
import './permission.js'
import './harness-profile.js'
import './session-router.js'
import './approval-gate.js'
import './rule-pack.js'
import './handoff.js'
import { currentSyncOriginPlatform, topologicalSteps } from './session-flow.js'
import { registerSlotGatewayRoutes } from './slot-gateway-routes.js'
import {
  DEFAULT_CODEX_PROFILE,
  HEX_COLOR_RE,
  isExecutionPermission,
  makePreview,
  type CompCompareDescriptor,
  type SlotFlowSnapshot,
  type SlotGatewayStateSnapshot,
  type SlotHarnessSettingsEntry,
  type SlotSessionSnapshot,
  type SlotStepSnapshot,
} from './slot-gateway-types.js'

export type {
  CompCompareDescriptor,
  SlotFlowSnapshot,
  SlotGatewayStateSnapshot,
  SlotHarnessSettingsEntry,
  SlotSessionSnapshot,
  SlotStepSnapshot,
} from './slot-gateway-types.js'

declare module 'cordis' {
  interface Context {
    slotGateway: SlotGatewayService
  }
}

interface EphemeralTranscriptEntry {
  text: string
  lastTurnId?: string
  updatedAt: number
}

const MAX_EPHEMERAL_CHARS = 24 * 1024
const MAX_TRACKED_FLOWS = 24

/**
 * `comp-slot-gateway` — Kernel-side state aggregator & action endpoints powering
 * native renderer slots (`conversation.input.dock`, `conversation.chat.turnTail`,
 * `sidebar.right.pane.tab` / `shell.overlay`, `settings.section`) and on-demand `comp-compare`.
 *
 * Strictly domain-agnostic and host-detachable (C9): never imports host bridge or business plugins.
 */
export class SlotGatewayService extends Service {
  static inject = [
    'workbench',
    'server',
    'sessionRouter',
    'permission',
    'harnessProfile',
    'approvalGate',
    'rulePack',
    'handoff',
    'sandbox',
    'syncLog',
  ]

  private transcripts = new Map<string, EphemeralTranscriptEntry>()
  private flows = new Map<string, SlotFlowSnapshot>()
  private scanCache = new Map<
    string,
    { detected: boolean; available: boolean; binaryPath?: string; detail: string }
  >()
  private stateListeners = new Set<(snapshot: SlotGatewayStateSnapshot) => void>()
  private pushTimer: ReturnType<typeof setTimeout> | null = null
  private pendingPush = false
  private disposed = false
  private flowSeq = 0

  constructor(ctx: Context) {
    super(ctx, 'slotGateway')

    ctx.effect(() => () => {
      this.disposed = true
      if (this.pushTimer) {
        clearTimeout(this.pushTimer)
        this.pushTimer = null
      }
      this.stateListeners.clear()
    }, 'slotGateway.dispose()')

    ctx.workbench.onEphemeral((ev) => {
      if (ev.event !== 'assistant.text-delta') return
      const payload = ev.payload as AssistantTextEvent | undefined
      this.recordEphemeralDelta(ev.channelId, payload)
      this.notifyStateChanged(payload?.completed ? 0 : 100)
    })

    ctx.syncLog.onAppend((envelope) => {
      if (/^(turn|approval|merge_review|permission)\./.test(envelope.type)) {
        this.notifyStateChanged(0)
      }
    })

    ctx.get('hostBridge')?.onConnectionChange?.(() => {
      this.refreshHarnessScan()
    })

    ctx.on('internal/status', () => {
      this.notifyStateChanged(50)
    })

    ctx.on('internal/service', () => {
      this.notifyStateChanged(50)
    })

    this.refreshHarnessScan()
    registerSlotGatewayRoutes(ctx, this)
  }

  subscribeState(listener: (snapshot: SlotGatewayStateSnapshot) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  notifyStateChanged(throttleMs = 0): void {
    if (this.disposed) return
    this.ctx.workbench.refreshState('slots:state')
    if (this.stateListeners.size === 0) return

    if (throttleMs <= 0) {
      if (this.pushTimer) {
        clearTimeout(this.pushTimer)
        this.pushTimer = null
      }
      if (this.pendingPush) return
      this.pendingPush = true
      queueMicrotask(() => {
        this.pendingPush = false
        this.emitStateSnapshot()
      })
      return
    }

    if (this.pushTimer || this.pendingPush) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      this.emitStateSnapshot()
    }, throttleMs)
    this.pushTimer.unref?.()
  }

  private emitStateSnapshot(): void {
    if (this.disposed || this.stateListeners.size === 0) return
    const snapshot = this.getStateSnapshot()
    for (const listener of [...this.stateListeners]) {
      try {
        listener(snapshot)
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private recordEphemeralDelta(channelId: string, payload?: AssistantTextEvent): void {
    if (!channelId || !payload) return
    const existing = this.transcripts.get(channelId) ?? { text: '', updatedAt: Date.now() }
    if (payload.completed && typeof payload.fullText === 'string') {
      existing.text = payload.fullText.slice(-MAX_EPHEMERAL_CHARS)
    } else if (typeof payload.delta === 'string') {
      existing.text = (existing.text + payload.delta).slice(-MAX_EPHEMERAL_CHARS)
    }
    if (payload.turnId) existing.lastTurnId = payload.turnId
    existing.updatedAt = Date.now()
    this.transcripts.set(channelId, existing)
    if (this.transcripts.size > 60) {
      const oldestKey = this.transcripts.keys().next().value
      if (oldestKey) this.transcripts.delete(oldestKey)
    }
  }

  refreshHarnessScan(): SlotHarnessSettingsEntry[] {
    const hostBridge = this.ctx.get('hostBridge')
    const dshConnected = Boolean(hostBridge?.isConnected?.())
    const dshBin = resolveCommandPath('dsh')
    this.scanCache.set('dsh', {
      detected: dshConnected || Boolean(dshBin),
      available: dshConnected || Boolean(dshBin),
      ...(dshBin ? { binaryPath: dshBin } : {}),
      detail: dshConnected ? '宿主桥接已连接' : dshBin ? '已检测到本机 CLI' : '等待宿主桥接',
    })

    const claudeBin = resolveClaudeBinary()
    this.scanCache.set('claude', {
      detected: Boolean(claudeBin),
      available: Boolean(claudeBin),
      ...(claudeBin ? { binaryPath: claudeBin } : {}),
      detail: claudeBin ? '已安装本机 CLI' : '未检测到',
    })

    const codexBin = resolveCommandPath('codex')
    this.scanCache.set('codex', {
      detected: Boolean(codexBin),
      available: Boolean(codexBin),
      ...(codexBin ? { binaryPath: codexBin } : {}),
      detail: codexBin ? '已安装本机 CLI' : '未检测到',
    })

    this.notifyStateChanged(0)
    return this.listHarnessSettings()
  }

  listHarnessSettings(): SlotHarnessSettingsEntry[] {
    const profileMap = new Map<string, HarnessProfile>()
    for (const p of this.ctx.harnessProfile.list()) {
      profileMap.set(p.harnessId, p)
    }
    if (!profileMap.has('claude')) {
      profileMap.set('claude', {
        harnessId: 'claude',
        displayName: 'Claude Code',
        enabled: true,
        avatarIcon: CLAUDE_AVATAR_SVG,
        avatarColor: CLAUDE_AVATAR_COLOR,
      })
    }
    if (!profileMap.has('codex')) {
      profileMap.set('codex', { ...DEFAULT_CODEX_PROFILE })
    }

    const ids = [...new Set(['dsh', 'claude', 'codex', ...profileMap.keys()])]
    return ids.map((harnessId) => {
      const profile = profileMap.get(harnessId) ?? { harnessId, displayName: harnessId, enabled: false }
      const scanned = this.scanCache.get(harnessId) ?? { detected: false, available: false, detail: '未扫描' }
      return {
        harnessId: profile.harnessId,
        displayName: profile.displayName,
        enabled: profile.enabled,
        defaultPermission: this.ctx.permission.getGlobalDefault(harnessId),
        ...(profile.avatarIcon ? { avatarIcon: profile.avatarIcon } : {}),
        ...(profile.avatarColor ? { avatarColor: profile.avatarColor } : {}),
        detected: scanned.detected,
        available: scanned.available,
        ...(scanned.binaryPath ? { binaryPath: scanned.binaryPath } : {}),
        detail: scanned.detail,
      }
    })
  }

  async updateHarnessSettings(input: {
    harnessId: string
    enabled?: boolean
    defaultPermission?: ExecutionPermission
    avatarColor?: string
    avatarIcon?: string
    displayName?: string
  }): Promise<SlotHarnessSettingsEntry> {
    const harnessId = String(input.harnessId || '').trim()
    if (!harnessId) throw new Error('harnessId is required')
    if (input.defaultPermission !== undefined) {
      if (!isExecutionPermission(input.defaultPermission)) {
        throw new Error(`Invalid defaultPermission "${String(input.defaultPermission)}"`)
      }
      await this.ctx.permission.setGlobalDefault(harnessId, input.defaultPermission)
    }

    const existing = this.listHarnessSettings().find((x) => x.harnessId === harnessId)
    const nextColor =
      input.avatarColor !== undefined ? String(input.avatarColor).trim() : existing?.avatarColor
    if (nextColor && !HEX_COLOR_RE.test(nextColor)) {
      throw new Error(`Invalid avatarColor "${nextColor}": expected #rgb or #rrggbb`)
    }

    await this.ctx.harnessProfile.upsert({
      harnessId,
      displayName: input.displayName?.trim() || existing?.displayName || harnessId,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      ...(input.avatarIcon !== undefined
        ? input.avatarIcon
          ? { avatarIcon: input.avatarIcon }
          : {}
        : existing?.avatarIcon
          ? { avatarIcon: existing.avatarIcon }
          : {}),
      ...(nextColor ? { avatarColor: nextColor } : {}),
    })

    this.notifyStateChanged(0)
    return this.listHarnessSettings().find((x) => x.harnessId === harnessId)!
  }

  getCompareDescriptor(): CompCompareDescriptor {
    const pm = this.ctx.get('pluginManager')
    const plugins = pm?.listPlugins?.() ?? []
    const comparePlugin = plugins.find((p) => p.id === 'harness-compare' || p.name === 'harness-compare')
    const entries = this.ctx.workbench.listEntries()
    const hasEntry = entries.some(
      (e) => e.pluginId === 'harness-compare' || e.pluginName === 'harness-compare',
    )
    const active = comparePlugin ? comparePlugin.status === 'active' : hasEntry
    return {
      componentId: 'comp-compare',
      available: active,
      pluginId: 'harness-compare',
      path: '/plugins/harness-compare',
      embedPath: '/plugins/harness-compare?embed=1',
      status: comparePlugin?.status ?? (hasEntry ? 'active' : 'unavailable'),
    }
  }

  getStateSnapshot(): SlotGatewayStateSnapshot {
    const hostBridge = this.ctx.get('hostBridge')
    const sessions: SlotSessionSnapshot[] = this.ctx.sessionRouter.listSessions().map((rec) => {
      const tr = this.transcripts.get(rec.channelId)
      const grant = this.ctx.permission.getSessionGrant(rec.managedSessionId, rec.harnessId)
      const sandbox = rec.sandboxId ? this.ctx.sandbox.getHandle(rec.sandboxId) : undefined
      return {
        ...rec,
        streamText: tr?.text ?? '',
        streamPreview: makePreview(tr?.text ?? ''),
        ...(tr?.lastTurnId ? { lastTurnId: tr.lastTurnId } : {}),
        ...(tr?.updatedAt ? { streamUpdatedAt: tr.updatedAt } : {}),
        hasHumanGrant: Boolean(grant?.grantedByHuman),
        ...(sandbox?.branchName ? { branchName: sandbox.branchName } : {}),
      }
    })

    const flows = [...this.flows.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((f) => ({ ...f, steps: f.steps.map((s) => ({ ...s })) }))

    return {
      ts: Date.now(),
      hostBridgeConnected: Boolean(hostBridge?.isConnected?.()),
      sessions,
      flows,
      approvals: this.ctx.approvalGate.listPendingApprovals(),
      mergeReviews: this.ctx.approvalGate.listPendingMergeReviews(),
      harnesses: this.listHarnessSettings(),
      compare: this.getCompareDescriptor(),
    }
  }

  async setSessionPermission(input: {
    sessionId: string
    harnessId?: string
    level: ExecutionPermission
    grantedByHuman?: boolean
  }): Promise<{
    sessionId: string
    harnessId: string
    effectivePermission: ExecutionPermission
    grantedByHuman: boolean
  }> {
    const sessionId = String(input.sessionId || '').trim()
    if (!sessionId || !isExecutionPermission(input.level)) {
      throw new Error('sessionId and valid level (readonly|ask|auto) are required')
    }
    const existing = this.ctx.sessionRouter.getSession(sessionId)
    const harnessId = input.harnessId?.trim() || existing?.harnessId || 'dsh'
    const globalDefault = this.ctx.permission.getGlobalDefault(harnessId)
    const isElevation = EXECUTION_PERMISSION_RANK[input.level] > EXECUTION_PERMISSION_RANK[globalDefault]

    if (isElevation) {
      if (input.grantedByHuman !== true) {
        throw new Error(
          'Silent permission escalation forbidden: elevating above globalDefault requires grantedByHuman === true',
        )
      }
      await this.ctx.permission.grantSessionPermission({
        sessionId,
        harnessId,
        level: input.level,
        grantedByHuman: true,
      })
    } else {
      await this.ctx.permission.revokeSessionPermission(sessionId, harnessId)
      if (input.grantedByHuman === true && input.level !== globalDefault) {
        await this.ctx.permission.grantSessionPermission({
          sessionId,
          harnessId,
          level: input.level,
          grantedByHuman: true,
        })
      }
    }

    if (existing) {
      await this.ctx.sessionRouter.setManagedSessionPermission(existing.managedSessionId, input.level)
    }
    this.notifyStateChanged(0)
    return {
      sessionId: existing?.managedSessionId ?? sessionId,
      harnessId,
      effectivePermission: input.level,
      grantedByHuman: Boolean(input.grantedByHuman),
    }
  }

  upsertDraftFlow(input: {
    flowId?: string
    name: string
    steps: DeclarativeFlowStep[]
    sourceCwd?: string
    workspaceId?: string
    dshSessionId?: string
    dshTurn?: number
  }): SlotFlowSnapshot {
    const flowId = input.flowId?.trim() || `flow_${++this.flowSeq}_${Date.now().toString(36)}`
    const candidate: DeclarativeStepFlow = {
      flowId,
      name: String(input.name || '多步接力').trim(),
      steps: Array.isArray(input.steps) ? input.steps : [],
    }
    const checked = this.ctx.rulePack.validateFlow(candidate)
    if (!checked.ok) {
      throw new Error(`Flow validation failed: ${checked.errors.map((e) => e.message).join('; ')}`)
    }

    const ordered = topologicalSteps(checked.flow.steps)
    const now = Date.now()
    const prev = this.flows.get(flowId)
    const snapshot: SlotFlowSnapshot = {
      flowId,
      name: checked.flow.name,
      status: 'draft',
      ...(input.sourceCwd ? { sourceCwd: input.sourceCwd } : prev?.sourceCwd ? { sourceCwd: prev.sourceCwd } : {}),
      ...(input.workspaceId
        ? { workspaceId: input.workspaceId }
        : prev?.workspaceId
          ? { workspaceId: prev.workspaceId }
          : {}),
      ...(input.dshSessionId
        ? { dshSessionId: input.dshSessionId }
        : prev?.dshSessionId
          ? { dshSessionId: prev.dshSessionId }
          : {}),
      ...(input.dshTurn !== undefined
        ? { dshTurn: input.dshTurn }
        : prev?.dshTurn !== undefined
          ? { dshTurn: prev.dshTurn }
          : {}),
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      steps: ordered.map((s, idx) => {
        const evalRes = this.ctx.permission.evaluateStepPermission({
          harnessId: s.harnessId,
          stepPermission: s.permission,
        })
        return {
          stepId: s.stepId,
          index: idx + 1,
          title: s.title,
          harnessId: s.harnessId,
          instruction: s.instruction,
          requestedPermission: s.permission,
          effectivePermission: evalRes.effective,
          clamped: evalRes.clamped,
          isolation: s.isolation,
          handoffFromStepIds: [...(s.handoffFromStepIds ?? [])],
          requiresMergeReview: Boolean(s.requiresMergeReview),
          status: 'pending',
        }
      }),
    }

    this.flows.set(flowId, snapshot)
    this.trimFlows()
    this.notifyStateChanged(0)
    return { ...snapshot, steps: snapshot.steps.map((s) => ({ ...s })) }
  }

  async runFlow(input: {
    flowId?: string
    flow?: DeclarativeStepFlow
    sourceCwd?: string
    workspaceId?: string
    dshSessionId?: string
    dshTurn?: number
    sessionRequestedPermission?: ExecutionPermission
    reuseNodeModules?: boolean
    wait?: boolean
  }): Promise<SlotFlowSnapshot> {
    let tracked: SlotFlowSnapshot
    let flowDef: DeclarativeStepFlow

    if (input.flow) {
      tracked = this.upsertDraftFlow({
        flowId: input.flow.flowId || input.flowId,
        name: input.flow.name,
        steps: input.flow.steps,
        sourceCwd: input.sourceCwd,
        workspaceId: input.workspaceId,
        dshSessionId: input.dshSessionId,
        dshTurn: input.dshTurn,
      })
      flowDef = { ...input.flow, flowId: tracked.flowId }
    } else if (input.flowId && this.flows.has(input.flowId)) {
      tracked = this.flows.get(input.flowId)!
      flowDef = {
        flowId: tracked.flowId,
        name: tracked.name,
        steps: tracked.steps.map((s) => ({
          stepId: s.stepId,
          title: s.title,
          harnessId: s.harnessId,
          instruction: s.instruction,
          permission: s.requestedPermission,
          isolation: s.isolation,
          ...(s.handoffFromStepIds.length ? { handoffFromStepIds: [...s.handoffFromStepIds] } : {}),
          ...(s.requiresMergeReview ? { requiresMergeReview: true } : {}),
        })),
      }
    } else {
      throw new Error('Either flow definition or existing flowId is required')
    }

    const live = this.flows.get(tracked.flowId)!
    live.status = 'running'
    live.error = undefined
    live.updatedAt = Date.now()
    this.notifyStateChanged(0)
    const execPromise = this.executeTrackedFlow(live, flowDef, {
      sourceCwd: input.sourceCwd ?? live.sourceCwd,
      workspaceId: input.workspaceId ?? live.workspaceId,
      sessionRequestedPermission: input.sessionRequestedPermission,
      reuseNodeModules: input.reuseNodeModules,
    })

    if (input.wait === true) await execPromise
    else void execPromise.catch(() => {})
    return { ...live, steps: live.steps.map((s) => ({ ...s })) }
  }

  private async executeTrackedFlow(
    live: SlotFlowSnapshot,
    flowDef: DeclarativeStepFlow,
    options: {
      sourceCwd?: string
      workspaceId?: string
      sessionRequestedPermission?: ExecutionPermission
      reuseNodeModules?: boolean
    },
  ): Promise<void> {
    const ordered = topologicalSteps(flowDef.steps)
    const completedById = new Map<string, SlotStepSnapshot>()
    const originPlatform = currentSyncOriginPlatform()

    try {
      for (const step of ordered) {
        const stepState = live.steps.find((s) => s.stepId === step.stepId)
        if (!stepState) continue
        const startedAt = Date.now()
        stepState.status = 'running'
        live.updatedAt = startedAt
        this.notifyStateChanged(0)

        const permEval = this.ctx.permission.evaluateStepPermission({
          harnessId: step.harnessId,
          stepPermission: step.permission,
          sessionRequested: options.sessionRequestedPermission,
        })
        stepState.effectivePermission = permEval.effective
        stepState.clamped = permEval.clamped

        try {
          const session = await this.ctx.sessionRouter.createManagedSession({
            harnessId: step.harnessId,
            title: `${flowDef.name}: ${step.title}`,
            isolation: step.isolation,
            ...(options.workspaceId ? { workspaceId: options.workspaceId } : { cwd: options.sourceCwd }),
            sessionRequestedPermission: permEval.effective,
            reuseNodeModules: options.reuseNodeModules,
          })
          stepState.sessionId = session.managedSessionId
          stepState.effectiveCwd = session.effectiveCwd
          const sandbox = session.sandboxId ? this.ctx.sandbox.getHandle(session.sandboxId) : undefined
          if (sandbox?.branchName) stepState.branchName = sandbox.branchName

          const handoffNotes: string[] = []
          for (const upId of step.handoffFromStepIds ?? []) {
            const up = completedById.get(upId)
            if (!up) continue
            const delivered = await this.ctx.handoff.deliver({
              fromStepId: up.stepId,
              fromSessionId: up.sessionId ?? up.stepId,
              sourceCwd: up.effectiveCwd,
              targetCwd: session.effectiveCwd,
              summaryText: up.outputText ?? '',
              policy: step.handoffPolicy,
            })
            this.ctx.syncLog.append({
              channelId: session.channelId,
              componentId: 'comp-handoff',
              type: 'handoff.delivered',
              originPlatform,
              actorId: `step:${up.stepId}`,
              idempotencyKey: `slot-flow:${flowDef.flowId}:${up.stepId}->${step.stepId}`,
              payload: { flowId: flowDef.flowId, fromStepId: up.stepId, toStepId: step.stepId, mode: delivered.mode },
            })
            handoffNotes.push(
              delivered.handoffDir
                ? `[Handoff from ${up.stepId} (readonly dir: ${delivered.handoffDir})]\n${delivered.summaryText}`
                : `[Handoff from ${up.stepId}]\n${delivered.summaryText}`,
            )
          }

          const promptText = [...handoffNotes, step.instruction].filter(Boolean).join('\n\n')
          const turnRes = await this.ctx.sessionRouter.sendTurnAndWait({
            sessionId: session.managedSessionId,
            text: promptText,
            stepPermission: step.permission,
          })

          stepState.outputText = turnRes.fullText
          stepState.outputPreview = makePreview(turnRes.fullText)
          stepState.durationMs = Date.now() - startedAt
          if (step.requiresMergeReview && session.sandboxId) {
            const ticket = await this.ctx.approvalGate.createMergeReview({
              sessionId: session.managedSessionId,
              summary: `${flowDef.name}: ${step.title}`,
              actorId: `step:${step.stepId}`,
            })
            stepState.mergeReviewId = ticket.reviewId
          }
          stepState.status = 'completed'
          completedById.set(step.stepId, stepState)
          live.updatedAt = Date.now()
          this.notifyStateChanged(0)
        } catch (err) {
          stepState.status = 'failed'
          stepState.durationMs = Date.now() - startedAt
          stepState.error = err instanceof Error ? err.message : String(err)
          live.updatedAt = Date.now()
          if (step.onFailure !== 'continue') throw err
        }
      }
      live.status = 'completed'
      live.updatedAt = Date.now()
    } catch (err) {
      live.status = 'failed'
      live.error = err instanceof Error ? err.message : String(err)
      live.updatedAt = Date.now()
    } finally {
      this.notifyStateChanged(0)
    }
  }

  async sendIsolatedFollowup(input: {
    sessionId: string
    text: string
    wait?: boolean
  }): Promise<{ sessionId: string; requestId: string; queued: boolean; outputText?: string }> {
    const sessionId = String(input.sessionId || '').trim()
    const text = String(input.text || '').trim()
    if (!sessionId || !text) throw new Error('sessionId and non-empty text are required')
    const enqueued = this.ctx.sessionRouter.enqueueTurn({ sessionId, text })
    this.notifyStateChanged(0)
    if (input.wait === true) {
      const done = await enqueued.completion
      this.notifyStateChanged(0)
      return {
        sessionId: done.sessionId,
        requestId: enqueued.requestId,
        queued: enqueued.queued,
        outputText: done.fullText,
      }
    }
    void enqueued.completion
      .then(() => {
        this.notifyStateChanged(0)
      })
      .catch(() => {
        this.notifyStateChanged(0)
      })
    return { sessionId, requestId: enqueued.requestId, queued: enqueued.queued }
  }

  private trimFlows(): void {
    if (this.flows.size <= MAX_TRACKED_FLOWS) return
    const keys = [...this.flows.entries()]
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      .slice(0, this.flows.size - MAX_TRACKED_FLOWS)
      .map(([k]) => k)
    for (const k of keys) this.flows.delete(k)
  }
}
