import type { CompareDatabase } from './db.js'
import { genId } from './db.js'
import type { WorkspaceIsolationManager } from './isolation.js'
import type { CompareHarnessRunner, HistoryMessageItem } from './runners/types.js'
import {
  classifyToolFailure,
  computeRunMetrics,
  detectRepeatToolLoop,
  validateStructuredOutput,
} from './telemetry.js'
import type {
  ColumnConfig,
  ColumnRun,
  CompareSession,
  CompareTurn,
  HcStreamEvent,
  ParamAdaptation,
  PluginCompareConfig,
  ProviderProfile,
  RunnerEngine,
  TimelineStep,
} from './types.js'

export interface DeltaBuffer {
  sessionId: string
  turnId: string
  runId: string
  columnId: string
  thinkingDelta: string
  textDelta: string
  timer?: ReturnType<typeof setTimeout>
}

export interface RunMetricsAccumulator {
  firstTokenAt: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  totalTokens: number
  steps: TimelineStep[]
  paramAdaptations: ParamAdaptation[]
}

export interface MemorySearchItemLike {
  id?: string
  source?: string
  title?: string
  summary?: string
  path?: string
  pageRef?: string
  tags?: string[]
}

export interface EngineCollabBridge {
  getWorkspace(id: string): { id: string; name: string; cwd?: string } | undefined
  listWorkspaces(): Array<{ id: string; name: string; cwd?: string }>
  checkMemoryHealth(): Promise<{ online: boolean; detail?: string; providerId?: string }>
  searchMemory(input: {
    query: string
    workspaceId?: string
    scope?: 'hot' | 'cold' | 'all'
    limit?: number
  }): Promise<{ items: MemorySearchItemLike[]; source: string }>
  readMemoryDetail(ref: string): Promise<string | null>
  commitMemory(input: {
    workspaceId: string
    kind: 'decision' | 'pitfall' | 'verified' | 'summary'
    title: string
    content: string
    tags?: string[]
  }): Promise<{ id: string; status: 'published' | 'pending' | 'offline'; reviewUrl?: string }>
}

export interface RunExecutionContext {
  db: CompareDatabase
  isolation: WorkspaceIsolationManager
  runners: Map<RunnerEngine, CompareHarnessRunner>
  getConfig: () => PluginCompareConfig
  activeControllers: Map<string, { sessionId: string; turnId: string; controller: AbortController }>
  deltaBuffers: Map<string, DeltaBuffer>
  resolveColumnHistory: (sessionId: string, columnId: string, beforeTurnId: string) => HistoryMessageItem[]
  preloadMemoryContext: (prompt: string, workspaceId?: string) => Promise<string | undefined>
  resolveValidWorkspaceId: (preferredWorkspaceId?: string) => string | undefined
  getOptionalCollab: () => EngineCollabBridge | undefined
  broadcastEvent: (event: HcStreamEvent) => void
  onStatusChanged: () => void
}

export function queueRunDelta(
  ctx: RunExecutionContext,
  run: ColumnRun,
  metricsArgs: RunMetricsAccumulator,
  delta: { thinkingDelta?: string; textDelta?: string },
) {
  let buf = ctx.deltaBuffers.get(run.id)
  if (!buf) {
    buf = {
      sessionId: run.sessionId,
      turnId: run.turnId,
      runId: run.id,
      columnId: run.columnId,
      thinkingDelta: '',
      textDelta: '',
    }
    ctx.deltaBuffers.set(run.id, buf)
  }
  if (delta.thinkingDelta) buf.thinkingDelta += delta.thinkingDelta
  if (delta.textDelta) buf.textDelta += delta.textDelta

  if (!buf.timer) {
    buf.timer = setTimeout(() => {
      flushRunDelta(ctx, run, metricsArgs)
    }, 40)
  }
}

export function flushRunDelta(
  ctx: RunExecutionContext,
  run: ColumnRun,
  metricsArgs: RunMetricsAccumulator,
) {
  const buf = ctx.deltaBuffers.get(run.id)
  if (!buf) return
  if (buf.timer) {
    clearTimeout(buf.timer)
    buf.timer = undefined
  }
  if (!buf.thinkingDelta && !buf.textDelta) {
    ctx.deltaBuffers.delete(run.id)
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
    paramAdaptations: metricsArgs.paramAdaptations,
  })

  ctx.broadcastEvent({
    type: 'run:delta',
    sessionId: buf.sessionId,
    turnId: buf.turnId,
    runId: buf.runId,
    columnId: buf.columnId,
    ...(buf.thinkingDelta ? { thinkingDelta: buf.thinkingDelta } : {}),
    ...(buf.textDelta ? { textDelta: buf.textDelta } : {}),
    metrics: run.metrics,
  })
  ctx.deltaBuffers.delete(run.id)
}

