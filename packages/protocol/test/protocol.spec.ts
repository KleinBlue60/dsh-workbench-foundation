import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TENANT_ID,
  PROTOCOL_VERSION,
  createTenantIsolationGuard,
  evaluateAccess,
  isAgentToolAllowed,
  normalizeTenantId,
  runMonotonicGuards,
  validateNodeManifest,
  validateWireFrame,
  type AccessPolicy,
  type CapabilityDescriptor,
  type NodeManifest,
} from '../src/index.js'

function makeManifest(overrides: Partial<NodeManifest> = {}): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId: 'sensor-1',
    name: 'Sensor One',
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [
      {
        id: 'sensor.read',
        kind: 'command',
        description: 'Read sensor value',
        exposeToAgent: true,
        sideEffects: 'read',
      },
      {
        id: 'sensor.calibrate',
        kind: 'command',
        description: 'Calibrate sensor',
        exposeToAgent: false,
        sideEffects: 'physical',
      },
    ],
    ...overrides,
  }
}

describe('@workbench/protocol', () => {
  it('validates compliant NodeManifest and WireFrames and rejects malformed ones', () => {
    const valid = validateNodeManifest(makeManifest())
    expect(valid.ok).toBe(true)

    const badMajor = validateNodeManifest(makeManifest({ protocolVersion: '1.0.0' }))
    expect(badMajor.ok).toBe(false)

    const dupCaps = validateNodeManifest(
      makeManifest({
        provides: [
          { id: 'a.b', kind: 'command', description: '1' },
          { id: 'a.b', kind: 'command', description: '2' },
        ],
      }),
    )
    expect(dupCaps.ok).toBe(false)

    expect(validateWireFrame({ type: 'ping', ts: Date.now() }).ok).toBe(true)
    expect(validateWireFrame({ type: 'unknown:frame' }).ok).toBe(false)
    expect(validateWireFrame({ type: 'rpc:req', id: '1', method: 'bad method with spaces' }).ok).toBe(false)
  })

  it('enforces fail-closed access control for isolated-proc and remote-node', () => {
    const policy: AccessPolicy = {
      rules: [
        {
          nodeId: 'sensor-1',
          allowActions: ['rpc:demo.*', 'state:demo.counter'],
          allowAgentTools: ['sensor.read'],
        },
      ],
    }

    expect(evaluateAccess(policy, { nodeId: 'host', trustTier: 'owner-inproc' }, 'rpc:any.thing')).toEqual({
      kind: 'allow',
    })

    // Exact and single-segment wildcard match
    expect(evaluateAccess(policy, { nodeId: 'sensor-1', trustTier: 'remote-node' }, 'rpc:demo.ping')).toEqual({
      kind: 'allow',
    })
    expect(evaluateAccess(policy, { nodeId: 'sensor-1', trustTier: 'isolated-proc' }, 'state:demo.counter')).toEqual({
      kind: 'allow',
    })

    // Multi-segment wildcard must NOT match across dots
    expect(evaluateAccess(policy, { nodeId: 'sensor-1', trustTier: 'remote-node' }, 'rpc:demo.sub.ping')).toEqual({
      kind: 'deny',
      reason: 'no-allow',
    })

    // Unlisted node or unlisted action is denied fail-closed
    expect(evaluateAccess(policy, { nodeId: 'unknown-node', trustTier: 'remote-node' }, 'rpc:demo.ping')).toEqual({
      kind: 'deny',
      reason: 'no-allow',
    })
    expect(evaluateAccess(undefined, { nodeId: 'sensor-1', trustTier: 'isolated-proc' }, 'rpc:demo.ping')).toEqual({
      kind: 'deny',
      reason: 'no-allow',
    })

    // Bare '*' is rejected unless allowWildcardAll === true
    const wildcardPolicy: AccessPolicy = {
      rules: [{ nodeId: 'sensor-1', allowActions: ['*'] }],
    }
    expect(
      evaluateAccess(wildcardPolicy, { nodeId: 'sensor-1', trustTier: 'remote-node' }, 'rpc:anything'),
    ).toEqual({ kind: 'deny', reason: 'no-allow' })
  })

  it('requires BOTH exposeToAgent=true and explicit allowAgentTools match', () => {
    const policy: AccessPolicy = {
      rules: [
        {
          nodeId: 'sensor-1',
          allowActions: [],
          allowAgentTools: ['sensor.read', 'sensor.calibrate'],
        },
      ],
    }

    const readCap: CapabilityDescriptor = {
      id: 'sensor.read',
      kind: 'command',
      description: 'Read',
      exposeToAgent: true,
    }
    const calibrateCap: CapabilityDescriptor = {
      id: 'sensor.calibrate',
      kind: 'command',
      description: 'Calibrate',
      exposeToAgent: false,
    }
    const unlistedCap: CapabilityDescriptor = {
      id: 'sensor.reset',
      kind: 'command',
      description: 'Reset',
      exposeToAgent: true,
    }

    expect(isAgentToolAllowed(policy, 'sensor-1', readCap)).toBe(true)
    expect(isAgentToolAllowed(policy, 'sensor-1', calibrateCap)).toBe(false)
    expect(isAgentToolAllowed(policy, 'sensor-1', unlistedCap)).toBe(false)
  })

  it('runs monotonic guards where deny cannot be overridden by subsequent abstain guards', async () => {
    const res = await runMonotonicGuards(
      [
        () => ({ kind: 'abstain' }),
        () => ({ kind: 'deny', reason: 'physical-estop-active' }),
        () => ({ kind: 'abstain' }),
      ],
      {
        principal: { nodeId: 'host', trustTier: 'owner-inproc' },
        action: 'rpc:robot.move',
      },
    )

    expect(res).toEqual({ kind: 'deny', reason: 'physical-estop-active' })
  })

  it('scopes access rules, agent tools, and monotonic guard strictly by tenantId', async () => {
    expect(normalizeTenantId(undefined)).toBe(DEFAULT_TENANT_ID)
    expect(normalizeTenantId('  ')).toBe(DEFAULT_TENANT_ID)
    expect(normalizeTenantId(' alice ')).toBe('alice')
    expect(() => normalizeTenantId('bad\u0000id')).toThrow(/INVALID_TENANT_ID/)

    const policy: AccessPolicy = {
      rules: [
        {
          nodeId: 'my-phone',
          tenantId: 'alice',
          allowActions: ['rpc:phone.ping'],
          allowAgentTools: ['phone.ping'],
        },
      ],
    }
    const cap: CapabilityDescriptor = {
      id: 'phone.ping',
      kind: 'command',
      description: 'Ping phone',
      exposeToAgent: true,
    }

    // Same nodeId in another tenant (or default tenant) is denied fail-closed
    expect(
      evaluateAccess(policy, { nodeId: 'my-phone', trustTier: 'remote-node', tenantId: 'alice' }, 'rpc:phone.ping'),
    ).toEqual({ kind: 'allow' })
    expect(
      evaluateAccess(policy, { nodeId: 'my-phone', trustTier: 'remote-node', tenantId: 'bob' }, 'rpc:phone.ping'),
    ).toEqual({ kind: 'deny', reason: 'no-allow' })
    expect(
      evaluateAccess(policy, { nodeId: 'my-phone', trustTier: 'remote-node' }, 'rpc:phone.ping'),
    ).toEqual({ kind: 'deny', reason: 'no-allow' })

    expect(isAgentToolAllowed(policy, 'my-phone', cap, 'alice')).toBe(true)
    expect(isAgentToolAllowed(policy, 'my-phone', cap, 'bob')).toBe(false)

    // Monotonic tenant guard denies cross-tenant access and cannot be overridden by subsequent abstain
    const guard = createTenantIsolationGuard()
    const denied = await runMonotonicGuards([guard, () => ({ kind: 'abstain' })], {
      principal: { nodeId: 'alice-app', trustTier: 'remote-node', tenantId: 'alice' },
      action: 'rpc:phone.ping',
      targetTenantId: 'bob',
    })
    expect(denied).toEqual({ kind: 'deny', reason: 'cross-tenant-forbidden' })

    const allowedSame = await runMonotonicGuards([guard], {
      principal: { nodeId: 'alice-app', trustTier: 'remote-node', tenantId: 'alice' },
      action: 'rpc:phone.ping',
      targetTenantId: 'alice',
    })
    expect(allowedSame).toEqual({ kind: 'allow' })

    const allowedOwner = await runMonotonicGuards([guard], {
      principal: { nodeId: 'host', trustTier: 'owner-inproc' },
      action: 'rpc:phone.ping',
      targetTenantId: 'bob',
    })
    expect(allowedOwner).toEqual({ kind: 'allow' })
  })
})
