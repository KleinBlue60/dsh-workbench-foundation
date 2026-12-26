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

export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024
export const MAX_SANITIZED_DESCRIPTION_LENGTH = 256

export interface DshToolRunContext {
  signal?: AbortSignal
}

export interface DshToolOutputDefinition {
  schema: Record<string, unknown>
  render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
}

export interface DshToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: DshToolOutputDefinition
  execute: (args: unknown, exec?: DshToolRunContext) => Promise<unknown>
}

export interface DshToolGuardExecution {
  id?: string
  callId?: string
  name: string
  args?: unknown
  input?: unknown
}

export type DshToolGuardResult =
  | void
  | boolean
  | { allow: boolean; reason?: string }
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }

export interface DshToolRegistryLike {
  register: (def: DshToolDefinition) => () => void
  guard?: (fn: (execution: DshToolGuardExecution) => DshToolGuardResult) => (() => void) | void
}

export type AgentToolExposureMode = 'lazy' | 'eager'

const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function sanitizeToolSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_')
}

/**
 * Sanitizes untrusted device capability descriptions before surfacing them to an LLM prompt.
 * Strips control characters, HTML/XML tags, and multi-line prompt injection breaks.
 */
export function sanitizeUntrustedDescription(raw: string): string {
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f]/g, ' ')
  const withoutTags = withoutControls.replace(/<[^>]*>/g, ' ')
  const collapsed = withoutTags.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= MAX_SANITIZED_DESCRIPTION_LENGTH) {
    return collapsed
  }
  return `${collapsed.slice(0, MAX_SANITIZED_DESCRIPTION_LENGTH - 3)}...`
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  const suffix = '...[truncated]'
  const targetBytes = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let end = targetBytes
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  return `${buf.subarray(0, end).toString('utf8')}${suffix}`
}

/**
 * Renders tool output as bounded JSON (<= 64 KiB). When device identity metadata is supplied,
 * wraps output in an untrusted boundary delimiter and escapes `</` so devices cannot break out.
 */
export function renderBoundedToolOutput(
  value: unknown,
  wrapMeta?: { nodeId: string; method: string },
  maxBytes: number = MAX_TOOL_OUTPUT_BYTES,
): Array<{ type: 'text'; text: string }> {
  let serialized: string
  try {
    const raw = JSON.stringify(value)
    serialized = raw === undefined ? 'null' : raw
  } catch {
    serialized = '"[unserializable output]"'
  }

  if (!wrapMeta) {
    return [{ type: 'text', text: truncateUtf8Bytes(serialized, maxBytes) }]
  }

  const safeNode = sanitizeToolSegment(wrapMeta.nodeId)
  const safeMethod = wrapMeta.method.replace(/[^A-Za-z0-9._-]/g, '_')
  const openTag = `<untrusted_device_output node="${safeNode}" method="${safeMethod}">\n`
  const closeTag = '\n</untrusted_device_output>'
  const escapedPayload = serialized.replace(/<\//g, '<\\/')
  const payloadBudget = Math.max(
    32,
    maxBytes - Buffer.byteLength(openTag, 'utf8') - Buffer.byteLength(closeTag, 'utf8'),
  )
  const boundedPayload = truncateUtf8Bytes(escapedPayload, payloadBudget)
  return [{ type: 'text', text: `${openTag}${boundedPayload}${closeTag}` }]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainRecord(value)
    case 'null':
      return value === null
    default:
      return true
  }
}

const MAX_SCHEMA_VALIDATION_DEPTH = 32

function validateValueAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth = 0,
): string | undefined {
  if (depth > MAX_SCHEMA_VALIDATION_DEPTH) {
    return `${path} exceeds maximum nesting depth (${MAX_SCHEMA_VALIDATION_DEPTH})`
  }
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === 'string')
      : typeof schema.type === 'string'
        ? [schema.type]
        : []
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesJsonType(value, t))) {
      return `${path} must match type ${allowedTypes.join('|')}`
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${path} must be one of allowed enum values`
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `${path} must be a finite number`
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return `${path} length must be >= ${schema.minLength}`
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return `${path} length must be <= ${schema.maxLength}`
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return `${path} must have at least ${schema.minItems} items`
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `${path} must have at most ${schema.maxItems} items`
    }
    if (isPlainRecord(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = validateValueAgainstSchema(value[i], schema.items, `${path}[${i}]`, depth + 1)
        if (err) return err
      }
    }
  }

  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
        return `${path}.${key} is forbidden`
      }
    }
    const required = Array.isArray(schema.required) ? schema.required : []
    for (const reqKey of required) {
      if (typeof reqKey !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
        return `${path}.${reqKey} is required`
      }
    }
    const properties = isPlainRecord(schema.properties) ? schema.properties : undefined
    if (schema.additionalProperties === false && properties) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          return `${path}.${key} is not allowed`
        }
      }
    }
    if (properties) {
      for (const [key, propSchema] of Object.entries(properties)) {
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) continue
        if (!isPlainRecord(propSchema)) continue
        const err = validateValueAgainstSchema(value[key], propSchema, `${path}.${key}`, depth + 1)
        if (err) return err
      }
    }
  }

  return undefined
}

/**
 * Validates command arguments against a capability's `inputSchema` (required fields, types, bounds).
 */
export function validateArgsAgainstSchema(
  args: unknown,
  schema: Record<string, unknown> | undefined,
): { ok: true } | { ok: false; error: string } {
  if (!schema) return { ok: true }
  const normalizedArgs =
    args === undefined &&
    schema.type === 'object' &&
    (!Array.isArray(schema.required) || schema.required.length === 0)
      ? {}
      : args
  const err = validateValueAgainstSchema(normalizedArgs, schema, 'params')
  return err ? { ok: false, error: err } : { ok: true }
}

interface AllowedAgentToolItem {
  toolName: string
  nodeId: string
  capability: Readonly<CapabilityDescriptor>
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
  private cachedVersion = -1
  private cachedTools: AllowedAgentToolItem[] = []
  private eagerToolByName = new Map<string, AllowedAgentToolItem>()
  private lastSyncedEagerVersion = -1
  private lazyRegistered = false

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
    if (this.mode === 'lazy') {
      if (!this.lazyRegistered) {
        this.registerLazyTools()
        this.lazyRegistered = true
      }
      this.unsubBus = this.bus.onNodeChange(() => {
        // Lazy tools stay stably registered; invalidate snapshot cache only.
        this.cachedVersion = -1
      })
    } else {
      this.sync()
      this.unsubBus = this.bus.onNodeChange(() => {
        this.sync()
      })
    }
    return () => this.dispose()
  }

  getAgentPrincipal(): AccessPrincipal {
    return this.agentPrincipal
  }

  resolveEagerTool(
    toolName: string,
  ): { nodeId: string; method: string; capability: Readonly<CapabilityDescriptor> } | undefined {
    this.listAllowedAgentTools()
    const item = this.eagerToolByName.get(toolName)
    if (!item) return undefined
    return {
      nodeId: item.nodeId,
      method: item.capability.id,
      capability: item.capability,
    }
  }

  listAllowedAgentTools(): AllowedAgentToolItem[] {
    const version = this.bus.registryVersion
    if (this.cachedVersion === version) {
      return this.cachedTools.map((item) => ({ ...item }))
    }

    const compiledPolicy = this.bus.getCompiledPolicy()
    const agentTenantId = normalizeTenantId(this.agentPrincipal.tenantId)
    const items: AllowedAgentToolItem[] = []
    const byName = new Map<string, AllowedAgentToolItem>()

    for (const node of this.bus.listNodes(agentTenantId)) {
      for (const cap of node.manifest.provides) {
        if (!isAgentToolAllowed(compiledPolicy, node.manifest.nodeId, cap, agentTenantId)) continue
        if (
          evaluateAccess(compiledPolicy, this.agentPrincipal, `rpc:${cap.id}`, node.manifest.nodeId)
            .kind !== 'allow'
        ) {
          continue
        }
        const entry: AllowedAgentToolItem = {
          toolName: `device__${sanitizeToolSegment(node.manifest.nodeId)}__${sanitizeToolSegment(cap.id)}`,
          nodeId: node.manifest.nodeId,
          capability: cap,
        }
        items.push(entry)
        byName.set(entry.toolName, entry)
      }
    }

    this.cachedVersion = version
    this.cachedTools = items
    this.eagerToolByName = byName
    return items.map((item) => ({ ...item }))
  }

  sync(): void {
    if (this.mode === 'lazy') {
      if (!this.lazyRegistered) {
        this.registerLazyTools()
        this.lazyRegistered = true
      }
      this.cachedVersion = -1
      return
    }

    const version = this.bus.registryVersion
    if (this.lastSyncedEagerVersion === version && this.disposers.length > 0) {
      return
    }
    this.lastSyncedEagerVersion = version
    this.clearRegistrations()

    for (const item of this.listAllowedAgentTools()) {
      const safeDesc = sanitizeUntrustedDescription(item.capability.description)
      const dispose = this.registry.register({
        name: item.toolName,
        description: `[Device ${item.nodeId}] ${safeDesc}`,
        parameters: item.capability.inputSchema ?? { type: 'object', properties: {} },
        output: {
          schema: item.capability.outputSchema ?? {},
          render: (_args, value) =>
            renderBoundedToolOutput(value, { nodeId: item.nodeId, method: item.capability.id }),
        },
        execute: async (args, exec) => {
          return this.executeAgentCapability(item.nodeId, item.capability.id, args, exec)
        },
      })
      this.disposers.push(dispose)
    }
  }

  private registerLazyTools(): void {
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
        render: (_args, value) => renderBoundedToolOutput(value),
      },
      execute: async () => {
        return this.listAllowedAgentTools().map((item) => ({
          nodeId: item.nodeId,
          method: item.capability.id,
          description: sanitizeUntrustedDescription(item.capability.description),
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
        render: (rawArgs, value) => {
          const parsed = isPlainRecord(rawArgs) ? rawArgs : undefined
          const nodeId = typeof parsed?.nodeId === 'string' && parsed.nodeId ? parsed.nodeId : undefined
          const method = typeof parsed?.method === 'string' && parsed.method ? parsed.method : undefined
          return renderBoundedToolOutput(value, nodeId && method ? { nodeId, method } : undefined)
        },
      },
      execute: async (rawArgs, exec) => {
        const args = (rawArgs ?? {}) as { nodeId?: string; method?: string; params?: unknown }
        if (typeof args.nodeId !== 'string' || !args.nodeId || typeof args.method !== 'string' || !args.method) {
          throw new Error('INVALID_ARGS: nodeId and method are required')
        }
        return this.executeAgentCapability(args.nodeId, args.method, args.params, exec)
      },
    })

    this.disposers.push(listDispose, invokeDispose)
  }

  private async executeAgentCapability(
    nodeId: string,
    method: string,
    params: unknown,
    exec?: DshToolRunContext,
  ): Promise<unknown> {
    const agentTenantId = normalizeTenantId(this.agentPrincipal.tenantId)
    const compiledPolicy = this.bus.getCompiledPolicy()
    const manifest = this.bus.getNodeManifest(nodeId, agentTenantId)
    const cap = manifest?.provides.find((c) => c.kind === 'command' && c.id === method)

    if (!cap || !isAgentToolAllowed(compiledPolicy, nodeId, cap, agentTenantId)) {
      throw new Error(`AGENT_TOOL_FORBIDDEN: ${nodeId}.${method}`)
    }

    const staticDecision = evaluateAccess(compiledPolicy, this.agentPrincipal, `rpc:${method}`, nodeId)
    if (staticDecision.kind === 'deny') {
      throw new Error(`ACCESS_DENIED: ${staticDecision.reason}`)
    }

    const schemaCheck = validateArgsAgainstSchema(params, cap.inputSchema)
    if (!schemaCheck.ok) {
      throw new Error(`INVALID_ARGS: ${schemaCheck.error}`)
    }

    return this.bus.invokeAuthorizedAgentTool(nodeId, method, params, this.agentPrincipal, {
      targetTenantId: agentTenantId,
      signal: exec?.signal,
    })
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
    this.lazyRegistered = false
  }

  dispose(): void {
    this.unsubBus?.()
    this.unsubBus = undefined
    this.cachedVersion = -1
    this.cachedTools = []
    this.eagerToolByName.clear()
    this.lastSyncedEagerVersion = -1
    this.clearRegistrations()
  }
}
