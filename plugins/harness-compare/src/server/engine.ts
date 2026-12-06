import { resolve } from 'node:path'
import type { Context } from 'cordis'
import type { CompareDatabase } from './db.js'
import { genId } from './db.js'
import { discoverDshEnvironment, type DshDiscoveryResult } from './dsh-discovery.js'
import { WorkspaceIsolationManager } from './isolation.js'
import { ApiHarnessRunner } from './runners/api-harness.js'
import { DshHeadlessRunner } from './runners/dsh-headless.js'
import type { CompareHarnessRunner, HistoryMessageItem } from './runners/types.js'
import {
  buildMemoryCommitDraft,
  classifyToolFailure,
  computeLineDiff,
  computeRunMetrics,
  dedupeLatestRuns,
  detectRepeatToolLoop,
  getBlindCandidateLabel,
  validateStructuredOutput,
} from './telemetry.js'
import type {
  AttachmentItem,
  ColumnConfig,
  ColumnRun,
  CompareSession,
  CompareStatusSnapshot,
  CompareTurn,
  CompareVerdict,
  HcStreamEvent,
  PluginCompareConfig,
  ProviderProfile,
  RunnerEngine,
  TimelineStep,
} from './types.js'

interface DeltaBuffer {
  sessionId: string
  turnId: string
  runId: string
  columnId: string
  thinkingDelta: string
  textDelta: string
  timer?: ReturnType<typeof setTimeout>
}

export class CompareEngine {
  private static readonly MEMORY_HEALTH_TTL_MS = 10_000

  private runners = new Map<RunnerEngine, CompareHarnessRunner>()
  private activeControllers = new Map<string, { sessionId: string; turnId: string; controller: AbortController }>()
  private preparingSessions = new Set<string>()
  private deltaBuffers = new Map<string, DeltaBuffer>()
  private discoveryCache: DshDiscoveryResult
  private memoryHealthCache: { online: boolean; detail: string; expiresAt: number } | null = null
  private memoryHealthInFlight: Promise<{ online: boolean; detail: string }> | null = null

  constructor(
    private readonly ctx: Context,
    public readonly db: CompareDatabase,
    public readonly isolation: WorkspaceIsolationManager,
    private config: PluginCompareConfig,
    private readonly onStatusChanged: () => void,
  ) {
    this.runners.set('dsh-headless', new DshHeadlessRunner())
    this.runners.set('api-harness', new ApiHarnessRunner())
    this.discoveryCache = discoverDshEnvironment(config.dshCommand)
    this.syncBuiltinProviders()
  }

  updateConfig(nextConfig: PluginCompareConfig) {
    this.config = nextConfig
    this.discoveryCache = discoverDshEnvironment(nextConfig.dshCommand)
    this.syncBuiltinProviders()
    this.onStatusChanged()
  }

  private syncBuiltinProviders() {
    const activeIds: string[] = []
    for (const bp of this.discoveryCache.builtinProviders) {
      this.db.upsertBuiltinProvider(bp)
      activeIds.push(bp.id)
    }
    this.db.pruneStaleBuiltinProviders(activeIds)
  }

  getDiscovery(): DshDiscoveryResult {
    return this.discoveryCache
  }

  refreshDiscovery(customDshHome?: string): DshDiscoveryResult {
    this.discoveryCache = discoverDshEnvironment(this.config.dshCommand, customDshHome)
    this.syncBuiltinProviders()
    this.onStatusChanged()
    return this.discoveryCache
  }

  private getOptionalCollab():
    | {
        getWorkspace(id: string): { id: string; name: string; cwd?: string } | undefined
        listWorkspaces(): Array<{ id: string; name: string; cwd?: string }>
        checkMemoryHealth(): Promise<{ online: boolean; detail?: string; providerId?: string }>
        searchMemory(input: {
          query: string
          workspaceId?: string
          scope?: 'hot' | 'cold' | 'all'
          limit?: number
        }): Promise<{ items: any[]; source: string }>
        readMemoryDetail(ref: string): Promise<string | null>
        commitMemory(input: {
          workspaceId: string
          kind: 'decision' | 'pitfall' | 'verified' | 'summary'
          title: string
          content: string
          tags?: string[]
        }): Promise<{ id: string; status: 'published' | 'pending' | 'offline'; reviewUrl?: string }>
      }
    | undefined {
    try {
      return (this.ctx as any).get?.('collab') as any
    } catch {
      return undefined
    }
  }

  resolveValidWorkspaceId(preferredWorkspaceId?: string): string | undefined {
    if (!preferredWorkspaceId) return undefined
    try {
      return this.getOptionalCollab()?.getWorkspace(preferredWorkspaceId) ? preferredWorkspaceId : undefined
    } catch {
      return undefined
    }
  }

