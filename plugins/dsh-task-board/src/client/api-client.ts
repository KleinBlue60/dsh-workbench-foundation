import type {
  BoardCacheSnapshot,
  BoardEventRecord,
  DeviceTestTarget,
  GateStatusSnapshot,
  HarnessNodeRecord,
  MemoryOutboxRecord,
  NodeConnState,
  PendingCleanupRecord,
  PreflightBaselineChoice,
  PreflightCheckReport,
  PreviewAccessInfo,
  PreviewRegistrationDetail,
  ProjectDirectoryProbe,
  ProjectRecord,
  QueuedOfflineMessage,
  TaskAcceptanceItem,
  TaskAttachmentRecord,
  TaskDetailPayload,
  TaskMessageRecord,
  TaskRecord,
  TaskStage,
  TaskSubstepRecord,
  TestingVerdictKind,
  UiPreferences,
} from './types-client.js'

const DEFAULT_PREFIX = '/api/task-board'
const CACHE_KEY = 'tb_cache_v1'
const OFFLINE_QUEUE_KEY = 'tb_offline_queue_v1'
const PREFS_KEY = 'tb_prefs_v1'
const CLIENT_SESSION_KEY = 'tb_client_session_v1'

export class ApiClientError extends Error {
  readonly status: number
  readonly code?: string
  readonly details?: Record<string, unknown>

  constructor(message: string, status: number, code?: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export const DEFAULT_PREFS: UiPreferences = {
  theme: 'auto',
  layout: 'auto',
  reducedMotion: false,
  wakeExternalIdle: true,
  defaultFinishMode: 'pr_open',
  previewLiveModel: false,
  deckMode: 'deck',
}

function safeStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Storage quota or private mode; ignore silently
  }
}

export function loadPreferences(): UiPreferences {
  const raw = safeStorageGet(PREFS_KEY)
  if (!raw) return { ...DEFAULT_PREFS }
  try {
    const parsed = JSON.parse(raw) as Partial<UiPreferences>
    return {
      theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : 'auto',
      layout: parsed.layout === 'desktop' || parsed.layout === 'mobile' ? parsed.layout : 'auto',
      reducedMotion: Boolean(parsed.reducedMotion),
      wakeExternalIdle: parsed.wakeExternalIdle !== false,
      defaultFinishMode: parsed.defaultFinishMode === 'local_merge' ? 'local_merge' : 'pr_open',
      previewLiveModel: Boolean(parsed.previewLiveModel),
      deckMode: parsed.deckMode === 'flat' ? 'flat' : 'deck',
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

export function savePreferences(prefs: UiPreferences): void {
  safeStorageSet(PREFS_KEY, JSON.stringify(prefs))
}

export function loadBoardCache(): BoardCacheSnapshot | null {
  const raw = safeStorageGet(CACHE_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<BoardCacheSnapshot>
    if (!Array.isArray(parsed.tasks) || !Array.isArray(parsed.projects)) return null
    return {
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
      latestEventId: typeof parsed.latestEventId === 'number' ? parsed.latestEventId : 0,
      nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
      projects: parsed.projects,
      tasks: parsed.tasks,
      previews: Array.isArray(parsed.previews) ? parsed.previews : [],
      messagesByTask: parsed.messagesByTask ?? {},
      runsByTask: parsed.runsByTask ?? {},
    }
  } catch {
    return null
  }
}

export function saveBoardCache(cache: BoardCacheSnapshot): void {
  safeStorageSet(CACHE_KEY, JSON.stringify(cache))
}

export function loadOfflineQueue(): QueuedOfflineMessage[] {
  const raw = safeStorageGet(OFFLINE_QUEUE_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as QueuedOfflineMessage[]) : []
  } catch {
    return []
  }
}

export function saveOfflineQueue(queue: QueuedOfflineMessage[]): void {
  safeStorageSet(OFFLINE_QUEUE_KEY, JSON.stringify(queue))
}

export function getOrCreateClientSessionId(): string {
  const existing = safeStorageGet(CLIENT_SESSION_KEY)
  if (existing) return existing
  const next = `ui_${Math.random().toString(36).slice(2, 10)}`
  safeStorageSet(CLIENT_SESSION_KEY, next)
  return next
}

async function requestJson<T>(
  prefix: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(init.headers as Record<string, string> | undefined),
  }
  if (init.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json'
  }
  const resp = await fetch(`${prefix}${path}`, {
    ...init,
    credentials: 'same-origin',
    headers,
  })
  const text = await resp.text()
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = { error: text }
    }
  }
  if (!resp.ok || parsed.ok === false) {
    const msg =
      typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `请求失败 (${resp.status})`
    throw new ApiClientError(
      msg,
      resp.status,
      typeof parsed.code === 'string' ? parsed.code : undefined,
      parsed.details && typeof parsed.details === 'object'
        ? (parsed.details as Record<string, unknown>)
        : undefined,
    )
  }
  return parsed as T
}

