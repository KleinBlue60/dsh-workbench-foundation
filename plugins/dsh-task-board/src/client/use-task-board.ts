import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiClientError,
  createTaskBoardApi,
  getOrCreateClientSessionId,
  loadBoardCache,
  loadOfflineQueue,
  loadPreferences,
  saveBoardCache,
  saveOfflineQueue,
  savePreferences,
  type TaskBoardApi,
} from './api-client.js'
import { createSseLeaderController } from './sse-leader.js'
import type {
  BoardEventRecord,
  BoardEventType,
  BoardToast,
  ConnectionState,
  GateStatusSnapshot,
  HarnessNodeRecord,
  MemoryOutboxRecord,
  PendingCleanupRecord,
  PendingSpecChangePrompt,
  PreviewRegistrationDetail,
  ProjectRecord,
  QueuedOfflineMessage,
  TaskAttachmentRecord,
  TaskMessageRecord,
  TaskRecord,
  TaskRunRecord,
  TaskSubstepRecord,
  UiPreferences,
} from './types-client.js'
import { useTaskBoardActions } from './use-task-board-actions.js'

export interface UseTaskBoardState extends ReturnType<typeof useTaskBoardActions> {
  api: TaskBoardApi
  onJumpToDshSession?: (sessionId: string) => boolean
  loading: boolean
  connectionState: ConnectionState
  pageHidden: boolean
  nodes: HarnessNodeRecord[]
  nodesById: Record<string, HarnessNodeRecord | undefined>
  projects: ProjectRecord[]
  projectsById: Record<string, ProjectRecord | undefined>
  tasks: TaskRecord[]
  previews: PreviewRegistrationDetail[]
  outbox: MemoryOutboxRecord[]
  pendingCleanups: PendingCleanupRecord[]
  messagesByTask: Record<string, TaskMessageRecord[]>
  attachmentsByTask: Record<string, TaskAttachmentRecord[]>
  runsByTask: Record<string, TaskRunRecord[]>
  substepsByTask: Record<string, TaskSubstepRecord[]>
  gatesByTask: Record<string, GateStatusSnapshot | undefined>
  offlineQueue: QueuedOfflineMessage[]
  specPromptsByTask: Record<string, PendingSpecChangePrompt[]>
  prefs: UiPreferences
  toast: BoardToast | null
  celebrateKey: number
  justArrivedTaskId: string | null
  justShookTaskId: string | null
  latestEventId: number
  updatePrefs: (patch: Partial<UiPreferences>) => void
  showToast: (text: string, tone?: BoardToast['tone']) => void
  triggerCelebrate: () => void
  triggerShake: (taskId: string) => void
  refreshAll: () => Promise<void>
  refreshAux: () => Promise<void>
  loadTaskDetail: (taskId: string) => Promise<void>
  flushOfflineQueue: () => Promise<void>
}

const BOARD_SSE_EVENT_TYPE_MAP: Record<BoardEventType, true> = {
  'node.upserted': true,
  'node.heartbeat_timed_out': true,
  'project.created': true,
  'project.removed': true,
  'task.created': true,
  'task.spec_locked': true,
  'task.spec_bumped': true,
  'task.claimed': true,
  'task.stage_changed': true,
  'task.paused': true,
  'task.resumed': true,
  'task.stopped_offline': true,
  'task.reassigned': true,
  'task.cancelled': true,
  'task.message_added': true,
  'task.attachment_added': true,
  'task.attachment_deleted': true,
  'task.run_registered': true,
  'task.run_completed': true,
  'task.run_rejected_stale_spec': true,
  'task.substep_created': true,
  'task.substep_integrated': true,
  'task.substep_stale': true,
  'task.worktree_created': true,
  'task.gate_evaluated': true,
  'task.circuit_breaker_tripped': true,
  'preview.registered': true,
  'preview.slept': true,
  'preview.stopped': true,
  'preview.orphan_reclaimed': true,
  'task.testing_verdict': true,
  'task.signoff_recorded': true,
  'task.preflight_checked': true,
  'task.finalized': true,
  'task.cleanup_pending': true,
  'merge_queue.updated': true,
  'outbox.enqueued': true,
  'outbox.sent': true,
  'outbox.failed': true,
}

const BOARD_SSE_EVENT_TYPES = Object.keys(BOARD_SSE_EVENT_TYPE_MAP) as BoardEventType[]
const SAVE_CACHE_DEBOUNCE_MS = 500
const DETAIL_FETCH_DEBOUNCE_MS = 120

