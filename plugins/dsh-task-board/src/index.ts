import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createAgentToken,
  createLocalAgentMiddleware,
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
  type DshSessionControllerLike,
  type DshWorkspaceRegistryLike,
} from './dsh-session-orchestrator.js'
import {
  admitControlRequest,
  createTaskBoardHttpHandler,
  normalizeApiPrefix,
  type DshConnectionLike,
  type DshWebServerLike,
} from './http-routes.js'
import { MemoryOutboxWorker } from './memory-outbox-worker.js'
import { reclaimPendingCleanups } from './preflight-merge.js'
import { PreviewManager } from './preview-manager.js'
import { createPreviewSandboxMiddleware, type WebServerRequestMiddleware } from './preview-sandbox-proxy.js'
import { TaskBoardEventBus } from './sse-bus.js'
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
  readonly apiPrefix: string
  getOrchestrator?: () => DshSessionOrchestrator | null
}

export interface DshCordisContext {
  taskBoard?: TaskBoardServiceHandle
  connection?: DshConnectionLike
  webServer?: DshWebServerLike
  llm?: DshLlmLike
  agentDefaultModel?: DshAgentDefaultModelLike
  sessionController?: DshSessionControllerLike
  workspaceRegistry?: DshWorkspaceRegistryLike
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
  const loggerObj: DshLoggerLike | undefined =
    typeof ctx.logger === 'function' ? ctx.logger('dsh-task-board') : ctx.logger

  let activeModelDiscovery: DshModelDiscovery | null = null
  let activeOrchestrator: DshSessionOrchestrator | null = null

  const service: TaskBoardServiceHandle = {
    store,
    bus,
    harnessPool,
    outboxWorker,
    previewManager,
    apiPrefix,
    getOrchestrator: () => activeOrchestrator,
  }

  if (config.autoStartWorkers !== false) {
    harnessPool.start()
    outboxWorker.start(bus)
    previewManager.start()
    if (config.reclaimOnStart !== false) {
      void previewManager.reclaimOrphanPreviews().catch(() => {})
      try {
        reclaimPendingCleanups(store, { dshHome: config.dshHome })
      } catch {
        // Non-fatal on startup
      }
    }
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('taskBoard', service)
  } else {
    ctx.taskBoard = service
  }

  ctx.effect?.(() => () => {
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
      connection: subCtx.connection,
      apiPrefix,
      agentToken,
      getOrchestrator: () => activeOrchestrator,
    })
    const localAgentMiddleware = createLocalAgentMiddleware({
      apiPrefix,
      expectedToken: agentToken,
      handler,
    })
    const disposeSandbox =
      typeof subCtx.on === 'function'
        ? subCtx.on('webserver/request', async (req, res, next) => {
            await sandboxMiddleware(req, res, async () => {
              await localAgentMiddleware(req, res, next)
            })
          })
        : undefined
    const disposeRoute = webServer.register({
      kind: 'prefix',
      path: apiPrefix,
      handler,
    })

    let runtimeFilePath: string | null = null
    let portAttempts = 0
    let portTimer: ReturnType<typeof setTimeout> | null = null
    const publishRuntimeInfo = () => {
      const port = webServer.port
      if (typeof port === 'number' && port > 0) {
        try {
          runtimeFilePath = writeRuntimeInfo({
            version: 1,
            pid: process.pid,
            host: typeof webServer.host === 'string' && webServer.host ? webServer.host : '127.0.0.1',
            port,
            apiPrefix,
            agentToken,
            dshHome: resolvedDshHome,
            startedAt: Date.now(),
          })
        } catch (err) {
          loggerObj?.warn?.('dsh-task-board: failed to write runtime.json:', err)
        }
        return
      }
      portAttempts += 1
      if (portAttempts <= 20) {
        portTimer = setTimeout(publishRuntimeInfo, 200)
        portTimer.unref?.()
      }
    }
    publishRuntimeInfo()

