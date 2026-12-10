import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { useRoute } from 'vue-router'
import type { useWorkbench } from '@workbench/client-sdk'
import type {
  AttachmentItem,
  BootstrapPayload,
  ColumnConfig,
  ColumnRun,
  CompareSession,
  CompareStatusSnapshot,
  CompareTurn,
  CompareVerdict,
  HcStreamEvent,
  LeaderboardRow,
  PromptPreset,
  PublicProviderProfile,
  SessionDetailBundle,
  TimelineStep,
} from '../types.js'
import { buildIsolationRunsByColumn, getLatestRunsForTurn } from '../utils/run-helpers.js'
import { useArenaSecondaryActions } from './useArenaSecondaryActions.js'

export function useArenaController(opts: {
  workbench: ReturnType<typeof useWorkbench>
  route: ReturnType<typeof useRoute>
  flushAllPendingEdits: () => void
  onApplyPresetPrompt: (prompt: string) => void
  onViewportResize: () => void
}) {
  const { workbench, route, flushAllPendingEdits, onApplyPresetPrompt, onViewportResize } = opts
  const { data: liveStatus } = workbench.useState<CompareStatusSnapshot>('hc:status')

  const providers = ref<PublicProviderProfile[]>([])
  const sessions = ref<CompareSession[]>([])
  const presets = ref<PromptPreset[]>([])
  const leaderboard = ref<LeaderboardRow[]>([])
  const dshDetail = ref('正在探测本机 DSH 环境...')
  const defaultCwd = ref('')
  const maxColumns = ref(4)

  const activeSession = ref<CompareSession | null>(null)
  const bootstrapLoading = ref(true)
  const bootstrapError = ref('')
  const hasBootstrapped = ref(false)
  const turns = ref<CompareTurn[]>([])
  const runs = ref<ColumnRun[]>([])
  const stepsByRun = ref<Record<string, TimelineStep[]>>({})
  const verdicts = ref<CompareVerdict[]>([])

  const confirmApplyState = ref<{
    columnId: string
    label: string
    fileCount: number
    largeFileWarnings: string[]
  } | null>(null)
  const applyingWinner = ref(false)

  const isRunning = computed(() => runs.value.some((r) => r.status === 'running'))

  const duplicateModelIds = computed(() => {
    const counts = new Map<string, number>()
    for (const c of activeSession.value?.columns ?? []) {
      counts.set(c.modelId, (counts.get(c.modelId) ?? 0) + 1)
    }
    const dup = new Set<string>()
    for (const [m, cnt] of counts.entries()) {
      if (cnt > 1) dup.add(m)
    }
    return dup
  })

  const latestTurnRuns = computed(() =>
    getLatestRunsForTurn(turns.value, runs.value, activeSession.value?.columns ?? []),
  )

  const latestIsolationRuns = computed(() =>
    buildIsolationRunsByColumn(activeSession.value?.columns ?? [], runs.value),
  )

  const upsertRun = (incoming: ColumnRun, preferIncoming: boolean) => {
    const idx = runs.value.findIndex((r) => r.id === incoming.id)
    if (idx >= 0) {
      if (!preferIncoming) return
      const next = [...runs.value]
      next[idx] = incoming
      runs.value = next
    } else {
      runs.value = [...runs.value, incoming]
    }
  }

  const upsertTurn = (incoming: CompareTurn) => {
    const idx = turns.value.findIndex((t) => t.id === incoming.id)
    if (idx >= 0) {
      const next = [...turns.value]
      next[idx] = incoming
      turns.value = next
    } else {
      turns.value = [...turns.value, incoming]
    }
  }

  const runsByTurnForColumn = (columnId: string): Record<string, ColumnRun | undefined> => {
    const map: Record<string, ColumnRun | undefined> = {}
    for (const r of runs.value) {
      if (r.columnId === columnId) {
        map[r.turnId] = r
      }
    }
    return map
  }

  const loadSessionDetail = async (id: string) => {
    const bundle = (await workbench.rpc('hc:sessions.get', { id })) as SessionDetailBundle
    activeSession.value = bundle.session
    turns.value = bundle.turns
    runs.value = bundle.runs
    stepsByRun.value = bundle.stepsByRun
    verdicts.value = bundle.verdicts
  }

  const selectSessionSafe = async (id: string) => {
    try {
      await loadSessionDetail(id)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const createNewSession = async (
    temporary: boolean,
    createOpts?: { workspaceId?: string; cwd?: string; reuseEmpty?: boolean },
  ) => {
    try {
      const created = (await workbench.rpc('hc:sessions.create', {
        temporary,
        workspaceId: createOpts?.workspaceId,
        cwd: createOpts?.cwd || defaultCwd.value,
        reuseEmpty: createOpts?.reuseEmpty,
      })) as CompareSession
      sessions.value = [created, ...sessions.value.filter((s) => s.id !== created.id)]
      await loadSessionDetail(created.id)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  const applyBootstrapPayload = (boot: BootstrapPayload) => {
    providers.value = boot.providers
    sessions.value = boot.sessions
    presets.value = boot.presets
    dshDetail.value = boot.discovery.detail
    defaultCwd.value = boot.defaultCwd
    if (typeof boot.config?.maxColumns === 'number') {
      maxColumns.value = Math.max(2, Math.min(8, Math.round(boot.config.maxColumns)))
    }
  }

  let bootstrapPromise: Promise<void> | null = null
  let initialConnectTimer: ReturnType<typeof setTimeout> | null = null

  const clearInitialConnectTimer = () => {
    if (initialConnectTimer) {
      clearTimeout(initialConnectTimer)
      initialConnectTimer = null
    }
  }

  const initBootstrap = async () => {
    if (bootstrapPromise) return await bootstrapPromise
    if (!workbench.connected.value) {
      bootstrapLoading.value = true
      bootstrapError.value = ''
      workbench.connect()
      clearInitialConnectTimer()
      initialConnectTimer = setTimeout(() => {
        if (!workbench.connected.value && !hasBootstrapped.value) {
          bootstrapLoading.value = false
          bootstrapError.value = '等待工作台 WebSocket 连接超时，请检查服务运行状态后重试'
        }
      }, 12000)
      return
    }

    clearInitialConnectTimer()
    bootstrapLoading.value = true
    bootstrapError.value = ''

    bootstrapPromise = (async () => {
      try {
        const boot = (await workbench.rpc('hc:bootstrap')) as BootstrapPayload
        applyBootstrapPayload(boot)

        const qWsId =
          typeof route.query.workspaceId === 'string' && route.query.workspaceId
            ? route.query.workspaceId
            : undefined
        const qCwd =
          typeof route.query.cwd === 'string' && route.query.cwd ? route.query.cwd : undefined

        if (qWsId || qCwd) {
          await createNewSession(false, { workspaceId: qWsId, cwd: qCwd, reuseEmpty: true })
          hasBootstrapped.value = true
          return
        }

        if (boot.sessions.length > 0) {
          await loadSessionDetail(boot.sessions[0]!.id)
        } else {
          await createNewSession(false)
        }
        hasBootstrapped.value = true
      } catch (err) {
        bootstrapError.value = err instanceof Error ? err.message : String(err)
      } finally {
        bootstrapLoading.value = false
        bootstrapPromise = null
      }
    })()

    return await bootstrapPromise
  }

  const resyncAfterReconnect = async () => {
    try {
      const boot = (await workbench.rpc('hc:bootstrap')) as BootstrapPayload
      applyBootstrapPayload(boot)
      const currentId = activeSession.value?.id
      if (currentId) {
        try {
          await loadSessionDetail(currentId)
          return
        } catch {
          // Active temporary or deleted session no longer exists on server; fall back cleanly
        }
      }
      if (boot.sessions.length > 0) {
        await loadSessionDetail(boot.sessions[0]!.id)
      } else {
        await createNewSession(false)
      }
    } catch (err) {
      console.warn('[harness-compare] Reconnect resync failed:', err)
    }
  }

  watch(
    () => workbench.connected.value,
    (isConnected, wasConnected) => {
      if (!isConnected) return
      clearInitialConnectTimer()
      if (!hasBootstrapped.value) {
        void initBootstrap()
      } else if (wasConnected === false) {
        void resyncAfterReconnect()
      }
    },
  )

  watch(
    () => [route.query.workspaceId, route.query.cwd],
    ([wsId, cwd], [prevWsId, prevCwd]) => {
      if (!hasBootstrapped.value || !activeSession.value) return
      if (wsId === prevWsId && cwd === prevCwd) return
      const nextWsId = typeof wsId === 'string' && wsId ? wsId : undefined
      const nextCwd = typeof cwd === 'string' && cwd ? cwd : undefined
      if (nextWsId || nextCwd) {
        void createNewSession(false, {
          workspaceId: nextWsId,
          cwd: nextCwd,
          reuseEmpty: true,
        }).catch(() => {})
      }
    },
  )

  let sessionUpdateChain: Promise<void> = Promise.resolve()
  const latestPatchSeqBySession = new Map<string, number>()
  const inFlightPatchesBySession = new Map<string, number>()

  let disposeEventListener: (() => void) | null = null

  onMounted(() => {
    window.addEventListener('resize', onViewportResize)
    void initBootstrap()

    disposeEventListener = workbench.onEvent('hc:event', (raw) => {
      const ev = raw as HcStreamEvent
      if (ev.type === 'session:updated') {
        const pendingLocal = inFlightPatchesBySession.get(ev.session.id) ?? 0
        if (pendingLocal === 0) {
          sessions.value = sessions.value.map((s) => (s.id === ev.session.id ? ev.session : s))
          if (activeSession.value?.id === ev.session.id) {
            activeSession.value = ev.session
          }
        }
        return
      }

      if (!activeSession.value || ev.sessionId !== activeSession.value.id) {
        return
      }

      if (ev.type === 'turn:created') {
        upsertTurn(ev.turn)
        for (const r of ev.runs) {
          upsertRun(r, false)
          if (!stepsByRun.value[r.id]) {
            stepsByRun.value = { ...stepsByRun.value, [r.id]: [] }
          }
        }
        return
      }

      if (ev.type === 'run:started') {
        upsertRun(ev.run, false)
        if (!stepsByRun.value[ev.run.id]) {
          stepsByRun.value = { ...stepsByRun.value, [ev.run.id]: [] }
        }
        return
      }

      if (ev.type === 'run:delta') {
        const idx = runs.value.findIndex((r) => r.id === ev.runId)
        if (idx >= 0) {
          const current = runs.value[idx]!
          const updated: ColumnRun = {
            ...current,
            thinkingText: current.thinkingText + (ev.thinkingDelta ?? ''),
            outputText: current.outputText + (ev.textDelta ?? ''),
            metrics: ev.metrics,
          }
          const next = [...runs.value]
          next[idx] = updated
          runs.value = next
        }
        return
      }

      if (ev.type === 'step:start') {
        const list = [...(stepsByRun.value[ev.runId] ?? []), ev.step]
        stepsByRun.value = { ...stepsByRun.value, [ev.runId]: list }
        return
      }

      if (ev.type === 'step:end') {
        const list = [...(stepsByRun.value[ev.runId] ?? [])]
        const sIdx = list.findIndex((s) => s.id === ev.step.id)
        if (sIdx >= 0) list[sIdx] = ev.step
        else list.push(ev.step)
        stepsByRun.value = { ...stepsByRun.value, [ev.runId]: list }

        const rIdx = runs.value.findIndex((r) => r.id === ev.runId)
        if (rIdx >= 0) {
          const next = [...runs.value]
          next[rIdx] = { ...next[rIdx]!, metrics: ev.metrics }
          runs.value = next
        }
        return
      }

      if (ev.type === 'run:completed' || ev.type === 'run:aborted') {
        upsertRun(ev.run, true)
        if (ev.type === 'run:completed') {
          stepsByRun.value = { ...stepsByRun.value, [ev.run.id]: ev.steps }
        }
      }
    })
  })

  onUnmounted(() => {
    clearInitialConnectTimer()
    window.removeEventListener('resize', onViewportResize)
    disposeEventListener?.()
  })

  const flushPendingSessionUpdates = async () => {
    await sessionUpdateChain.catch(() => {})
  }

  const updateSession = async (patch: Partial<CompareSession>) => {
    const current = activeSession.value
    if (!current) return
    const sessionId = current.id

    const routeChanged =
      (patch.cwd !== undefined && patch.cwd !== current.cwd) ||
      (patch.isolationMode !== undefined && patch.isolationMode !== current.isolationMode) ||
      (patch.defaultEngine !== undefined && patch.defaultEngine !== current.defaultEngine)
    const optimisticCols = patch.columns ?? current.columns
    const optimisticSession: CompareSession = {
      ...current,
      ...patch,
      columns: routeChanged
        ? optimisticCols.map((c) => ({ ...c, externalSessionId: undefined }))
        : optimisticCols,
      updatedAt: Date.now(),
    }

    activeSession.value = optimisticSession
    sessions.value = sessions.value.map((s) => (s.id === sessionId ? optimisticSession : s))

    const seq = (latestPatchSeqBySession.get(sessionId) ?? 0) + 1
    latestPatchSeqBySession.set(sessionId, seq)
    inFlightPatchesBySession.set(sessionId, (inFlightPatchesBySession.get(sessionId) ?? 0) + 1)

    const runPatch = async () => {
      try {
        const updated = (await workbench.rpc('hc:sessions.update', {
          id: sessionId,
          patch,
        })) as CompareSession
        if (latestPatchSeqBySession.get(sessionId) === seq) {
          sessions.value = sessions.value.map((s) => (s.id === updated.id ? updated : s))
          if (activeSession.value?.id === updated.id) {
            activeSession.value = updated
          }
        }
      } catch (err) {
        workbench.notify.error(err instanceof Error ? err.message : String(err))
      } finally {
        const rem = (inFlightPatchesBySession.get(sessionId) ?? 1) - 1
        if (rem <= 0) inFlightPatchesBySession.delete(sessionId)
        else inFlightPatchesBySession.set(sessionId, rem)
      }
    }

    sessionUpdateChain = sessionUpdateChain.then(runPatch, runPatch)
    await sessionUpdateChain
  }

  const persistTemporary = async (id: string) => {
    try {
      const persisted = (await workbench.rpc('hc:sessions.persistTemp', { id })) as CompareSession
      if (activeSession.value?.id === persisted.id) {
        activeSession.value = persisted
      }
      sessions.value = sessions.value.map((s) => (s.id === persisted.id ? persisted : s))
      workbench.notify.success('无痕对比已转存为永久会话')
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const addColumn = async () => {
    if (!activeSession.value || activeSession.value.columns.length >= maxColumns.value) return
    const idx = activeSession.value.columns.length
    const letter = String.fromCharCode(65 + idx)
    const firstProv =
      activeSession.value.defaultEngine === 'api-harness'
        ? providers.value.find((p) => !p.isBuiltin && p.models.length > 0) ??
          providers.value.find((p) => p.id !== 'deepseek-account' && p.models.length > 0) ??
          providers.value[0]
        : providers.value.find((p) => p.id === 'deepseek-official') ?? providers.value[0]
    const newCol: ColumnConfig = {
      id: `col_${Date.now().toString(36)}_${idx}`,
      label: `Model ${letter}`,
      providerId: firstProv?.id || 'deepseek-official',
      modelId: firstProv?.models[idx % Math.max(1, firstProv.models.length)]?.id || 'deepseek-flash',
    }
    await updateSession({ columns: [...activeSession.value.columns, newCol] })
  }

  const updateColumn = async (colId: string, patch: Partial<ColumnConfig>) => {
    if (!activeSession.value) return
    const nextCols = activeSession.value.columns.map((c) =>
      c.id === colId ? { ...c, ...patch } : c,
    )
    await updateSession({ columns: nextCols })
  }

  const removeColumn = async (colId: string) => {
    if (!activeSession.value || activeSession.value.columns.length <= 1) return
    const nextCols = activeSession.value.columns.filter((c) => c.id !== colId)
    await updateSession({ columns: nextCols })
  }

  const handleSendTurn = async (payload: {
    prompt: string
    attachments: AttachmentItem[]
    targetColumnId?: string
  }) => {
    if (!activeSession.value) return
    try {
      flushAllPendingEdits()
      await flushPendingSessionUpdates()

      const res = (await workbench.rpc('hc:run.send', {
        sessionId: activeSession.value.id,
        prompt: payload.prompt,
        attachments: payload.attachments,
        targetColumnId: payload.targetColumnId,
      })) as { turn: CompareTurn; runs: ColumnRun[] }
      upsertTurn(res.turn)
      for (const r of res.runs) {
        upsertRun(r, false)
      }
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAbortRun = async (runId: string) => {
    try {
      await workbench.rpc('hc:run.abort', { runId })
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAbortAll = async () => {
    if (!activeSession.value) return
    try {
      await workbench.rpc('hc:run.abort', { sessionId: activeSession.value.id })
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleRetryRun = async (runId: string) => {
    if (!activeSession.value) return
    try {
      flushAllPendingEdits()
      await flushPendingSessionUpdates()

      const nextRun = (await workbench.rpc('hc:run.retryColumn', {
        sessionId: activeSession.value.id,
        runId,
      })) as ColumnRun
      upsertRun(nextRun, false)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const secondary = useArenaSecondaryActions({
    workbench,
    activeSession,
    sessions,
    providers,
    presets,
    leaderboard,
    verdicts,
    defaultCwd,
    latestTurnRuns,
    latestIsolationRuns,
    confirmApplyState,
    applyingWinner,
    loadSessionDetail,
    createNewSession,
    onApplyPresetPrompt,
  })

  return {
    liveStatus,
    providers,
    sessions,
    presets,
    leaderboard,
    dshDetail,
    defaultCwd,
    maxColumns,
    activeSession,
    bootstrapLoading,
    bootstrapError,
    turns,
    runs,
    stepsByRun,
    verdicts,
    confirmApplyState,
    applyingWinner,
    isRunning,
    duplicateModelIds,
    latestTurnRuns,
    latestIsolationRuns,
    runsByTurnForColumn,
    initBootstrap,
    selectSessionSafe,
    createNewSession,
    updateSession,
    persistTemporary,
    addColumn,
    updateColumn,
    removeColumn,
    handleSendTurn,
    handleAbortRun,
    handleAbortAll,
    handleRetryRun,
    ...secondary,
  }
}