  private async getMemoryHealthCached(): Promise<{ online: boolean; detail: string }> {
    const now = Date.now()
    if (this.memoryHealthCache && now < this.memoryHealthCache.expiresAt) {
      return {
        online: this.memoryHealthCache.online,
        detail: this.memoryHealthCache.detail,
      }
    }
    if (this.memoryHealthInFlight) {
      return await this.memoryHealthInFlight
    }
    const probe = (async () => {
      try {
        const collab = this.getOptionalCollab()
        if (!collab) {
          return { online: false, detail: '记忆桥接未挂载（离线降级）' }
        }
        const health = await collab.checkMemoryHealth()
        const online = Boolean(health.online)
        const detail = health.detail || (online ? 'lan-memory 在线' : 'lan-memory 离线')
        // Only cache when a MemoryBridgeProvider is actually registered; if none is registered yet
        // (synchronous no-op during early plugin startup), skip caching so late-registering bridges take effect immediately.
        if (health.providerId) {
          this.memoryHealthCache = {
            online,
            detail,
            expiresAt: Date.now() + CompareEngine.MEMORY_HEALTH_TTL_MS,
          }
        }
        return { online, detail }
      } catch {
        const detail = 'lan-memory 离线降级'
        this.memoryHealthCache = {
          online: false,
          detail,
          expiresAt: Date.now() + CompareEngine.MEMORY_HEALTH_TTL_MS,
        }
        return { online: false, detail }
      } finally {
        this.memoryHealthInFlight = null
      }
    })()
    this.memoryHealthInFlight = probe
    return await probe
  }

  async getStatusSnapshot(): Promise<CompareStatusSnapshot> {
    const { online: memoryOnline, detail: memoryDetail } = await this.getMemoryHealthCached()

    return {
      dshAvailable: this.discoveryCache.dshAvailable,
      dshCommand: this.discoveryCache.dshCommand,
      dshDetail: this.discoveryCache.detail,
      activeRuns: this.activeControllers.size,
      providerCount: this.db.listProviders().length,
      sessionCount: this.db.countPersistedSessions(),
      memoryOnline,
      memoryDetail,
    }
  }

  private broadcastEvent(event: HcStreamEvent) {
    this.ctx.workbench.broadcast('hc:event', event)
  }

  private queueDelta(
    run: ColumnRun,
    metricsArgs: {
      firstTokenAt: number | null
      inputTokens: number
      outputTokens: number
      reasoningTokens: number
      cacheReadTokens: number
      totalTokens: number
      steps: TimelineStep[]
    },
    delta: { thinkingDelta?: string; textDelta?: string },
  ) {
    let buf = this.deltaBuffers.get(run.id)
    if (!buf) {
      buf = {
        sessionId: run.sessionId,
        turnId: run.turnId,
        runId: run.id,
        columnId: run.columnId,
        thinkingDelta: '',
        textDelta: '',
      }
      this.deltaBuffers.set(run.id, buf)
    }
    if (delta.thinkingDelta) buf.thinkingDelta += delta.thinkingDelta
    if (delta.textDelta) buf.textDelta += delta.textDelta

    if (!buf.timer) {
      buf.timer = setTimeout(() => {
        this.flushDelta(run, metricsArgs)
      }, 40)
    }
  }

  private flushDelta(
    run: ColumnRun,
    metricsArgs: {
      firstTokenAt: number | null
      inputTokens: number
      outputTokens: number
      reasoningTokens: number
      cacheReadTokens: number
      totalTokens: number
      steps: TimelineStep[]
    },
  ) {
    const buf = this.deltaBuffers.get(run.id)
    if (!buf) return
    if (buf.timer) {
      clearTimeout(buf.timer)
      buf.timer = undefined
    }
    if (!buf.thinkingDelta && !buf.textDelta) {
      this.deltaBuffers.delete(run.id)
      return
    }

    run.metrics = computeRunMetrics({
      startedAt: run.startedAt,
      firstTokenAt: metricsArgs.firstTokenAt,
      inputTokens: metricsArgs.inputTokens,
      outputTokens: metricsArgs.outputTokens,
      reasoningTokens: metricsArgs.reasoningTokens,
      cacheReadTokens: metricsArgs.cacheReadTokens,
      totalTokens: metricsArgs.totalTokens,
      thinkingChars: run.thinkingText.length,
      outputChars: run.outputText.length,
      steps: metricsArgs.steps,
    })

    this.broadcastEvent({
      type: 'run:delta',
      sessionId: buf.sessionId,
      turnId: buf.turnId,
      runId: buf.runId,
      columnId: buf.columnId,
      ...(buf.thinkingDelta ? { thinkingDelta: buf.thinkingDelta } : {}),
      ...(buf.textDelta ? { textDelta: buf.textDelta } : {}),
      metrics: run.metrics,
    })
    this.deltaBuffers.delete(run.id)
  }