    subCtx.effect?.(() => () => {
      if (portTimer) {
        clearTimeout(portTimer)
        portTimer = null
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

export { admitControlRequest, createTaskBoardHttpHandler, normalizeApiPrefix }
export {
  AGENT_TOKEN_HEADER,
  createAgentToken,
  createLocalAgentMiddleware,
  isSameMachineRequest,
  readRuntimeInfo,
  removeRuntimeInfoIfOwned,
  resolveBaseUrlFromRuntime,
  resolveRuntimeInfoPath,
  verifyAgentTokenHeader,
  writeRuntimeInfo,
  type AgentRuntimeInfo,
} from './agent-bridge-auth.js'
export {
  HarnessPool,
  type HarnessPoolOptions,
  type NodeCheckResult,
  type NodeProbeOutcome,
} from './harness-pool.js'
export {
  buildBlindReviewPacket,
  computeWorktreeArtifactHash,
  evaluateCircuitBreaker,
  evaluatePathPolicy,
  evaluateTestBaseline,
  hashFailureFingerprint,
  normalizeFailureFingerprint,
  runMechanicalGate,
  type CircuitBreakerState,
  type EvaluatePathPolicyOptions,
  type MechanicalGateEvaluationInput,
  type MechanicalGateEvaluationResult,
} from './mechanical-gate.js'
export {
  HttpMemoryArchiveTransport,
  MemoryOutboxWorker,
  buildTestFingerprintPayload,
  hashContentSha256,
  redactPayload,
  redactSensitiveText,
  type MemoryArchiveTransport,
  type MemoryOutboxWorkerOptions,
  type MemoryTransportResult,
  type OutboxFlushReport,
} from './memory-outbox-worker.js'
export {
  allowedPathsOverlap,
  assertSubstepAllowedForProject,
  bindProjectDirectory,
  captureDirectorySnapshot,
  countDirtyEntries,
  diffDirectorySnapshots,
  matchesAllowedPattern,
  normalizeRepoRelPath,
  parsePorcelainZ,
  probeProjectDirectory,
  readGitHeadSha,
  runGit,
  type DirectorySnapshot,
  type DirectorySnapshotDiff,
} from './project-binder.js'
export { TaskBoardEventBus, formatSseFrame, parseEventCursor } from './sse-bus.js'
export { TaskBoardStore, type TaskBoardStoreOptions } from './store.js'
export {
  DshModelDiscovery,
  type DshAgentDefaultModelLike,
  type DshLlmLike,
  type DshModelDiscoveryOptions,
  type ModelBinding,
} from './dsh-model-discovery.js'
export {
  DshSessionOrchestrator,
  type DshSessionControllerLike,
  type DshSessionOrchestratorOptions,
  type DshWorkspaceRegistryLike,
  type OrchestratorStatus,
} from './dsh-session-orchestrator.js'
export {
  createSubstep,
  deleteTaskWorktreeRecord,
  enqueueFinalArchive,
  getTaskWorktree,
  listSubsteps,
  markSubstepIntegrated,
  recordTaskFailureAttempt,
  resetTaskCircuitBreaker,
  updateSubstepStatus,
  updateTaskWorktreeHash,
  upsertTaskWorktree,
  type TaskWorktreeRecord,
} from './store-slice2.js'
export {
  TASK_BRANCH_PREFIX,
  assertInsideRoot,
  assertOutsideRepo,
  assertWorktreeAllowedPaths,
  buildTaskBranchName,
  collectWorktreeChangedPaths,
  createSubstepWorktree,
  createTaskWorktree,
  detachNtfsJunctions,
  removeTaskWorktree,
  resolveTaskWorktreePath,
  resolveWorktreesRoot,
  sanitizePathSegment,
  type AllowedPathsCheckResult,
  type CreatedWorktreeResult,
  type RemoveWorktreeResult,
} from './worktree-manager.js'
export { resolveDefaultDbPath, CURRENT_SCHEMA_VERSION } from './schema.js'
export {
  assertCanPause,
  assertCanResume,
  assertDistinctReviewSession,
  assertLegalStageTransition,
  assertSpecVersionFence,
  canTransitionStage,
  detectPauseIntent,
  isTaskActive,
  normalizeTextHash,
} from './state-machine.js'
export {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_ACTIVE_PREVIEWS,
  PreviewManager,
  hashCapToken,
  verifyCapTokenHash,
  type OrphanReclaimReport,
  type PreviewManagerOptions,
  type RegisterPreviewInput,
} from './preview-manager.js'
export {
  buildForwardRequestHeaders,
  buildSandboxSecurityHeaders,
  createPreviewSandboxMiddleware,
  filterUpstreamResponseHeaders,
  rewriteUpstreamRedirectLocation,
  sanitizeSandboxSubpath,
  type SandboxSecurityHeaderOptions,
  type WebServerRequestMiddleware,
} from './preview-sandbox-proxy.js'
export {
  buildSafeContentDisposition,
  executeCliRunner,
  getMimeType,
  prepareShadowDshHome,
  resolvePreviewAccessUrl,
  resolvePreviewHomesRoot,
  resolveSafeStaticFile,
  validateAndBuildCliArgv,
  type SafeStaticFileResult,
} from './preview-deliverables.js'
export {
  batchQueryProcessStartTimes,
  buildMinimalEnvWhitelist,
  defaultProcessControlAdapter,
  isLoopbackPortOpen,
  isSameProcess,
  killProcessTree,
  queryProcessStartTimeMs,
  resolveManagedNodeExecutable,
  sanitizeBrowserEnv,
  waitForPortReleased,
  type KillProcessTreeResult,
  type ManagedNodeResolution,
  type MinimalEnvOptions,
  type ProcessControlAdapter,
} from './process-manager.js'
export {
  acquireRepoMergeLock,
  assertPrPushAllowed,
  finalizeTaskAndCleanup,
  listPendingCleanups,
  normalizeRepoLockKey,
  reclaimPendingCleanups,
  releaseRepoMergeLock,
  resolveArchivesRoot,
  runPreflightChecks,
  submitTestingVerdict,
  type FinalizeTaskInput,
  type RunPreflightInput,
} from './preflight-merge.js'
export * from './types.js'