function upsertById<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id)
  if (idx < 0) return prepend ? [item, ...list] : [...list, item]
  const next = [...list]
  next[idx] = item
  return next
}

export function useTaskBoard(
  apiPrefix = '/api/task-board',
  onJumpToDshSession?: (sessionId: string) => boolean,
): UseTaskBoardState {
  const api = useMemo(() => createTaskBoardApi(apiPrefix), [apiPrefix])
  const clientSessionId = useMemo(() => getOrCreateClientSessionId(), [])

  const initialCache = useMemo(() => loadBoardCache(), [])
  const [loading, setLoading] = useState(!initialCache)
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting',
  )
  const [pageHidden, setPageHidden] = useState(
    typeof document !== 'undefined' ? document.hidden : false,
  )
  const [nodes, setNodes] = useState<HarnessNodeRecord[]>(initialCache?.nodes ?? [])
  const [projects, setProjects] = useState<ProjectRecord[]>(initialCache?.projects ?? [])
  const [tasks, setTasks] = useState<TaskRecord[]>(initialCache?.tasks ?? [])
  const [previews, setPreviews] = useState<PreviewRegistrationDetail[]>(initialCache?.previews ?? [])
  const [outbox, setOutbox] = useState<MemoryOutboxRecord[]>([])
  const [pendingCleanups, setPendingCleanups] = useState<PendingCleanupRecord[]>([])
  const [messagesByTask, setMessagesByTask] = useState<Record<string, TaskMessageRecord[]>>(
    initialCache?.messagesByTask ?? {},
  )
  const [attachmentsByTask, setAttachmentsByTask] = useState<
    Record<string, TaskAttachmentRecord[]>
  >({})
  const [runsByTask, setRunsByTask] = useState<Record<string, TaskRunRecord[]>>(
    initialCache?.runsByTask ?? {},
  )
  const [substepsByTask, setSubstepsByTask] = useState<Record<string, TaskSubstepRecord[]>>({})
  const [gatesByTask, setGatesByTask] = useState<Record<string, GateStatusSnapshot | undefined>>({})
  const [offlineQueue, setOfflineQueue] = useState<QueuedOfflineMessage[]>(() => loadOfflineQueue())
  const [specPromptsByTask, setSpecPromptsByTask] = useState<
    Record<string, PendingSpecChangePrompt[]>
  >({})
  const [prefs, setPrefs] = useState<UiPreferences>(() => loadPreferences())
  const [toast, setToast] = useState<BoardToast | null>(null)
  const [celebrateKey, setCelebrateKey] = useState(0)
  const [justArrivedTaskId, setJustArrivedTaskId] = useState<string | null>(null)
  const [justShookTaskId, setJustShookTaskId] = useState<string | null>(null)
  const [latestEventId, setLatestEventId] = useState(initialCache?.latestEventId ?? 0)

  const latestEventIdRef = useRef(latestEventId)
  const toastTimerRef = useRef<number | null>(null)
  const animTimerRef = useRef<number | null>(null)
  const shakeTimerRef = useRef<number | null>(null)
  const cacheSaveTimerRef = useRef<number | null>(null)
  const pendingDetailTimersRef = useRef<Map<string, number>>(new Map())
  const auxRefreshTimerRef = useRef<number | null>(null)
  const flushingQueueRef = useRef(false)
  const offlineQueueRef = useRef(offlineQueue)
  offlineQueueRef.current = offlineQueue
  latestEventIdRef.current = latestEventId

  const advanceCursor = useCallback((eventId: number) => {
    if (!Number.isFinite(eventId) || eventId <= 0) return
    if (eventId > latestEventIdRef.current) {
      latestEventIdRef.current = eventId
    }
    setLatestEventId((prev) => (eventId > prev ? eventId : prev))
  }, [])

  const showToast = useCallback((text: string, tone: BoardToast['tone'] = 'info') => {
    setToast({ id: Date.now(), text, tone })
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2800)
  }, [])

  const triggerCelebrate = useCallback(() => setCelebrateKey((k) => k + 1), [])

  const triggerArrive = useCallback((taskId: string) => {
    setJustArrivedTaskId(taskId)
    if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current)
    animTimerRef.current = window.setTimeout(() => setJustArrivedTaskId(null), 520)
  }, [])

  const triggerShake = useCallback((taskId: string) => {
    setJustShookTaskId(taskId)
    if (shakeTimerRef.current !== null) window.clearTimeout(shakeTimerRef.current)
    shakeTimerRef.current = window.setTimeout(() => setJustShookTaskId(null), 340)
  }, [])

  const updatePrefs = useCallback((patch: Partial<UiPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      savePreferences(next)
      return next
    })
  }, [])

  const nodesById = useMemo(() => {
    const map: Record<string, HarnessNodeRecord | undefined> = {}
    for (const n of nodes) map[n.id] = n
    return map
  }, [nodes])

  const projectsById = useMemo(() => {
    const map: Record<string, ProjectRecord | undefined> = {}
    for (const p of projects) map[p.id] = p
    return map
  }, [projects])

  // Debounce localStorage cache persistence (500ms) to prevent main-thread JSON serialization storms
  useEffect(() => {
    if (cacheSaveTimerRef.current !== null) {
      window.clearTimeout(cacheSaveTimerRef.current)
    }
    const snapshot = {
      savedAt: Date.now(),
      latestEventId,
      nodes,
      projects,
      tasks,
      previews,
      messagesByTask,
      runsByTask,
    }
    cacheSaveTimerRef.current = window.setTimeout(() => {
      cacheSaveTimerRef.current = null
      saveBoardCache(snapshot)
    }, SAVE_CACHE_DEBOUNCE_MS)
  }, [latestEventId, nodes, projects, tasks, previews, messagesByTask, runsByTask])

  useEffect(() => {
    saveOfflineQueue(offlineQueue)
  }, [offlineQueue])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVis = () => setPageHidden(document.hidden)
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
      if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current)
      if (shakeTimerRef.current !== null) window.clearTimeout(shakeTimerRef.current)
      if (cacheSaveTimerRef.current !== null) window.clearTimeout(cacheSaveTimerRef.current)
      if (auxRefreshTimerRef.current !== null) window.clearTimeout(auxRefreshTimerRef.current)
      for (const timer of pendingDetailTimersRef.current.values()) {
        window.clearTimeout(timer)
      }
      pendingDetailTimersRef.current.clear()
    }
  }, [])

  const reportError = useCallback(
    (err: unknown, fallback: string) => {
      showToast(err instanceof ApiClientError ? err.message : fallback, 'danger')
    },
    [showToast],
  )

  const refreshAux = useCallback(async () => {
    try {
      const [obRes, clRes, pvRes] = await Promise.all([
        api.listOutbox(),
        api.listPendingCleanups(),
        api.listPreviews(),
      ])
      setOutbox(obRes.items)
      setPendingCleanups(clRes.items)
      setPreviews(pvRes.previews)
    } catch {
      // Non-fatal auxiliary refresh
    }
  }, [api])

  const scheduleAuxRefresh = useCallback(() => {
    if (auxRefreshTimerRef.current !== null) return
    auxRefreshTimerRef.current = window.setTimeout(() => {
      auxRefreshTimerRef.current = null
      void refreshAux()
    }, DETAIL_FETCH_DEBOUNCE_MS)
  }, [refreshAux])

  const loadTaskDetail = useCallback(
    async (taskId: string) => {
      try {
        const [detail, subRes] = await Promise.all([
          api.getTaskDetail(taskId),
          api.listSubsteps(taskId).catch(() => ({ ok: true as const, substeps: [] })),
        ])
        setTasks((prev) => upsertById(prev, detail.task, true))
        setMessagesByTask((prev) => ({ ...prev, [taskId]: detail.messages }))
        setRunsByTask((prev) => ({ ...prev, [taskId]: detail.runs }))
        if (Array.isArray(detail.attachments)) {
          setAttachmentsByTask((prev) => ({ ...prev, [taskId]: detail.attachments! }))
        }
        setSubstepsByTask((prev) => ({ ...prev, [taskId]: subRes.substeps }))
      } catch {
        // Keep cached messages intact when offline
      }
    },
    [api],
  )

  const scheduleTaskDetailLoad = useCallback(
    (taskId: string) => {
      if (pendingDetailTimersRef.current.has(taskId)) return
      const timer = window.setTimeout(() => {
        pendingDetailTimersRef.current.delete(taskId)
        void loadTaskDetail(taskId)
      }, DETAIL_FETCH_DEBOUNCE_MS)
      pendingDetailTimersRef.current.set(taskId, timer)
    },
    [loadTaskDetail],
  )

  const applyEvent = useCallback(
    (ev: BoardEventRecord) => {
      advanceCursor(ev.eventId)

      if (ev.type === 'task.gate_evaluated' && ev.taskId) {
        const p = ev.payload
        const passed = Boolean(p.passed)
        setGatesByTask((prev) => ({
          ...prev,
          [ev.taskId as string]: {
            passed,
            pathPolicyStatus:
              p.pathPolicyStatus === 'blocked' || p.pathPolicyStatus === 'needs_human_ack'
                ? p.pathPolicyStatus
                : 'passed',
            violationCount: typeof p.violationCount === 'number' ? p.violationCount : 0,
            artifactHash: typeof p.artifactHash === 'string' ? p.artifactHash : null,
            violations: Array.isArray(p.violations) ? p.violations.map(String) : [],
            updatedAt: ev.createdAt,
          },
        }))
        if (!passed) triggerShake(ev.taskId)
        return
      }

      if (ev.type === 'task.message_added' && ev.taskId && ev.payload.message) {
        const incoming = ev.payload.message as TaskMessageRecord
        setMessagesByTask((prev) => {
          const cur = prev[ev.taskId as string] ?? []
          if (cur.some((m) => m.id === incoming.id)) return prev
          return { ...prev, [ev.taskId as string]: [...cur, incoming] }
        })
        return
      }

      if (ev.type === 'task.attachment_added' && ev.taskId && ev.payload.attachment) {
        const att = ev.payload.attachment as TaskAttachmentRecord
        setAttachmentsByTask((prev) => ({
          ...prev,
          [ev.taskId as string]: upsertById(prev[ev.taskId as string] ?? [], att),
        }))
        return
      }

      if (ev.type === 'task.attachment_deleted' && ev.taskId) {
        const removedId = typeof ev.payload.attachmentId === 'string' ? ev.payload.attachmentId : null
        setAttachmentsByTask((prev) => ({
          ...prev,
          [ev.taskId as string]: removedId
            ? (prev[ev.taskId as string] ?? []).filter((a) => a.id !== removedId)
            : [],
        }))
        return
      }

      if (ev.type === 'node.upserted' && ev.payload.node) {
        const node = ev.payload.node as HarnessNodeRecord
        setNodes((prev) => upsertById(prev, node))
        return
      }

      if (
        (ev.type === 'project.created' || ev.type === 'project.removed') &&
        ev.payload.project
      ) {
        const project = ev.payload.project as ProjectRecord
        setProjects((prev) => upsertById(prev, project, true))
        if (ev.type === 'project.removed' && Array.isArray(ev.payload.cancelledTaskIds)) {
          const cancelledSet = new Set((ev.payload.cancelledTaskIds as string[]).map(String))
          if (cancelledSet.size > 0) {
            setTasks((prev) =>
              prev.map((t) =>
                cancelledSet.has(t.id)
                  ? { ...t, stage: 'cancelled', paused: false, pausedAt: null, claimedByNodeId: null }
                  : t,
              ),
            )
          }
        }
        return
      }

      if (ev.payload.task && typeof ev.payload.task === 'object') {
        const taskSnap = ev.payload.task as TaskRecord
        setTasks((prev) => upsertById(prev, taskSnap, true))
        if (ev.type === 'task.stage_changed' && ev.payload.toStage === 'developing') {
          setGatesByTask((prev) => ({ ...prev, [taskSnap.id]: undefined }))
        }
        if (ev.type === 'task.stopped_offline') triggerShake(taskSnap.id)
        return
      }

      if (
        (ev.type === 'task.run_registered' ||
          ev.type === 'task.run_completed' ||
          ev.type === 'task.run_rejected_stale_spec') &&
        ev.taskId
      ) {
        if (ev.payload.run && typeof ev.payload.run === 'object') {
          const runSnap = ev.payload.run as TaskRunRecord
          setRunsByTask((prev) => ({
            ...prev,
            [ev.taskId as string]: upsertById(prev[ev.taskId as string] ?? [], runSnap),
          }))
        } else {
          scheduleTaskDetailLoad(ev.taskId)
        }
        return
      }

      if (ev.type === 'task.substep_created' && ev.taskId && ev.payload.substep) {
        const subSnap = ev.payload.substep as TaskSubstepRecord
        setSubstepsByTask((prev) => ({
          ...prev,
          [ev.taskId as string]: upsertById(prev[ev.taskId as string] ?? [], subSnap),
        }))
        return
      }

      if (
        (ev.type === 'task.substep_integrated' || ev.type === 'task.substep_stale') &&
        ev.taskId
      ) {
        scheduleTaskDetailLoad(ev.taskId)
        return
      }

      if (
        ev.type === 'preview.registered' ||
        ev.type === 'preview.slept' ||
        ev.type === 'preview.stopped' ||
        ev.type === 'preview.orphan_reclaimed'
      ) {
        if (ev.payload.preview && typeof ev.payload.preview === 'object') {
          const pvSnap = ev.payload.preview as PreviewRegistrationDetail
          setPreviews((prev) => upsertById(prev, pvSnap, true))
        } else {
          scheduleAuxRefresh()
        }
        return
      }

      if (
        ev.type === 'outbox.enqueued' ||
        ev.type === 'outbox.sent' ||
        ev.type === 'outbox.failed' ||
        ev.type === 'task.cleanup_pending' ||
        ev.type === 'task.finalized'
      ) {
        scheduleAuxRefresh()
        if (ev.taskId && ev.type === 'task.finalized') {
          scheduleTaskDetailLoad(ev.taskId)
        }
        return
      }

      if (ev.type === 'task.preflight_checked' || ev.type === 'merge_queue.updated') return
      if (ev.type === 'task.stopped_offline' && ev.taskId) triggerShake(ev.taskId)

      // Fallback ONLY when an unknown/legacy task event omitted its inline entity snapshot
      if (ev.taskId) {
        scheduleTaskDetailLoad(ev.taskId)
      }
    },
    [advanceCursor, scheduleAuxRefresh, scheduleTaskDetailLoad, triggerShake],
  )

  const syncDelta = useCallback(async () => {
    try {
      let cursor = latestEventIdRef.current
      for (let page = 0; page < 10; page += 1) {
        const res = await api.pollEvents(cursor)
        if (res.events.length === 0) break
        for (const ev of res.events) {
          applyEvent(ev)
          if (ev.eventId > cursor) cursor = ev.eventId
        }
        if (res.events.length < 200) break
      }
    } catch {
      // Non-fatal delta sync failure; SSE reconnect will catch up
    }
  }, [api, applyEvent])

  const refreshAll = useCallback(async () => {
    try {
      const startCursor = latestEventIdRef.current
      const [nRes, pRes, tRes, pvRes, firstEvRes] = await Promise.all([
        api.listNodes(),
        api.listProjects(),
        api.listTasks(),
        api.listPreviews(),
        api.pollEvents(startCursor).catch(() => null),
      ])
      setNodes(nRes.nodes)
      setProjects(pRes.projects)
      setTasks(tRes.tasks)
      setPreviews(pvRes.previews)
      if (firstEvRes) {
        const nextGates: Record<string, GateStatusSnapshot | undefined> = {}
        let maxProcessedId = startCursor
        let serverLatestId = firstEvRes.latestEventId
        const consumeEvents = (events: BoardEventRecord[]): boolean => {
          let advanced = false
          for (const ev of events) {
            if (ev.eventId > maxProcessedId) {
              maxProcessedId = ev.eventId
              advanced = true
            }
            if (ev.type === 'task.gate_evaluated' && ev.taskId) {
              const p = ev.payload
              nextGates[ev.taskId] = {
                passed: Boolean(p.passed),
                pathPolicyStatus:
                  p.pathPolicyStatus === 'blocked' || p.pathPolicyStatus === 'needs_human_ack'
                    ? p.pathPolicyStatus
                    : 'passed',
                violationCount: typeof p.violationCount === 'number' ? p.violationCount : 0,
                artifactHash: typeof p.artifactHash === 'string' ? p.artifactHash : null,
                violations: Array.isArray(p.violations) ? p.violations.map(String) : [],
                updatedAt: ev.createdAt,
              }
            } else if (
              ev.type === 'task.stage_changed' &&
              ev.taskId &&
              ev.payload.toStage === 'developing'
            ) {
              nextGates[ev.taskId] = undefined
            }
          }
          return advanced
        }

        let lastPageLen = firstEvRes.events.length
        let progressed = consumeEvents(firstEvRes.events)
        for (
          let page = 1;
          page < 250 && progressed && lastPageLen >= 200 && maxProcessedId < serverLatestId;
          page += 1
        ) {
          const nextPage = await api.pollEvents(maxProcessedId).catch(() => null)
          if (!nextPage) break
          if (nextPage.latestEventId > serverLatestId) {
            serverLatestId = nextPage.latestEventId
          }
          lastPageLen = nextPage.events.length
          if (lastPageLen === 0) break
          progressed = consumeEvents(nextPage.events)
        }
        setGatesByTask((prev) => ({ ...prev, ...nextGates }))
        if (maxProcessedId > startCursor) {
          advanceCursor(maxProcessedId)
        }
      }
      setConnectionState('connected')
      setLoading(false)
    } catch {
      setConnectionState(
        typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting',
      )
      setLoading(false)
    }
  }, [advanceCursor, api])

  const flushOfflineQueue = useCallback(async () => {
    if (flushingQueueRef.current) return
    const items = offlineQueueRef.current
    if (items.length === 0) return
    flushingQueueRef.current = true
    try {
      const remaining: QueuedOfflineMessage[] = []
      let sentCount = 0
      for (const item of items) {
        try {
          const res = await api.appendMessage(item.taskId, {
            senderKind: 'human',
            senderId: 'owner',
            senderSessionId: clientSessionId,
            targetRecipients: item.targetRecipients,
            replyToMessageId: item.replyToMessageId,
            content: item.content,
            attachments: item.attachments,
          })
          sentCount += 1
          setMessagesByTask((prev) => {
            const cur = prev[item.taskId] ?? []
            if (cur.some((m) => m.id === res.message.id)) return prev
            return { ...prev, [item.taskId]: [...cur, res.message] }
          })
        } catch {
          remaining.push(item)
        }
      }
      setOfflineQueue(remaining)
      if (sentCount > 0) showToast(`已自动补发 ${sentCount} 条离线暂存留言`, 'ok')
    } finally {
      flushingQueueRef.current = false
    }
  }, [api, clientSessionId, showToast])

  useEffect(() => {
    let disposed = false
    const leaderCtrl = createSseLeaderController({
      apiPrefix: api.prefix,
      eventTypes: BOARD_SSE_EVENT_TYPES,
      getCursor: () => latestEventIdRef.current,
      onEvent: (ev) => {
        if (!disposed) applyEvent(ev)
      },
      onResyncRequired: () => {
        if (!disposed) void refreshAll()
      },
      onStateChange: (state) => {
        if (!disposed) setConnectionState(state)
      },
      onLeaderConnected: () => {
        if (disposed) return
        void syncDelta()
        void flushOfflineQueue()
      },
    })

    void refreshAll().then(() => {
      if (!disposed) leaderCtrl.start()
      return refreshAux()
    })

    const onOnline = () => {
      if (disposed) return
      setConnectionState('reconnecting')
      void syncDelta().then(() => {
        leaderCtrl.reconnect()
        return flushOfflineQueue()
      })
    }
    window.addEventListener('online', onOnline)

    return () => {
      disposed = true
      leaderCtrl.stop()
      window.removeEventListener('online', onOnline)
    }
  }, [api.prefix, applyEvent, flushOfflineQueue, refreshAll, refreshAux, syncDelta])

  const actions = useTaskBoardActions({
    api,
    clientSessionId,
    connectionState,
    tasks,
    specPromptsByTask,
    setNodes,
    setProjects,
    setTasks,
    setMessagesByTask,
    setAttachmentsByTask,
    setGatesByTask,
    setOfflineQueue,
    setSpecPromptsByTask,
    showToast,
    reportError,
    triggerCelebrate,
    triggerArrive,
    triggerShake,
    refreshAll,
    refreshAux,
    loadTaskDetail,
  })

  return {
    ...actions,
    api,
    onJumpToDshSession,
    loading,
    connectionState,
    pageHidden,
    nodes,
    nodesById,
    projects,
    projectsById,
    tasks,
    previews,
    outbox,
    pendingCleanups,
    messagesByTask,
    attachmentsByTask,
    runsByTask,
    substepsByTask,
    gatesByTask,
    offlineQueue,
    specPromptsByTask,
    prefs,
    toast,
    celebrateKey,
    justArrivedTaskId,
    justShookTaskId,
    latestEventId,
    updatePrefs,
    showToast,
    triggerCelebrate,
    triggerShake,
    refreshAll,
    refreshAux,
    loadTaskDetail,
    flushOfflineQueue,
  }
}
