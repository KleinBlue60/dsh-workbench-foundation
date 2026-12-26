import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  AGENT_TOKEN_HEADER,
  isAgentTokenRouteAllowed,
  verifyAgentTokenHeader,
} from './agent-bridge-auth.js'
import { HarnessPool } from './harness-pool.js'
import { handleAttachmentRoute, type DshAttachmentsLike } from './http-routes-attachments.js'
import { handleControlPlaneRoute } from './http-routes-control.js'
import { handlePipelineRoute } from './http-routes-pipeline.js'
import { handleSlice3Route } from './http-routes-slice3.js'
import { MemoryOutboxWorker } from './memory-outbox-worker.js'
import { PreviewManager } from './preview-manager.js'
import { parseEventCursor, type TaskBoardEventBus } from './sse-bus.js'
import type { TaskBoardStore } from './store.js'
import {
  cleanupCancelledTaskAttachments,
  linkAttachmentsToMessage,
  listTaskAttachments,
} from './store-attachments.js'
import { enqueueFinalArchive } from './store-slice2.js'
import {
  BoardDomainError,
  HARNESS_NODE_KINDS,
  TASK_MESSAGE_SENDER_KINDS,
  isHarnessNodeKind,
  isTaskMessageSenderKind,
  type DeviceTestTarget,
  type NodeConnState,
  type NodeLoadState,
  type TaskAcceptanceItem,
  type TaskStage,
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

export function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new BoardDomainError('INVALID_INPUT', 'Malformed URL path parameter encoding', 400)
  }
}

function hasQueryToken(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === 'token') return true
  }
  return false
}

/**
 * Fail-Closed owner peer check:
 * - Rejects `null`, `undefined`, primitives, `{}`, `{ foo: 1 }`, and any `principal.kind !== 'owner'`.
 * - Tolerates DSH 0.3.x peer objects where `'principal' in peer === false` ONLY when `peer.id` is a non-empty string.
 */
export function isOwnerPeer(peer: unknown): boolean {
  if (!peer || typeof peer !== 'object' || Array.isArray(peer)) return false
  const record = peer as Record<string, unknown>
  if ('principal' in record) {
    const principal = record.principal
    if (!principal || typeof principal !== 'object' || Array.isArray(principal)) return false
    return (principal as Record<string, unknown>).kind === 'owner'
  }
  return typeof record.id === 'string' && record.id.trim().length > 0
}

export interface AdmitOwnerOptions {
  agentToken?: string
  allowAgentToken?: boolean
  apiPrefix?: string
}

/**
 * Fail-Closed DSH `0.3.x / 0.4.x` owner request admission guard (SEC-01 & SEC-04):
 * - Unconditionally rejects `?token=` query parameters with `400 TOKEN_IN_QUERY_FORBIDDEN`.
 * - Enforces `agentToken` MCP route allowlist in-handler (dual-enforced with `createLocalAgentMiddleware`).
 * - Reuses DSH's 3rd `peer` parameter when provided to eliminate double `admit()`.
 * - Explicitly guards `{ rejection: 401 | 403 }` truthy-object trap and enforces `isOwnerPeer(peer)`.
 */
export async function admitOwnerRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  peer?: unknown,
  options: AdmitOwnerOptions = {},
): Promise<boolean> {
  let reqUrl: URL
  try {
    reqUrl = new URL(req.url ?? '/', 'http://dsh.invalid')
  } catch {
    sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'Malformed request URL' })
    return false
  }

  if (hasQueryToken(reqUrl)) {
    sendJson(res, 400, {
      ok: false,
      code: 'TOKEN_IN_QUERY_FORBIDDEN',
      error: 'Authentication tokens in URL query parameters are forbidden',
    })
    return false
  }

  const hasAgentHeader = req.headers[AGENT_TOKEN_HEADER] !== undefined
  if (hasAgentHeader) {
    if (options.allowAgentToken === false) {
      sendJson(res, 403, {
        ok: false,
        code: 'FORBIDDEN_NON_OWNER',
        error: 'Local agent token is rejected on non-loopback listener',
      })
      return false
    }
    if (verifyAgentTokenHeader(req, options.agentToken)) {
      const prefix = normalizeApiPrefix(options.apiPrefix)
      const subPath = reqUrl.pathname.startsWith(prefix)
        ? reqUrl.pathname.slice(prefix.length) || '/'
        : reqUrl.pathname
      const method = (req.method ?? 'GET').toUpperCase()
      if (!isAgentTokenRouteAllowed(method, subPath)) {
        sendJson(res, 403, {
          ok: false,
          code: 'FORBIDDEN_NON_OWNER',
          error: `Local agent token is not permitted to invoke ${method} ${subPath}`,
        })
        return false
      }
      return true
    }
    sendJson(res, 403, {
      ok: false,
      code: 'FORBIDDEN_NON_OWNER',
      error: 'Forbidden (invalid local agent token)',
    })
    return false
  }

  let resolvedPeer: unknown = peer
  if (resolvedPeer === undefined) {
    if (typeof connection?.admit !== 'function') {
      sendJson(res, 503, {
        ok: false,
        code: 'ADMIT_UNAVAILABLE',
        error: 'admit unavailable (fail-closed)',
      })
      return false
    }

    let admission: unknown
    try {
      admission = await connection.admit({
        headers: req.headers,
        method: req.method,
        url: reqUrl,
        transport: 'http',
        socket: req.socket,
      })
    } catch {
      sendJson(res, 503, {
        ok: false,
        code: 'ADMIT_UNAVAILABLE',
        error: 'admission check failed (fail-closed)',
      })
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
        code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN_NON_OWNER',
        error: status === 401 ? 'Unauthorized' : 'Forbidden',
      })
      return false
    }

    resolvedPeer =
      typeof admission === 'object' && 'peer' in admission
        ? (admission as { peer?: unknown }).peer
        : admission
  }

  if (!isOwnerPeer(resolvedPeer)) {
    sendJson(res, 403, {
      ok: false,
      code: 'FORBIDDEN_NON_OWNER',
      error: 'Forbidden: owner principal required',
    })
    return false
  }

  return true
}

