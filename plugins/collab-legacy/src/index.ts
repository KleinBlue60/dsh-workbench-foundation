import type { Context } from 'cordis'
import '@workbench/kernel'
import type { CliHarnessConfig } from './contracts.js'
import { CollabService } from './services/collab.js'
import { McpServerService } from './services/mcp-server.js'
import { LegacyCliHarnessService } from './services/cli-harness.js'
import { AcpAdapterPlugin, type AcpAdapterConfig } from './adapters/acp.js'
import { LanMemoryBridgePlugin, type LanMemoryBridgeConfig } from './adapters/lan-memory-bridge.js'

export * from './contracts.js'
export * from './services/collab.js'
export * from './services/mcp-server.js'
export * from './services/cli-harness.js'
export * from './adapters/acp.js'
export * from './adapters/lan-memory-bridge.js'

export interface CollabLegacyPluginConfig {
  acpAdapters?: AcpAdapterConfig[]
  cliHarnesses?: CliHarnessConfig[]
  lanMemory?: LanMemoryBridgeConfig
  enableMcpServer?: boolean
}

export const name = 'collab-legacy'
export const inject = ['storage', 'server', 'workbench', 'workbenchLogger', 'timer']

export async function apply(ctx: Context, config: CollabLegacyPluginConfig = {}) {
  await ctx.use(CollabService)
  if (config.enableMcpServer !== false) {
    await ctx.use(McpServerService)
  }
  await ctx.use(LegacyCliHarnessService)
  if (config.acpAdapters !== undefined) {
    for (const acpCfg of config.acpAdapters) {
      await ctx.use(AcpAdapterPlugin, acpCfg)
    }
  } else {
    await ctx.use(AcpAdapterPlugin)
  }
  await ctx.use(LanMemoryBridgePlugin, config.lanMemory)
  if (config.cliHarnesses?.length) {
    for (const cliCfg of config.cliHarnesses) {
      ctx.cliRunner.registerCliHarness(cliCfg)
    }
  }
}
