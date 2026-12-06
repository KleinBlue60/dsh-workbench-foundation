<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useWorkbench } from '@workbench/client-sdk'
import { AlertTriangle } from 'lucide-vue-next'
import CompareColumn from './components/CompareColumn.vue'
import CompareComposer from './components/CompareComposer.vue'
import CompareTopBar from './components/CompareTopBar.vue'
import DiffModal from './components/DiffModal.vue'
import ExperimentControlPanel from './components/ExperimentControlPanel.vue'
import HistoryPresetsDrawer from './components/HistoryPresetsDrawer.vue'
import ProviderManagerModal from './components/ProviderManagerModal.vue'
import StatsDrawer from './components/StatsDrawer.vue'
import type {
  AttachmentItem,
  BootstrapPayload,
  ColumnConfig,
  ColumnRun,
  CompareSession,
  CompareStatusSnapshot,
  CompareTurn,
  CompareVerdict,
  FileDiffSummary,
  HcStreamEvent,
  LeaderboardRow,
  PromptPreset,
  ProviderSaveInput,
  PublicProviderProfile,
  RunnerEngine,
  SessionDetailBundle,
  StepFilterMode,
  TextDiffResult,
  TimelineStep,
} from './types.js'

const workbench = useWorkbench()
const route = useRoute()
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

const isEmbedded = computed(() => {
  const params = new URLSearchParams(window.location.search)
  return params.get('embed') === '1' || window.self !== window.top
})

const stepFilter = ref<StepFilterMode>('all')
const syncScroll = ref(true)
const statsOpen = ref(!isEmbedded.value && window.innerWidth >= 1280)
const statsManuallyToggled = ref(false)
const experimentOpen = ref(false)
const historyOpen = ref(false)
const providersOpen = ref(false)
const diffModalState = ref<{ open: boolean; tab: 'text' | 'workspace'; columnId?: string }>({
  open: false,
  tab: 'text',
})
const confirmApplyState = ref<{
  columnId: string
  label: string
  fileCount: number
} | null>(null)
const applyingWinner = ref(false)