export async function executeColumnRun(
  ctx: RunExecutionContext,
  session: CompareSession,
  turn: CompareTurn,
  col: ColumnConfig,
  run: ColumnRun,
  controller: AbortController,
) {
  const runner = ctx.runners.get(run.engine)
  const provider: ProviderProfile =
    ctx.db.getProvider(col.providerId) ?? {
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

  const paramAdaptations: ParamAdaptation[] = []
  const seenAdapt = new Set<string>()
  const recordAdaptation = (a: ParamAdaptation) => {
    const key = `${a.param}:${a.action}:${a.requested}:${a.effective}`
    if (seenAdapt.has(key)) return
    seenAdapt.add(key)
    paramAdaptations.push(a)
  }

  const metricsState: RunMetricsAccumulator = {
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
    paramAdaptations,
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

  const history = ctx.resolveColumnHistory(session.id, col.id, turn.id)

  try {
    if (!runner) {
      throw new Error(`Unsupported runner engine "${run.engine}"`)
    }
    if (controller.signal.aborted) {
      throw new Error('Aborted by user')
    }

    const isoHandle = await ctx.isolation.prepare(
      session.id,
      col.id,
      session.cwd,
      session.isolationMode,
    )

    if (!ctx.db.getSession(session.id)) {
      await ctx.isolation.cleanupSession(session.id)
      return
    }
    if (controller.signal.aborted) {
      throw new Error('Aborted by user')
    }

    if (isoHandle.kind !== 'direct') {
      run.isolatedCwd = isoHandle.effectiveCwd
      ctx.db.saveRun(run)
    }
    const effectiveCwd = run.isolatedCwd || session.cwd

    let resolvedMemoryContext = turn.memoryContext
    if (colMemoryEnabled && !resolvedMemoryContext) {
      resolvedMemoryContext = await ctx.preloadMemoryContext(turn.prompt, session.workspaceId)
    }

    const cfg = ctx.getConfig()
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
        dshCommand: cfg.dshCommand,
        timeoutMs: Math.max(10, Number(cfg.runTimeoutSec) || 240) * 1000,
        signal: controller.signal,
        searchMemoryFn: async (q: string) => {
          const collab = ctx.getOptionalCollab()
          if (!collab) return '[]'
          const res = await collab.searchMemory({
            query: q,
            workspaceId: ctx.resolveValidWorkspaceId(session.workspaceId),
            scope: 'all',
            limit: 6,
          })
          return JSON.stringify(res.items, null, 2)
        },
        readMemoryDetailFn: async (ref: string) => {
          const collab = ctx.getOptionalCollab()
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
          queueRunDelta(ctx, run, metricsState, { thinkingDelta: delta })
        },
        onTextDelta: (delta) => {
          if (firstTokenAt === null) firstTokenAt = Date.now()
          activeThinkingStep = null
          run.outputText += delta
          queueRunDelta(ctx, run, metricsState, { textDelta: delta })
        },
        onToolStart: (ev) => {
          flushRunDelta(ctx, run, metricsState)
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
          ctx.db.upsertStep(session.id, step)
          ctx.broadcastEvent({
            type: 'step:start',
            sessionId: session.id,
            turnId: turn.id,
            runId: run.id,
            columnId: col.id,
            step,
          })
        },
        onToolEnd: (ev) => {
          flushRunDelta(ctx, run, metricsState)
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
          ctx.db.upsertStep(session.id, step)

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
            paramAdaptations,
          })

          ctx.broadcastEvent({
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
        onParamAdaptation: recordAdaptation,
      },
    )

    for (const a of result.paramAdaptations ?? []) {
      recordAdaptation(a)
    }

    flushRunDelta(ctx, run, metricsState)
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

    const sessionStillExists = Boolean(ctx.db.getSession(session.id))

    if (result.aborted) {
      run.status = 'aborted'
      run.errorText = result.errorText || 'Aborted by user'
    } else if (result.ok) {
      run.status = 'completed'
      if (run.externalSessionId && sessionStillExists) {
        const allTurns = ctx.db.listTurnsBySession(session.id)
        const isLatestTurn = allTurns[allTurns.length - 1]?.id === turn.id
        if (isLatestTurn) {
          const latest = ctx.db.getSession(session.id)
          if (latest) {
            const cols = latest.columns.map((c) =>
              c.id === col.id ? { ...c, externalSessionId: run.externalSessionId } : c,
            )
            const updatedSession = ctx.db.updateSession(session.id, { columns: cols })
            if (updatedSession) {
              ctx.broadcastEvent({ type: 'session:updated', session: updatedSession })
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
        ctx.db.upsertStep(session.id, errStep)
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
        ctx.db.upsertStep(session.id, outStep)
      }
    }

    if (sessionStillExists) {
      for (const s of steps) {
        if (s.kind === 'thinking') {
          ctx.db.upsertStep(session.id, s)
        }
      }

      const isoHandle = ctx.isolation.getHandle(session.id, col.id)
      if (isoHandle && isoHandle.kind !== 'direct') {
        run.diffSummary = await ctx.isolation.computeFileDiff(isoHandle)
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
      paramAdaptations,
    })

    if (sessionStillExists) {
      ctx.db.saveRun(run)
    }

    if (run.status === 'aborted') {
      ctx.broadcastEvent({
        type: 'run:aborted',
        sessionId: session.id,
        turnId: turn.id,
        run,
      })
    } else {
      ctx.broadcastEvent({
        type: 'run:completed',
        sessionId: session.id,
        turnId: turn.id,
        run,
        steps,
      })
    }
  } catch (err) {
    flushRunDelta(ctx, run, metricsState)
    run.finishedAt = Date.now()
    run.status = controller.signal.aborted ? 'aborted' : 'failed'
    run.errorText = err instanceof Error ? err.message : String(err)

    const sessionStillExists = Boolean(ctx.db.getSession(session.id))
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
        ctx.db.upsertStep(session.id, errStep)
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
      paramAdaptations,
    })
    if (sessionStillExists) {
      ctx.db.saveRun(run)
    }
    if (run.status === 'aborted') {
      ctx.broadcastEvent({
        type: 'run:aborted',
        sessionId: session.id,
        turnId: turn.id,
        run,
      })
    } else {
      ctx.broadcastEvent({
        type: 'run:completed',
        sessionId: session.id,
        turnId: turn.id,
        run,
        steps,
      })
    }
  } finally {
    ctx.activeControllers.delete(run.id)
    ctx.onStatusChanged()
  }
}
