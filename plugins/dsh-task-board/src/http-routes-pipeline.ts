import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  generateEvidenceBundle,
  listDeliverySignoffs,
  readEvidenceBundle,
  recordDeliverySignoff,
  verifyEvidenceBundle,
} from './evidence-bundle.js'
import {
  cancelMergeQueueItem,
  drainMergeQueue,
  enqueueMerge,
  listMergeQueue,
} from './merge-queue.js'
import type { MemoryOutboxWorker } from './memory-outbox-worker.js'
import { finalizeTaskAndCleanup, rehearseShadowMerge } from './preflight-merge.js'
import type { PreviewManager } from './preview-manager.js'
import type { TaskBoardStore } from './store.js'
import { deleteTaskWorktreeRecord, getTaskWorktree } from './store-slice2.js'
import {
  BoardDomainError,
  type DeliverySignoffVerdict,
  type HostProbeScreenshot,
  type MergeQueueState,
  type ShadowMergeCommandResult,
} from './types.js'

export interface PipelineRouteDeps {
  store: TaskBoardStore
  previewManager: PreviewManager
  outboxWorker: MemoryOutboxWorker
  dshHome?: string
  safeDecodeParam: (raw: string) => string
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>
}

const VALID_MERGE_QUEUE_STATES = new Set<MergeQueueState>([
  'queued',
  'running',
  'merged',
  'failed',
  'cancelled',
])

/**
 * Handles R0-C delivery pipeline routes:
 * - `GET /tasks/:id/evidence` & `POST /tasks/:id/evidence`
 * - `POST /tasks/:id/signoff`
 * - `GET /merge-queue`, `POST /merge-queue`, `POST /merge-queue/:id/cancel`, `POST /merge-queue/drain`
 */
