import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_TOKEN_HEADER,
  createAgentToken,
  createLocalAgentMiddleware,
  isLoopbackHostname,
  removeRuntimeInfoIfOwned,
  writeRuntimeInfo,
} from './agent-bridge-auth.js'
import { HarnessPool } from './harness-pool.js'
import {
  DshModelDiscovery,
  type DshAgentDefaultModelLike,
  type DshLlmLike,
} from './dsh-model-discovery.js'
import {
  DshSessionOrchestrator,
  type DshFileUploadsLike,
  type DshSessionControllerLike,
  type DshWorkspaceRegistryLike,
} from './dsh-session-orchestrator.js'
import type { DshAttachmentsLike } from './http-routes-attachments.js'
import {
  admitControlRequest,
  admitOwnerRequest,
  createTaskBoardHttpHandler,
  isOwnerPeer,
  normalizeApiPrefix,
  safeDecodeParam,
  type DshConnectionLike,
  type DshWebServerLike,
} from './http-routes.js'
import { MemoryOutboxWorker } from './memory-outbox-worker.js'
import { reclaimPendingCleanups } from './preflight-merge.js'
import { PreviewManager } from './preview-manager.js'
import { createPreviewSandboxMiddleware, type WebServerRequestMiddleware } from './preview-sandbox-proxy.js'
import { TaskBoardEventBus } from './sse-bus.js'
import {
  createApprovalLedger,
  createEstopStore,
  type SqliteApprovalLedger,
  type SqliteEstopStore,
} from './store-approvals.js'
import { cleanupExpiredStagedAttachments } from './store-attachments.js'
import { TaskBoardStore } from './store.js'

export interface TaskBoardPluginConfig {
  dbPath?: string
  dshHome?: string
  apiPrefix?: string
  sseHeartbeatMs?: number
  nodeHeartbeatTimeoutMs?: number
  nodeSweepIntervalMs?: number
  memoryEndpoint?: string
  outboxIntervalMs?: number
  autoStartWorkers?: boolean
  publicUrl?: string
  maxActivePreviews?: number
  previewIdleTimeoutMs?: number
  enableDesktopSubdomain?: boolean
  reclaimOnStart?: boolean
  enableAutoOrchestrator?: boolean
  orchestratorTurnTimeoutMs?: number
  allowedWorkspaceRoots?: string[]
}

export interface DshLoggerLike {
  error?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  info?: (...args: unknown[]) => void
}

export interface TaskBoardServiceHandle {
  readonly store: TaskBoardStore
  readonly bus: TaskBoardEventBus
  readonly harnessPool: HarnessPool
  readonly outboxWorker: MemoryOutboxWorker
  readonly previewManager: PreviewManager
  readonly approvalLedger: SqliteApprovalLedger
  readonly estopStore: SqliteEstopStore
  readonly apiPrefix: string
  getOrchestrator?: () => DshSessionOrchestrator | null
}

export interface DshCordisContext {
  taskBoard?: TaskBoardServiceHandle
  approvalLedger?: SqliteApprovalLedger
  estopStore?: SqliteEstopStore
  connection?: DshConnectionLike
  webServer?: DshWebServerLike
  llm?: DshLlmLike
  agentDefaultModel?: DshAgentDefaultModelLike
  sessionController?: DshSessionControllerLike
  workspaceRegistry?: DshWorkspaceRegistryLike
  fileUploads?: DshFileUploadsLike
  attachments?: DshAttachmentsLike
  get?: (name: string) => unknown
  logger?: ((scope?: string) => DshLoggerLike) | DshLoggerLike
  provide?: (name: string, value: unknown) => void
  inject: (deps: string[], callback: (subCtx: DshCordisContext) => void) => void
  on?: (event: string, listener: (...args: any[]) => unknown) => () => void
  effect?: (factory: () => () => void) => void
}

export const name = 'dsh-task-board'

/**
 * DSH 0.3.x Cordis plugin entry.
 *
 * Red-line invariants enforced:
 * - NO top-level `export const inject` (optional web services are lazily injected inside `apply`).
 * - Injects `['connection', 'connection.authentication', 'webServer']` per Slice 0 `0.3.0-rc.1`
 *   empirical verification so `subCtx.connection.admit()` never throws missing `connection.authentication`.
 * - Every route, SSE subscriber, and SQLite connection is bound to reversible `effect()` disposers.
 */
