import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HarnessPool } from './harness-pool.js'
import { buildBlindReviewPacket, runMechanicalGate } from './mechanical-gate.js'
import {
  buildTestFingerprintPayload,
  type MemoryOutboxWorker,
} from './memory-outbox-worker.js'
import { bindProjectDirectory, probeProjectDirectory, resolveCanonicalPath } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import {
  createSubstep,
  getTaskWorktree,
  listSubsteps,
  markSubstepIntegrated,
  recordTaskFailureAttempt,
  resetTaskCircuitBreaker,
  updateTaskWorktreeHash,
  upsertTaskWorktree,
} from './store-slice2.js'
import { createTaskWorktree } from './worktree-manager.js'
import {
  BoardDomainError,
  COMPLETE_RUN_OUTCOMES,
  TASK_RUN_ROLES,
  isCompleteRunOutcome,
  isTaskRunRole,
  type HostProbeScreenshot,
  type MemoryOutboxStatus,
  type NodeConnState,
  type NodeLoadState,
  type TaskSubstepKind,
  type TaskSubstepMode,
  type TestBaselineCounts,
} from './types.js'

export interface ControlRouteDeps {
  store: TaskBoardStore
  harnessPool: HarnessPool
  outboxWorker: MemoryOutboxWorker
  dshHome?: string
  allowedWorkspaceRoots?: readonly string[]
  getOrchestrator?: () => { getStatus: () => unknown; retryTask: (taskId: string) => { scheduled: boolean; reason: string } } | null
  safeDecodeParam: (raw: string) => string
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>
}

function normPathCmp(p: string): string {
  const c = resolveCanonicalPath(p)
  return process.platform === 'win32' ? c.toLowerCase() : c
}

function resolveDbBoundWorktreePath(
  store: TaskBoardStore,
  taskId: string,
  requestedPath: unknown,
): string | undefined {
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
    return savedWt.worktreePath
  }
  return savedWt?.worktreePath
}

/**
 * Handles Slice 2 control-plane routes (pool heartbeat, project binding, substeps,
 * strict offline stop-line dispatch, mechanical gate & blind review packet, memory outbox).
 * Returns `true` if the route was handled, `false` to fall through to 404.
 */