  private resolveColumnHistory(sessionId: string, columnId: string, beforeTurnId: string): HistoryMessageItem[] {
    const turns = this.db.listTurnsBySession(sessionId)
    const latestRuns = dedupeLatestRuns(this.db.listRunsBySession(sessionId))
    const latestByTurn = new Map<string, ColumnRun>()
    for (const r of latestRuns) {
      if (r.columnId === columnId) {
        latestByTurn.set(r.turnId, r)
      }
    }

    const history: HistoryMessageItem[] = []
    for (const turn of turns) {
      if (turn.id === beforeTurnId) break
      if (turn.targetColumnId && turn.targetColumnId !== columnId) continue
      const run = latestByTurn.get(turn.id)
      // Skip turns whose latest run produced no assistant reply or was aborted so we never emit
      // consecutive orphaned role:'user' messages (which fail Anthropic/Gemini validation).
      if (!run || !run.outputText || run.status === 'aborted') continue

      const userParts: string[] = []
      for (const att of turn.attachments ?? []) {
        if (att.kind !== 'image' && att.textContent) {
          userParts.push(
            `[Attachment: ${att.name}${att.path ? ` (${att.path})` : ''}]\n${att.textContent}`,
          )
        }
      }
      userParts.push(turn.prompt)

      history.push({ role: 'user', content: userParts.join('\n\n') })
      history.push({ role: 'assistant', content: run.outputText })
    }
    return history
  }