export function apply(ctx: DshCordisContext, config: TaskBoardPluginConfig = {}): void {
  const apiPrefix = normalizeApiPrefix(config.apiPrefix)
  const store = new TaskBoardStore({
    dbPath: config.dbPath,
    dshHome: config.dshHome,
  })
  const bus = new TaskBoardEventBus(store, {
    heartbeatMs: config.sseHeartbeatMs,
  })
  const harnessPool = new HarnessPool(store, {
    heartbeatTimeoutMs: config.nodeHeartbeatTimeoutMs,
    sweepIntervalMs: config.nodeSweepIntervalMs,
  })
  const outboxWorker = new MemoryOutboxWorker(store, {
    endpoint: config.memoryEndpoint,
    intervalMs: config.outboxIntervalMs,
  })
  const previewManager = new PreviewManager(store, {
    dshHome: config.dshHome,
    apiPrefix,
    publicUrl: config.publicUrl,
    maxActivePreviews: config.maxActivePreviews,
    idleTimeoutMs: config.previewIdleTimeoutMs,
    enableDesktopSubdomain: config.enableDesktopSubdomain,
  })
  const approvalLedger = createApprovalLedger(store)
  const estopStore = createEstopStore(store)
  const loggerObj: DshLoggerLike | undefined =
    typeof ctx.logger === 'function' ? ctx.logger('dsh-task-board') : ctx.logger

  // Invariant A4: recover any orphan executing approvals to terminal 'uncertain' + latch E-Stop on startup
  try {
    const recovered = approvalLedger.recoverOrphanExecutions()
    if (recovered.length > 0) {
      loggerObj?.warn?.(
        `dsh-task-board: recovered ${recovered.length} orphan executing approval(s) to terminal uncertain state`,
      )
    }
  } catch (err) {
    loggerObj?.error?.('dsh-task-board: startup approval recovery failed:', err)
  }

  let activeModelDiscovery: DshModelDiscovery | null = null
  let activeOrchestrator: DshSessionOrchestrator | null = null
  let activeFileUploads: DshFileUploadsLike | undefined
  let activeAttachmentsSvc: DshAttachmentsLike | undefined
  let attachmentPruneTimer: ReturnType<typeof setInterval> | null = null

  const service: TaskBoardServiceHandle = {
    store,
    bus,
    harnessPool,
    outboxWorker,
    previewManager,
    approvalLedger,
    estopStore,
    apiPrefix,
    getOrchestrator: () => activeOrchestrator,
  }

  if (config.autoStartWorkers !== false) {
    harnessPool.start()
    outboxWorker.start(bus)
    previewManager.start()
    attachmentPruneTimer = setInterval(() => {
      try {
        cleanupExpiredStagedAttachments(store, { dshHome: config.dshHome })
      } catch {
        // Non-fatal periodic cleanup
      }
    }, 60 * 60 * 1000)
    attachmentPruneTimer.unref?.()
    if (config.reclaimOnStart !== false) {
      void previewManager.reclaimOrphanPreviews().catch(() => {})
      setImmediate(() => {
        try {
          reclaimPendingCleanups(store, { dshHome: config.dshHome })
          cleanupExpiredStagedAttachments(store, { dshHome: config.dshHome })
        } catch {
          // Non-fatal on startup
        }
      })
    }
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('approvalLedger', approvalLedger)
    ctx.provide('estopStore', estopStore)
    ctx.provide('taskBoard', service)
  } else {
    ctx.approvalLedger = approvalLedger
    ctx.estopStore = estopStore
    ctx.taskBoard = service
  }

  ctx.effect?.(() => () => {
    if (attachmentPruneTimer) {
      clearInterval(attachmentPruneTimer)
      attachmentPruneTimer = null
    }
    activeOrchestrator?.stop()
    activeOrchestrator = null
    activeModelDiscovery?.stopHeartbeat()
    activeModelDiscovery = null
    harnessPool.stop()
    outboxWorker.stop()
    void previewManager.stop()
    bus.disposeAll()
    store.close()
  })

  // Lazily inject optional DSH 0.4.x fileUploads & attachments services
  ctx.inject(['fileUploads'], (fuCtx) => {
    try {
      const svc = (fuCtx.get?.('fileUploads') ?? fuCtx.fileUploads) as DshFileUploadsLike | undefined
      if (svc) activeFileUploads = svc
      fuCtx.effect?.(() => () => {
        if (activeFileUploads === svc) activeFileUploads = undefined
      })
    } catch {
      // Optional service unavailable
    }
  })
  ctx.inject(['attachments'], (attCtx) => {
    try {
      const svc = (attCtx.get?.('attachments') ?? attCtx.attachments) as DshAttachmentsLike | undefined
      if (svc) activeAttachmentsSvc = svc
      attCtx.effect?.(() => () => {
        if (activeAttachmentsSvc === svc) activeAttachmentsSvc = undefined
      })
    } catch {
      // Optional service unavailable
    }
  })

  if (config.enableAutoOrchestrator !== false) {
    const resolveService = <T>(localCtx: DshCordisContext, key: string): T | undefined => {
      try {
        const gLocal = localCtx.get?.(key)
        if (gLocal) return gLocal as T
      } catch {
        // Cordis throws if reading uninjected service on some strict contexts
      }
      try {
        const gRoot = ctx.get?.(key)
        if (gRoot) return gRoot as T
      } catch {
        // ignore
      }
      try {
        const fromLocal = (localCtx as unknown as Record<string, unknown>)[key]
        if (fromLocal) return fromLocal as T
      } catch {
        // Cordis 4.2 strict proxy throws `cannot get property "<key>" without inject`
      }
      try {
        const fromRoot = (ctx as unknown as Record<string, unknown>)[key]
        if (fromRoot) return fromRoot as T
      } catch {
        // Cordis 4.2 strict proxy throws `cannot get property "<key>" without inject`
      }
      return undefined
    }

    const startDiscovery = (llmCtx: DshCordisContext) => {
      if (activeModelDiscovery) return
      try {
        const llm = resolveService<DshLlmLike>(llmCtx, 'llm')
        if (!llm) return
        const discovery = new DshModelDiscovery({
          store,
          llm,
          getAgentDefaultModel: () =>
            resolveService<DshAgentDefaultModelLike>(llmCtx, 'agentDefaultModel'),
          logger: loggerObj,
        })
        activeModelDiscovery = discovery
        discovery.startHeartbeat(
          config.nodeHeartbeatTimeoutMs
            ? Math.max(1_000, Math.floor(config.nodeHeartbeatTimeoutMs / 3))
            : 15_000,
        )
        void discovery.syncModels().catch((err) => {
          loggerObj?.warn?.('dsh-task-board: initial model sync failed:', err)
        })
        const offAdapters =
          typeof llmCtx.on === 'function'
            ? llmCtx.on('llm/adapters-updated', () => {
                void discovery.syncModels().catch(() => {})
              })
            : undefined
        llmCtx.effect?.(() => () => {
          offAdapters?.()
          discovery.stopHeartbeat()
          if (activeModelDiscovery === discovery) activeModelDiscovery = null
        })
      } catch (err) {
        loggerObj?.error?.('dsh-task-board: startDiscovery failed:', err)
      }
    }

    const startOrchestrator = (scCtx: DshCordisContext) => {
      if (activeOrchestrator) return
      try {
        const sc = resolveService<DshSessionControllerLike>(scCtx, 'sessionController')
        if (!sc) return
        const wsReg = resolveService<DshWorkspaceRegistryLike>(scCtx, 'workspaceRegistry')
        const orchestrator = new DshSessionOrchestrator({
          store,
          bus,
          harnessPool,
          previewManager,
          sessionController: sc,
          workspaceRegistry: wsReg,
          getFileUploads: () => activeFileUploads ?? resolveService<DshFileUploadsLike>(scCtx, 'fileUploads'),
          getModelDiscovery: () => activeModelDiscovery,
          dshHome: config.dshHome,
          turnTimeoutMs: config.orchestratorTurnTimeoutMs,
          logger: loggerObj,
        })
        activeOrchestrator = orchestrator
        orchestrator.start()
        scCtx.effect?.(() => () => {
          orchestrator.stop()
          if (activeOrchestrator === orchestrator) activeOrchestrator = null
        })
      } catch (err) {
        loggerObj?.error?.('dsh-task-board: startOrchestrator failed:', err)
      }
    }

    ctx.inject(['llm'], startDiscovery)
    ctx.inject(['sessionController'], startOrchestrator)
    // Also retry inside a microtask in case Cordis mounted services without firing a second inject callback
    queueMicrotask(() => {
      try {
        if (!activeModelDiscovery) startDiscovery(ctx)
        if (!activeOrchestrator) startOrchestrator(ctx)
      } catch {
        // non-fatal
      }
    })
  }

  ctx.inject(['connection', 'connection.authentication', 'webServer'], (subCtx) => {
    const webServer = subCtx.webServer
    if (!webServer) return
    const agentToken = createAgentToken()
    const resolvedDshHome = (config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')).trim()
    const rawHost = typeof webServer.host === 'string' ? webServer.host.trim() : ''
    const isLanHost = Boolean(rawHost) && !isLoopbackHostname(rawHost)

    const sandboxMiddleware = createPreviewSandboxMiddleware({
      previewManager,
      apiPrefix,
    })
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      previewManager,
      dshHome: config.dshHome,
      allowedWorkspaceRoots: config.allowedWorkspaceRoots,
      connection: subCtx.connection,
      apiPrefix,
      agentToken,
      allowAgentToken: !isLanHost,
      getAttachmentsService: () => activeAttachmentsSvc,
      getOrchestrator: () => activeOrchestrator,
    })
    const localAgentHandler = isLanHost
      ? createTaskBoardHttpHandler({
          store,
          bus,
          harnessPool,
          outboxWorker,
          previewManager,
          dshHome: config.dshHome,
          allowedWorkspaceRoots: config.allowedWorkspaceRoots,
          connection: subCtx.connection,
          apiPrefix,
          agentToken,
          allowAgentToken: true,
          getAttachmentsService: () => activeAttachmentsSvc,
          getOrchestrator: () => activeOrchestrator,
        })
      : handler
    const localAgentMiddleware = createLocalAgentMiddleware({
      apiPrefix,
      expectedToken: agentToken,
      handler: localAgentHandler,
    })

    const disposeSandbox =
      typeof subCtx.on === 'function'
        ? subCtx.on('webserver/request', async (req, res, next) => {
            await sandboxMiddleware(req, res, async () => {
              if (isLanHost) {
                if (req.headers[AGENT_TOKEN_HEADER] !== undefined) {
                  res.writeHead(403, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                  })
                  res.end(
                    JSON.stringify({
                      ok: false,
                      code: 'FORBIDDEN_NON_OWNER',
                      error: 'Local agent token is rejected on non-loopback listener',
                    }),
                  )
                  return
                }
                await next()
                return
              }
              await localAgentMiddleware(req, res, next)
            })
          })
        : undefined
    const disposeRoute = webServer.register({
      kind: 'prefix',
      path: apiPrefix,
      auth: 'required',
      handler: (req, res, peer) => handler(req, res, peer),
    })

    let runtimeFilePath: string | null = null
    let portAttempts = 0
    let portTimer: ReturnType<typeof setTimeout> | null = null
    let localAgentServer: http.Server | null = null

    const writeRuntimeForLoopback = (port: number) => {
      try {
        runtimeFilePath = writeRuntimeInfo({
          version: 1,
          pid: process.pid,
          host: '127.0.0.1',
          port,
          apiPrefix,
          agentToken,
          dshHome: resolvedDshHome,
          startedAt: Date.now(),
        })
      } catch (err) {
        loggerObj?.warn?.('dsh-task-board: failed to write runtime.json:', err)
      }
    }

    if (isLanHost) {
      localAgentServer = http.createServer((req, res) => {
        const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
        if (!/^127\.0\.0\.1:\d+$/.test(hostHeader)) {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(
            JSON.stringify({
              ok: false,
              code: 'FORBIDDEN_NON_OWNER',
              error: 'Invalid Host header on local agent loopback listener',
            }),
          )
          return
        }
        void localAgentMiddleware(req, res, () => {
          res.writeHead(403, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(
            JSON.stringify({
              ok: false,
              code: 'FORBIDDEN_NON_OWNER',
              error: 'Local agent loopback listener requires valid agent token',
            }),
          )
        })
      })
      localAgentServer.listen(0, '127.0.0.1', () => {
        const addr = localAgentServer?.address()
        if (addr && typeof addr === 'object' && addr.port > 0) {
          writeRuntimeForLoopback(addr.port)
        }
      })
      localAgentServer.unref?.()
    } else {
      const publishRuntimeInfo = () => {
        const port = webServer.port
        if (typeof port === 'number' && port > 0) {
          writeRuntimeForLoopback(port)
          return
        }
        portAttempts += 1
        if (portAttempts <= 20) {
          portTimer = setTimeout(publishRuntimeInfo, 200)
          portTimer.unref?.()
        }
      }
      publishRuntimeInfo()
    }

    subCtx.effect?.(() => () => {
      if (portTimer) {
        clearTimeout(portTimer)
        portTimer = null
      }
      if (localAgentServer) {
        try {
          localAgentServer.close()
          localAgentServer.closeAllConnections?.()
        } catch {
          // Best-effort shutdown
        }
        localAgentServer = null
      }
      if (runtimeFilePath) {
        removeRuntimeInfoIfOwned(runtimeFilePath, process.pid, agentToken)
        runtimeFilePath = null
      }
      disposeSandbox?.()
      disposeRoute()
    })
  })
}

