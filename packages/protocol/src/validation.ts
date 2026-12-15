/**
 * Pure TypeScript runtime validation for NodeManifest and WireFrame.
 */

import {
  PROTOCOL_VERSION,
  type CapabilityDescriptor,
  type CapabilityKind,
  type CapabilitySideEffects,
  type NodeManifest,
  type TrustTier,
} from './capability.js'
import type { StreamControlAction, StreamEncoding, WireFrame } from './frames.js'

export interface ValidationResult<T> {
  ok: boolean
  value?: T
  error?: string
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TRUST_TIERS = new Set<TrustTier>(['owner-inproc', 'isolated-proc', 'remote-node'])
const CAP_KINDS = new Set<CapabilityKind>(['command', 'state', 'event', 'stream'])
const SIDE_EFFECTS = new Set<CapabilitySideEffects>(['none', 'read', 'write', 'physical'])
const STREAM_ENCODINGS = new Set<StreamEncoding>(['json', 'utf8', 'base64'])
const STREAM_ACTIONS = new Set<StreamControlAction>(['open', 'close', 'pause', 'resume'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_RE.test(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validateCapability(raw: unknown, idx: number): ValidationResult<CapabilityDescriptor> {
  if (!isRecord(raw)) {
    return { ok: false, error: `provides[${idx}] must be an object` }
  }
  if (!isSafeId(raw.id)) {
    return { ok: false, error: `provides[${idx}].id is invalid` }
  }
  if (typeof raw.kind !== 'string' || !CAP_KINDS.has(raw.kind as CapabilityKind)) {
    return { ok: false, error: `provides[${idx}].kind is invalid` }
  }
  if (typeof raw.description !== 'string') {
    return { ok: false, error: `provides[${idx}].description must be a string` }
  }
  if (raw.exposeToAgent !== undefined && typeof raw.exposeToAgent !== 'boolean') {
    return { ok: false, error: `provides[${idx}].exposeToAgent must be a boolean` }
  }
  if (
    raw.sideEffects !== undefined &&
    (typeof raw.sideEffects !== 'string' || !SIDE_EFFECTS.has(raw.sideEffects as CapabilitySideEffects))
  ) {
    return { ok: false, error: `provides[${idx}].sideEffects is invalid` }
  }
  if (raw.inputSchema !== undefined && !isRecord(raw.inputSchema)) {
    return { ok: false, error: `provides[${idx}].inputSchema must be an object` }
  }
  if (raw.outputSchema !== undefined && !isRecord(raw.outputSchema)) {
    return { ok: false, error: `provides[${idx}].outputSchema must be an object` }
  }

  return {
    ok: true,
    value: raw as unknown as CapabilityDescriptor,
  }
}

export function validateNodeManifest(raw: unknown): ValidationResult<NodeManifest> {
  if (!isRecord(raw)) {
    return { ok: false, error: 'manifest must be an object' }
  }
  if (!isNonEmptyString(raw.protocolVersion)) {
    return { ok: false, error: 'manifest.protocolVersion is required' }
  }
  if (raw.protocolVersion.split('.')[0] !== PROTOCOL_VERSION.split('.')[0]) {
    return {
      ok: false,
      error: `incompatible protocolVersion major: ${raw.protocolVersion} (expected ${PROTOCOL_VERSION})`,
    }
  }
  if (!isSafeId(raw.nodeId)) {
    return { ok: false, error: 'manifest.nodeId is invalid' }
  }
  if (!isNonEmptyString(raw.name)) {
    return { ok: false, error: 'manifest.name is required' }
  }
  if (!isNonEmptyString(raw.version)) {
    return { ok: false, error: 'manifest.version is required' }
  }
  if (typeof raw.trustTier !== 'string' || !TRUST_TIERS.has(raw.trustTier as TrustTier)) {
    return { ok: false, error: 'manifest.trustTier is invalid' }
  }
  if (!Array.isArray(raw.provides)) {
    return { ok: false, error: 'manifest.provides must be an array' }
  }

  const seenCaps = new Set<string>()
  for (let i = 0; i < raw.provides.length; i++) {
    const res = validateCapability(raw.provides[i], i)
    if (!res.ok || !res.value) {
      return { ok: false, error: res.error }
    }
    if (seenCaps.has(res.value.id)) {
      return { ok: false, error: `duplicate capability id: ${res.value.id}` }
    }
    seenCaps.add(res.value.id)
  }

  if (raw.requires !== undefined) {
    if (!Array.isArray(raw.requires) || !raw.requires.every(isSafeId)) {
      return { ok: false, error: 'manifest.requires must be an array of safe identifiers' }
    }
  }
  if (raw.optionalRequires !== undefined) {
    if (!Array.isArray(raw.optionalRequires) || !raw.optionalRequires.every(isSafeId)) {
      return { ok: false, error: 'manifest.optionalRequires must be an array of safe identifiers' }
    }
  }

  return { ok: true, value: raw as unknown as NodeManifest }
}

export function validateWireFrame(raw: unknown): ValidationResult<WireFrame> {
  if (!isRecord(raw) || !isNonEmptyString(raw.type)) {
    return { ok: false, error: 'frame must be an object with a non-empty type' }
  }

  switch (raw.type) {
    case 'hello': {
      const m = validateNodeManifest(raw.manifest)
      if (!m.ok) return { ok: false, error: m.error }
      if (raw.authToken !== undefined && typeof raw.authToken !== 'string') {
        return { ok: false, error: 'hello.authToken must be a string' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'hello:ack': {
      if (typeof raw.ok !== 'boolean' || !isNonEmptyString(raw.protocolVersion)) {
        return { ok: false, error: 'hello:ack requires boolean ok and protocolVersion' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'rpc:req': {
      if (!isNonEmptyString(raw.id) || !isSafeId(raw.method)) {
        return { ok: false, error: 'rpc:req requires id and safe method' }
      }
      if (raw.targetNodeId !== undefined && !isSafeId(raw.targetNodeId)) {
        return { ok: false, error: 'rpc:req.targetNodeId is invalid' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'rpc:res': {
      if (!isNonEmptyString(raw.id) || typeof raw.ok !== 'boolean') {
        return { ok: false, error: 'rpc:res requires id and boolean ok' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'state:sub':
    case 'state:unsub': {
      if (!isSafeId(raw.nodeId) || !isSafeId(raw.key)) {
        return { ok: false, error: `${raw.type} requires safe nodeId and key` }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'state:snapshot':
    case 'state:patch': {
      if (!isSafeId(raw.nodeId) || !isSafeId(raw.key) || typeof raw.version !== 'number') {
        return { ok: false, error: `${raw.type} requires safe nodeId, key, and numeric version` }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'event:pub': {
      if (!isRecord(raw.envelope)) {
        return { ok: false, error: 'event:pub requires envelope object' }
      }
      const env = raw.envelope
      if (
        !isSafeId(env.channelId) ||
        typeof env.seq !== 'number' ||
        !isNonEmptyString(env.idempotencyKey) ||
        !isSafeId(env.topic) ||
        !isSafeId(env.sourceNodeId) ||
        typeof env.ts !== 'number'
      ) {
        return { ok: false, error: 'event:pub envelope fields are invalid' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'event:resume': {
      if (!isSafeId(raw.channelId) || typeof raw.afterSeq !== 'number') {
        return { ok: false, error: 'event:resume requires safe channelId and numeric afterSeq' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'event:ack': {
      if (!isSafeId(raw.channelId) || typeof raw.seq !== 'number') {
        return { ok: false, error: 'event:ack requires safe channelId and numeric seq' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'stream:data': {
      if (
        !isSafeId(raw.channelId) ||
        !isSafeId(raw.streamId) ||
        typeof raw.seq !== 'number' ||
        typeof raw.encoding !== 'string' ||
        !STREAM_ENCODINGS.has(raw.encoding as StreamEncoding)
      ) {
        return { ok: false, error: 'stream:data fields are invalid' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'stream:ctrl': {
      if (
        !isSafeId(raw.channelId) ||
        !isSafeId(raw.streamId) ||
        typeof raw.action !== 'string' ||
        !STREAM_ACTIONS.has(raw.action as StreamControlAction)
      ) {
        return { ok: false, error: 'stream:ctrl fields are invalid' }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    case 'ping':
    case 'pong': {
      if (typeof raw.ts !== 'number') {
        return { ok: false, error: `${raw.type} requires numeric ts` }
      }
      return { ok: true, value: raw as unknown as WireFrame }
    }
    default:
      return { ok: false, error: `unknown frame type: ${raw.type}` }
  }
}
