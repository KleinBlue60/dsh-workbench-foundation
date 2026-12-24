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
  'task.preflight_checked': true,
  'task.finalized': true,
  'task.cleanup_pending': true,
  'outbox.enqueued': true,
  'outbox.sent': true,
  'outbox.failed': true,
}

const BOARD_SSE_EVENT_TYPES = Object.keys(BOARD_SSE_EVENT_TYPE_MAP) as BoardEventType[]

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
  const flushingQueueRef = useRef(false)
  const offlineQueueRef = useRef(offlineQueue)
  offlineQueueRef.current = offlineQueue
  latestEventIdRef.current = latestEventId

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

  useEffect(() => {
    saveBoardCache({
      savedAt: Date.now(),
      latestEventId,
      nodes,
      projects,
      tasks,
      previews,
      messagesByTask,
      runsByTask,
    })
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

  const refreshAll = useCallback(async () => {
    try {
      const [hRes, nRes, pRes, tRes, pvRes, evRes] = await Promise.all([
        api.health(),
        api.listNodes(),
        api.listProjects(),
        api.listTasks(),
        api.listPreviews(),
        api.pollEvents(0).catch(() => null),
      ])
      setNodes(nRes.nodes)
      setProjects(pRes.projects)
      setTasks(tRes.tasks)
      setPreviews(pvRes.previews)
      if (evRes) {
        const nextGates: Record<string, GateStatusSnapshot | undefined> = {}
        for (const ev of evRes.events) {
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
          } else if (ev.type === 'task.stage_changed' && ev.taskId && ev.payload.toStage === 'developing') {
            nextGates[ev.taskId] = undefined
          }
        }
        setGatesByTask((prev) => ({ ...prev, ...nextGates }))
      }
      setLatestEventId((prev) => Math.max(prev, hRes.latestEventId))
      setConnectionState('connected')
      setLoading(false)
    } catch {
      setConnectionState(
        typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting',
      )
      setLoading(false)
    }
  }, [api])

  const loadTaskDetail = useCallback(
    async (taskId: string) => {
      try {
        const [detail, subRes] = await Promise.all([
          api.getTaskDetail(taskId),
          api.listSubsteps(taskId).catch(() => ({ ok: true as const, substeps: [] })),
        ])
        setTasks((prev) => prev.map((t) => (t.id === detail.task.id ? detail.task : t)))
        setMessagesByTask((prev) => ({ ...prev, [taskId]: detail.messages }))
        setRunsByTask((prev) => ({ ...prev, [taskId]: detail.runs }))
        setSubstepsByTask((prev) => ({ ...prev, [taskId]: subRes.substeps }))
      } catch {
        // Keep cached messages intact when offline
      }
    },
    [api],
  )

  const applyEvent = useCallback(
    (ev: BoardEventRecord) => {
      setLatestEventId((prev) => Math.max(prev, ev.eventId))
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
      if (ev.type === 'node.upserted' && ev.payload.node) {
        const node = ev.payload.node as HarnessNodeRecord
        setNodes((prev) => {
          const idx = prev.findIndex((n) => n.id === node.id)
          if (idx < 0) return [...prev, node]
          const next = [...prev]
          next[idx] = node
          return next
        })
        return
      }
      if (ev.type === 'task.preflight_checked') return
      if (ev.type === 'task.stopped_offline' && ev.taskId) triggerShake(ev.taskId)
      if (
        ev.type === 'preview.registered' ||
        ev.type === 'preview.slept' ||
        ev.type === 'preview.stopped' ||
        ev.type === 'outbox.enqueued' ||
        ev.type === 'outbox.sent' ||
        ev.type === 'outbox.failed' ||
        ev.type === 'task.finalized'
      ) {
        void refreshAux()
      }
      void refreshAll()
      if (
        ev.taskId &&
        (ev.type === 'task.run_registered' ||
          ev.type === 'task.run_completed' ||
          ev.type === 'task.stage_changed')
      ) {
        void loadTaskDetail(ev.taskId)
      }
    },
    [loadTaskDetail, refreshAll, refreshAux, triggerShake],
  )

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
    let closed = false
    let source: EventSource | null = null
    let retryTimer: number | null = null
    let backoffMs = 1200

    const connectSse = () => {
      if (closed || typeof EventSource === 'undefined') return
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer)
        retryTimer = null
      }
      if (source) {
        source.close()
        source = null
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setConnectionState('offline')
        return
      }
      const cursor = latestEventIdRef.current
      source = new EventSource(
        `${api.prefix}/events?afterEventId=${encodeURIComponent(String(cursor))}`,
      )
      source.onopen = () => {
        backoffMs = 1200
        setConnectionState('connected')
        void api
          .pollEvents(latestEventIdRef.current)
          .then((res) => {
            for (const ev of res.events) applyEvent(ev)
          })
          .catch(() => {})
        void flushOfflineQueue()
      }
      const handleSseMessage = (e: Event) => {
        try {
          const ev = JSON.parse(String((e as MessageEvent).data)) as BoardEventRecord
          if (ev && typeof ev.eventId === 'number') applyEvent(ev)
        } catch {
          // Ignore malformed heartbeat frames
        }
      }
      source.onmessage = handleSseMessage
      for (const evType of BOARD_SSE_EVENT_TYPES) {
        source.addEventListener(evType, handleSseMessage)
      }
      source.onerror = () => {
        source?.close()
        source = null
        if (closed) return
        setConnectionState(
          typeof navigator !== 'undefined' && navigator.onLine === false
            ? 'offline'
            : 'reconnecting',
        )
        const delay = backoffMs
        backoffMs = Math.min(backoffMs * 1.8, 15000)
        retryTimer = window.setTimeout(connectSse, delay)
      }
    }

    void refreshAll().then(() => {
      if (!closed) connectSse()
      return refreshAux()
    })

    const onOnline = () => {
      setConnectionState('reconnecting')
      void refreshAll().then(() => {
        connectSse()
        return flushOfflineQueue()
      })
    }
    const onOffline = () => {
      source?.close()
      source = null
      setConnectionState('offline')
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)

    return () => {
      closed = true
      source?.close()
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [api, applyEvent, flushOfflineQueue, refreshAll, refreshAux])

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