export { admitControlRequest, admitOwnerRequest, createTaskBoardHttpHandler, isOwnerPeer, normalizeApiPrefix, safeDecodeParam }
export {
  AGENT_TOKEN_HEADER, assertLoopbackUrl, createAgentToken, createLocalAgentMiddleware,
  isAgentTokenRouteAllowed, isLoopbackHostname, isSameMachineRequest, readRuntimeInfo,
  removeRuntimeInfoIfOwned, resolveBaseUrlFromRuntime, resolveRuntimeInfoPath,
  verifyAgentTokenHeader, writeRuntimeInfo, type AgentRuntimeInfo,
} from './agent-bridge-auth.js'
export { HarnessPool, type HarnessPoolOptions, type NodeCheckResult, type NodeProbeOutcome } from './harness-pool.js'
export {
  buildBlindReviewPacket, computeFrozenContractsHash, computeWorktreeArtifactHash,
  evaluateCircuitBreaker, evaluatePathPolicy, evaluateTestBaseline, hashFailureFingerprint,
  normalizeFailureFingerprint, runMechanicalGate, scanAntiCheatAddedLines, scanUntrackedFilesAntiCheat,
  type CircuitBreakerState, type EvaluatePathPolicyOptions, type MechanicalGateEvaluationInput,
  type MechanicalGateEvaluationResult,
} from './mechanical-gate.js'
export {
  HttpMemoryArchiveTransport, MemoryOutboxWorker, buildTestFingerprintPayload, hashContentSha256,
  redactPayload, redactSensitiveText, type MemoryArchiveTransport, type MemoryOutboxWorkerOptions,
  type MemoryTransportResult, type OutboxFlushReport,
} from './memory-outbox-worker.js'
export {
  allowedPathsOverlap, assertSubstepAllowedForProject, assertValidGitRef, bindProjectDirectory,
  captureDirectorySnapshot, countDirtyEntries, diffDirectorySnapshots, matchesAllowedPattern,
  normalizeRepoRelPath, parsePorcelainZ, probeProjectDirectory, readGitHeadSha, resolveCanonicalPath,
  runGit, runGitAsync, type DirectorySnapshot, type DirectorySnapshotDiff,
} from './project-binder.js'
export { TaskBoardEventBus, formatSseFrame, parseEventCursor } from './sse-bus.js'
export { TaskBoardStore, type TaskBoardStoreOptions } from './store.js'
export {
  DshModelDiscovery, type DshAgentDefaultModelLike, type DshLlmLike,
  type DshModelDiscoveryOptions, type ModelBinding,
} from './dsh-model-discovery.js'
export {
  DshSessionOrchestrator, type DshFileUploadsLike, type DshSessionControllerLike,
  type DshSessionOrchestratorOptions, type DshWorkspaceRegistryLike, type OrchestratorStatus,
  type PromptContentPart,
} from './dsh-session-orchestrator.js'
export * from './attachment-security.js'
export * from './store-attachments.js'
export { handleAttachmentRoute, type AttachmentRouteDeps, type DshAttachmentsLike } from './http-routes-attachments.js'
export * from './store-approvals.js'
export {
  addSubstepDependency, createSubstep, deleteTaskWorktreeRecord, enqueueFinalArchive,
  getTaskWorktree, listSubsteps, markSubstepIntegrated, recordTaskFailureAttempt,
  resetTaskCircuitBreaker, updateSubstepStatus, updateTaskWorktreeHash, upsertTaskWorktree,
  type TaskWorktreeRecord,
} from './store-slice2.js'
export {
  TASK_BRANCH_PREFIX, assertInsideOrEqualRoot, assertInsideRoot, assertOutsideRepo,
  assertWorktreeAllowedPaths, buildTaskBranchName, collectWorktreeChangedPaths,
  createSubstepWorktree, createTaskWorktree, detachNtfsJunctions, removeTaskWorktree,
  resolveTaskWorktreePath, resolveWorktreesRoot, sanitizePathSegment,
  type AllowedPathsCheckResult, type CreatedWorktreeResult, type RemoveWorktreeResult,
} from './worktree-manager.js'
export { CURRENT_SCHEMA_VERSION, applyOwnerOnlyAcl, resolveDefaultDbPath, resolveWindowsUserSid } from './schema.js'
export {
  assertCanPause, assertCanResume, assertDistinctReviewSession, assertLegalStageTransition,
  assertSpecVersionFence, assertSubstepWriteAllowed, assertSubstepsJoinBarrier,
  canTransitionStage, detectPauseIntent, isTaskActive, normalizeTextHash,
} from './state-machine.js'
export {
  DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_ACTIVE_PREVIEWS, PreviewManager, hashCapToken,
  verifyCapTokenHash, type OrphanReclaimReport, type PreviewManagerOptions, type RegisterPreviewInput,
} from './preview-manager.js'
export {
  buildForwardRequestHeaders, buildSandboxSecurityHeaders, createPreviewSandboxMiddleware,
  filterUpstreamResponseHeaders, rewriteUpstreamRedirectLocation, sanitizeSandboxSubpath,
  type SandboxSecurityHeaderOptions, type WebServerRequestMiddleware,
} from './preview-sandbox-proxy.js'
export {
  buildSafeContentDisposition, executeCliRunner, getMimeType, prepareShadowDshHome,
  resolvePreviewAccessUrl, resolvePreviewHomesRoot, resolveSafeStaticFile,
  validateAndBuildCliArgv, validateCliPreviewCommand, type SafeStaticFileResult,
} from './preview-deliverables.js'
export {
  batchQueryProcessStartTimes, buildMinimalEnvWhitelist, defaultProcessControlAdapter,
  isLoopbackPortOpen, isSameProcess, killProcessTree, queryProcessStartTimeMs,
  resolveManagedNodeExecutable, sanitizeBrowserEnv, waitForPortReleased,
  type KillProcessTreeResult, type ManagedNodeResolution, type MinimalEnvOptions,
  type ProcessControlAdapter,
} from './process-manager.js'
export {
  acquireRepoMergeLock, assertPrPushAllowed, finalizeTaskAndCleanup, listPendingCleanups,
  normalizeRepoLockKey, reclaimPendingCleanups, rehearseShadowMerge, releaseRepoMergeLock,
  resolveArchivesRoot, runPreflightChecks, submitTestingVerdict, verifyHeldRepoMergeLock,
  type FinalizeTaskInput, type RehearseShadowMergeInput, type RunPreflightInput,
  type ShadowMergeCommandSpec,
} from './preflight-merge.js'
export {
  cancelMergeQueueItem, claimNextMerge, completeMergeQueueItem, drainMergeQueue,
  enqueueMerge, failMergeQueueItem, listMergeQueue, type DrainMergeQueueExecutorContext,
  type DrainMergeQueueResult, type EnqueueMergeInput,
} from './merge-queue.js'
export {
  generateEvidenceBundle, listDeliverySignoffs, readEvidenceBundle, recordDeliverySignoff,
  resolveEvidenceRoot, resolveTaskEvidenceDir, verifyEvidenceBundle, type GenerateEvidenceBundleInput,
} from './evidence-bundle.js'
export * from './types.js'