/** Backwards-compatible wrapper delegating to `admitOwnerRequest`. */
export async function admitControlRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  agentToken?: string,
  peer?: unknown,
): Promise<boolean> {
  return admitOwnerRequest(connection, req, res, peer, {
    agentToken,
    allowAgentToken: Boolean(agentToken),
  })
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

function asStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined
  return val.map((item) => String(item))
}

export function createTaskBoardHttpHandler(deps: {
  store: TaskBoardStore
  bus: TaskBoardEventBus
  connection: DshConnectionLike | undefined
  apiPrefix: string
  agentToken?: string
  allowAgentToken?: boolean
  allowedWorkspaceRoots?: readonly string[]
  harnessPool?: HarnessPool
  outboxWorker?: MemoryOutboxWorker
  previewManager?: PreviewManager
  dshHome?: string
  getAttachmentsService?: () => DshAttachmentsLike | undefined
  getOrchestrator?: () => { getStatus: () => unknown; retryTask: (taskId: string) => { scheduled: boolean; reason: string } } | null
}): (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> {
  const prefix = normalizeApiPrefix(deps.apiPrefix)
  const harnessPool = deps.harnessPool ?? new HarnessPool(deps.store)
  const outboxWorker = deps.outboxWorker ?? new MemoryOutboxWorker(deps.store)
  const previewManager =
    deps.previewManager ??
    new PreviewManager(deps.store, {
      dshHome: deps.dshHome,
      apiPrefix: prefix,
    })

  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
    const admitted = await admitOwnerRequest(deps.connection, req, res, peer, {
      agentToken: deps.agentToken,
      allowAgentToken: deps.allowAgentToken,
      apiPrefix: prefix,
    })
    if (!admitted) return

    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const subPath = url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length) || '/'
      : url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    try {
      // ── Health & Events ──────────────────────────────────────────────────
      if (method === 'GET' && subPath === '/health') {
        const metrics = deps.store.getHealthMetrics()
        sendJson(res, 200, {
          ok: true,
          schemaVersion: deps.store.schemaVersion,
          nodeVersion: process.versions.node,
          journalMode: deps.store.journalMode,
          latestEventId: metrics.latestEventId,
          subscribers: deps.bus.subscriberCount,
          pendingCleanups: metrics.pendingCleanups,
          outbox: metrics.outbox,
          counts: {
            nodes: metrics.nodes,
            projects: metrics.projects,
            tasks: metrics.tasks,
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
        if (!isHarnessNodeKind(body.kind)) {
          throw new BoardDomainError(
            'INVALID_INPUT',
            `Invalid node.kind "${String(body.kind)}". Allowed values: ${HARNESS_NODE_KINDS.join(', ')}`,
            400,
          )
        }
        const node = deps.store.upsertNode({
          id: String(body.id ?? ''),
          displayName: String(body.displayName ?? ''),
          kind: body.kind,
          connState: String(body.connState ?? '') as NodeConnState,
          loadState: typeof body.loadState === 'string' ? (body.loadState as NodeLoadState) : undefined,
          declaredCapabilities: asStringArray(body.declaredCapabilities),
          verifiedCapabilities: asStringArray(body.verifiedCapabilities),
          maxConcurrency: typeof body.maxConcurrency === 'number' ? body.maxConcurrency : undefined,
          errorReason:
            typeof body.errorReason === 'string'
              ? body.errorReason
              : body.errorReason === null
                ? null
                : undefined,
          lastHeartbeatAt:
            typeof body.lastHeartbeatAt === 'number'
              ? body.lastHeartbeatAt
              : body.lastHeartbeatAt === null
                ? null
                : undefined,
        })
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
        const project = deps.store.createProject({
          id: typeof body.id === 'string' ? body.id : undefined,
          name: String(body.name ?? ''),
          rootPath: String(body.rootPath ?? ''),
          isGitRepo: typeof body.isGitRepo === 'boolean' ? body.isGitRepo : undefined,
          defaultBranch:
            typeof body.defaultBranch === 'string'
              ? body.defaultBranch
              : body.defaultBranch === null
                ? null
                : undefined,
        })
        sendJson(res, 201, { ok: true, project })
        return
      }
      const projectMatch = /^\/projects\/([^/]+)$/.exec(subPath)
      if (method === 'DELETE' && projectMatch?.[1]) {
        const projectId = safeDecodeParam(projectMatch[1])
        const cascadeAction =
          url.searchParams.get('cascadeAction') === 'cancel_active' ? 'cancel_active' : undefined
        const result = deps.store.removeProject(projectId, { cascadeAction })
        for (const cancelledId of result.cancelledTaskIds) {
          cleanupCancelledTaskAttachments(deps.store, cancelledId, deps.dshHome)
        }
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
        const task = deps.store.createTask({
          id: typeof body.id === 'string' ? body.id : undefined,
          projectId: String(body.projectId ?? ''),
          title: String(body.title ?? ''),
          summary: typeof body.summary === 'string' ? body.summary : undefined,
          assignedNodeId:
            typeof body.assignedNodeId === 'string'
              ? body.assignedNodeId
              : body.assignedNodeId === null
                ? null
                : undefined,
          reviewerNodeId:
            typeof body.reviewerNodeId === 'string'
              ? body.reviewerNodeId
              : body.reviewerNodeId === null
                ? null
                : undefined,
          deviceTestTarget:
            body.deviceTestTarget === 'pc_only' ||
            body.deviceTestTarget === 'mobile_only' ||
            body.deviceTestTarget === 'both'
              ? (body.deviceTestTarget as DeviceTestTarget)
              : undefined,
          acceptanceItems: Array.isArray(body.acceptanceItems)
            ? (body.acceptanceItems as TaskAcceptanceItem[])
            : undefined,
        })
        sendJson(res, 201, { ok: true, task })
        return
      }

      // ── Attachments (streaming binary upload & authenticated download; bypasses JSON cap) ──
      const handledAttachment = await handleAttachmentRoute(
        {
          store: deps.store,
          dshHome: deps.dshHome,
          getAttachmentsService: deps.getAttachmentsService,
          safeDecodeParam,
          sendJson,
        },
        method,
        subPath,
        url,
        req,
        res,
      )
      if (handledAttachment) return

      const taskMatch = /^\/tasks\/([^/]+)(?:\/([^/]+))?$/.exec(subPath)
      if (taskMatch?.[1]) {
        const taskId = safeDecodeParam(taskMatch[1])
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
            attachments: listTaskAttachments(deps.store, taskId),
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
          cleanupCancelledTaskAttachments(deps.store, task.id, deps.dshHome)
          enqueueFinalArchive(deps.store, task.id)
          outboxWorker.nudge()
          sendJson(res, 200, { ok: true, task })
          return
        }

        if (method === 'POST' && action === 'messages') {
          const body = await readJsonBody(req)
          if (!isTaskMessageSenderKind(body.senderKind)) {
            throw new BoardDomainError(
              'INVALID_INPUT',
              `Invalid senderKind "${String(body.senderKind)}". Allowed values: ${TASK_MESSAGE_SENDER_KINDS.join(', ')}`,
              400,
            )
          }
          const message = deps.store.appendMessage({
            id: typeof body.id === 'string' ? body.id : undefined,
            taskId,
            senderKind: body.senderKind,
            senderId: String(body.senderId ?? ''),
            senderSessionId:
              typeof body.senderSessionId === 'string'
                ? body.senderSessionId
                : body.senderSessionId === null
                  ? null
                  : undefined,
            targetRecipients: asStringArray(body.targetRecipients),
            replyToMessageId:
              typeof body.replyToMessageId === 'string'
                ? body.replyToMessageId
                : body.replyToMessageId === null
                  ? null
                  : undefined,
            content: String(body.content ?? ''),
            attachments: asStringArray(body.attachments),
          })
          linkAttachmentsToMessage(deps.store, taskId, message.id, message.attachments)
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
          allowedWorkspaceRoots: deps.allowedWorkspaceRoots,
          getOrchestrator: deps.getOrchestrator,
          safeDecodeParam,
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
          safeDecodeParam,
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

      const handledPipeline = await handlePipelineRoute(
        {
          store: deps.store,
          previewManager,
          outboxWorker,
          dshHome: deps.dshHome,
          safeDecodeParam,
          sendJson,
          readJsonBody,
        },
        method,
        subPath,
        url,
        req,
        res,
      )
      if (handledPipeline) return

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