export async function handleControlPlaneRoute(
  deps: ControlRouteDeps,
  method: string,
  subPath: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { store, harnessPool, outboxWorker, safeDecodeParam, sendJson, readJsonBody } = deps

  // ── Orchestrator Status & Retry ───────────────────────────────────────────
  if (method === 'GET' && subPath === '/orchestrator/status') {
    const orch = deps.getOrchestrator?.() ?? null
    sendJson(res, 200, {
      ok: true,
      orchestrator: orch ? orch.getStatus() : { attached: false, activeTurnCount: 0, activeTurns: [] },
    })
    return true
  }

  const orchRetryMatch = /^\/tasks\/([^/]+)\/orchestrate\/retry$/.exec(subPath)
  if (method === 'POST' && orchRetryMatch?.[1]) {
    const taskId = safeDecodeParam(orchRetryMatch[1])
    const orch = deps.getOrchestrator?.() ?? null
    if (!orch) {
      sendJson(res, 503, { ok: false, error: 'Native DSH orchestrator is not attached' })
      return true
    }
    const result = orch.retryTask(taskId)
    sendJson(res, result.scheduled ? 202 : 409, { ok: result.scheduled, ...result })
    return true
  }

  // ── Harness Pool ───────────────────────────────────────────────────────────
  if (method === 'GET' && subPath === '/pool/summary') {
    const reqCaps = (url.searchParams.get('requiredCapabilities') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    sendJson(res, 200, { ok: true, summary: harnessPool.getPoolSummary(reqCaps) })
    return true
  }

  if (method === 'POST' && subPath === '/nodes/sweep') {
    const result = harnessPool.sweepStaleHeartbeats()
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const nodeHeartbeatMatch = /^\/nodes\/([^/]+)\/heartbeat$/.exec(subPath)
  if (method === 'POST' && nodeHeartbeatMatch?.[1]) {
    const nodeId = safeDecodeParam(nodeHeartbeatMatch[1])
    const body = await readJsonBody(req)
    const result = harnessPool.recordHeartbeat(nodeId, {
      connState: typeof body.connState === 'string' ? (body.connState as NodeConnState) : undefined,
      loadState: typeof body.loadState === 'string' ? (body.loadState as NodeLoadState) : undefined,
      errorReason:
        typeof body.errorReason === 'string'
          ? body.errorReason
          : body.errorReason === null
            ? null
            : undefined,
      verifiedCapabilities: Array.isArray(body.verifiedCapabilities)
        ? (body.verifiedCapabilities as string[])
        : undefined,
      maxConcurrency: typeof body.maxConcurrency === 'number' ? body.maxConcurrency : undefined,
    })
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const nodeProbeMatch = /^\/nodes\/([^/]+)\/probe$/.exec(subPath)
  if (method === 'POST' && nodeProbeMatch?.[1]) {
    const nodeId = safeDecodeParam(nodeProbeMatch[1])
    const result = await harnessPool.probeNode(nodeId)
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  // ── Project Directory Probe & Bind ─────────────────────────────────────────
  if (method === 'POST' && subPath === '/projects/probe') {
    const body = await readJsonBody(req)
    const probe = probeProjectDirectory(String(body.rootPath ?? ''), {
      createIfMissing: body.createIfMissing === true,
      allowedWorkspaceRoots: deps.allowedWorkspaceRoots,
      dshHome: deps.dshHome,
    })
    sendJson(res, 200, { ok: true, probe })
    return true
  }

  if (method === 'POST' && subPath === '/projects/bind') {
    const body = await readJsonBody(req)
    const bound = bindProjectDirectory(store, {
      id: typeof body.id === 'string' ? body.id : undefined,
      name: String(body.name ?? ''),
      rootPath: String(body.rootPath ?? ''),
      createIfMissing: body.createIfMissing === true,
      allowedWorkspaceRoots: deps.allowedWorkspaceRoots,
      dshHome: deps.dshHome,
    })
    sendJson(res, 201, { ok: true, ...bound })
    return true
  }

  // ── Task Dispatch / Reassign / Substeps / Gate ─────────────────────────────
  const taskSubstepsMatch = /^\/tasks\/([^/]+)\/substeps$/.exec(subPath)
  if (taskSubstepsMatch?.[1]) {
    const taskId = safeDecodeParam(taskSubstepsMatch[1])
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, substeps: listSubsteps(store, taskId) })
      return true
    }
    if (method === 'POST') {
      const body = await readJsonBody(req)
      const substep = createSubstep(store, {
        id: typeof body.id === 'string' ? body.id : undefined,
        taskId,
        parentSubstepId:
          typeof body.parentSubstepId === 'string' ? body.parentSubstepId : undefined,
        title: String(body.title ?? ''),
        mode: (body.mode === 'parallel' ? 'parallel' : 'serial') as TaskSubstepMode,
        kind: (typeof body.kind === 'string' ? body.kind : 'write_code') as TaskSubstepKind,
        allowedPaths: Array.isArray(body.allowedPaths) ? (body.allowedPaths as string[]) : undefined,
        dependsOnSubstepIds: Array.isArray(body.dependsOnSubstepIds)
          ? (body.dependsOnSubstepIds as string[])
          : undefined,
        worktreePath: typeof body.worktreePath === 'string' ? body.worktreePath : undefined,
        branchName: typeof body.branchName === 'string' ? body.branchName : undefined,
        baseHeadSha: typeof body.baseHeadSha === 'string' ? body.baseHeadSha : undefined,
      })
      sendJson(res, 201, { ok: true, substep })
      return true
    }
  }

  const integrateMatch = /^\/tasks\/([^/]+)\/substeps\/([^/]+)\/integrate$/.exec(subPath)
  if (method === 'POST' && integrateMatch?.[2]) {
    const substepId = safeDecodeParam(integrateMatch[2])
    const body = await readJsonBody(req)
    const result = markSubstepIntegrated(
      store,
      substepId,
      typeof body.integratedHeadSha === 'string' ? body.integratedHeadSha : undefined,
    )
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const dispatchMatch = /^\/tasks\/([^/]+)\/dispatch$/.exec(subPath)
  if (method === 'POST' && dispatchMatch?.[1]) {
    const taskId = safeDecodeParam(dispatchMatch[1])
    const body = await readJsonBody(req)
    const task = harnessPool.dispatchOrClaimTask({
      taskId,
      nodeId: String(body.nodeId ?? ''),
      expectedSpecVersion: Number(body.expectedSpecVersion),
      requiredCapabilities: Array.isArray(body.requiredCapabilities)
        ? (body.requiredCapabilities as string[])
        : undefined,
    })
    sendJson(res, 200, { ok: true, task })
    return true
  }

  const stopOfflineMatch = /^\/tasks\/([^/]+)\/stop-offline$/.exec(subPath)
  if (method === 'POST' && stopOfflineMatch?.[1]) {
    const taskId = safeDecodeParam(stopOfflineMatch[1])
    const body = await readJsonBody(req)
    const task = store.markStoppedOffline(
      taskId,
      String(body.nodeId ?? ''),
      String(body.reason ?? ''),
    )
    sendJson(res, 200, { ok: true, task })
    return true
  }

  const reassignMatch = /^\/tasks\/([^/]+)\/reassign$/.exec(subPath)
  if (method === 'POST' && reassignMatch?.[1]) {
    const taskId = safeDecodeParam(reassignMatch[1])
    const body = await readJsonBody(req)
    const result = harnessPool.reassignTask({
      taskId,
      newNodeId: String(body.newNodeId ?? ''),
      requiredCapabilities: Array.isArray(body.requiredCapabilities)
        ? (body.requiredCapabilities as string[])
        : undefined,
      forbidNodeIds: Array.isArray(body.forbidNodeIds)
        ? (body.forbidNodeIds as string[])
        : undefined,
    })
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const worktreeMatch = /^\/tasks\/([^/]+)\/worktree$/.exec(subPath)
  if (method === 'POST' && worktreeMatch?.[1]) {
    const taskId = safeDecodeParam(worktreeMatch[1])
    const task = store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
      return true
    }
    const project = store.getProject(task.projectId)
    if (!project) {
      sendJson(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        error: `Project "${task.projectId}" not found`,
      })
      return true
    }
    const body = await readJsonBody(req)
    const worktree = createTaskWorktree({
      projectRoot: project.rootPath,
      projectId: project.id,
      taskId: task.id,
      baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
      dshHome: deps.dshHome,
      substepId: typeof body.substepId === 'string' ? body.substepId : undefined,
    })
    if (!body.substepId) {
      upsertTaskWorktree(store, {
        taskId: task.id,
        projectId: project.id,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        baseHeadSha: worktree.baseHeadSha,
      })
    }
    store.writeControlTx((_db, emit) => {
      emit({
        type: 'task.worktree_created',
        projectId: project.id,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          worktreePath: worktree.worktreePath,
          branchName: worktree.branchName,
          baseHeadSha: worktree.baseHeadSha,
          mainDirtyCount: worktree.mainDirtyCount,
          dirtyWarning: worktree.dirtyWarning,
        },
      })
    })
    sendJson(res, 201, { ok: true, worktree })
    return true
  }

  const runsMatch = /^\/tasks\/([^/]+)\/runs$/.exec(subPath)
  if (method === 'POST' && runsMatch?.[1]) {
    const taskId = safeDecodeParam(runsMatch[1])
    const task = store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
      return true
    }
    const body = await readJsonBody(req)
    const rawRole = body.role === undefined ? 'implement' : body.role
    if (!isTaskRunRole(rawRole)) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid run role "${String(rawRole)}". Allowed values: ${TASK_RUN_ROLES.join(', ')}`,
        400,
      )
    }
    const run = store.registerRun({
      id: typeof body.id === 'string' ? body.id : undefined,
      taskId,
      specVersion: typeof body.specVersion === 'number' ? body.specVersion : task.specVersion,
      role: rawRole,
      nodeId: String(body.nodeId ?? ''),
      sessionId: String(body.sessionId ?? ''),
      implementerSessionId:
        typeof body.implementerSessionId === 'string' ? body.implementerSessionId : undefined,
    })
    sendJson(res, 201, { ok: true, run })
    return true
  }

  const runCompleteMatch = /^\/tasks\/([^/]+)\/runs\/([^/]+)\/complete$/.exec(subPath)
  if (method === 'POST' && runCompleteMatch?.[1] && runCompleteMatch?.[2]) {
    const taskId = safeDecodeParam(runCompleteMatch[1])
    const runId = safeDecodeParam(runCompleteMatch[2])
    const existingRun = store.getRun(runId)
    if (!existingRun || existingRun.taskId !== taskId) {
      sendJson(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        error: `Run "${runId}" not found on task "${taskId}"`,
      })
      return true
    }
    const body = await readJsonBody(req)
    if (typeof body.submittedSpecVersion !== 'number' || !Number.isFinite(body.submittedSpecVersion)) {
      throw new BoardDomainError('INVALID_INPUT', 'submittedSpecVersion must be a finite number', 400)
    }
    const rawOutcome = body.outcome === undefined ? 'accepted' : body.outcome
    if (!isCompleteRunOutcome(rawOutcome)) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Invalid run outcome "${String(rawOutcome)}". Allowed values: ${COMPLETE_RUN_OUTCOMES.join(', ')}`,
        400,
      )
    }
    const result = store.completeRun({
      runId,
      submittedSpecVersion: body.submittedSpecVersion,
      outcome: rawOutcome,
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      artifactHash: typeof body.artifactHash === 'string' ? body.artifactHash : undefined,
    })
    sendJson(res, 200, { ok: true, ...result })
    return true
  }

  const gateMatch = /^\/tasks\/([^/]+)\/gate\/evaluate$/.exec(subPath)
  if (method === 'POST' && gateMatch?.[1]) {
    const taskId = safeDecodeParam(gateMatch[1])
    const task = store.getTask(taskId)
    if (!task) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
      return true
    }
    const body = await readJsonBody(req)
    const dbWorktreePath = resolveDbBoundWorktreePath(store, taskId, body.worktreePath)
    const gate = runMechanicalGate({
      worktreePath: dbWorktreePath,
      baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
      targetBaseRef: typeof body.targetBaseRef === 'string' ? body.targetBaseRef : undefined,
      changedPaths: Array.isArray(body.changedPaths) ? (body.changedPaths as string[]) : undefined,
      allowedPaths: Array.isArray(body.allowedPaths) ? (body.allowedPaths as string[]) : undefined,
      artifactPaths: Array.isArray(body.artifactPaths) ? (body.artifactPaths as string[]) : undefined,
      baseline: body.baseline as TestBaselineCounts | undefined,
      currentTests: body.currentTests as TestBaselineCounts | undefined,
      addedDiffText: typeof body.addedDiffText === 'string' ? body.addedDiffText : undefined,
    })

    if (gate.artifactHash) {
      updateTaskWorktreeHash(store, taskId, gate.artifactHash)
    }

    let circuitBreaker = null
    if (!gate.passed && typeof body.rawFailureLog === 'string') {
      circuitBreaker = recordTaskFailureAttempt(store, {
        taskId,
        rawFailureLog: body.rawFailureLog,
        diffHash: gate.artifactHash,
        previousDiffHash: typeof body.previousDiffHash === 'string' ? body.previousDiffHash : null,
      }).evaluation
    } else if (gate.passed) {
      resetTaskCircuitBreaker(store, taskId)
    }

    const reviewPacket = buildBlindReviewPacket({
      task: store.getTask(taskId) ?? task,
      gateResult: gate,
      screenshots: Array.isArray(body.screenshots)
        ? (body.screenshots as HostProbeScreenshot[])
        : undefined,
    })

    store.writeControlTx((_db, emit) => {
      emit({
        type: 'task.gate_evaluated',
        projectId: task.projectId,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          passed: gate.passed,
          pathPolicyStatus: gate.pathPolicy.status,
          violationCount: gate.violations.length,
          artifactHash: gate.artifactHash,
        },
      })
    })

    sendJson(res, 200, { ok: true, gate, circuitBreaker, reviewPacket })
    return true
  }

  // ── Memory Outbox ──────────────────────────────────────────────────────────
  if (method === 'GET' && subPath === '/outbox') {
    const statusParam = url.searchParams.get('status')
    const status =
      statusParam === 'pending' || statusParam === 'sent' || statusParam === 'failed'
        ? (statusParam as MemoryOutboxStatus)
        : undefined
    sendJson(res, 200, { ok: true, items: outboxWorker.listOutbox(status) })
    return true
  }

  if (method === 'POST' && subPath === '/outbox/flush') {
    const report = await outboxWorker.flushOnce()
    sendJson(res, 200, { ok: true, report })
    return true
  }

  if (method === 'POST' && subPath === '/outbox/test-fingerprint') {
    const body = await readJsonBody(req)
    const payload = buildTestFingerprintPayload({
      taskId: String(body.taskId ?? ''),
      specVersion: Number(body.specVersion ?? 0),
      files: Array.isArray(body.files)
        ? (body.files as Array<{ path: string; contentHash: string }>)
        : [],
      baseline: (body.baseline as TestBaselineCounts) ?? { passed: 0, skipped: 0, failed: 0 },
    })
    const item = outboxWorker.enqueue({
      taskId: String(body.taskId ?? ''),
      specVersion: Number(body.specVersion ?? 0),
      kind: 'test_fingerprint',
      payload,
    })
    sendJson(res, 201, { ok: true, item })
    return true
  }

  if (method === 'POST' && subPath === '/outbox/requeue') {
    const body = await readJsonBody(req)
    const count = outboxWorker.requeueFailed(typeof body.id === 'number' ? body.id : undefined)
    outboxWorker.nudge()
    sendJson(res, 200, { ok: true, requeued: count })
    return true
  }

  return false
}
