import type { IncomingMessage, ServerResponse } from 'node:http'
import { verifyAgentTokenHeader } from './agent-bridge-auth.js'
import { HarnessPool } from './harness-pool.js'
import { handleControlPlaneRoute } from './http-routes-control.js'
import { handleSlice3Route } from './http-routes-slice3.js'
import { MemoryOutboxWorker } from './memory-outbox-worker.js'
import { PreviewManager } from './preview-manager.js'
import { parseEventCursor, type TaskBoardEventBus } from './sse-bus.js'
import type { TaskBoardStore } from './store.js'
import { enqueueFinalArchive } from './store-slice2.js'
import {
  BoardDomainError,
  type AppendMessageInput,
  type CreateProjectInput,
  type CreateTaskInput,
  type TaskAcceptanceItem,
  type TaskStage,
  type UpsertNodeInput,
} from './types.js'

const MAX_JSON_BODY_BYTES = 256 * 1024

export interface DshConnectionLike {
  admit?: (req: {
    headers: IncomingMessage['headers']
    method?: string
    url?: URL | string
    transport?: string
    socket?: unknown
  }) => Promise<unknown> | unknown
}

export interface DshWebServerLike {
  readonly host?: string
  readonly port?: number
  register: (opts: {
    kind: 'prefix' | 'exact'
    path: string
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
  }) => () => void
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

/**
 * Fail-Closed DSH `0.3.x` request admission guard.
 *
 * - Rejects missing `connection.admit` with `503`.
 * - Passes full `{ headers, method, url, transport: 'http', socket }` required by DSH `0.3.0-rc.1`.
 * - Explicitly guards the `{ rejection: 401 | 403 }` truthy-object trap (never `if (!admitted)`).
 */
export async function admitControlRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  agentToken?: string,
): Promise<boolean> {
  if (verifyAgentTokenHeader(req, agentToken)) {
    return true
  }
  if (typeof connection?.admit !== 'function') {
    sendJson(res, 503, { ok: false, error: 'admit unavailable (fail-closed)' })
    return false
  }

  let admission: unknown
  try {
    const reqUrl = new URL(req.url ?? '/', 'http://dsh.invalid')
    admission = await connection.admit({
      headers: req.headers,
      method: req.method,
      url: reqUrl,
      transport: 'http',
      socket: req.socket,
    })
  } catch {
    sendJson(res, 503, { ok: false, error: 'admission check failed (fail-closed)' })
    return false
  }

  if (
    admission === false ||
    admission == null ||
    (typeof admission === 'object' &&
      'rejection' in admission &&
      Boolean((admission as { rejection?: unknown }).rejection))
  ) {
    const rejectionVal =
      typeof admission === 'object' && admission !== null
        ? (admission as { rejection?: unknown }).rejection
        : undefined
    const status = typeof rejectionVal === 'number' ? rejectionVal : 403
    sendJson(res, status, {
      ok: false,
      error: status === 401 ? 'Unauthorized' : 'Forbidden',
    })
    return false
  }

  return true
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    total += buf.byteLength
    if (total > MAX_JSON_BODY_BYTES) {
      throw new BoardDomainError('INVALID_INPUT', 'Request body exceeds 256 KiB limit', 413)
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new BoardDomainError('INVALID_INPUT', 'Request body must be valid JSON', 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BoardDomainError('INVALID_INPUT', 'Request body must be a JSON object', 400)
  }
  return parsed as Record<string, unknown>
}

export function normalizeApiPrefix(raw?: string): string {
  const trimmed = (raw ?? '/api/task-board').trim()
  if (!trimmed || !trimmed.startsWith('/')) return '/api/task-board'
  return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
}

export function createTaskBoardHttpHandler(deps: {
  store: TaskBoardStore
  bus: TaskBoardEventBus
  connection: DshConnectionLike | undefined
  apiPrefix: string
  agentToken?: string
  harnessPool?: HarnessPool
  outboxWorker?: MemoryOutboxWorker
  previewManager?: PreviewManager
  dshHome?: string
  getOrchestrator?: () => { getStatus: () => unknown; retryTask: (taskId: string) => { scheduled: boolean; reason: string } } | null
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const prefix = normalizeApiPrefix(deps.apiPrefix)
  const harnessPool = deps.harnessPool ?? new HarnessPool(deps.store)
  const outboxWorker = deps.outboxWorker ?? new MemoryOutboxWorker(deps.store)
  const previewManager = deps.previewManager ?? new PreviewManager(deps.store, {
    dshHome: deps.dshHome,
    apiPrefix: prefix,
  })

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const admitted = await admitControlRequest(deps.connection, req, res, deps.agentToken)
    if (!admitted) return

    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const subPath = url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length) || '/'
      : url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    try {
      // ── Health & Events ──────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/health') {
        sendJson(res, 200, {
          ok: true,
          nodeVersion: process.versions.node,
          journalMode: deps.store.journalMode,
          latestEventId: deps.store.getLatestEventId(),
          subscribers: deps.bus.subscriberCount,
          counts: {
            nodes: deps.store.listNodes().length,
            projects: deps.store.listProjects().length,
            tasks: deps.store.listTasks().length,
          },
        })
        return
      }

      if (method === 'GET' && subPath === '/events') {
        const afterEventId = parseEventCursor(url.searchParams.get('afterEventId'))
        const projectId = url.searchParams.get('projectId') ?? undefined
        const taskId = url.searchParams.get('taskId') ?? undefined
        deps.bus.attachSseStream(req, res, {
          afterEventId,
          filter: projectId || taskId ? { projectId, taskId } : undefined,
        })
        return
      }

      if (method === 'GET' && subPath === '/events/poll') {
        const afterEventId = parseEventCursor(url.searchParams.get('afterEventId'))
        const limit = parseEventCursor(url.searchParams.get('limit')) || 100
        const projectId = url.searchParams.get('projectId') ?? undefined
        const taskId = url.searchParams.get('taskId') ?? undefined
        const events = deps.store.listEventsAfter(afterEventId, { limit, projectId, taskId })
        sendJson(res, 200, {
          ok: true,
          latestEventId: deps.store.getLatestEventId(),
          events,
        })
        return
      }

      if (method === 'GET' && subPath === '/events/wait') {
        const afterEventId = parseEventCursor(url.searchParams.get('afterEventId'))
        const limit = parseEventCursor(url.searchParams.get('limit')) || 50
        const rawTimeout = parseEventCursor(url.searchParams.get('timeoutMs'))
        const timeoutMs = rawTimeout > 0 ? Math.min(rawTimeout, 25_000) : 20_000
        const projectId = url.searchParams.get('projectId') ?? undefined
        const taskId = url.searchParams.get('taskId') ?? undefined
        const ac = new AbortController()
        const onClose = () => ac.abort()
        req.once('close', onClose)
        try {
          const waited = await deps.bus.waitForEvent({
            afterEventId,
            limit,
            timeoutMs,
            filter: projectId || taskId ? { projectId, taskId } : undefined,
            signal: ac.signal,
          })
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 200, { ok: true, ...waited })
          }
        } finally {
          req.off('close', onClose)
        }
        return
      }

      // ── Harness Nodes ────────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/nodes') {
        sendJson(res, 200, { ok: true, nodes: deps.store.listNodes() })
        return
      }
      if (method === 'POST' && subPath === '/nodes') {
        const body = await readJsonBody(req)
        const node = deps.store.upsertNode(body as unknown as UpsertNodeInput)
        sendJson(res, 200, { ok: true, node })
        return
      }

      // ── Projects ─────────────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/projects') {
        sendJson(res, 200, { ok: true, projects: deps.store.listProjects() })
        return
      }
      if (method === 'POST' && subPath === '/projects') {
        const body = await readJsonBody(req)
        const project = deps.store.createProject(body as unknown as CreateProjectInput)
        sendJson(res, 201, { ok: true, project })
        return
      }
      const projectMatch = /^\/projects\/([^/]+)$/.exec(subPath)
      if (method === 'DELETE' && projectMatch?.[1]) {
        const projectId = decodeURIComponent(projectMatch[1])
        const cascadeAction =
          url.searchParams.get('cascadeAction') === 'cancel_active' ? 'cancel_active' : undefined
        const result = deps.store.removeProject(projectId, { cascadeAction })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      // ── Tasks ────────────────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/tasks') {
        const projectId = url.searchParams.get('projectId') ?? undefined
        const stage = (url.searchParams.get('stage') ?? undefined) as TaskStage | undefined
        sendJson(res, 200, { ok: true, tasks: deps.store.listTasks({ projectId, stage }) })
        return
      }
      if (method === 'POST' && subPath === '/tasks') {
        const body = await readJsonBody(req)
        const task = deps.store.createTask(body as unknown as CreateTaskInput)
        sendJson(res, 201, { ok: true, task })
        return
      }

      const taskMatch = /^\/tasks\/([^/]+)(?:\/([^/]+))?$/.exec(subPath)
      if (taskMatch?.[1]) {
        const taskId = decodeURIComponent(taskMatch[1])
        const action = taskMatch[2]

        if (method === 'GET' && !action) {
          const task = deps.store.getTask(taskId)
          if (!task) {
            sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
            return
          }
          sendJson(res, 200, {
            ok: true,
            task,
            messages: deps.store.listMessages(taskId),
            runs: deps.store.listRuns(taskId),
          })
          return
        }

        if (method === 'POST' && action === 'lock-spec') {
          const body = await readJsonBody(req)
          const resLock = deps.store.lockSpec({
            taskId,
            specText: String(body.specText ?? ''),
            acceptanceItems: Array.isArray(body.acceptanceItems)
              ? (body.acceptanceItems as TaskAcceptanceItem[])
              : undefined,
            autoQueue: body.autoQueue === true,
            expectedSpecVersion:
              typeof body.expectedSpecVersion === 'number' ? body.expectedSpecVersion : undefined,
          })
          sendJson(res, 200, { ok: true, ...resLock })
          return
        }

        if (method === 'POST' && action === 'bump-spec') {
          const body = await readJsonBody(req)
          const resBump = deps.store.bumpSpecVersion({
            taskId,
            reason: String(body.reason ?? ''),
            newSpecText: typeof body.newSpecText === 'string' ? body.newSpecText : undefined,
            returnToConfirm: body.returnToConfirm === true,
          })
          sendJson(res, 200, { ok: true, ...resBump })
          return
        }

        if (method === 'POST' && action === 'claim') {
          const body = await readJsonBody(req)
          const task = deps.store.claimTask({
            taskId,
            nodeId: String(body.nodeId ?? ''),
            expectedSpecVersion: Number(body.expectedSpecVersion),
          })
          sendJson(res, 200, { ok: true, task })
          return
        }

        if (method === 'POST' && action === 'stage') {
          const body = await readJsonBody(req)
          const task = deps.store.transitionStage({
            taskId,
            toStage: String(body.toStage ?? '') as TaskStage,
            expectedSpecVersion:
              typeof body.expectedSpecVersion === 'number' ? body.expectedSpecVersion : undefined,
            reason: typeof body.reason === 'string' ? body.reason : undefined,
          })
          if (task.stage === 'done') {
            enqueueFinalArchive(deps.store, task.id)
            outboxWorker.nudge()
          }
          sendJson(res, 200, { ok: true, task })
          return
        }

        if (method === 'POST' && action === 'pause') {
          const body = await readJsonBody(req)
          const task = deps.store.pauseTask(
            taskId,
            typeof body.reason === 'string' ? body.reason : undefined,
          )
          sendJson(res, 200, { ok: true, task })
          return
        }

        if (method === 'POST' && action === 'resume') {
          const task = deps.store.resumeTask(taskId)
          sendJson(res, 200, { ok: true, task })
          return
        }

        if (method === 'POST' && action === 'cancel') {
          const body = await readJsonBody(req)
          const task = deps.store.cancelTask(
            taskId,
            typeof body.reason === 'string' ? body.reason : undefined,
          )
          enqueueFinalArchive(deps.store, task.id)
          outboxWorker.nudge()
          sendJson(res, 200, { ok: true, task })
          return
        }

        if (method === 'POST' && action === 'messages') {
          const body = await readJsonBody(req)
          const message = deps.store.appendMessage({
            ...(body as unknown as Omit<AppendMessageInput, 'taskId'>),
            taskId,
          })
          sendJson(res, 201, { ok: true, message })
          return
        }
      }

      const handled = await handleControlPlaneRoute(
        {
          store: deps.store,
          harnessPool,
          outboxWorker,
          dshHome: deps.dshHome,
          getOrchestrator: deps.getOrchestrator,
          sendJson,
          readJsonBody,
        },
        method,
        subPath,
        url,
        req,
        res,
      )
      if (handled) return

      const handledSlice3 = await handleSlice3Route(
        {
          store: deps.store,
          previewManager,
          outboxWorker,
          dshHome: deps.dshHome,
          sendJson,
          readJsonBody,
        },
        method,
        subPath,
        url,
        req,
        res,
      )
      if (handledSlice3) return

      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Route not found: ${method} ${subPath}` })
    } catch (err) {
      if (err instanceof BoardDomainError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
          details: err.details,
        })
        return
      }
      sendJson(res, 500, { ok: false, error: 'Internal server error' })
    }
  }
}
