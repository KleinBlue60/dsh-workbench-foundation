/**
 * Core capability, trust tier, and node manifest definitions for Workbench Protocol v2.
 */

export const PROTOCOL_VERSION = '2.0.0' as const

/** Honest execution & trust boundary of a participating node. */
export type TrustTier = 'owner-inproc' | 'isolated-proc' | 'remote-node'

/** Four universal capability channels carried by the bus. */
export type CapabilityKind = 'command' | 'state' | 'event' | 'stream'

export type CapabilitySideEffects = 'none' | 'read' | 'write' | 'physical'

export interface CapabilityDescriptor {
  /** Stable capability identifier, e.g. "sensor.read" or "demo.echo". */
  id: string
  kind: CapabilityKind
  description: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  /**
   * Whether a command capability opts into being discoverable by an LLM agent.
   * Even when true, the host gateway MUST still require explicit allowlist authorization.
   */
  exposeToAgent?: boolean
  sideEffects?: CapabilitySideEffects
}

export interface NodeManifest {
  protocolVersion: string
  nodeId: string
  name: string
  version: string
  trustTier: TrustTier
  provides: CapabilityDescriptor[]
  requires?: string[]
  optionalRequires?: string[]
  metadata?: Record<string, unknown>
}
