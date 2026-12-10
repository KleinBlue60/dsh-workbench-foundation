import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import TimerService from '@cordisjs/plugin-timer'
import { WorkbenchLoggerService } from './services/logger.js'
import { StorageService } from './services/storage.js'
import { AuthPairingService } from './services/auth-pairing.js'
import { ServerService } from './services/server.js'
import { WorkbenchService } from './services/workbench.js'
import { SyncLogService } from './services/sync-log.js'
import { ProcRunnerService } from './services/cli-runner.js'
import { PluginManagerService } from './services/plugin-manager.js'
import { HostBridgeService } from './services/host-bridge.js'
import { ComponentRegistryService } from './components/manifests.js'
import { PermissionService } from './components/permission.js'
import { HarnessProfileService } from './components/harness-profile.js'
import { SandboxService } from './components/sandbox.js'
import { HandoffService } from './components/handoff.js'
import { RulePackService } from './components/rule-pack.js'
import { SessionRouterService } from './components/session-router.js'
import { ApprovalGateService } from './components/approval-gate.js'
import { SlotGatewayService } from './components/slot-gateway.js'
import { DshAdapterService } from './adapters/dsh-adapter.js'
import { ClaudeAdapterService } from './adapters/claude-adapter.js'

export interface WorkbenchOptions {
  host?: string
  port?: number
  mode?: 'dev' | 'prod'
  workspaceRoot?: string
  configPath?: string
  dbPath?: string
  webRoot?: string
  webDistDir?: string
  watchServerFiles?: boolean
  /** Optional explicit 256-bit launch token (otherwise generated randomly per run). */
  launchToken?: string
  /** Optional additional allowed origins (e.g. local embed proxy origin). */
  allowedOrigins?: string[]
}

export interface WorkbenchInstance {
  ctx: Context
  port: number
  host: string
  baseUrl: string
  wsUrl: string
  /** One-time 256-bit launch token required for authenticated HTTP API & WS connections. */
  launchToken: string
  stop: () => Promise<void>
}

export function findWorkspaceRoot(startDir: string): string {
  let dir = resolve(startDir)
  for (let i = 0; i < 8; i++) {
    if (existsSync(resolve(dir, 'pnpm-workspace.yaml'))) {
      return dir
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return resolve(startDir)
}

export async function createWorkbench(options: WorkbenchOptions = {}): Promise<WorkbenchInstance> {
  const here = dirname(fileURLToPath(import.meta.url))
  const workspaceRoot = options.workspaceRoot ?? findWorkspaceRoot(here)
  const mode = options.mode ?? (process.env.NODE_ENV === 'production' ? 'prod' : 'dev')
  const host = options.host ?? process.env.WORKBENCH_HOST ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.WORKBENCH_PORT ?? 3090)

  const configPath = options.configPath ?? resolve(workspaceRoot, 'workbench.yml')
  const dbPath = options.dbPath ?? resolve(workspaceRoot, '.workbench-data', 'workbench.db')
  const webRoot = options.webRoot ?? resolve(workspaceRoot, 'packages', 'web')
  const webDistDir = options.webDistDir ?? resolve(webRoot, 'dist')

  const ctx = new Context()

  // 2.1 Domain-agnostic thin micro-kernel services
  await ctx.use(TimerService)
  await ctx.use(WorkbenchLoggerService)
  await ctx.use(StorageService, { dbPath })
  await ctx.use(AuthPairingService, {
    launchToken: options.launchToken,
    allowedOrigins: options.allowedOrigins,
  })
  await ctx.use(ServerService, {
    host,
    port,
    mode,
    workspaceRoot,
    webRoot,
    webDistDir,
  })
  await ctx.use(WorkbenchService)
  await ctx.use(SyncLogService)
  await ctx.use(ProcRunnerService)
  await ctx.use(HostBridgeService)
  await ctx.use(ComponentRegistryService)
  await ctx.use(PermissionService)
  await ctx.use(HarnessProfileService)
  await ctx.use(SandboxService)
  await ctx.use(HandoffService)
  await ctx.use(RulePackService)
  await ctx.use(SessionRouterService)
  await ctx.use(ApprovalGateService)
  await ctx.use(SlotGatewayService)
  await ctx.use(DshAdapterService)
  await ctx.use(ClaudeAdapterService)
  await ctx.use(PluginManagerService, {
    configPath,
    workspaceRoot,
    mode,
    watchServerFiles: options.watchServerFiles ?? mode === 'dev',
  })

  await ctx.server.start()
  ctx.workbenchLogger.info(
    'kernel',
    `Cordis Workbench kernel listening at ${ctx.server.baseUrl} (mode=${mode})`,
  )

  await ctx.pluginManager.loadFromConfig()

  const actualPort = ctx.server.actualPort
  const baseUrl = `http://${host}:${actualPort}`
  const wsUrl = `ws://${host}:${actualPort}/ws`

  return {
    ctx,
    port: actualPort,
    host,
    baseUrl,
    wsUrl,
    launchToken: ctx.authPairing.launchToken,
    stop: async () => {
      ctx.workbenchLogger.info('kernel', 'Shutting down Cordis Workbench kernel...')
      await ctx.fiber.dispose()
    },
  }
}