export function createTaskBoardApi(apiPrefix = DEFAULT_PREFIX) {
  const p = apiPrefix.endsWith('/') ? apiPrefix.slice(0, -1) : apiPrefix
  return {
    prefix: p,
    health: () =>
      requestJson<{ ok: true; latestEventId: number; journalMode: string; nodeVersion: string }>(
        p,
        '/health',
      ),
    listNodes: () => requestJson<{ ok: true; nodes: HarnessNodeRecord[] }>(p, '/nodes'),
    upsertNode: (input: {
      id: string
      displayName: string
      kind: 'dsh_local' | 'external_agent'
      connState: NodeConnState
      loadState?: 'idle' | 'busy'
      declaredCapabilities?: string[]
      verifiedCapabilities?: string[]
      maxConcurrency: number
      errorReason?: string | null
    }) =>
      requestJson<{ ok: true; node: HarnessNodeRecord }>(p, '/nodes', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    updateNodeHeartbeat: (nodeId: string, maxConcurrency: number) =>
      requestJson<{ ok: true; node: HarnessNodeRecord }>(
        p,
        `/nodes/${encodeURIComponent(nodeId)}/heartbeat`,
        {
          method: 'POST',
          body: JSON.stringify({ maxConcurrency }),
        },
      ),
    probeNode: (nodeId: string) =>
      requestJson<{ ok: true; node: HarnessNodeRecord }>(
        p,
        `/nodes/${encodeURIComponent(nodeId)}/probe`,
        { method: 'POST', body: '{}' },
      ),
    listProjects: () => requestJson<{ ok: true; projects: ProjectRecord[] }>(p, '/projects'),
    probeProject: (rootPath: string, createIfMissing = false) =>
      requestJson<{ ok: true; probe: ProjectDirectoryProbe }>(p, '/projects/probe', {
        method: 'POST',
        body: JSON.stringify({ rootPath, createIfMissing }),
      }),
    bindProject: (input: { name: string; rootPath: string; createIfMissing?: boolean }) =>
      requestJson<{ ok: true; project: ProjectRecord; probe: ProjectDirectoryProbe }>(
        p,
        '/projects/bind',
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
    removeProject: (projectId: string, cascadeAction?: 'cancel_active') => {
      const qs = cascadeAction ? `?cascadeAction=${encodeURIComponent(cascadeAction)}` : ''
      return requestJson<{ ok: true; project: ProjectRecord; cancelledTaskIds: string[] }>(
        p,
        `/projects/${encodeURIComponent(projectId)}${qs}`,
        { method: 'DELETE' },
      )
    },
    listTasks: () => requestJson<{ ok: true; tasks: TaskRecord[] }>(p, '/tasks'),
    getTaskDetail: (taskId: string) =>
      requestJson<{ ok: true } & TaskDetailPayload>(p, `/tasks/${encodeURIComponent(taskId)}`),
    listSubsteps: (taskId: string) =>
      requestJson<{ ok: true; substeps: TaskSubstepRecord[] }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/substeps`,
      ),
    createTask: (input: {
      projectId: string
      title: string
      summary?: string
      assignedNodeId?: string | null
      reviewerNodeId?: string | null
      deviceTestTarget?: DeviceTestTarget
      acceptanceItems?: TaskAcceptanceItem[]
    }) =>
      requestJson<{ ok: true; task: TaskRecord }>(p, '/tasks', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    lockSpec: (
      taskId: string,
      input: {
        specText: string
        acceptanceItems?: TaskAcceptanceItem[]
        autoQueue?: boolean
        expectedSpecVersion?: number
      },
    ) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/lock-spec`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    bumpSpec: (
      taskId: string,
      input: { reason: string; newSpecText?: string; returnToConfirm?: boolean },
    ) =>
      requestJson<{ ok: true; task: TaskRecord; fencedRunIds: string[] }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/bump-spec`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    dispatchTask: (
      taskId: string,
      input: { nodeId: string; expectedSpecVersion: number },
    ) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/dispatch`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    transitionStage: (
      taskId: string,
      input: { toStage: TaskStage; expectedSpecVersion?: number; reason?: string },
    ) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/stage`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    pauseTask: (taskId: string, reason?: string) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/pause`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      ),
    resumeTask: (taskId: string) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/resume`,
        { method: 'POST', body: '{}' },
      ),
    reassignTask: (
      taskId: string,
      input: { newNodeId: string; forbidNodeIds?: string[] },
    ) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/reassign`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    cancelTask: (taskId: string, reason?: string) =>
      requestJson<{ ok: true; task: TaskRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/cancel`,
        { method: 'POST', body: JSON.stringify({ reason }) },
      ),
    appendMessage: (
      taskId: string,
      input: {
        senderKind: 'human' | 'ai' | 'system'
        senderId: string
        senderSessionId?: string | null
        targetRecipients?: string[]
        replyToMessageId?: string | null
        content: string
        attachments?: string[]
      },
    ) =>
      requestJson<{ ok: true; message: TaskMessageRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/messages`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    listAttachments: (taskId: string) =>
      requestJson<{ ok: true; attachments: TaskAttachmentRecord[] }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/attachments`,
      ),
    uploadAttachment: async (
      taskId: string,
      file: File,
    ): Promise<{ ok: true; attachment: TaskAttachmentRecord }> => {
      const resp = await fetch(`${p}/tasks/${encodeURIComponent(taskId)}/attachments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name || 'attachment'),
          'X-File-Mime': file.type || 'application/octet-stream',
        },
        body: file,
      })
      const text = await resp.text()
      let parsed: Record<string, unknown> = {}
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>
        } catch {
          parsed = { error: text }
        }
      }
      if (!resp.ok || parsed.ok === false) {
        const msg =
          typeof parsed.error === 'string' && parsed.error
            ? parsed.error
            : `上传失败 (${resp.status})`
        throw new ApiClientError(
          msg,
          resp.status,
          typeof parsed.code === 'string' ? parsed.code : undefined,
          parsed.details && typeof parsed.details === 'object'
            ? (parsed.details as Record<string, unknown>)
            : undefined,
        )
      }
      return parsed as { ok: true; attachment: TaskAttachmentRecord }
    },
    deleteAttachment: (taskId: string, attId: string) =>
      requestJson<{ ok: true; deleted: TaskAttachmentRecord }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attId)}`,
        { method: 'DELETE' },
      ),
    getAttachmentUrl: (taskId: string, attId: string, variant: 'thumb' | 'raw' = 'raw') =>
      `${p}/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attId)}?variant=${variant}`,
    evaluateGate: (taskId: string, input: Record<string, unknown> = {}) =>
      requestJson<{
        ok: true
        gate: {
          passed: boolean
          pathPolicy: { status: GateStatusSnapshot['pathPolicyStatus'] }
          violations: string[]
          artifactHash: string | null
        }
      }>(p, `/tasks/${encodeURIComponent(taskId)}/gate/evaluate`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    submitTestingVerdict: (
      taskId: string,
      input: {
        verdict: TestingVerdictKind
        items: TaskAcceptanceItem[]
        note?: string
        attachments?: string[]
        device: string
        viewport: string
        round?: number
        artifactHash?: string | null
      },
    ) =>
      requestJson<{
        ok: true
        taskId: string
        verdict: TestingVerdictKind
        stage: TaskStage
        specVersion: number
        mustPreserveItemIds: string[]
        messageId: string | null
      }>(p, `/tasks/${encodeURIComponent(taskId)}/testing/verdict`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    runPreflight: (
      taskId: string,
      input: { mode: 'local_merge' | 'pr_open'; chosenBaseline?: PreflightBaselineChoice },
    ) =>
      requestJson<{ ok: true; report: PreflightCheckReport }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/preflight`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    finalizeTask: (
      taskId: string,
      input: {
        mode: 'local_merge' | 'pr_open' | 'cancelled'
        chosenBaseline?: PreflightBaselineChoice
      },
    ) =>
      requestJson<{ ok: true; finalStage: TaskStage; rollbackCommand?: string | null; prUrl?: string | null }>(
        p,
        `/tasks/${encodeURIComponent(taskId)}/finalize`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    listPreviews: () =>
      requestJson<{ ok: true; previews: PreviewRegistrationDetail[] }>(p, '/previews'),
    sleepPreview: (previewId: string) =>
      requestJson<{ ok: true }>(p, `/previews/${encodeURIComponent(previewId)}/sleep`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'manual_ui_sleep' }),
      }),
    stopPreview: (previewId: string) =>
      requestJson<{ ok: true }>(p, `/previews/${encodeURIComponent(previewId)}/stop`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'manual_ui_stop' }),
      }),
    runCliPreview: (previewId: string, input: Record<string, unknown>) =>
      requestJson<{
        ok: true
        result: {
          ok: boolean
          exitCode: number | null
          timedOut: boolean
          durationMs: number
          stdout: string
          stderr: string
        }
      }>(p, `/previews/${encodeURIComponent(previewId)}/run`, {
        method: 'POST',
        body: JSON.stringify({ input }),
      }),
    listOutbox: () => requestJson<{ ok: true; items: MemoryOutboxRecord[] }>(p, '/outbox'),
    flushOutbox: () =>
      requestJson<{ ok: true; report: { sent: number; failed: number } }>(p, '/outbox/flush', {
        method: 'POST',
        body: '{}',
      }),
    requeueOutbox: (id?: number) =>
      requestJson<{ ok: true; requeued: number }>(p, '/outbox/requeue', {
        method: 'POST',
        body: JSON.stringify(id === undefined ? {} : { id }),
      }),
    listPendingCleanups: () =>
      requestJson<{ ok: true; items: PendingCleanupRecord[] }>(p, '/cleanups/pending'),
    reclaimCleanups: () =>
      requestJson<{ ok: true; reclaimedIds: string[]; stillPendingIds: string[] }>(p, '/cleanups/reclaim', {
        method: 'POST',
        body: '{}',
      }),
    pollEvents: (afterEventId: number) =>
      requestJson<{ ok: true; latestEventId: number; events: BoardEventRecord[] }>(
        p,
        `/events/poll?afterEventId=${encodeURIComponent(String(afterEventId))}&limit=200`,
      ),
    issuePreviewAccess: (previewId: string) =>
      requestJson<{ ok: true; preview: PreviewRegistrationDetail; access: PreviewAccessInfo }>(
        p,
        `/previews/${encodeURIComponent(previewId)}/access`,
        { method: 'POST', body: '{}' },
      ),
    resolvePreviewAccessUrl: (preview: PreviewRegistrationDetail): PreviewAccessInfo => ({
      previewId: preview.id,
      kind: preview.kind,
      sandboxPath: `${p}/preview-sandbox/${preview.id}/`,
      url: `${p}/preview-sandbox/${preview.id}/`,
      desktopSubdomainUrl: null,
      openTarget: '_blank',
      rel: 'noopener noreferrer',
      hmrEnabled: false,
      round: preview.round,
      artifactHashShort: (preview.artifactHash ?? 'dev').slice(0, 6),
      banner: `v${preview.round} · ${(preview.artifactHash ?? 'dev').slice(0, 6)} · 无热更新`,
      deviceTestTarget: preview.deviceTestTarget,
    }),
  }
}

export type TaskBoardApi = ReturnType<typeof createTaskBoardApi>
