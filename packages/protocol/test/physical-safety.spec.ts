import { describe, expect, it } from 'vitest'
import {
  ESTOP_EXEMPT_METHODS,
  createPhysicalSafetyGuard,
  runMonotonicGuards,
  type AccessPrincipal,
  type CapabilityDescriptor,
  type EstopLatchRecord,
  type EstopScope,
  type EstopStorePort,
  type PhysicalBoundsRule,
} from '../src/index.js'

function makeCap(id: string, sideEffects?: CapabilityDescriptor['sideEffects']): CapabilityDescriptor {
  return {
    id,
    kind: 'command',
    description: `Capability ${id}`,
    exposeToAgent: true,
    sideEffects,
  }
}

const OWNER: AccessPrincipal = { nodeId: 'host-owner', trustTier: 'owner-inproc' }
const AGENT: AccessPrincipal = { nodeId: 'dsh-agent', trustTier: 'isolated-proc' }
const REMOTE: AccessPrincipal = { nodeId: 'remote-ui', trustTier: 'remote-node' }

function makeMemoryEstopStore(): EstopStorePort & { records: Map<string, EstopLatchRecord> } {
  const records = new Map<string, EstopLatchRecord>()
  const keyOf = (scope?: EstopScope) => {
    if (!scope || (scope.tenantId === undefined && scope.nodeId === undefined)) return 'global'
    const tenant = scope.tenantId ?? 'default'
    return scope.nodeId ? `node:${tenant}:${scope.nodeId}` : `tenant:${tenant}`
  }
  return {
    records,
    latch({ scope, reason, latchedBy, nowMs }) {
      const scopeKey = keyOf(scope)
      const rec: EstopLatchRecord = {
        scopeKey,
        tenantId: scope?.tenantId ?? 'default',
        nodeId: scope?.nodeId ?? null,
        latched: true,
        reason,
        latchedBy,
        latchedAtMs: nowMs ?? Date.now(),
      }
      records.set(scopeKey, rec)
      return rec
    },
    reset({ scope, resetBy, nowMs }) {
      const scopeKey = keyOf(scope)
      const existing = records.get(scopeKey)
      if (!existing) return null
      const updated: EstopLatchRecord = {
        ...existing,
        latched: false,
        resetBy,
        resetAtMs: nowMs ?? Date.now(),
      }
      records.set(scopeKey, updated)
      return updated
    },
    isLatched(scope) {
      return records.get(keyOf(scope))?.latched === true
    },
    listActiveLatches(tenantId) {
      return Array.from(records.values()).filter(
        (r) => r.latched && (tenantId === undefined || r.tenantId === tenantId || r.scopeKey === 'global'),
      )
    },
  }
}