const topBarRef = ref<InstanceType<typeof CompareTopBar> | null>(null)
const columnRefs = ref<Array<InstanceType<typeof CompareColumn> | null>>([])
const composerRef = ref<InstanceType<typeof CompareComposer> | null>(null)
const experimentPanelRef = ref<InstanceType<typeof ExperimentControlPanel> | null>(null)
let isSyncingScroll = false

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
  opts?: { workspaceId?: string; cwd?: string; reuseEmpty?: boolean },
) => {
  try {
    const created = (await workbench.rpc('hc:sessions.create', {
      temporary,
      workspaceId: opts?.workspaceId,
      cwd: opts?.cwd || defaultCwd.value,
      reuseEmpty: opts?.reuseEmpty,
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

const onViewportResize = () => {
  if (!statsManuallyToggled.value) {
    if (isEmbedded.value || window.innerWidth < 1280) {
      statsOpen.value = false
    } else {
      statsOpen.value = true
    }
  }
}

const toggleStatsDrawer = () => {
  statsManuallyToggled.value = true
  statsOpen.value = !statsOpen.value
}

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

// Serialized + optimistic session/column patch queue so rapid edits never overwrite each other
let sessionUpdateChain: Promise<void> = Promise.resolve()
const latestPatchSeqBySession = new Map<string, number>()
const inFlightPatchesBySession = new Map<string, number>()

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
    // Flush any unblurred edits in TopBar / ExperimentControlPanel / per-column overrides before sending
    topBarRef.value?.flushPendingEdits()
    experimentPanelRef.value?.flushPendingEdits()
    columnRefs.value.forEach((colRef) => colRef?.flushPendingEdits?.())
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
    topBarRef.value?.flushPendingEdits()
    experimentPanelRef.value?.flushPendingEdits()
    columnRefs.value.forEach((colRef) => colRef?.flushPendingEdits?.())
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

const onColumnScroll = (
  sourceIdx: number,
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
) => {
  if (!syncScroll.value || isSyncingScroll) return
  const maxScroll = Math.max(0, scrollHeight - clientHeight)
  const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, scrollTop / maxScroll)) : 0
  isSyncingScroll = true
  columnRefs.value.forEach((colRef, idx) => {
    if (idx !== sourceIdx && colRef) {
      colRef.setScrollRatio(ratio)
    }
  })
  requestAnimationFrame(() => {
    isSyncingScroll = false
  })
}

const refreshLeaderboard = async (filter: { engine?: RunnerEngine; tag?: string }) => {
  try {
    leaderboard.value = (await workbench.rpc('hc:stats.leaderboard', filter)) as LeaderboardRow[]
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const saveVerdict = async (payload: {
  turnId: string
  winnerColumnId?: string
  ratings: Record<string, number>
  notes: string
}) => {
  if (!activeSession.value) return
  try {
    const saved = (await workbench.rpc('hc:verdict.save', {
      sessionId: activeSession.value.id,
      ...payload,
    })) as CompareVerdict
    verdicts.value = [saved, ...verdicts.value.filter((v) => v.turnId !== saved.turnId)]
    workbench.notify.success('裁决与评分已保存')
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const loadMemoryDraft = async (turnId?: string) => {
  if (!activeSession.value) {
    return { kind: 'decision' as const, title: '', content: '', tags: [] }
  }
  try {
    return await workbench.rpc('hc:memory.draft', {
      sessionId: activeSession.value.id,
      turnId,
    })
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
    return { kind: 'decision' as const, title: '', content: '', tags: [] }
  }
}

const commitMemory = async (payload: {
  turnId?: string
  kind: 'decision' | 'pitfall' | 'verified'
  title: string
  content: string
  tags: string[]
}) => {
  if (!activeSession.value) return
  try {
    const res = (await workbench.rpc('hc:memory.commitSummary', {
      sessionId: activeSession.value.id,
      ...payload,
    })) as CompareVerdict & { status?: string; draftOnly?: boolean; note?: string }
    if (res.draftOnly) {
      workbench.notify.warn(res.note || '当前会话暂无轮次记录，无法沉淀至远程记忆')
      return
    }
    if (res.id) {
      verdicts.value = [res, ...verdicts.value.filter((v) => v.turnId !== res.turnId)]
    }
    const st = res.memoryCommitStatus || res.status
    if (st === 'published') workbench.notify.success('已自动发布沉淀至 lan-memory')
    else if (st === 'pending') workbench.notify.info('已提交至 lan-memory 待审队列')
    else workbench.notify.warn('lan-memory 当前离线或未绑定工作区，仅保存本地裁决')
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const readAttachmentFile = async (relPath: string): Promise<AttachmentItem> => {
  try {
    const res = (await workbench.rpc('hc:fs.readContextFile', {
      cwd: activeSession.value?.cwd || defaultCwd.value,
      relPath,
    })) as { path: string; textContent: string; truncated: boolean }
    return {
      id: `file_${Date.now()}`,
      kind: 'file',
      name: res.path,
      path: res.path,
      textContent: res.textContent,
      truncated: res.truncated,
    }
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
    throw err
  }
}

const searchMemoryHits = async (query: string) => {
  try {
    const res = (await workbench.rpc('hc:memory.search', {
      query,
      workspaceId: activeSession.value?.workspaceId,
      limit: 6,
    })) as { items: Array<{ id: string; title: string; summary: string }> }
    return res.items ?? []
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
    return []
  }
}

const savePromptPreset = async (promptText: string) => {
  if (!activeSession.value) return
  try {
    const title = promptText.replace(/\s+/g, ' ').slice(0, 28)
    const saved = (await workbench.rpc('hc:presets.save', {
      name: title,
      description: `来自 ${activeSession.value.title}`,
      prompt: promptText,
      tags: activeSession.value.tags,
      isolationMode: activeSession.value.isolationMode,
      memoryEnabled: activeSession.value.memoryEnabled,
    })) as PromptPreset
    presets.value = [saved, ...presets.value.filter((p) => p.id !== saved.id)]
    workbench.notify.success('已保存为复测模板')
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const applyPreset = (p: PromptPreset) => {
  composerRef.value?.setDraftPrompt(p.prompt)
}

const deletePreset = async (id: string) => {
  try {
    await workbench.rpc('hc:presets.delete', { id })
    presets.value = presets.value.filter((p) => p.id !== id)
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const deleteSession = async (id: string) => {
  try {
    await workbench.rpc('hc:sessions.delete', { id })
    sessions.value = sessions.value.filter((s) => s.id !== id)
    if (activeSession.value?.id === id) {
      if (sessions.value.length) {
        await loadSessionDetail(sessions.value[0]!.id)
      } else {
        await createNewSession(false)
      }
    }
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const saveProvider = async (input: ProviderSaveInput) => {
  await workbench.rpc('hc:providers.save', input)
  providers.value = (await workbench.rpc('hc:providers.list')) as PublicProviderProfile[]
  workbench.notify.success('渠道配置已保存')
}

const deleteProvider = async (id: string) => {
  try {
    await workbench.rpc('hc:providers.delete', { id })
    providers.value = (await workbench.rpc('hc:providers.list')) as PublicProviderProfile[]
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const testProvider = async (id: string) => {
  return (await workbench.rpc('hc:providers.test', { id })) as { ok: boolean; detail: string }
}

const fetchProviderModelsRpc = async (id: string) => {
  try {
    const res = (await workbench.rpc('hc:providers.fetchModels', { id })) as {
      models: Array<{ id: string }>
    }
    providers.value = (await workbench.rpc('hc:providers.list')) as PublicProviderProfile[]
    workbench.notify.success(`成功同步 ${res.models.length} 个模型`)
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const computeTextDiffRpc = async (leftRunId: string, rightRunId: string): Promise<TextDiffResult> => {
  try {
    return (await workbench.rpc('hc:diff.text', {
      leftRunId,
      rightRunId,
    })) as TextDiffResult
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
    throw err
  }
}

const loadWorkspaceDiffRpc = async (
  columnId: string,
): Promise<{ kind: string; files: FileDiffSummary[] }> => {
  try {
    return (await workbench.rpc('hc:diff.workspace', {
      sessionId: activeSession.value!.id,
      columnId,
    })) as { kind: string; files: FileDiffSummary[] }
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
    throw err
  }
}

const requestApplyWinnerIsolation = async (columnId: string) => {
  const session = activeSession.value
  if (!session) return
  const colIdx = session.columns.findIndex((c) => c.id === columnId)
  const col = colIdx >= 0 ? session.columns[colIdx] : undefined
  const label = session.blindMode
    ? colIdx >= 0
      ? `候选 ${String.fromCharCode(65 + colIdx)}`
      : '候选 ?'
    : col
      ? `${col.modelId} (栏 ${String.fromCharCode(65 + colIdx)})`
      : columnId
  const latestRunForCol = latestTurnRuns.value.find((r) => r.columnId === columnId)
  confirmApplyState.value = {
    columnId,
    label,
    fileCount: latestRunForCol?.diffSummary.length ?? 0,
  }
}

const confirmApplyWinnerIsolation = async () => {
  const pending = confirmApplyState.value
  if (!pending || !activeSession.value || applyingWinner.value) return
  applyingWinner.value = true
  try {
    const res = (await workbench.rpc('hc:isolation.applyWinner', {
      sessionId: activeSession.value.id,
      columnId: pending.columnId,
    })) as { appliedFiles: string[] }
    confirmApplyState.value = null
    workbench.notify.success(`已将 ${res.appliedFiles.length} 个文件改动应用回原目录`)
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  } finally {
    applyingWinner.value = false
  }
}

const cleanupIsolation = async () => {
  if (!activeSession.value) return
  try {
    const res = (await workbench.rpc('hc:isolation.cleanup', {
      sessionId: activeSession.value.id,
    })) as { cleaned: number }
    if (res.cleaned > 0 && activeSession.value) {
      activeSession.value = {
        ...activeSession.value,
        columns: activeSession.value.columns.map((c) => ({ ...c, externalSessionId: undefined })),
      }
    }
    workbench.notify.info(`已清理 ${res.cleaned} 个隔离工作区`)
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const exportReport = async (format: 'md' | 'json') => {
  if (!activeSession.value) return
  try {
    const sessionId = activeSession.value.id
    const safeFileId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'session'
    const res = await fetch(
      `/api/plugins/harness-compare/export/${encodeURIComponent(sessionId)}?format=${format}`,
    )
    if (!res.ok) {
      throw new Error(`导出报告失败 (HTTP ${res.status})`)
    }
    const blob = await res.blob()
    const blobUrl = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = blobUrl
    link.download = `harness-compare-${safeFileId}.${format}`
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl)
    }, 5000)
    workbench.notify.success(`已下载 ${format.toUpperCase()} 报告`)
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const latestTurnRuns = computed(() => {
  const last = turns.value[turns.value.length - 1]
  if (!last) return []
  const byCol = new Map<string, ColumnRun>()
  for (const r of runs.value) {
    if (r.turnId === last.id) {
      byCol.set(r.columnId, r)
    }
  }
  const orderMap = new Map<string, number>()
  ;(activeSession.value?.columns ?? []).forEach((c, idx) => orderMap.set(c.id, idx))
  return [...byCol.values()].sort((a, b) => {
    const ia = orderMap.get(a.columnId) ?? Number.MAX_SAFE_INTEGER
    const ib = orderMap.get(b.columnId) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })
})
</script>

<template>
  <div v-if="activeSession" class="hc-arena-root" :data-embed="isEmbedded">
    <CompareTopBar
      ref="topBarRef"
      :session="activeSession"
      :status="liveStatus"
      :step-filter="stepFilter"
      :sync-scroll="syncScroll"
      :stats-open="statsOpen"
      :experiment-open="experimentOpen"
      :is-running="isRunning"
      :max-columns="maxColumns"
      @open-history="historyOpen = true"
      @new-session="createNewSession"
      @persist-temp="persistTemporary(activeSession.id)"
      @update-session="updateSession"
      @add-column="addColumn"
      @update:step-filter="stepFilter = $event"
      @update:sync-scroll="syncScroll = $event"
      @toggle-stats="toggleStatsDrawer"
      @toggle-experiment="experimentOpen = !experimentOpen"
      @open-providers="providersOpen = true"
      @export-report="exportReport"
    />

    <ExperimentControlPanel
      v-if="experimentOpen"
      ref="experimentPanelRef"
      :experiment="activeSession.experiment"
      :is-running="isRunning"
      @update:experiment="updateSession({ experiment: $event })"
      @close="experimentOpen = false"
    />

    <div class="hc-main-split">
      <!-- Left: Multi-Column Arena + Floating Composer -->
      <div class="hc-arena-stage">
        <div class="hc-columns-grid">
          <CompareColumn
            v-for="(col, idx) in activeSession.columns"
            :key="col.id"
            :ref="(el) => (columnRefs[idx] = el as any)"
            :column="col"
            :column-index="idx"
            :total-columns="activeSession.columns.length"
            :duplicate-model="duplicateModelIds.has(col.modelId)"
            :blind-mode="activeSession.blindMode"
            :default-engine="activeSession.defaultEngine"
            :session-memory-enabled="activeSession.memoryEnabled"
            :fairness-locked="Boolean(activeSession.experiment?.fairness?.lockUniformParams)"
            :shared-reasoning-effort="activeSession.experiment?.fairness?.sharedReasoningEffort"
            :session-running="isRunning"
            :providers="providers"
            :turns="turns"
            :runs-by-turn="runsByTurnForColumn(col.id)"
            :steps-by-run="stepsByRun"
            :step-filter="stepFilter"
            @update-column="updateColumn(col.id, $event)"
            @remove-column="removeColumn(col.id)"
            @abort-run="handleAbortRun"
            @retry-run="handleRetryRun"
            @scroll="(top, sh, ch) => onColumnScroll(idx, top, sh, ch)"
          />
        </div>

        <CompareComposer
          ref="composerRef"
          :session-id="activeSession.id"
          :columns="activeSession.columns"
          :blind-mode="activeSession.blindMode"
          :is-running="isRunning"
          :presets="presets"
          :cwd="activeSession.cwd"
          :memory-online="Boolean(liveStatus?.memoryOnline)"
          :on-read-file="readAttachmentFile"
          :on-search-memory="searchMemoryHits"
          :on-save-preset="savePromptPreset"
          @send="handleSendTurn"
          @abort-all="handleAbortAll"
        />
      </div>

      <!-- Right: Collapsible 3-Tab Stats & Memory Drawer -->
      <StatsDrawer
        v-if="statsOpen"
        :session="activeSession"
        :turns="turns"
        :runs="runs"
        :verdicts="verdicts"
        :leaderboard="leaderboard"
        :memory-online="Boolean(liveStatus?.memoryOnline)"
        :on-refresh-leaderboard="refreshLeaderboard"
        :on-save-verdict="saveVerdict"
        :on-open-text-diff="() => (diffModalState = { open: true, tab: 'text' })"
        :on-open-workspace-diff="
          (colId) => (diffModalState = { open: true, tab: 'workspace', columnId: colId })
        "
        :on-apply-winner="requestApplyWinnerIsolation"
        :on-cleanup-isolation="cleanupIsolation"
        :on-load-memory-draft="loadMemoryDraft"
        :on-commit-memory="commitMemory"
        :on-reveal-blind="() => updateSession({ blindMode: false })"
        @close="statsOpen = false"
      />
    </div>

    <HistoryPresetsDrawer
      v-if="historyOpen"
      :sessions="sessions"
      :active-session-id="activeSession.id"
      :presets="presets"
      :on-select-session="selectSessionSafe"
      :on-delete-session="deleteSession"
      :on-persist-temp="persistTemporary"
      :on-apply-preset="applyPreset"
      :on-delete-preset="deletePreset"
      @close="historyOpen = false"
    />

    <ProviderManagerModal
      v-if="providersOpen"
      :providers="providers"
      :dsh-detail="dshDetail"
      :on-save-provider="saveProvider"
      :on-delete-provider="deleteProvider"
      :on-test-provider="testProvider"
      :on-fetch-models="fetchProviderModelsRpc"
      @close="providersOpen = false"
    />

    <DiffModal
      v-if="diffModalState.open"
      :initial-tab="diffModalState.tab"
      :runs="latestTurnRuns"
      :all-runs="runs"
      :columns="activeSession.columns"
      :blind-mode="activeSession.blindMode"
      :initial-column-id="diffModalState.columnId"
      :on-compute-text-diff="computeTextDiffRpc"
      :on-load-workspace-diff="loadWorkspaceDiffRpc"
      :on-apply-winner="requestApplyWinnerIsolation"
      @close="diffModalState = { open: false, tab: 'text' }"
    />

    <!-- Confirmation Dialog before overwriting source directory with isolated changes -->
    <div
      v-if="confirmApplyState"
      class="hc-confirm-backdrop"
      @click.self="confirmApplyState = null"
    >
      <div class="hc-confirm-card dsh-card" role="dialog" aria-modal="true">
        <div class="hc-confirm-head">
          <AlertTriangle :size="16" class="hc-confirm-warn" />
          <span>确认将隔离改动应用回原目录？</span>
        </div>
        <p class="hc-confirm-desc">
          即将把 <strong>{{ confirmApplyState.label }}</strong>
          <template v-if="confirmApplyState.fileCount > 0">
            的 <strong>{{ confirmApplyState.fileCount }}</strong> 个文件变更
          </template>
          写入（新增 / 覆盖 / 删除）原项目目录：
        </p>
        <div class="hc-confirm-cwd dsh-mono">{{ activeSession.cwd }}</div>
        <div class="hc-confirm-actions">
          <button
            class="dsh-btn dsh-btn-sm"
            :disabled="applyingWinner"
            @click="confirmApplyState = null"
          >
            取消
          </button>
          <button
            class="dsh-btn dsh-btn-sm dsh-btn-primary hc-confirm-ok"
            :disabled="applyingWinner"
            @click="confirmApplyWinnerIsolation"
          >
            {{ applyingWinner ? '应用中...' : '确认覆盖原目录' }}
          </button>
        </div>
      </div>
    </div>
  </div>
  <div v-else-if="bootstrapError" class="hc-arena-fallback" :data-embed="isEmbedded">
    <div class="hc-fallback-card">
      <div class="hc-fallback-title">多模型对比台初始化失败</div>
      <div class="hc-fallback-msg dsh-mono">{{ bootstrapError }}</div>
      <button class="dsh-btn dsh-btn-primary dsh-btn-sm" @click="initBootstrap">重试加载</button>
    </div>
  </div>
  <div v-else class="hc-arena-fallback" :data-embed="isEmbedded">
    <div class="hc-fallback-card">
      <div class="hc-fallback-msg">
        {{
          !workbench.connected.value
            ? '正在连接工作台内核...'
            : bootstrapLoading
              ? '正在初始化多模型对比台...'
              : '正在准备会话...'
        }}
      </div>
    </div>
  </div>
</template>

<style scoped>
:global(.dsh-content:has(> .hc-arena-root)),
:global(.dsh-content:has(> .hc-arena-fallback)) {
  padding: 0 !important;
  overflow: hidden !important;
}

.hc-arena-root {
  width: 100%;
  height: 100%;
  margin: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-canvas);
}

.hc-main-split {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  position: relative;
}

.hc-arena-stage {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

.hc-columns-grid {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow-x: auto;
}

.hc-arena-fallback {
  width: 100%;
  height: 100%;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: var(--dsw-alias-bg-canvas);
}

.hc-fallback-card {
  max-width: 460px;
  padding: 18px 22px;
  border-radius: var(--dsw-radius-lg);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}

.hc-fallback-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-danger);
}

.hc-fallback-msg {
  font-size: 12px;
  color: var(--dsw-alias-text-secondary);
  word-break: break-word;
}

.hc-confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.hc-confirm-card {
  width: min(440px, 100%);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: var(--dsw-alias-shadow-lg);
}

.hc-confirm-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
}

.hc-confirm-warn {
  color: var(--dsw-alias-warn);
  flex-shrink: 0;
}

.hc-confirm-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dsw-alias-text-secondary);
}

.hc-confirm-cwd {
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
  font-size: 11.5px;
  word-break: break-all;
}

.hc-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
