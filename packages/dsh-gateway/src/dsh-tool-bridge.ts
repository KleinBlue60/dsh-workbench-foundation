import {
  evaluateAccess,
  isAgentToolAllowed,
  normalizeTenantId,
  type AccessPrincipal,
  type CapabilityDescriptor,
} from '@workbench/protocol'
import type { DeviceCapabilityBus } from './bus.js'

export const DEFAULT_AGENT_PRINCIPAL: AccessPrincipal = Object.freeze({
  nodeId: 'dsh-agent',
  trustTier: 'isolated-proc',
})

export interface DshToolOutputDefinition {
  schema: Record<string, unknown>
  render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
}

export interface DshToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: DshToolOutputDefinition
  execute: (args: unknown) => Promise<unknown>
}

export interface DshToolRegistryLike {
  register: (def: DshToolDefinition) => () => void
}

export type AgentToolExposureMode = 'lazy' | 'eager'

function sanitizeToolSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_')
}

/**
 * Projects allowlisted, agent-opted-in device command capabilities into DSH `ctx.tools`.
 * Strictly enforces `cap.exposeToAgent === true` AND explicit `allowAgentTools` policy match.
 */
export class DshToolBridge {
  private readonly bus: DeviceCapabilityBus
  private readonly registry: DshToolRegistryLike
  private readonly mode: AgentToolExposureMode
  private readonly agentPrincipal: AccessPrincipal
  private disposers: Array<() => void> = []
  private unsubBus?: () => void

  constructor(
    bus: DeviceCapabilityBus,
    registry: DshToolRegistryLike,
    mode: AgentToolExposureMode = 'lazy',
    agentPrincipal: AccessPrincipal = DEFAULT_AGENT_PRINCIPAL,
  ) {
    if (agentPrincipal.trustTier === 'owner-inproc') {
      throw new Error('DshToolBridge cannot use owner-inproc principal')
    }
    this.bus = bus
    this.registry = registry
    this.mode = mode
    this.agentPrincipal = agentPrincipal
  }

  start(): () => void {
    this.sync()
    this.unsubBus = this.bus.onNodeChange(() => {
      this.sync()
    })
    return () => this.dispose()
  }

  listAllowedAgentTools(): Array<{
    toolName: string
    nodeId: string
    capability: CapabilityDescriptor
  }> {
    const policy = this.bus.getPolicy()
    const agentTenantId = normalizeTenantId(this.agentPrincipal.tenantId)
    const items: Array<{ toolName: string; nodeId: string; capability: CapabilityDescriptor }> = []

    for (const node of this.bus.listNodes(agentTenantId)) {
      for (const cap of node.manifest.provides) {
        if (!isAgentToolAllowed(policy, node.manifest.nodeId, cap, agentTenantId)) continue
        if (evaluateAccess(policy, this.agentPrincipal, `rpc:${cap.id}`).kind !== 'allow') continue
        items.push({
          toolName: `device__${sanitizeToolSegment(node.manifest.nodeId)}__${sanitizeToolSegment(cap.id)}`,
          nodeId: node.manifest.nodeId,
          capability: cap,
        })
      }
    }
    return items
  }

  sync(): void {
    this.clearRegistrations()

    if (this.mode === 'eager') {
      for (const item of this.listAllowedAgentTools()) {
        const dispose = this.registry.register({
          name: item.toolName,
          description: `[Device ${item.nodeId}] ${item.capability.description}`,
          parameters: item.capability.inputSchema ?? { type: 'object', properties: {} },
          output: {
            schema: item.capability.outputSchema ?? {},
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args) => {
            this.assertAgentToolStillAllowed(item.nodeId, item.capability.id)
            return this.bus.invoke(
              item.nodeId,
              item.capability.id,
              args,
              this.agentPrincipal,
              undefined,
              normalizeTenantId(this.agentPrincipal.tenantId),
            )
          },
        })
        this.disposers.push(dispose)
      }
      return
    }

    // Lazy mode: 2 compact tools preventing prompt bloat
    const listDispose = this.registry.register({
      name: 'device__list_capabilities',
      description: 'List agent-accessible capabilities from connected device nodes.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => {
        return this.listAllowedAgentTools().map((item) => ({
          nodeId: item.nodeId,
          method: item.capability.id,
          description: item.capability.description,
          sideEffects: item.capability.sideEffects ?? 'unknown',
          inputSchema: item.capability.inputSchema ?? null,
        }))
      },
    })

    const invokeDispose = this.registry.register({
      name: 'device__invoke',
      description: 'Invoke an allowlisted command capability on a connected device node.',
      parameters: {
        type: 'object',
        properties: {
          nodeId: {
            type: 'string',
            description: 'Target connected device node ID (e.g. demo-stdio-echo or py-sensor-node).',
          },
          method: {
            type: 'string',
            description: 'Allowlisted command capability ID on the target node.',
          },
          params: {
            type: 'object',
            description: 'Optional JSON object parameters passed to the command.',
            additionalProperties: true,
          },
        },
        required: ['nodeId', 'method'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (rawArgs) => {
        const args = (rawArgs ?? {}) as { nodeId?: string; method?: string; params?: unknown }
        if (!args.nodeId || !args.method) {
          throw new Error('INVALID_ARGS: nodeId and method are required')
        }
        this.assertAgentToolStillAllowed(args.nodeId, args.method)
        return this.bus.invoke(
          args.nodeId,
          args.method,
          args.params,
          this.agentPrincipal,
          undefined,
          normalizeTenantId(this.agentPrincipal.tenantId),
        )
      },
    })

    this.disposers.push(listDispose, invokeDispose)
  }

  private assertAgentToolStillAllowed(nodeId: string, method: string): void {
    const agentTenantId = normalizeTenantId(this.agentPrincipal.tenantId)
    const manifest = this.bus.getNodeManifest(nodeId, agentTenantId)
    const cap = manifest?.provides.find((c) => c.id === method)
    if (!cap || !isAgentToolAllowed(this.bus.getPolicy(), nodeId, cap, agentTenantId)) {
      throw new Error(`AGENT_TOOL_FORBIDDEN: ${nodeId}.${method}`)
    }
  }

  private clearRegistrations(): void {
    for (const dispose of this.disposers) {
      try {
        dispose()
      } catch {
        // Ignore cleanup errors
      }
    }
    this.disposers = []
  }

  dispose(): void {
    this.unsubBus?.()
    this.unsubBus = undefined
    this.clearRegistrations()
  }
}