export async function handlePipelineRoute(
  deps: PipelineRouteDeps,
  method: string,
  subPath: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { store, previewManager, outboxWorker, safeDecodeParam, sendJson, readJsonBody } = deps

  const evidenceMatch = /^\/tasks\/([^/]+)\/evidence$/.exec(subPath)
  if (evidenceMatch?.[1]) {
    const taskId = safeDecodeParam(evidenceMatch[1])
    const task = store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
      return true
    }

    if (method === 'GET') {
      const existing = readEvidenceBundle(task.projectId, task.id, task.specVersion, deps.dshHome)
      const verification = existing ? verifyEvidenceBundle(existing.bundleDir) : null
      const signoffs = listDeliverySignoffs(store, task.id, task.specVersion)
      sendJson(res, 200, {
        ok: true,
        manifest: existing?.manifest ?? null,
        verification: verification
          ? { valid: verification.valid, mismatches: verification.mismatches }
          : null,
        signoffs,
      })
      return true
    }

    if (method === 'POST') {
      const body = await readJsonBody(req)
      const savedWt = getTaskWorktree(store, task.id)
      const generated = generateEvidenceBundle(store, {
        taskId: task.id,
        dshHome: deps.dshHome,
        worktreePath: savedWt?.worktreePath,
        baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
        commandResults: Array.isArray(body.commandResults)
          ? (body.commandResults as ShadowMergeCommandResult[])
          : undefined,
        screenshots: Array.isArray(body.screenshots)
          ? (body.screenshots as HostProbeScreenshot[])
          : undefined,
      })
      sendJson(res, 201, { ok: true, manifest: generated.manifest })
      return true
    }
  }

  const signoffMatch = /^\/tasks\/([^/]+)\/signoff$/.exec(subPath)
  if (method === 'POST' && signoffMatch?.[1]) {
    const taskId = safeDecodeParam(signoffMatch[1])
    const task = store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
      return true
    }
    const body = await readJsonBody(req)
    const rawVerdict = body.verdict
    if (rawVerdict !== 'approved' && rawVerdict !== 'rejected') {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid signoff verdict "${String(rawVerdict)}". Allowed values: approved, rejected`,
        400,
      )
    }
    const bundleRootSha256 =
      typeof body.bundleRootSha256 === 'string' ? body.bundleRootSha256.trim() : ''
    if (!bundleRootSha256) {
      throw new BoardDomainError('INVALID_INPUT', 'bundleRootSha256 is required', 400)
    }
    const existing = readEvidenceBundle(task.projectId, task.id, task.specVersion, deps.dshHome)
    if (!existing) {
      throw new BoardDomainError(
        'EVIDENCE_INTEGRITY_FAILED',
        `Evidence bundle missing for task "${task.id}" spec v${task.specVersion}`,
        409,
      )
    }
    const check = verifyEvidenceBundle(existing.bundleDir)
    if (!check.valid) {
      throw new BoardDomainError(
        'EVIDENCE_INTEGRITY_FAILED',
        `Evidence bundle failed integrity check: ${check.mismatches.join(', ')}`,
        409,
        { mismatches: check.mismatches },
      )
    }
    if (existing.manifest.rootSha256 !== bundleRootSha256) {
      throw new BoardDomainError(
        'EVIDENCE_INTEGRITY_FAILED',
        'bundleRootSha256 does not match the current evidence bundle manifest',
        409,
        {
          expectedRootSha256: existing.manifest.rootSha256,
          submittedRootSha256: bundleRootSha256,
        },
      )
    }

    const signoff = recordDeliverySignoff(store, {
      taskId: task.id,
      specVersion: task.specVersion,
      bundleRootSha256,
      verdict: rawVerdict as DeliverySignoffVerdict,
      actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'owner',
      device: typeof body.device === 'string' ? body.device : null,
      viewport: typeof body.viewport === 'string' ? body.viewport : null,
      notes: typeof body.notes === 'string' ? body.notes : null,
    })
    sendJson(res, 201, { ok: true, signoff })
    return true
  }

  // ── Merge Queue ────────────────────────────────────────────────────────────
  if (method === 'GET' && subPath === '/merge-queue') {
    const repoKey = url.searchParams.get('repoKey') ?? undefined
    const stateParam = url.searchParams.get('state') ?? undefined
    const state =
      stateParam && VALID_MERGE_QUEUE_STATES.has(stateParam as MergeQueueState)
        ? (stateParam as MergeQueueState)
        : undefined
    sendJson(res, 200, { ok: true, items: listMergeQueue(store, { repoKey, state }) })
    return true
  }

  if (method === 'POST' && subPath === '/merge-queue') {
    const body = await readJsonBody(req)
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
    const task = store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
      return true
    }
    const project = store.getProject(task.projectId)
    if (!project) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Project "${task.projectId}" not found` })
      return true
    }
    const savedWt = getTaskWorktree(store, task.id)
    const branchName =
      typeof body.branchName === 'string' && body.branchName.trim()
        ? body.branchName.trim()
        : (savedWt?.branchName ?? '')
    const baseBranch =
      typeof body.baseBranch === 'string' && body.baseBranch.trim()
        ? body.baseBranch.trim()
        : (project.defaultBranch ?? 'main')
    const item = enqueueMerge(store, {
      repoRoot: project.rootPath,
      taskId: task.id,
      branchName,
      baseBranch,
      priority: typeof body.priority === 'number' ? body.priority : 0,
    })
    sendJson(res, 201, { ok: true, item })
    return true
  }

  const cancelQueueMatch = /^\/merge-queue\/(\d+)\/cancel$/.exec(subPath)
  if (method === 'POST' && cancelQueueMatch?.[1]) {
    const id = Number(cancelQueueMatch[1])
    const item = cancelMergeQueueItem(store, id)
    sendJson(res, 200, { ok: true, item })
    return true
  }

  if (method === 'POST' && subPath === '/merge-queue/drain') {
    const body = await readJsonBody(req)
    const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : ''
    const project = projectId ? store.getProject(projectId) : null
    if (!project) {
      throw new BoardDomainError('NOT_FOUND', `Project "${projectId}" not found`, 404)
    }
    const result = await drainMergeQueue(store, {
      repoRoot: project.rootPath,
      executor: async (item, { heldMergeLockHolderId }) => {
        const rehearsal = await rehearseShadowMerge({
          projectRoot: project.rootPath,
          baseBranch: item.baseBranch,
          branchName: item.branchName,
          dshHome: deps.dshHome,
        })
        if (!rehearsal.ok) {
          return {
            ok: false,
            error: rehearsal.conflictOutput || 'Shadow merge rehearsal failed',
          }
        }
        const savedWt = getTaskWorktree(store, item.taskId)
        const finalized = await finalizeTaskAndCleanup(
          { store, previewManager, outboxWorker, dshHome: deps.dshHome },
          {
            taskId: item.taskId,
            mode: 'local_merge',
            worktreePath: savedWt?.worktreePath,
            branchName: item.branchName,
            baseBranch: item.baseBranch,
            expectedArtifactHash: savedWt?.lastArtifactHash ?? undefined,
            heldMergeLockHolderId,
          },
        )
        if (
          finalized.worktreeCleanupStatus === 'removed' ||
          finalized.worktreeCleanupStatus === 'already_absent'
        ) {
          deleteTaskWorktreeRecord(store, item.taskId)
        }
        return { ok: true }
      },
    })
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  return false
}