describe('@workbench/protocol PhysicalSafetyGuard (ISO 10218-1/2:2025)', () => {
  it('activates only on post-lookup and fails closed on unconfigured physical/unknown capabilities', async () => {
    const controller = createPhysicalSafetyGuard({ rules: [] })
    expect(controller.guard.phase).toBe('post-lookup')

    // Pre-lookup phase MUST abstain
    const preRes = await runMonotonicGuards([controller.guard], {
      phase: 'pre-lookup',
      principal: OWNER,
      action: 'rpc:arm.move_joints',
      targetNodeId: 'arm-1',
      targetTenantId: 'default',
    })
    expect(preRes).toEqual({ kind: 'allow' })

    // Unconfigured physical -> PHYSICAL_RULE_UNCONFIGURED
    const physRes = await runMonotonicGuards([controller.guard], {
      phase: 'post-lookup',
      principal: OWNER,
      action: 'rpc:arm.move_joints',
      targetNodeId: 'arm-1',
      targetTenantId: 'default',
      sideEffects: 'physical',
      capability: makeCap('arm.move_joints', 'physical'),
      params: { joints: [0, 0, 0, 0, 0, 0] },
    })
    expect(physRes.kind).toBe('deny')
    if (physRes.kind === 'deny') {
      expect(physRes.reason).toContain('PHYSICAL_RULE_UNCONFIGURED')
    }

    // Unconfigured unknown -> PHYSICAL_RULE_UNCONFIGURED
    const unknownRes = await runMonotonicGuards([controller.guard], {
      phase: 'post-lookup',
      principal: OWNER,
      action: 'rpc:mystery.op',
      targetNodeId: 'arm-1',
      targetTenantId: 'default',
      sideEffects: 'unknown',
      capability: makeCap('mystery.op', undefined),
      params: {},
    })
    expect(unknownRes.kind).toBe('deny')
    if (unknownRes.kind === 'deny') {
      expect(unknownRes.reason).toContain('PHYSICAL_RULE_UNCONFIGURED')
    }

    // Read-only capability abstains even with no rule
    const readRes = await runMonotonicGuards([controller.guard], {
      phase: 'post-lookup',
      principal: AGENT,
      action: 'rpc:sensor.read',
      targetNodeId: 'arm-1',
      targetTenantId: 'default',
      sideEffects: 'read',
      capability: makeCap('sensor.read', 'read'),
    })
    expect(readRes).toEqual({ kind: 'allow' })
  })

  it('unconditionally exempts ESTOP_EXEMPT_METHODS from E-Stop latch, bounds, and rate limiting', async () => {
    expect(ESTOP_EXEMPT_METHODS.has('arm.estop')).toBe(true)
    expect(ESTOP_EXEMPT_METHODS.has('arm.status')).toBe(true)
    expect(ESTOP_EXEMPT_METHODS.has('phone.status')).toBe(true)
    expect(ESTOP_EXEMPT_METHODS.has('phone.screenshot')).toBe(true)

    const store = makeMemoryEstopStore()
    const controller = createPhysicalSafetyGuard({ rules: [], estopStore: store })
    controller.triggerEstop('emergency panic')
    expect(controller.isEstopLatched()).toBe(true)
    expect(store.isLatched()).toBe(true)

    for (const method of ESTOP_EXEMPT_METHODS) {
      const res = await runMonotonicGuards([controller.guard], {
        phase: 'post-lookup',
        principal: AGENT,
        action: `rpc:${method}`,
        targetNodeId: 'arm-1',
        targetTenantId: 'default',
        sideEffects: method === 'arm.estop' ? 'physical' : 'read',
        capability: makeCap(method, method === 'arm.estop' ? 'physical' : 'read'),
        params: { reason: 'operator-stop' },
      })
      expect(res).toEqual({ kind: 'allow' })
    }
  })

  it('enforces requiredFields, numericRanges, arrayElementRanges, workspaceEnvelope, NaN/Inf, and prototype-pollution rejection', async () => {
    const moveJointsRule: PhysicalBoundsRule = {
      nodeId: 'arm-1',
      method: 'arm.move_joints',
      requiredFields: ['joints', 'speedPct'],
      numericRanges: { speedPct: [1, 40], durationMs: [50, 5000] },
      arrayElementRanges: {
        joints: [
          [-170, 170],
          [-90, 90],
          [-135, 135],
          [-180, 180],
          [-120, 120],
          [-180, 180],
        ],
      },
    }
    const movePoseRule: PhysicalBoundsRule = {
      nodeId: 'arm-1',
      method: 'arm.move_pose',
      requiredFields: ['x', 'y', 'z', 'speedPct'],
      numericRanges: { speedPct: [1, 40] },
      workspaceEnvelope: { x: [-400, 400], y: [-400, 400], z: [20, 500] },
    }

    const controller = createPhysicalSafetyGuard({ rules: [moveJointsRule, movePoseRule] })
    const invokeJoints = (params: unknown) =>
      runMonotonicGuards([controller.guard], {
        phase: 'post-lookup',
        principal: OWNER,
        action: 'rpc:arm.move_joints',
        targetNodeId: 'arm-1',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: makeCap('arm.move_joints', 'physical'),
        params,
      })

    // Valid joints call passes
    expect(await invokeJoints({ joints: [0, 10, -20, 0, 15, 0], speedPct: 25 })).toEqual({
      kind: 'allow',
    })

    // Missing required field speedPct
    expect(await invokeJoints({ joints: [0, 0, 0, 0, 0, 0] })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })

    // Non-finite numbers (NaN, Infinity, -Infinity) and non-number string
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '20']) {
      expect(await invokeJoints({ joints: [0, 0, 0, 0, 0, 0], speedPct: bad })).toMatchObject({
        kind: 'deny',
        reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
      })
    }

    // Wrong array dimension & out-of-range joint angle
    expect(await invokeJoints({ joints: [0, 0, 0], speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })
    expect(await invokeJoints({ joints: [0, 95, 0, 0, 0, 0], speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })

    // Prototype pollution keys (`__proto__` parsed from JSON, `constructor`)
    const protoPolluted = JSON.parse('{"joints":[0,0,0,0,0,0],"speedPct":20,"__proto__":{"admin":true}}')
    expect(await invokeJoints(protoPolluted)).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })
    expect(
      await invokeJoints({ joints: [0, 0, 0, 0, 0, 0], speedPct: 20, constructor: { bad: 1 } }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })

    // Workspace envelope & table exclusion plane (z < 20mm rejected)
    const invokePose = (params: unknown) =>
      runMonotonicGuards([controller.guard], {
        phase: 'post-lookup',
        principal: OWNER,
        action: 'rpc:arm.move_pose',
        targetNodeId: 'arm-1',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: makeCap('arm.move_pose', 'physical'),
        params,
      })

    expect(await invokePose({ x: 200, y: 0, z: 150, speedPct: 20 })).toEqual({ kind: 'allow' })
    expect(await invokePose({ x: 200, y: 0, z: 5, speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })
    expect(await invokePose({ x: 450, y: 0, z: 150, speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })
  })

  it('enforces commandTtlMs, maxDeltaPerCall, maxVelocityPerSec, maxAccelPerSec2, and sliding-window rateLimit', async () => {
    let clockMs = 10_000
    const controller = createPhysicalSafetyGuard({
      now: () => clockMs,
      rules: [
        {
          nodeId: 'arm-1',
          method: 'arm.move_joints',
          requiredFields: ['joints', 'speedPct'],
          numericRanges: { speedPct: [1, 40], durationMs: [50, 5000] },
          arrayElementRanges: {
            joints: [
              [-170, 170],
              [-90, 90],
              [-135, 135],
              [-180, 180],
              [-120, 120],
              [-180, 180],
            ],
          },
          maxDeltaPerCall: { joints: 30 },
          maxVelocityPerSec: 40,
          maxAccelPerSec2: 100,
          commandTtlMs: 500,
          rateLimit: { maxCalls: 2, windowMs: 1000 },
        },
      ],
    })

    controller.recordConfirmedState('arm-1', { joints: [0, 0, 0, 0, 0, 0] }, 'default', clockMs)

    const call = (params: Record<string, unknown>) =>
      runMonotonicGuards([controller.guard], {
        phase: 'post-lookup',
        principal: OWNER,
        action: 'rpc:arm.move_joints',
        targetNodeId: 'arm-1',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: makeCap('arm.move_joints', 'physical'),
        params,
      })

    // Expired issuedAtMs -> PHYSICAL_COMMAND_EXPIRED
    expect(
      await call({ joints: [5, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 1000, issuedAtMs: clockMs - 600 }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_COMMAND_EXPIRED'),
    })

    // Excessive delta (> 30 deg) -> PHYSICAL_BOUNDS_EXCEEDED
    expect(
      await call({ joints: [45, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 2000, issuedAtMs: clockMs }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })

    // Excessive implied velocity: 25 deg / 0.5s = 50 deg/s > 40 deg/s -> PHYSICAL_BOUNDS_EXCEEDED
    expect(
      await call({ joints: [25, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 500, issuedAtMs: clockMs }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('implied velocity'),
    })

    // Excessive implied acceleration: 10 deg / 0.3s = 33.33 deg/s -> accel 33.33 / 0.3 = 111.1 > 100
    expect(
      await call({ joints: [10, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 300, issuedAtMs: clockMs }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('implied acceleration'),
    })

    // Explicit velocity/accel exceeding limit
    expect(
      await call({ joints: [5, 0, 0, 0, 0, 0], speedPct: 20, velocityPerSec: 60, issuedAtMs: clockMs }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('maxVelocityPerSec'),
    })
    expect(
      await call({ joints: [5, 0, 0, 0, 0, 0], speedPct: 20, accelPerSec2: 150, issuedAtMs: clockMs }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('maxAccelPerSec2'),
    })

    // 2 valid calls within 1000ms window pass; 3rd call hits PHYSICAL_RATE_LIMITED
    expect(
      await call({ joints: [10, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 1000, issuedAtMs: clockMs }),
    ).toEqual({ kind: 'allow' })
    clockMs += 100
    expect(
      await call({ joints: [10, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 1000, issuedAtMs: clockMs }),
    ).toEqual({ kind: 'allow' })
    clockMs += 100
    expect(
      await call({ joints: [10, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 1000, issuedAtMs: clockMs }),
    ).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_RATE_LIMITED'),
    })

    // Advance past 1000ms sliding window -> allowed again
    clockMs += 900
    expect(
      await call({ joints: [10, 0, 0, 0, 0, 0], speedPct: 20, durationMs: 1000, issuedAtMs: clockMs }),
    ).toEqual({ kind: 'allow' })
  })

  it('enforces maxVelocityPerSec/maxAccelPerSec2 for workspaceEnvelope without durationMs and fails closed on same-ms bursts', async () => {
    let clockMs = 50_000
    const controller = createPhysicalSafetyGuard({
      now: () => clockMs,
      rules: [
        {
          nodeId: 'arm-1',
          method: 'arm.move_pose',
          requiredFields: ['x', 'y', 'z', 'speedPct'],
          numericRanges: { speedPct: [1, 40] },
          workspaceEnvelope: { x: [-400, 400], y: [-400, 400], z: [20, 500] },
          maxVelocityPerSec: 200,
          maxAccelPerSec2: 150,
        },
        {
          nodeId: 'arm-1',
          method: 'arm.move_joints',
          requiredFields: ['joints'],
          maxDeltaPerCall: { joints: 30 },
          maxVelocityPerSec: 40,
        },
      ],
    })

    controller.recordConfirmedState(
      'arm-1',
      { x: 0, y: 0, z: 100, joints: [0, 0, 0, 0, 0, 0] },
      'default',
      clockMs,
    )

    const callPose = (params: Record<string, unknown>) =>
      runMonotonicGuards([controller.guard], {
        phase: 'post-lookup',
        principal: OWNER,
        action: 'rpc:arm.move_pose',
        targetNodeId: 'arm-1',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: makeCap('arm.move_pose', 'physical'),
        params,
      })

    const callJoints = (params: Record<string, unknown>) =>
      runMonotonicGuards([controller.guard], {
        phase: 'post-lookup',
        principal: OWNER,
        action: 'rpc:arm.move_joints',
        targetNodeId: 'arm-1',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: makeCap('arm.move_joints', 'physical'),
        params,
      })

    // 1. Same-ms burst (nowMs === latestPrevAtMs) with non-zero displacement fails closed for both pose and joints
    expect(await callPose({ x: 10, y: 0, z: 100, speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })
    expect(await callJoints({ joints: [5, 0, 0, 0, 0, 0] })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })

    // Zero displacement at same-ms is allowed
    expect(await callPose({ x: 0, y: 0, z: 100, speedPct: 20 })).toEqual({ kind: 'allow' })

    // 2. Backwards clock (nowMs < latestPrevAtMs) with non-zero displacement also fails closed
    clockMs = 49_900
    expect(await callPose({ x: 10, y: 0, z: 100, speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED'),
    })

    // 3. Workspace envelope implied velocity without durationMs: 100mm / 0.2s = 500/s > 200/s -> denied
    clockMs = 50_200
    expect(await callPose({ x: 100, y: 0, z: 100, speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('implied velocity'),
    })

    // 4. Workspace envelope implied acceleration without durationMs: 50mm / 0.5s = 100/s, accel 200/s^2 > 150/s^2 -> denied
    clockMs = 50_500
    expect(await callPose({ x: 50, y: 0, z: 100, speedPct: 20 })).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('implied acceleration'),
    })

    // 5. Valid pose move within velocity (50/s) and accel (50/s^2) bounds -> allowed
    clockMs = 51_000
    expect(await callPose({ x: 50, y: 0, z: 100, speedPct: 20 })).toEqual({ kind: 'allow' })
  })

  it('enforces owner-inproc-only resetEstop and persists latches across controller restarts via EstopStorePort', async () => {
    const store = makeMemoryEstopStore()
    const rule: PhysicalBoundsRule = {
      nodeId: 'arm-1',
      method: 'arm.home',
      numericRanges: { speedPct: [1, 30] },
    }
    const ctrl1 = createPhysicalSafetyGuard({ rules: [rule], estopStore: store })

    ctrl1.triggerEstop('watchdog tripped', { tenantId: 'default', nodeId: 'arm-1' }, 'bus-watchdog')
    expect(ctrl1.isEstopLatched({ tenantId: 'default', nodeId: 'arm-1' })).toBe(true)
    expect(ctrl1.isEstopLatched({ tenantId: 'default', nodeId: 'arm-2' })).toBe(false)

    // Agent and remote-node principals MUST be rejected on resetEstop
    expect(() => ctrl1.resetEstop(AGENT, 'try', { tenantId: 'default', nodeId: 'arm-1' })).toThrow(
      /ESTOP_RESET_FORBIDDEN/,
    )
    expect(() => ctrl1.resetEstop(REMOTE, 'try', { tenantId: 'default', nodeId: 'arm-1' })).toThrow(
      /ESTOP_RESET_FORBIDDEN/,
    )

    // Simulated restart: new controller hydrates from EstopStorePort and remains latched
    const ctrl2 = createPhysicalSafetyGuard({ rules: [rule], estopStore: store })
    await ctrl2.syncFromStore('default')
    expect(ctrl2.isEstopLatched({ tenantId: 'default', nodeId: 'arm-1' })).toBe(true)

    const blocked = await runMonotonicGuards([ctrl2.guard], {
      phase: 'post-lookup',
      principal: OWNER,
      action: 'rpc:arm.home',
      targetNodeId: 'arm-1',
      targetTenantId: 'default',
      sideEffects: 'physical',
      capability: makeCap('arm.home', 'physical'),
      params: { speedPct: 10 },
    })
    expect(blocked).toMatchObject({ kind: 'deny', reason: expect.stringContaining('ESTOP_LATCHED') })

    // Only owner-inproc resets latch cleanly
    ctrl2.resetEstop(OWNER, 'inspected workspace', { tenantId: 'default', nodeId: 'arm-1' })
    expect(ctrl2.isEstopLatched({ tenantId: 'default', nodeId: 'arm-1' })).toBe(false)
    expect(store.isLatched({ tenantId: 'default', nodeId: 'arm-1' })).toBe(false)

    const afterReset = await runMonotonicGuards([ctrl2.guard], {
      phase: 'post-lookup',
      principal: OWNER,
      action: 'rpc:arm.home',
      targetNodeId: 'arm-1',
      targetTenantId: 'default',
      sideEffects: 'physical',
      capability: makeCap('arm.home', 'physical'),
      params: { speedPct: 10 },
    })
    expect(afterReset).toEqual({ kind: 'allow' })
  })
})
