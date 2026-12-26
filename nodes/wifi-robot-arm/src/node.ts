import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type PhysicalBoundsRule,
  type TransportChannel,
  type TrustTier,
} from '@workbench/protocol'
import { DeviceNode } from '@workbench/node-sdk'
import {
  DEFAULT_ARM_WATCHDOG_TIMEOUT_MS,
  DEFAULT_JOINT_LIMITS,
  DEFAULT_WORKSPACE_ENVELOPE,
  SimArmDriver,
  type ArmDriver,
  type SimArmDriverOptions,
} from './sim-driver.js'

export interface CreateWifiRobotArmManifestOptions {
  nodeId?: string
  trustTier?: TrustTier
  /** Fail-closed default: `false` (physical motion primitives hidden from LLM agents unless explicitly opted in). */
  allowAgentControl?: boolean
  watchdogTimeoutMs?: number
}

/**
 * Declares ONLY high-level kinematic & safety primitives for the WiFi 6-DOF robot arm.
 * ZERO raw serial, raw PWM, or raw G-code endpoints are ever declared or exposed.
 */
export function createWifiRobotArmManifest(
  options: CreateWifiRobotArmManifestOptions = {},
): NodeManifest {
  const allowAgentControl = options.allowAgentControl === true
  const watchdogTimeoutMs = Math.min(500, Math.max(40, options.watchdogTimeoutMs ?? DEFAULT_ARM_WATCHDOG_TIMEOUT_MS))

  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId: options.nodeId ?? 'wifi-robot-arm',
    name: 'WiFi 6-DOF Robot Arm Node',
    version: '0.2.0',
    trustTier: options.trustTier ?? 'remote-node',
    metadata: {
      watchdogTimeoutMs,
      telemetryHz: 50,
    },
    provides: [
      {
        id: 'arm.status',
        kind: 'command',
        description: 'Read 6-DOF joint angles, Cartesian pose, gripper state, torque, E-Stop, and watchdog health.',
        exposeToAgent: true,
        sideEffects: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        id: 'arm.home',
        kind: 'command',
        description: 'Return robot arm smoothly to safe home joint configuration.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          properties: {
            speedPct: { type: 'number', minimum: 1, maximum: 40 },
            durationMs: { type: 'number', minimum: 50, maximum: 10000 },
            issuedAtMs: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'arm.move_joints',
        kind: 'command',
        description: 'Move 6-DOF robot arm joints to target angles (degrees) within joint limits.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          required: ['joints', 'speedPct'],
          properties: {
            joints: { type: 'array', minItems: 6, maxItems: 6 },
            speedPct: { type: 'number', minimum: 1, maximum: 40 },
            durationMs: { type: 'number', minimum: 50, maximum: 10000 },
            issuedAtMs: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'arm.move_pose',
        kind: 'command',
        description: 'Move robot arm end-effector to Cartesian pose (x, y, z mm; optional rx, ry, rz deg) inside workspace envelope.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          required: ['x', 'y', 'z', 'speedPct'],
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            z: { type: 'number' },
            rx: { type: 'number' },
            ry: { type: 'number' },
            rz: { type: 'number' },
            speedPct: { type: 'number', minimum: 1, maximum: 40 },
            durationMs: { type: 'number', minimum: 50, maximum: 10000 },
            issuedAtMs: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'arm.grip',
        kind: 'command',
        description: 'Set robot arm gripper opening percentage (0-100) and force limit.',
        exposeToAgent: allowAgentControl,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          required: ['openPct'],
          properties: {
            openPct: { type: 'number', minimum: 0, maximum: 100 },
            forcePct: { type: 'number', minimum: 1, maximum: 60 },
            issuedAtMs: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
      {
        id: 'arm.estop',
        kind: 'command',
        description: 'Immediately cut motor torque and latch emergency stop (always exempt from E-Stop blocking).',
        exposeToAgent: true,
        sideEffects: 'physical',
        inputSchema: {
          type: 'object',
          properties: { reason: { type: 'string', maxLength: 256 } },
          additionalProperties: false,
        },
      },
      {
        id: 'arm.state',
        kind: 'state',
        description: 'Latest confirmed robot arm state snapshot.',
      },
      {
        id: 'arm.telemetry',
        kind: 'stream',
        description: '50Hz Channel 4 real-time robot arm joint, pose, torque, and safety telemetry stream.',
      },
    ],
  }
}

export function createDefaultArmSafetyRules(
  nodeId = 'wifi-robot-arm',
  tenantId?: string,
): PhysicalBoundsRule[] {
  return [
    {
      tenantId,
      nodeId,
      method: 'arm.home',
      numericRanges: { speedPct: [1, 40], durationMs: [50, 10_000] },
      commandTtlMs: 5_000,
      rateLimit: { maxCalls: 5, windowMs: 5_000 },
    },
    {
      tenantId,
      nodeId,
      method: 'arm.move_joints',
      requiredFields: ['joints', 'speedPct'],
      numericRanges: { speedPct: [1, 40], durationMs: [50, 10_000] },
      arrayElementRanges: { joints: DEFAULT_JOINT_LIMITS },
      maxDeltaPerCall: { joints: 45 },
      maxVelocityPerSec: 60,
      maxAccelPerSec2: 180,
      commandTtlMs: 2_000,
      rateLimit: { maxCalls: 10, windowMs: 1_000 },
    },
    {
      tenantId,
      nodeId,
      method: 'arm.move_pose',
      requiredFields: ['x', 'y', 'z', 'speedPct'],
      numericRanges: { speedPct: [1, 40], durationMs: [50, 10_000] },
      workspaceEnvelope: DEFAULT_WORKSPACE_ENVELOPE,
      maxVelocityPerSec: 250,
      maxAccelPerSec2: 600,
      commandTtlMs: 2_000,
      rateLimit: { maxCalls: 10, windowMs: 1_000 },
    },
    {
      tenantId,
      nodeId,
      method: 'arm.grip',
      requiredFields: ['openPct'],
      numericRanges: { openPct: [0, 100], forcePct: [1, 60] },
      commandTtlMs: 2_000,
      rateLimit: { maxCalls: 10, windowMs: 1_000 },
    },
  ]
}

export interface CreateWifiRobotArmNodeOptions extends CreateWifiRobotArmManifestOptions {
  driver?: ArmDriver
  simOptions?: SimArmDriverOptions
  authToken?: string
  /** Telemetry push frequency in Hz (default 50 Hz = every 20 ms). */
  telemetryHz?: number
  telemetryChannelId?: string
  /** Auto-start 50Hz Channel 4 telemetry upon connect (default false; start via startTelemetry() or stream:ctrl open). */
  autoStartTelemetry?: boolean
}

export class WifiRobotArmNode {
  readonly node: DeviceNode
  readonly driver: ArmDriver
  readonly telemetryIntervalMs: number
  readonly telemetryChannelId: string

  private readonly ownsDriver: boolean
  private readonly autoStartTelemetry: boolean
  private telemetryTimer?: ReturnType<typeof setInterval>
  private unsubTransportFrame?: () => void
  private unsubTransportClose?: () => void
  private connected = false

  constructor(options: CreateWifiRobotArmNodeOptions = {}) {
    this.ownsDriver = !options.driver
    this.driver =
      options.driver ??
      new SimArmDriver({
        watchdogTimeoutMs: options.watchdogTimeoutMs,
        ...options.simOptions,
      })
    this.telemetryIntervalMs = Math.max(10, Math.round(1000 / Math.max(1, options.telemetryHz ?? 50)))
    this.telemetryChannelId = options.telemetryChannelId ?? 'arm-telemetry'
    this.autoStartTelemetry = options.autoStartTelemetry === true

    this.node = new DeviceNode({
      manifest: createWifiRobotArmManifest(options),
      authToken: options.authToken,
    })
    this.registerHandlers()
  }

  private registerHandlers(): void {
    this.node.handleCommand('arm.status', () => this.driver.getStatus())

    this.node.handleCommand('arm.home', async (raw) => {
      const p = (raw ?? {}) as { speedPct?: number; durationMs?: number }
      const status = await this.driver.home({ speedPct: p.speedPct, durationMs: p.durationMs })
      if (this.connected) void this.node.publishState('arm.state', status).catch(() => {})
      return status
    })

    this.node.handleCommand('arm.move_joints', async (raw) => {
      const p = (raw ?? {}) as { joints?: number[]; speedPct?: number; durationMs?: number }
      if (!Array.isArray(p.joints) || typeof p.speedPct !== 'number') {
        throw new Error('INVALID_ARGS: joints (6 numbers) and speedPct are required')
      }
      const status = await this.driver.moveJoints(p.joints, p.speedPct, p.durationMs)
      if (this.connected) void this.node.publishState('arm.state', status).catch(() => {})
      return status
    })

    this.node.handleCommand('arm.move_pose', async (raw) => {
      const p = (raw ?? {}) as {
        x?: number; y?: number; z?: number; rx?: number; ry?: number; rz?: number
        speedPct?: number; durationMs?: number
      }
      if (typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number' || typeof p.speedPct !== 'number') {
        throw new Error('INVALID_ARGS: x, y, z, and speedPct are required')
      }
      const status = await this.driver.movePose(
        { x: p.x, y: p.y, z: p.z, rx: p.rx, ry: p.ry, rz: p.rz },
        p.speedPct,
        p.durationMs,
      )
      if (this.connected) void this.node.publishState('arm.state', status).catch(() => {})
      return status
    })

    this.node.handleCommand('arm.grip', async (raw) => {
      const p = (raw ?? {}) as { openPct?: number; forcePct?: number }
      if (typeof p.openPct !== 'number') {
        throw new Error('INVALID_ARGS: openPct is required')
      }
      const status = await this.driver.setGrip(p.openPct, p.forcePct)
      if (this.connected) void this.node.publishState('arm.state', status).catch(() => {})
      return status
    })

    this.node.handleCommand('arm.estop', (raw) => {
      const p = (raw ?? {}) as { reason?: string }
      const status = this.driver.estop(typeof p.reason === 'string' && p.reason ? p.reason : 'RPC arm.estop')
      if (this.connected) void this.node.publishState('arm.state', status).catch(() => {})
      return status
    })
  }

  private cleanupTransportListeners(): void {
    this.unsubTransportFrame?.()
    this.unsubTransportClose?.()
    this.unsubTransportFrame = undefined
    this.unsubTransportClose = undefined
  }

  async connect(transport: TransportChannel): Promise<() => Promise<void>> {
    this.cleanupTransportListeners()
    this.driver.feedWatchdog()
    this.unsubTransportFrame = transport.onFrame((frame) => {
      this.driver.feedWatchdog()
      if (frame.type === 'stream:ctrl' && frame.streamId === 'arm.telemetry') {
        if (frame.action === 'open' || frame.action === 'resume') this.startTelemetry()
        else if (frame.action === 'pause' || frame.action === 'close') this.stopTelemetry()
      }
    })
    this.unsubTransportClose = transport.onClose(() => {
      this.connected = false
      this.stopTelemetry()
    })

    try {
      await this.node.connect(transport)
      this.connected = true
      await this.node.publishState('arm.state', this.driver.getStatus())
      if (this.autoStartTelemetry) this.startTelemetry()
    } catch (err) {
      this.connected = false
      this.stopTelemetry()
      this.cleanupTransportListeners()
      await this.node.disconnect().catch(() => {})
      throw err
    }

    return () => this.disconnect()
  }

  startTelemetry(): void {
    if (this.telemetryTimer !== undefined || !this.connected) return
    const push = () => {
      if (!this.connected) return
      void this.node
        .sendStream(this.telemetryChannelId, 'arm.telemetry', this.driver.getTelemetrySample(), 'json')
        .catch(() => {})
    }
    push()
    this.telemetryTimer = setInterval(push, this.telemetryIntervalMs)
    this.telemetryTimer.unref?.()
  }

  stopTelemetry(): void {
    if (this.telemetryTimer !== undefined) {
      clearInterval(this.telemetryTimer)
      this.telemetryTimer = undefined
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false
    this.stopTelemetry()
    this.cleanupTransportListeners()
    await this.node.disconnect()
    if (this.ownsDriver) this.driver.dispose()
  }
}

export function createWifiRobotArmNode(options: CreateWifiRobotArmNodeOptions = {}): WifiRobotArmNode {
  return new WifiRobotArmNode(options)
}
