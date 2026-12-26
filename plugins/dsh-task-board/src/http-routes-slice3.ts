import type { IncomingMessage, ServerResponse } from 'node:http'
import type { MemoryOutboxWorker } from './memory-outbox-worker.js'
import {
  finalizeTaskAndCleanup,
  listPendingCleanups,
  reclaimPendingCleanups,
  runPreflightChecks,
  submitTestingVerdict,
} from './preflight-merge.js'
import { executeCliRunner, validateCliPreviewCommand } from './preview-deliverables.js'
import type { PreviewManager } from './preview-manager.js'
import { resolveCanonicalPath } from './project-binder.js'
import { deleteTaskWorktreeRecord, getTaskWorktree } from './store-slice2.js'
import type { TaskBoardStore } from './store.js'
import {
  BoardDomainError,
  type DeviceTestTarget,
  type HostProbeScreenshot,
  type PreflightBaselineChoice,
  type PreviewKind,
  type RunnerSchema,
  type TaskAcceptanceItem,
  type TestingVerdictKind,
} from './types.js'

export interface Slice3RouteDeps {
  store: TaskBoardStore
  previewManager: PreviewManager
  outboxWorker: MemoryOutboxWorker
  dshHome?: string
  safeDecodeParam: (raw: string) => string
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>
}

function normPathCmp(p: string): string {
  const c = resolveCanonicalPath(p)
  return process.platform === 'win32' ? c.toLowerCase() : c
}

function resolveDbBoundSlice3Worktree(
  store: TaskBoardStore,
  taskId: string,
  requestedPath: unknown,
): { worktreePath: string | undefined; branchName: string | undefined; lastArtifactHash: string | null } {
  const savedWt = getTaskWorktree(store, taskId)
  if (typeof requestedPath === 'string' && requestedPath.trim()) {
    if (!savedWt) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        `Task "${taskId}" has no registered worktree; arbitrary worktreePath is forbidden`,
        403,
      )
    }
    if (normPathCmp(requestedPath) !== normPathCmp(savedWt.worktreePath)) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        `Requested worktreePath does not match registered worktree for task "${taskId}"`,
        403,
      )
    }
  }
  return {
    worktreePath: savedWt?.worktreePath,
    branchName: savedWt?.branchName,
    lastArtifactHash: savedWt?.lastArtifactHash ?? null,
  }
}

/**
 * Handles Slice 3 authenticated control-plane routes:
 * previews lifecycle, declarative CLI runner execution, testing verdicts,
 * 5 pre-flight merge checks, strict 6-step finalization, and pending cleanup recovery.
 */