  private async preloadMemoryContext(prompt: string, workspaceId?: string): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const collab = this.getOptionalCollab()
      if (!collab) return undefined
      const validWsId = this.resolveValidWorkspaceId(workspaceId)
      const memRes = await Promise.race([
        collab.searchMemory({
          query: prompt.slice(0, 120),
          workspaceId: validWsId,
          scope: 'all',
          limit: 4,
        }),
        new Promise<null>((res) => {
          timer = setTimeout(() => res(null), 4000)
        }),
      ])
      if (memRes && memRes.items.length) {
        return memRes.items
          .map((item) => `- [${item.source}] ${item.title}: ${item.summary}`)
          .join('\n')
      }
    } catch {
      // Offline or deleted-workspace fallback: continue without preloaded memory context
    } finally {
      if (timer) clearTimeout(timer)
    }
    return undefined
  }

  private createInitialColumnRun(
    session: CompareSession,
    turn: CompareTurn,
    col: ColumnConfig,
  ): ColumnRun {
    const fairness = session.experiment.fairness
    const locked = fairness.lockUniformParams
    const engine = locked ? session.defaultEngine : (col.engineOverride ?? session.defaultEngine)
    const effectiveReasoningEffort = locked
      ? (fairness.sharedReasoningEffort || undefined)
      : (col.reasoningEffort || fairness.sharedReasoningEffort || undefined)
    return this.db.createRun({
      turnId: turn.id,
      sessionId: session.id,
      column: col,
      engine,
      effectiveReasoningEffort,
    })
  }

  isSessionRunning(sessionId: string): boolean {
    if (this.preparingSessions.has(sessionId)) return true
    for (const entry of this.activeControllers.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  async sendTurn(input: {
    sessionId: string
    prompt: string
    attachments?: AttachmentItem[]
    memoryContext?: string
    targetColumnId?: string
  }): Promise<{ turn: CompareTurn; runs: ColumnRun[] }> {
    const session = this.db.getSession(input.sessionId)
    if (!session) {
      throw new Error(`Session "${input.sessionId}" not found`)
    }
    if (this.isSessionRunning(session.id)) {
      throw new Error('当前会话已有正在运行的评测任务，请等待完成或先点击停止')
    }

    const targetColumns = input.targetColumnId
      ? session.columns.filter((c) => c.id === input.targetColumnId)
      : session.columns

    if (!targetColumns.length) {
      throw new Error('No target columns configured for this session')
    }

    this.preparingSessions.add(session.id)
    const createdRuns: ColumnRun[] = []
    try {
      const anyColumnNeedsMemory = session.experiment.fairness.lockUniformParams
        ? session.memoryEnabled
        : targetColumns.some((c) => c.memoryEnabledOverride ?? session.memoryEnabled)

      let resolvedMemoryContext = input.memoryContext
      if (anyColumnNeedsMemory && !resolvedMemoryContext) {
        resolvedMemoryContext = await this.preloadMemoryContext(input.prompt, session.workspaceId)
      }

      const turn = this.db.createTurn({
        sessionId: session.id,
        prompt: input.prompt,
        attachments: input.attachments,
        memoryContext: resolvedMemoryContext,
        targetColumnId: input.targetColumnId,
      })

      let latestSession = session
      // Auto-title session on first turn if still default
      if (turn.turnIndex === 1 && (session.title === '新建多模型对比' || !session.title.trim())) {
        const autoTitle = input.prompt.replace(/\s+/g, ' ').trim().slice(0, 36) || '多模型对比'
        const updated = this.db.updateSession(session.id, { title: autoTitle })
        if (updated) {
          latestSession = updated
          this.broadcastEvent({ type: 'session:updated', session: updated })
        }
      } else {
        latestSession = this.db.updateSession(session.id, {}) ?? session
      }

      // Create run records immediately without blocking RPC on git worktree / temp-copy I/O
      for (const col of targetColumns) {
        const run = this.createInitialColumnRun(latestSession, turn, col)
        createdRuns.push(run)
      }

      // Register controllers synchronously before releasing preparingSessions lock
      const controllers = createdRuns.map((r) => {
        const controller = new AbortController()
        this.activeControllers.set(r.id, {
          sessionId: session.id,
          turnId: turn.id,
          controller,
        })
        return controller
      })

      this.broadcastEvent({
        type: 'turn:created',
        sessionId: session.id,
        turn,
        runs: createdRuns,
      })
      for (const run of createdRuns) {
        this.broadcastEvent({
          type: 'run:started',
          sessionId: session.id,
          turnId: turn.id,
          run,
        })
      }
      this.onStatusChanged()

      // Fire-and-forget parallel execution (workspace isolation prepares per-column inside executeSingleRun)
      void this.executeRunsParallel(latestSession, turn, targetColumns, createdRuns, controllers)

      return { turn, runs: createdRuns }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      for (const r of createdRuns) {
        r.status = 'failed'
        r.errorText = errMsg
        r.finishedAt = Date.now()
        this.db.saveRun(r)
      }
      throw err
    } finally {
      this.preparingSessions.delete(session.id)
    }
  }

  async retryColumnRun(input: { sessionId: string; runId: string }): Promise<ColumnRun> {
    const session = this.db.getSession(input.sessionId)
    if (!session) throw new Error(`Session "${input.sessionId}" not found`)
    if (this.isSessionRunning(session.id)) {
      throw new Error('当前会话已有正在运行的评测任务，请等待完成或先点击停止')
    }
    const oldRun = this.db.getRun(input.runId)
    if (!oldRun) throw new Error(`Run "${input.runId}" not found`)
    const turn = this.db.listTurnsBySession(session.id).find((t) => t.id === oldRun.turnId)
    if (!turn) throw new Error(`Turn "${oldRun.turnId}" not found`)
    const col = session.columns.find((c) => c.id === oldRun.columnId)
    if (!col) throw new Error(`Column "${oldRun.columnId}" not found`)

    this.preparingSessions.add(session.id)
    try {
      // Always reset externalSessionId on retry (even on Turn >= 2) so DSH never re-appends
      // duplicate prompts into an existing JSONL session; prior turns are replayed cleanly via [Conversation History].
      const targetCol: ColumnConfig = { ...col, externalSessionId: undefined }
      let effectiveSession = session
      if (col.externalSessionId) {
        const nextCols = session.columns.map((c) =>
          c.id === col.id ? { ...c, externalSessionId: undefined } : c,
        )
        const updated = this.db.updateSession(session.id, { columns: nextCols })
        if (updated) {
          effectiveSession = updated
          this.broadcastEvent({ type: 'session:updated', session: updated })
        }
      }

      const nextRun = this.createInitialColumnRun(effectiveSession, turn, targetCol)
      const controller = new AbortController()
      this.activeControllers.set(nextRun.id, {
        sessionId: session.id,
        turnId: turn.id,
        controller,
      })
      this.broadcastEvent({
        type: 'run:started',
        sessionId: session.id,
        turnId: turn.id,
        run: nextRun,
      })
      this.onStatusChanged()
      void this.executeRunsParallel(effectiveSession, turn, [targetCol], [nextRun], [controller])
      return nextRun
    } finally {
      this.preparingSessions.delete(session.id)
    }
  }

  private async executeRunsParallel(
    session: CompareSession,
    turn: CompareTurn,
    columns: ColumnConfig[],
    runs: ColumnRun[],
    controllers: AbortController[],
  ) {
    await Promise.allSettled(
      runs.map((run, idx) =>
        this.executeSingleRun(session, turn, columns[idx]!, run, controllers[idx]!),
      ),
    )
  }

  private async executeSingleRun(
    session: CompareSession,
    turn: CompareTurn,
    col: ColumnConfig,
    run: ColumnRun,
    controller: AbortController,
  ) {
    const runner = this.runners.get(run.engine)
    const provider: ProviderProfile =
      this.db.getProvider(col.providerId) ?? {
        id: col.providerId,
        name: col.providerId,
        protocol: 'dsh-builtin',
        authMode: 'dsh-managed',
        models: [{ id: col.modelId, name: col.modelId }],
        isBuiltin: false,
        updatedAt: Date.now(),
      }

    const steps: TimelineStep[] = []
    let seq = 0
    let firstTokenAt: number | null = null
    let inputTokens = 0
    let outputTokens = 0
    let reasoningTokens = 0
    let cacheReadTokens = 0
    let totalTokens = 0
    const pendingToolStepByCallId = new Map<string, TimelineStep>()
    let activeThinkingStep: TimelineStep | null = null

    const metricsState = {
      get firstTokenAt() {
        return firstTokenAt
      },
      get inputTokens() {
        return inputTokens
      },
      get outputTokens() {
        return outputTokens
      },
      get reasoningTokens() {
        return reasoningTokens
      },
      get cacheReadTokens() {
        return cacheReadTokens
      },
      get totalTokens() {
        return totalTokens
      },
      steps,
    }

    const fairness = session.experiment.fairness
    const locked = fairness.lockUniformParams
    const colMemoryEnabled = locked
      ? session.memoryEnabled
      : (col.memoryEnabledOverride ?? session.memoryEnabled)
    const effectiveSystemPrompt = locked
      ? (fairness.sharedSystemPrompt.trim() || undefined)
      : (col.systemPrompt?.trim() || fairness.sharedSystemPrompt.trim() || undefined)
    const effectiveTemperature = locked
      ? (fairness.sharedTemperature ?? undefined)
      : (col.temperature ?? fairness.sharedTemperature ?? undefined)
    const effectiveReasoningEffort = locked
      ? (fairness.sharedReasoningEffort || undefined)
      : (col.reasoningEffort || fairness.sharedReasoningEffort || undefined)

    const history = this.resolveColumnHistory(session.id, col.id, turn.id)

    try {
      if (!runner) {
        throw new Error(`Unsupported runner engine "${run.engine}"`)
      }
      if (controller.signal.aborted) {
        throw new Error('Aborted by user')
      }

      // Prepare per-column isolated workspace asynchronously off the RPC critical path
      const isoHandle = await this.isolation.prepare(
        session.id,
        col.id,
        session.cwd,
        session.isolationMode,
      )

      if (!this.db.getSession(session.id)) {
        await this.isolation.cleanupSession(session.id)
        return
      }
      if (controller.signal.aborted) {
        throw new Error('Aborted by user')
      }

      if (isoHandle.kind !== 'direct') {
        run.isolatedCwd = isoHandle.effectiveCwd
        this.db.saveRun(run)
      }
      const effectiveCwd = run.isolatedCwd || session.cwd

      let resolvedMemoryContext = turn.memoryContext
      if (colMemoryEnabled && !resolvedMemoryContext) {
        resolvedMemoryContext = await this.preloadMemoryContext(turn.prompt, session.workspaceId)
      }

      const result = await runner.run(
        {
          runId: run.id,
          sessionId: session.id,
          turnId: turn.id,
          columnId: col.id,
          prompt: turn.prompt,
          attachments: turn.attachments,
          memoryContext: colMemoryEnabled ? resolvedMemoryContext : undefined,
          memoryEnabled: colMemoryEnabled,
          systemPrompt: effectiveSystemPrompt,
          history,
          cwd: effectiveCwd,
          isolationMode: session.isolationMode,
          experiment: session.experiment,
          provider,
          modelId: col.modelId,
          reasoningEffort: effectiveReasoningEffort,
          temperature: effectiveTemperature,
          externalSessionId: col.externalSessionId,
          dshCommand: this.config.dshCommand,
          timeoutMs: Math.max(10, Number(this.config.runTimeoutSec) || 240) * 1000,
          signal: controller.signal,
          searchMemoryFn: async (q: string) => {
            const collab = this.getOptionalCollab()
            if (!collab) return '[]'
            const res = await collab.searchMemory({
              query: q,
              workspaceId: this.resolveValidWorkspaceId(session.workspaceId),
              scope: 'all',
              limit: 6,
            })
            return JSON.stringify(res.items, null, 2)
          },
          readMemoryDetailFn: async (ref: string) => {
            const collab = this.getOptionalCollab()
            if (!collab) return 'Memory bridge not mounted.'
            const detail = await collab.readMemoryDetail(ref)
            return detail ?? 'Memory detail not found.'
          },
        },
        {
          onThinkingDelta: (delta) => {
            if (firstTokenAt === null) firstTokenAt = Date.now()
            run.thinkingText += delta
            if (!activeThinkingStep) {
              activeThinkingStep = {
                id: genId('hcs_step'),
                runId: run.id,
                seq: ++seq,
                kind: 'thinking',
                resultText: delta,
                ok: true,
                failureCategory: 'none',
                durationMs: 0,
                createdAt: Date.now(),
              }
              steps.push(activeThinkingStep)
            } else {
              activeThinkingStep.resultText = (activeThinkingStep.resultText ?? '') + delta
            }
            this.queueDelta(run, metricsState, { thinkingDelta: delta })
          },
          onTextDelta: (delta) => {
            if (firstTokenAt === null) firstTokenAt = Date.now()
            activeThinkingStep = null
            run.outputText += delta
            this.queueDelta(run, metricsState, { textDelta: delta })
          },
          onToolStart: (ev) => {
            this.flushDelta(run, metricsState)
            activeThinkingStep = null
            const step: TimelineStep = {
              id: genId('hcs_step'),
              runId: run.id,
              seq: ++seq,
              kind: 'tool_call',
              toolName: ev.toolName,
              callId: ev.callId,
              argsJson: ev.argsJson,
              ok: true,
              failureCategory: 'none',
              durationMs: 0,
              createdAt: Date.now(),
            }
            steps.push(step)
            pendingToolStepByCallId.set(ev.callId, step)
            this.db.upsertStep(session.id, step)
            this.broadcastEvent({
              type: 'step:start',
              sessionId: session.id,
              turnId: turn.id,
              runId: run.id,
              columnId: col.id,
              step,
            })
          },
          onToolEnd: (ev) => {
            this.flushDelta(run, metricsState)
            let step = pendingToolStepByCallId.get(ev.callId)
            if (!step) {
              step = {
                id: genId('hcs_step'),
                runId: run.id,
                seq: ++seq,
                kind: 'tool_call',
                toolName: ev.toolName,
                callId: ev.callId,
                ok: ev.ok,
                failureCategory: 'none',
                durationMs: ev.durationMs,
                createdAt: Date.now(),
              }
              steps.push(step)
            }
            pendingToolStepByCallId.delete(ev.callId)

            const priorTools = steps.filter((s) => s.kind === 'tool_call' && s.id !== step!.id)
            const isRepeatLoop =
              !ev.ok && detectRepeatToolLoop(priorTools, ev.toolName, step.argsJson)

            step.ok = ev.ok
            step.durationMs = ev.durationMs
            step.resultText = ev.ok ? ev.resultText : ev.errorText || ev.resultText
            step.failureCategory = classifyToolFailure({
              ok: ev.ok,
              toolName: ev.toolName,
              errorText: ev.errorText,
              resultText: ev.resultText,
              exitCode: ev.exitCode,
              isRepeatLoop,
            })
            this.db.upsertStep(session.id, step)

            run.metrics = computeRunMetrics({
              startedAt: run.startedAt,
              firstTokenAt,
              inputTokens,
              outputTokens,
              reasoningTokens,
              cacheReadTokens,
              totalTokens,
              thinkingChars: run.thinkingText.length,
              outputChars: run.outputText.length,
              steps,
            })

            this.broadcastEvent({
              type: 'step:end',
              sessionId: session.id,
              turnId: turn.id,
              runId: run.id,
              columnId: col.id,
              step,
              metrics: run.metrics,
            })
          },
          onUsage: (u) => {
            if (typeof u.inputTokens === 'number') inputTokens = Math.max(inputTokens, u.inputTokens)
            if (typeof u.outputTokens === 'number') outputTokens = Math.max(outputTokens, u.outputTokens)
            if (typeof u.reasoningTokens === 'number') {
              reasoningTokens = Math.max(reasoningTokens, u.reasoningTokens)
            }
            if (typeof u.cacheReadTokens === 'number') {
              cacheReadTokens = Math.max(cacheReadTokens, u.cacheReadTokens)
            }
            if (typeof u.totalTokens === 'number') {
              totalTokens = Math.max(totalTokens, u.totalTokens)
            }
          },
          onExternalSessionId: (extId) => {
            run.externalSessionId = extId
          },
        },
      )

      this.flushDelta(run, metricsState)
      run.finishedAt = Date.now()
      if (result.authoritative) {
        run.thinkingText = result.thinkingText
        run.outputText = result.outputText
        if (!result.thinkingText) {
          for (let i = steps.length - 1; i >= 0; i -= 1) {
            if (steps[i]?.kind === 'thinking') steps.splice(i, 1)
          }
        }
      } else {
        run.thinkingText = result.thinkingText || run.thinkingText
        run.outputText = result.outputText || run.outputText
      }
      if (result.externalSessionId) run.externalSessionId = result.externalSessionId

      const sessionStillExists = Boolean(this.db.getSession(session.id))

      if (result.aborted) {
        run.status = 'aborted'
        run.errorText = result.errorText || 'Aborted by user'
      } else if (result.ok) {
        run.status = 'completed'
        if (run.externalSessionId && sessionStillExists) {
          const allTurns = this.db.listTurnsBySession(session.id)
          const isLatestTurn = allTurns[allTurns.length - 1]?.id === turn.id
          if (isLatestTurn) {
            const latest = this.db.getSession(session.id)
            if (latest) {
              const cols = latest.columns.map((c) =>
                c.id === col.id ? { ...c, externalSessionId: run.externalSessionId } : c,
              )
              const updatedSession = this.db.updateSession(session.id, { columns: cols })
              if (updatedSession) {
                this.broadcastEvent({ type: 'session:updated', session: updatedSession })
              }
            }
          }
        }
      } else {
        run.status = 'failed'
        run.errorText = result.errorText || 'Run failed'
        const errStep: TimelineStep = {
          id: genId('hcs_step'),
          runId: run.id,
          seq: ++seq,
          kind: 'error',
          resultText: run.errorText,
          ok: false,
          failureCategory: classifyToolFailure({ ok: false, errorText: run.errorText }),
          durationMs: 0,
          createdAt: Date.now(),
        }
        steps.push(errStep)
        if (sessionStillExists) {
          this.db.upsertStep(session.id, errStep)
        }
      }

      if (run.outputText) {
        const outStep: TimelineStep = {
          id: genId('hcs_step'),
          runId: run.id,
          seq: ++seq,
          kind: 'output',
          resultText: run.outputText,
          ok: true,
          failureCategory: 'none',
          durationMs: 0,
          createdAt: Date.now(),
        }
        steps.push(outStep)
        if (sessionStillExists) {
          this.db.upsertStep(session.id, outStep)
        }
      }

      if (sessionStillExists) {
        // Persist thinking steps too
        for (const s of steps) {
          if (s.kind === 'thinking') {
            this.db.upsertStep(session.id, s)
          }
        }

        const isoHandle = this.isolation.getHandle(session.id, col.id)
        if (isoHandle && isoHandle.kind !== 'direct') {
          run.diffSummary = await this.isolation.computeFileDiff(isoHandle)
        }
      }

      const structureCheck =
        run.status === 'completed' &&
        session.experiment.structuredOutput.enabled &&
        session.experiment.structuredOutput.validateOutput
          ? validateStructuredOutput(run.outputText, session.experiment.structuredOutput)
          : undefined

      run.metrics = computeRunMetrics({
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        firstTokenAt,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        totalTokens,
        thinkingChars: run.thinkingText.length,
        outputChars: run.outputText.length,
        steps,
        structureCheck,
      })

      if (sessionStillExists) {
        this.db.saveRun(run)
      }

      if (run.status === 'aborted') {
        this.broadcastEvent({
          type: 'run:aborted',
          sessionId: session.id,
          turnId: turn.id,
          run,
        })
      } else {
        this.broadcastEvent({
          type: 'run:completed',
          sessionId: session.id,
          turnId: turn.id,
          run,
          steps,
        })
      }
    } catch (err) {
      this.flushDelta(run, metricsState)
      run.finishedAt = Date.now()
      run.status = controller.signal.aborted ? 'aborted' : 'failed'
      run.errorText = err instanceof Error ? err.message : String(err)

      const sessionStillExists = Boolean(this.db.getSession(session.id))
      if (run.status === 'failed') {
        const errStep: TimelineStep = {
          id: genId('hcs_step'),
          runId: run.id,
          seq: ++seq,
          kind: 'error',
          resultText: run.errorText,
          ok: false,
          failureCategory: classifyToolFailure({ ok: false, errorText: run.errorText }),
          durationMs: 0,
          createdAt: Date.now(),
        }
        steps.push(errStep)
        if (sessionStillExists) {
          this.db.upsertStep(session.id, errStep)
        }
      }

      run.metrics = computeRunMetrics({
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        firstTokenAt,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        totalTokens,
        thinkingChars: run.thinkingText.length,
        outputChars: run.outputText.length,
        steps,
      })
      if (sessionStillExists) {
        this.db.saveRun(run)
      }
      if (run.status === 'aborted') {
        this.broadcastEvent({
          type: 'run:aborted',
          sessionId: session.id,
          turnId: turn.id,
          run,
        })
      } else {
        this.broadcastEvent({
          type: 'run:completed',
          sessionId: session.id,
          turnId: turn.id,
          run,
          steps,
        })
      }
    } finally {
      this.activeControllers.delete(run.id)
      this.onStatusChanged()
    }
  }

  abort(input: { sessionId?: string; runId?: string }): number {
    let count = 0
    for (const [id, entry] of this.activeControllers.entries()) {
      if (
        (input.runId && id === input.runId) ||
        (input.sessionId && entry.sessionId === input.sessionId) ||
        (!input.runId && !input.sessionId)
      ) {
        entry.controller.abort()
        count += 1
      }
    }
    return count
  }

  async commitSummaryToMemory(input: {
    sessionId: string
    turnId?: string
    kind?: 'decision' | 'pitfall' | 'verified'
    title?: string
    content?: string
    tags?: string[]
  }): Promise<CompareVerdict | { draftOnly: true; status: 'offline'; note: string }> {
    const session = this.db.getSession(input.sessionId)
    if (!session) throw new Error(`Session "${input.sessionId}" not found`)

    const turns = this.db.listTurnsBySession(session.id)
    const turn = input.turnId ? turns.find((t) => t.id === input.turnId) : turns[turns.length - 1]
    if (!turn) {
      // Never write empty/turnless drafts to remote lan-memory
      return {
        draftOnly: true,
        status: 'offline',
        note: '暂无轮次记录',
      }
    }

    const allSessionRuns = this.db.listRunsBySession(session.id)
    const turnRuns = dedupeLatestRuns(
      allSessionRuns.filter((r) => r.turnId === turn.id),
      session.columns,
    )
    const verdicts = this.db.listVerdictsBySession(session.id)
    const verdict = verdicts.find((v) => v.turnId === turn.id)

    const draft = buildMemoryCommitDraft({
      session,
      turn,
      runs: turnRuns,
      allSessionRuns,
      verdict,
    })
    const kind = input.kind ?? draft.kind
    const title = input.title?.trim() || draft.title
    const content = input.content?.trim() || draft.content
    const tags = input.tags?.length ? input.tags : draft.tags

    const collab = this.getOptionalCollab()
    // CollabService.commitMemory requires an existing valid workspaceId; handle deleted workspaces gracefully
    let workspaceId = this.resolveValidWorkspaceId(session.workspaceId)
    if (!workspaceId && collab) {
      const allWorkspaces = collab.listWorkspaces()
      const normCwd = session.cwd ? resolve(session.cwd).toLowerCase() : ''
      const matchedByCwd = normCwd
        ? allWorkspaces.find((w) => w.cwd && resolve(w.cwd).toLowerCase() === normCwd)
        : undefined
      workspaceId = matchedByCwd?.id ?? allWorkspaces[0]?.id
    }

    let res: { id: string; status: 'published' | 'pending' | 'offline'; reviewUrl?: string }
    if (!workspaceId || !collab) {
      res = { id: genId('mem_offline'), status: 'offline' }
    } else {
      try {
        res = await collab.commitMemory({
          workspaceId,
          kind,
          title,
          content,
          tags,
        })
      } catch {
        res = { id: genId('mem_offline'), status: 'offline' }
      }
    }

    return this.db.saveVerdict({
      sessionId: session.id,
      turnId: turn.id,
      winnerColumnId: verdict?.winnerColumnId,
      ratings: verdict?.ratings ?? {},
      notes: verdict?.notes ?? '',
      memoryCommitStatus: res.status,
      memoryCommitId: res.id,
      memoryReviewUrl: res.reviewUrl,
    })
  }

  computeTextDiff(input: { leftRunId: string; rightRunId: string }) {
    const left = this.db.getRun(input.leftRunId)
    const right = this.db.getRun(input.rightRunId)
    if (!left || !right) {
      throw new Error('Selected runs not found for text diff')
    }
    const leftSession = this.db.getSession(left.sessionId)
    const rightSession = this.db.getSession(right.sessionId)
    const leftLabel = leftSession?.blindMode
      ? getBlindCandidateLabel(
          leftSession.columns,
          left.columnId,
          this.db.listRunsBySession(leftSession.id),
        )
      : `${left.columnLabel} (${left.modelId})`
    const rightLabel = rightSession?.blindMode
      ? getBlindCandidateLabel(
          rightSession.columns,
          right.columnId,
          this.db.listRunsBySession(rightSession.id),
        )
      : `${right.columnLabel} (${right.modelId})`
    return computeLineDiff(left.outputText, right.outputText, leftLabel, rightLabel)
  }

  async dispose() {
    this.abort({})
    this.memoryHealthCache = null
    this.memoryHealthInFlight = null
    for (const buf of this.deltaBuffers.values()) {
      if (buf.timer) clearTimeout(buf.timer)
    }
    this.deltaBuffers.clear()
    await this.isolation.cleanupAll()
  }
}
