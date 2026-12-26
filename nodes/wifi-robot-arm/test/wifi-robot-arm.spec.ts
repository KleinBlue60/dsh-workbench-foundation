import { afterEach, describe, expect, it } from 'vitest'
import {
  createPhysicalSafetyGuard,
  runMonotonicGuards,
  type AccessPrincipal,
  type StreamDataFrame,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import {
  DEFAULT_JOINT_LIMITS,
  DEFAULT_WORKSPACE_ENVELOPE,
  SimArmDriver,
  computeForwardKinematics,
  createDefaultArmSafetyRules,
  createWifiRobotArmManifest,
  createWifiRobotArmNode,
  solveInverseKinematics,
  type ArmTelemetrySample,
} from '../src/index.js'

function createMockTransportPair(): [TransportChannel, TransportChannel] {
  const aFrames = new Set<(f: WireFrame) => void>()
  const bFrames = new Set<(f: WireFrame) => void>()
  const aClose = new Set<(r?: string) => void>()
  const bClose = new Set<(r?: string) => void>()

  const make = (
    myF: Set<(f: WireFrame) => void>,
    peerF: Set<(f: WireFrame) => void>,
    myC: Set<(r?: string) => void>,
    peerC: Set<(r?: string) => void>,
  ): TransportChannel => ({
    kind: 'mock',
    async send(frame) {
      queueMicrotask(() => {
        for (const fn of peerF) fn(frame)
      })
    },
    onFrame(fn) {
      myF.add(fn)
      return () => myF.delete(fn)
    },
    onClose(fn) {
      myC.add(fn)
      return () => myC.delete(fn)
    },
    async close() {
      for (const fn of myC) fn('closed')
      for (const fn of peerC) fn('peer-closed')
    },
  })

  return [make(aFrames, bFrames, aClose, bClose), make(bFrames, aFrames, bClose, aClose)]
}

describe('@workbench/node-wifi-robot-arm R2 kinematics, telemetry, dead-man watchdog & safety integration', () => {
  const disposers: Array<() => void | Promise<void>> = []

  afterEach(async () => {
    for (const fn of disposers.splice(0)) {
      await fn()
    }
  })

  it('defaults allowAgentControl to false and declares ZERO raw serial/PWM/G-code primitives', () => {
    const defaultManifest = createWifiRobotArmManifest()
    const byId = new Map(defaultManifest.provides.map((c) => [c.id, c]))

    // High-level primitives only
    expect(byId.get('arm.status')?.sideEffects).toBe('read')
    expect(byId.get('arm.status')?.exposeToAgent).toBe(true)
    expect(byId.get('arm.estop')?.sideEffects).toBe('physical')
    expect(byId.get('arm.estop')?.exposeToAgent).toBe(true)

    for (const physicalId of ['arm.home', 'arm.move_joints', 'arm.move_pose', 'arm.grip']) {
      expect(byId.get(physicalId)?.sideEffects).toBe('physical')
      expect(byId.get(physicalId)?.exposeToAgent).toBe(false)
    }
    expect(byId.get('arm.telemetry')?.kind).toBe('stream')

    // Zero low-level unsafe endpoints
    for (const cap of defaultManifest.provides) {
      expect(cap.id).not.toMatch(/serial|pwm|gcode|raw|shell/i)
    }

    // Explicit opt-in exposes physical commands
    const enabledManifest = createWifiRobotArmManifest({ allowAgentControl: true })
    expect(enabledManifest.provides.find((c) => c.id === 'arm.move_joints')?.exposeToAgent).toBe(true)
  })

  it('validates 6-DOF FK/IK round-trip, smooth motion interpolation, joint limits, workspace envelope, and hardware STO', async () => {
    // Exact FK <-> IK round-trip at home & target pose
    const homePose = computeForwardKinematics([0, 0, 0, 0, 0, 0])
    expect(homePose).toEqual({ x: 200, y: 0, z: 340, rx: 0, ry: 0, rz: 0 })
    expect(solveInverseKinematics(homePose, DEFAULT_JOINT_LIMITS)).toEqual([0, 0, 0, 0, 0, 0])

    const targetPose = { x: 180, y: 120, z: 250, rx: 10, ry: -15, rz: 20 }
    const solvedJoints = solveInverseKinematics(targetPose, DEFAULT_JOINT_LIMITS)
    const reconstructed = computeForwardKinematics(solvedJoints)
    expect(reconstructed.x).toBeCloseTo(targetPose.x, 1)
    expect(reconstructed.y).toBeCloseTo(targetPose.y, 1)
    expect(reconstructed.z).toBeCloseTo(targetPose.z, 1)

    const driver = new SimArmDriver({ watchdogEnabled: false, stepIntervalMs: 5 })
    disposers.push(() => driver.dispose())

    // Out-of-bounds joint & workspace envelope (table collision z < 20mm) rejected
    await expect(driver.moveJoints([0, 100, 0, 0, 0, 0], 20)).rejects.toThrow(/PHYSICAL_BOUNDS_EXCEEDED/)
    await expect(driver.moveJoints([Number.NaN, 0, 0, 0, 0, 0], 20)).rejects.toThrow(/PHYSICAL_BOUNDS_EXCEEDED/)
    await expect(driver.movePose({ x: 200, y: 0, z: 10 }, 20)).rejects.toThrow(/PHYSICAL_BOUNDS_EXCEEDED/)
    expect(DEFAULT_WORKSPACE_ENVELOPE.z[0]).toBe(20)

    // Smooth move_joints, move_pose, grip, home
    const moved = await driver.moveJoints([15, 10, -10, 5, 0, 0], 30, 20)
    expect(moved.joints).toEqual([15, 10, -10, 5, 0, 0])

    const posed = await driver.movePose(targetPose, 30, 20)
    expect(posed.pose.x).toBeCloseTo(targetPose.x, 1)
    expect(posed.pose.y).toBeCloseTo(targetPose.y, 1)
    expect(posed.pose.z).toBeCloseTo(targetPose.z, 1)

    const gripped = await driver.setGrip(35, 25)
    expect(gripped.gripOpenPct).toBe(35)
    expect(gripped.gripForcePct).toBe(25)

    // Hardware STO cuts torque and blocks software reset until physically released
    const stoStatus = driver.triggerHardwareSto('physical red mushroom pressed')
    expect(stoStatus.hardwareStoActive).toBe(true)
    expect(stoStatus.torqueEnabled).toBe(false)
    expect(stoStatus.estopLatched).toBe(true)
    expect(() => driver.resetEstop()).toThrow(/HARDWARE_STO_ACTIVE/)
    await expect(driver.home({ speedPct: 20, durationMs: 10 })).rejects.toThrow(/ESTOP_LATCHED/)

    driver.releaseHardwareSto()
    const resetStatus = driver.resetEstop('workspace clear')
    expect(resetStatus.torqueEnabled).toBe(true)
    expect(resetStatus.estopLatched).toBe(false)

    const homed = await driver.home({ speedPct: 30, durationMs: 15 })
    expect(homed.joints).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('triggers local <= 500 ms monotonic-clock dead-man torque cutoff and aborts in-flight motion', async () => {
    let monoMs = 1_000
    const cutoffs: string[] = []
    const driver = new SimArmDriver({
      watchdogTimeoutMs: 400,
      watchdogEnabled: false,
      stepIntervalMs: 10,
      monotonicNow: () => monoMs,
      onWatchdogCutoff: (reason) => cutoffs.push(reason),
    })
    disposers.push(() => driver.dispose())

    // Within 400ms heartbeat keeps torque live
    monoMs += 350
    expect(driver.checkWatchdog()).toBe(false)
    driver.feedWatchdog()
    monoMs += 350
    expect(driver.checkWatchdog()).toBe(false)

    // Start a smooth motion and let heartbeat expire mid-move (> 400ms) -> immediate halt + torque cutoff!
    const motionPromise = driver.moveJoints([30, 0, 0, 0, 0, 0], 20, 100)
    await new Promise((r) => setTimeout(r, 15))
    monoMs += 450 // exceeds 400ms (<= 500ms) limit!
    await expect(motionPromise).rejects.toThrow(/WATCHDOG_TIMEOUT/)

    const st = driver.getStatus()
    expect(st.watchdogTripped).toBe(true)
    expect(st.torqueEnabled).toBe(false)
    expect(st.estopLatched).toBe(true)
    expect(st.moving).toBe(false)
    expect(cutoffs).toHaveLength(1)
  })

  it('streams 50Hz Channel 4 arm.telemetry and integrates cleanly with PhysicalSafetyGuard', async () => {
    const [gatewaySide, armSide] = createMockTransportPair()
    const receivedFrames: WireFrame[] = []

    gatewaySide.onFrame((frame) => {
      receivedFrames.push(frame)
      if (frame.type === 'hello') {
        void gatewaySide.send({
          type: 'hello:ack',
          ok: true,
          protocolVersion: '2.0.0',
          grantedCapabilities: frame.manifest.provides.map((c) => c.id),
        })
      }
    })

    const armNode = createWifiRobotArmNode({
      nodeId: 'wifi-robot-arm',
      allowAgentControl: true,
      telemetryHz: 50,
      autoStartTelemetry: true,
      simOptions: { watchdogEnabled: false, stepIntervalMs: 5 },
    })
    const disconnect = await armNode.connect(armSide)
    disposers.push(disconnect)

    // Wait ~110ms for multiple 50Hz (20ms) telemetry frames
    await new Promise((r) => setTimeout(r, 110))
    const telemetryFrames = receivedFrames.filter((f): f is StreamDataFrame => f.type === 'stream:data')
    expect(telemetryFrames.length).toBeGreaterThanOrEqual(3)
    expect(telemetryFrames[0]!.streamId).toBe('arm.telemetry')
    // Strictly monotonic sequence numbers
    for (let i = 1; i < telemetryFrames.length; i += 1) {
      expect(telemetryFrames[i]!.seq).toBeGreaterThan(telemetryFrames[i - 1]!.seq)
    }
    const sample = telemetryFrames[0]!.payload as ArmTelemetrySample
    expect(sample.joints).toHaveLength(6)
    expect(sample.torqueEnabled).toBe(true)

    // Pause telemetry via stream:ctrl
    await gatewaySide.send({
      type: 'stream:ctrl',
      channelId: 'arm-telemetry',
      streamId: 'arm.telemetry',
      action: 'pause',
      targetNodeId: 'wifi-robot-arm',
    })
    await new Promise((r) => setTimeout(r, 20))
    const countAfterPause = receivedFrames.filter((f) => f.type === 'stream:data').length
    await new Promise((r) => setTimeout(r, 60))
    expect(receivedFrames.filter((f) => f.type === 'stream:data').length).toBe(countAfterPause)

    // Integration with PhysicalSafetyGuard (default rules)
    let clockMs = 50_000
    const safety = createPhysicalSafetyGuard({
      now: () => clockMs,
      rules: createDefaultArmSafetyRules('wifi-robot-arm'),
    })
    safety.recordConfirmedState('wifi-robot-arm', { joints: [0, 0, 0, 0, 0, 0] }, 'default', clockMs)

    const owner: AccessPrincipal = { nodeId: 'host', trustTier: 'owner-inproc' }
    const manifest = createWifiRobotArmManifest({ allowAgentControl: true })
    const moveCap = manifest.provides.find((c) => c.id === 'arm.move_joints')!
    const estopCap = manifest.provides.find((c) => c.id === 'arm.estop')!

    // Valid move passes guard
    expect(
      await runMonotonicGuards([safety.guard], {
        phase: 'post-lookup',
        principal: owner,
        action: 'rpc:arm.move_joints',
        targetNodeId: 'wifi-robot-arm',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: moveCap,
        params: { joints: [10, 5, 0, 0, 0, 0], speedPct: 25, durationMs: 1000, issuedAtMs: clockMs },
      }),
    ).toEqual({ kind: 'allow' })

    // Excessive speedPct (> 40%) blocked by PhysicalSafetyGuard
    expect(
      await runMonotonicGuards([safety.guard], {
        phase: 'post-lookup',
        principal: owner,
        action: 'rpc:arm.move_joints',
        targetNodeId: 'wifi-robot-arm',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: moveCap,
        params: { joints: [10, 5, 0, 0, 0, 0], speedPct: 80, durationMs: 1000, issuedAtMs: clockMs },
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringContaining('PHYSICAL_BOUNDS_EXCEEDED') })

    // Trigger E-Stop -> arm.move_joints blocked, arm.estop STILL allowed (unconditionally exempt)
    safety.triggerEstop('test-latch', { tenantId: 'default', nodeId: 'wifi-robot-arm' })
    expect(
      await runMonotonicGuards([safety.guard], {
        phase: 'post-lookup',
        principal: owner,
        action: 'rpc:arm.move_joints',
        targetNodeId: 'wifi-robot-arm',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: moveCap,
        params: { joints: [10, 5, 0, 0, 0, 0], speedPct: 20, durationMs: 1000, issuedAtMs: clockMs },
      }),
    ).toMatchObject({ kind: 'deny', reason: expect.stringContaining('ESTOP_LATCHED') })

    expect(
      await runMonotonicGuards([safety.guard], {
        phase: 'post-lookup',
        principal: owner,
        action: 'rpc:arm.estop',
        targetNodeId: 'wifi-robot-arm',
        targetTenantId: 'default',
        sideEffects: 'physical',
        capability: estopCap,
        params: { reason: 'confirm-stop' },
      }),
    ).toEqual({ kind: 'allow' })

    // RPC arm.estop over transport actually latches driver torque cutoff
    const estopRes = new Promise<WireFrame>((resolve) => {
      const off = gatewaySide.onFrame((f) => {
        if (f.type === 'rpc:res' && f.id === 'rpc-estop-1') {
          off()
          resolve(f)
        }
      })
    })
    await gatewaySide.send({ type: 'rpc:req', id: 'rpc-estop-1', method: 'arm.estop', params: { reason: 'operator' } })
    const resFrame = await estopRes
    expect(resFrame).toMatchObject({
      type: 'rpc:res',
      id: 'rpc-estop-1',
      ok: true,
      data: expect.objectContaining({ estopLatched: true, torqueEnabled: false }),
    })
  })

  it('cleans up registered frame and close listeners if transport connect fails', async () => {
    const frameListeners = new Set<(f: WireFrame) => void>()
    const closeListeners = new Set<(r?: string) => void>()
    const failingTransport: TransportChannel = {
      kind: 'mock-failing',
      async send() {
        throw new Error('TRANSPORT_SEND_FAILED')
      },
      onFrame(fn) {
        frameListeners.add(fn)
        return () => frameListeners.delete(fn)
      },
      onClose(fn) {
        closeListeners.add(fn)
        return () => closeListeners.delete(fn)
      },
      async close() {
        for (const fn of closeListeners) fn('closed')
      },
    }

    const armNode = createWifiRobotArmNode({
      nodeId: 'wifi-robot-arm-fail',
      simOptions: { watchdogEnabled: false },
    })
    disposers.push(() => armNode.disconnect())

    await expect(armNode.connect(failingTransport)).rejects.toThrow(/TRANSPORT_SEND_FAILED/)
    expect(frameListeners.size).toBe(0)
    expect(closeListeners.size).toBe(0)
  })
})