export async function handleSlice3Route(
  deps: Slice3RouteDeps,
  method: string,
  subPath: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { store, previewManager, outboxWorker, safeDecodeParam, sendJson, readJsonBody } = deps

  // ── Previews ───────────────────────────────────────────────────────────────
  if (method === 'GET' && subPath === '/previews') {
    const taskId = url.searchParams.get('taskId') ?? undefined
    sendJson(res, 200, { ok: true, previews: previewManager.listPreviews(taskId) })
    return true
  }

  if (method === 'POST' && subPath === '/previews') {
    const body = await readJsonBody(req)
    const localPort =
      typeof body.localPort === 'number'
        ? body.localPort
        : req.socket?.localPort
          ? req.socket.localPort
          : undefined
    const registered = await previewManager.registerPreview({
      id: typeof body.id === 'string' ? body.id : undefined,
      taskId: String(body.taskId ?? ''),
      kind: String(body.kind ?? 'web_app') as PreviewKind,
      port: typeof body.port === 'number' ? body.port : null,
      pid: typeof body.pid === 'number' ? body.pid : null,
      processStartedAt: typeof body.processStartedAt === 'number' ? body.processStartedAt : null,
      round: typeof body.round === 'number' ? body.round : undefined,
      artifactHash: typeof body.artifactHash === 'string' ? body.artifactHash : null,
      worktreePath: typeof body.worktreePath === 'string' ? body.worktreePath : null,
      staticDir: typeof body.staticDir === 'string' ? body.staticDir : null,
      docRoot: typeof body.docRoot === 'string' ? body.docRoot : null,
      shadowDshHome: typeof body.shadowDshHome === 'string' ? body.shadowDshHome : null,
      runnerSchema:
        body.runnerSchema && typeof body.runnerSchema === 'object'
          ? (body.runnerSchema as RunnerSchema)
          : null,
      deviceTestTarget:
        body.deviceTestTarget === 'pc_only' ||
        body.deviceTestTarget === 'mobile_only' ||
        body.deviceTestTarget === 'both'
          ? (body.deviceTestTarget as DeviceTestTarget)
          : undefined,
      metadata:
        body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
          ? (body.metadata as Record<string, unknown>)
          : undefined,
      localPort,
      requestHost: typeof req.headers.host === 'string' ? req.headers.host : undefined,
    })
    sendJson(res, 201, { ok: true, ...registered })
    return true
  }

  if (method === 'POST' && subPath === '/previews/sweep-idle') {
    const sleptIds = await previewManager.sweepIdlePreviews()
    sendJson(res, 200, { ok: true, sleptIds })
    return true
  }

  if (method === 'POST' && subPath === '/previews/reclaim-orphans') {
    const report = await previewManager.reclaimOrphanPreviews()
    sendJson(res, 200, { ok: true, ...report })
    return true
  }

  const previewAccessMatch = /^\/previews\/([^/]+)\/access$/.exec(subPath)
  if (method === 'POST' && previewAccessMatch?.[1]) {
    const id = safeDecodeParam(previewAccessMatch[1])
    const body = await readJsonBody(req)
    const localPort =
      typeof body.localPort === 'number'
        ? body.localPort
        : req.socket?.localPort
          ? req.socket.localPort
          : undefined
    const issued = previewManager.issuePreviewAccess(id, {
      localPort,
      requestHost: typeof req.headers.host === 'string' ? req.headers.host : undefined,
    })
    sendJson(res, 200, { ok: true, ...issued })
    return true
  }

  const previewSleepMatch = /^\/previews\/([^/]+)\/sleep$/.exec(subPath)
  if (method === 'POST' && previewSleepMatch?.[1]) {
    const id = safeDecodeParam(previewSleepMatch[1])
    const body = await readJsonBody(req)
    const result = await previewManager.sleepPreview(
      id,
      typeof body.reason === 'string' ? body.reason : 'manual_sleep',
    )
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const previewStopMatch = /^\/previews\/([^/]+)\/stop$/.exec(subPath)
  if (method === 'POST' && previewStopMatch?.[1]) {
    const id = safeDecodeParam(previewStopMatch[1])
    const body = await readJsonBody(req)
    const result = await previewManager.stopPreview(
      id,
      typeof body.reason === 'string' ? body.reason : 'manual_stop',
    )
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const previewRunMatch = /^\/previews\/([^/]+)\/run$/.exec(subPath)
  if (method === 'POST' && previewRunMatch?.[1]) {
    const id = safeDecodeParam(previewRunMatch[1])
    const preview = previewManager.getPreview(id)
    if (!preview) {
      throw new BoardDomainError('NOT_FOUND', `Preview "${id}" not found`, 404)
    }
    if (preview.kind !== 'cli_or_api' || !preview.runnerSchema) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Preview "${id}" does not have a declarative cli_or_api runnerSchema`,
        400,
      )
    }
    const body = await readJsonBody(req)
    if (body.executable !== undefined || body.cwd !== undefined) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        'executable and cwd overrides are forbidden on preview runner',
        400,
      )
    }
    const execMeta = preview.metadata as {
      executable?: unknown
      baseArgs?: unknown
      cwd?: unknown
    }
    const executable = typeof execMeta.executable === 'string' ? execMeta.executable : ''
    const rawCwd = typeof execMeta.cwd === 'string' ? execMeta.cwd : preview.worktreePath
    if (!executable) {
      throw new BoardDomainError('PREVIEW_COMMAND_FORBIDDEN', 'cli_or_api runner requires executable', 403)
    }
    const baseArgs = Array.isArray(execMeta.baseArgs)
      ? execMeta.baseArgs.map((a) => String(a))
      : []
    const allowedRoots = previewManager.getAllowedRootsForTask(preview.taskId).projectAndWorktreeRoots
    const validatedCmd = validateCliPreviewCommand({
      executable,
      baseArgs,
      cwd: rawCwd,
      allowedRoots,
    })
    const result = await executeCliRunner({
      executable: validatedCmd.executable,
      baseArgs: validatedCmd.baseArgs,
      schema: preview.runnerSchema,
      input:
        body.input && typeof body.input === 'object' && !Array.isArray(body.input)
          ? (body.input as Record<string, unknown>)
          : {},
      cwd: validatedCmd.cwd,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      maxOutputBytes: typeof body.maxOutputBytes === 'number' ? body.maxOutputBytes : undefined,
    })
    sendJson(res, 200, { ok: true, result })
    return true
  }

  // ── Testing Verdicts, Pre-flight & Finalize ────────────────────────────────
  const verdictMatch = /^\/tasks\/([^/]+)\/testing\/verdict$/.exec(subPath)
  if (method === 'POST' && verdictMatch?.[1]) {
    const taskId = safeDecodeParam(verdictMatch[1])
    const body = await readJsonBody(req)
    const result = submitTestingVerdict(store, {
      taskId,
      verdict: String(body.verdict ?? '') as TestingVerdictKind,
      items: Array.isArray(body.items) ? (body.items as TaskAcceptanceItem[]) : [],
      note: typeof body.note === 'string' ? body.note : undefined,
      attachments: Array.isArray(body.attachments) ? (body.attachments as string[]) : undefined,
      device: typeof body.device === 'string' ? body.device : undefined,
      viewport: typeof body.viewport === 'string' ? body.viewport : undefined,
      round: typeof body.round === 'number' ? body.round : undefined,
      artifactHash: typeof body.artifactHash === 'string' ? body.artifactHash : null,
      bundleRootSha256: typeof body.bundleRootSha256 === 'string' ? body.bundleRootSha256 : null,
      actor: typeof body.actor === 'string' ? body.actor : undefined,
      dshHome: deps.dshHome,
    })
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const preflightMatch = /^\/tasks\/([^/]+)\/preflight$/.exec(subPath)
  if (method === 'POST' && preflightMatch?.[1]) {
    const taskId = safeDecodeParam(preflightMatch[1])
    const body = await readJsonBody(req)
    const bound = resolveDbBoundSlice3Worktree(store, taskId, body.worktreePath)
    if (body.mode !== undefined && body.mode !== 'local_merge' && body.mode !== 'pr_open') {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid preflight mode "${String(body.mode)}". Allowed values: local_merge, pr_open`,
        400,
      )
    }
    const report = runPreflightChecks(store, {
      taskId,
      mode: body.mode === 'pr_open' ? 'pr_open' : 'local_merge',
      worktreePath: bound.worktreePath,
      branchName: typeof body.branchName === 'string' ? body.branchName : bound.branchName,
      baseBranch: typeof body.baseBranch === 'string' ? body.baseBranch : undefined,
      remoteName: typeof body.remoteName === 'string' ? body.remoteName : undefined,
      chosenBaseline:
        body.chosenBaseline === 'origin_base' || body.chosenBaseline === 'local_head'
          ? (body.chosenBaseline as PreflightBaselineChoice)
          : undefined,
      expectedArtifactHash:
        typeof body.expectedArtifactHash === 'string'
          ? body.expectedArtifactHash
          : bound.lastArtifactHash ?? undefined,
      artifactPaths: Array.isArray(body.artifactPaths) ? (body.artifactPaths as string[]) : undefined,
      bindTargetBaseRef: body.bindTargetBaseRef === true,
    })
    sendJson(res, 200, { ok: true, report })
    return true
  }

  const finalizeMatch = /^\/tasks\/([^/]+)\/finalize$/.exec(subPath)
  if (method === 'POST' && finalizeMatch?.[1]) {
    const taskId = safeDecodeParam(finalizeMatch[1])
    const body = await readJsonBody(req)
    const bound = resolveDbBoundSlice3Worktree(store, taskId, body.worktreePath)
    if (
      body.mode !== undefined &&
      body.mode !== 'local_merge' &&
      body.mode !== 'pr_open' &&
      body.mode !== 'cancelled'
    ) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid finalize mode "${String(body.mode)}". Allowed values: local_merge, pr_open, cancelled`,
        400,
      )
    }
    const mode =
      body.mode === 'pr_open' || body.mode === 'cancelled' ? body.mode : 'local_merge'
    const result = await finalizeTaskAndCleanup(
      { store, previewManager, outboxWorker, dshHome: deps.dshHome },
      {
        taskId,
        mode,
        worktreePath: bound.worktreePath,
        branchName: typeof body.branchName === 'string' ? body.branchName : bound.branchName,
        baseBranch: typeof body.baseBranch === 'string' ? body.baseBranch : undefined,
        remoteName: typeof body.remoteName === 'string' ? body.remoteName : undefined,
        chosenBaseline:
          body.chosenBaseline === 'origin_base' || body.chosenBaseline === 'local_head'
            ? (body.chosenBaseline as PreflightBaselineChoice)
            : undefined,
        expectedArtifactHash:
          typeof body.expectedArtifactHash === 'string'
            ? body.expectedArtifactHash
            : bound.lastArtifactHash ?? undefined,
        artifactPaths: Array.isArray(body.artifactPaths)
          ? (body.artifactPaths as string[])
          : undefined,
        forcePush: body.forcePush === true,
        screenshots: Array.isArray(body.screenshots)
          ? (body.screenshots as HostProbeScreenshot[])
          : undefined,
        prUrl: typeof body.prUrl === 'string' ? body.prUrl : undefined,
      },
    )
    if (
      result.worktreeCleanupStatus === 'removed' ||
      result.worktreeCleanupStatus === 'already_absent'
    ) {
      deleteTaskWorktreeRecord(store, taskId)
    }
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  // ── Pending Cleanups ───────────────────────────────────────────────────────
  if (method === 'GET' && subPath === '/cleanups/pending') {
    sendJson(res, 200, { ok: true, items: listPendingCleanups(store) })
    return true
  }

  if (method === 'POST' && subPath === '/cleanups/reclaim') {
    const result = reclaimPendingCleanups(store, { dshHome: deps.dshHome })
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  return false
}
