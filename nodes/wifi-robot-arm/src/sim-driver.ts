import type { WorkspaceEnvelope } from '@workbench/protocol'

export type SixDofJoints = [number, number, number, number, number, number]

export interface CartesianPose {
  x: number
  y: number
  z: number
  rx: number
  ry: number
  rz: number
}

export interface ArmStatus {
  joints: SixDofJoints
  pose: CartesianPose
  gripOpenPct: number
  gripForcePct: number
  torqueEnabled: boolean
  moving: boolean
  estopLatched: boolean
  estopReason: string | null
  hardwareStoActive: boolean
  watchdogTripped: boolean
  lastHeartbeatAgeMs: number
}

export interface ArmTelemetrySample {
  joints: SixDofJoints
  pose: CartesianPose
  gripOpenPct: number
  torqueEnabled: boolean
  moving: boolean
  estopLatched: boolean
  hardwareStoActive: boolean
  watchdogTripped: boolean
  ts: number
}

export interface ArmDriver {
  getStatus(): ArmStatus
  home(options?: { speedPct?: number; durationMs?: number }): Promise<ArmStatus>
  moveJoints(jointsDeg: readonly number[], speedPct: number, durationMs?: number): Promise<ArmStatus>
  movePose(
    pose: { x: number; y: number; z: number; rx?: number; ry?: number; rz?: number },
    speedPct: number,
    durationMs?: number,
  ): Promise<ArmStatus>
  setGrip(openPct: number, forcePct?: number): Promise<ArmStatus>
  estop(reason: string): ArmStatus
  resetEstop(reason?: string): ArmStatus
  feedWatchdog(): void
  getTelemetrySample(): ArmTelemetrySample
  dispose(): void
}

export interface SimArmDriverOptions {
  jointLimits?: ReadonlyArray<readonly [number, number]>
  workspaceEnvelope?: WorkspaceEnvelope
  /** Local dead-man torque-cutoff watchdog timeout (clamped <= 500 ms; default 450 ms). */
  watchdogTimeoutMs?: number
  /** Enable automatic background dead-man timer (default true). */
  watchdogEnabled?: boolean
  /** Interpolation tick interval in ms (default 20 ms = 50 Hz). */
  stepIntervalMs?: number
  /** Injectable monotonic clock in ms (defaults to performance.now). */
  monotonicNow?: () => number
  /** Optional callback fired immediately when local dead-man torque cutoff triggers. */
  onWatchdogCutoff?: (reason: string) => void
}

export const DEFAULT_JOINT_LIMITS: ReadonlyArray<readonly [number, number]> = Object.freeze([
  [-170, 170],
  [-90, 90],
  [-135, 135],
  [-180, 180],
  [-120, 120],
  [-180, 180],
])

export const DEFAULT_WORKSPACE_ENVELOPE: Readonly<WorkspaceEnvelope> = Object.freeze({
  x: [-400, 400] as const,
  y: [-400, 400] as const,
  z: [20, 500] as const,
})

export const MAX_ARM_WATCHDOG_TIMEOUT_MS = 500
export const DEFAULT_ARM_WATCHDOG_TIMEOUT_MS = 450

const L0_MM = 120
const L1_MM = 220
const L2_MM = 200
const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI

const round3 = (v: number): number => Math.round(v * 1000) / 1000
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Analytical 6-DOF forward kinematics: home [0,0,0,0,0,0] -> (x=200, y=0, z=340) mm. */
export function computeForwardKinematics(joints: readonly number[]): CartesianPose {
  const [j0, j1, j2, j3, j4, j5] = joints as SixDofJoints
  const r0 = j0 * DEG_TO_RAD
  const r1 = j1 * DEG_TO_RAD
  const r12 = (j1 + j2) * DEG_TO_RAD
  const radial = L1_MM * Math.sin(r1) + L2_MM * Math.cos(r12)
  const z = L0_MM + L1_MM * Math.cos(r1) - L2_MM * Math.sin(r12)
  return {
    x: round3(radial * Math.cos(r0)),
    y: round3(radial * Math.sin(r0)),
    z: round3(z),
    rx: round3(j3),
    ry: round3(j4),
    rz: round3(j5),
  }
}

/** Analytical 6-DOF inverse kinematics for reachable poses within joint limits & workspace envelope. */
export function solveInverseKinematics(
  pose: { x: number; y: number; z: number; rx?: number; ry?: number; rz?: number },
  jointLimits: ReadonlyArray<readonly [number, number]> = DEFAULT_JOINT_LIMITS,
): SixDofJoints {
  const radial = Math.hypot(pose.x, pose.y)
  const dz = pose.z - L0_MM
  const distSq = radial * radial + dz * dz
  const dist = Math.sqrt(distSq)
  if (dist < Math.abs(L1_MM - L2_MM) || dist > L1_MM + L2_MM) {
    throw new Error(`PHYSICAL_BOUNDS_EXCEEDED: target pose (${pose.x}, ${pose.y}, ${pose.z}) is kinematically unreachable`)
  }
  const sinJ2 = (L1_MM * L1_MM + L2_MM * L2_MM - distSq) / (2 * L1_MM * L2_MM)
  if (sinJ2 < -1 || sinJ2 > 1) {
    throw new Error('PHYSICAL_BOUNDS_EXCEEDED: inverse kinematics domain error')
  }
  const j2Rad = Math.asin(sinJ2)
  const u = L1_MM - L2_MM * Math.sin(j2Rad)
  const v = L2_MM * Math.cos(j2Rad)
  const j1Rad = Math.atan2(u * radial - v * dz, u * dz + v * radial)
  const j0Deg = radial < 1e-6 ? 0 : Math.atan2(pose.y, pose.x) * RAD_TO_DEG

  const candidate: SixDofJoints = [
    round3(j0Deg),
    round3(j1Rad * RAD_TO_DEG),
    round3(j2Rad * RAD_TO_DEG),
    round3(pose.rx ?? 0),
    round3(pose.ry ?? 0),
    round3(pose.rz ?? 0),
  ]
  for (let i = 0; i < 6; i += 1) {
    const [min, max] = jointLimits[i]!
    if (candidate[i]! < min || candidate[i]! > max) {
      throw new Error(`PHYSICAL_BOUNDS_EXCEEDED: IK joint[${i}]=${candidate[i]} outside [${min}, ${max}]`)
    }
  }
  return candidate
}

/**
 * Software 6-DOF kinematic robot arm simulator with smooth interpolation,
 * joint/workspace envelope validation, hardware STO interlock, and a built-in
 * monotonic-clock <= 500 ms local dead-man torque-cutoff watchdog.
 */
export class SimArmDriver implements ArmDriver {
  readonly jointLimits: ReadonlyArray<readonly [number, number]>
  readonly workspaceEnvelope: Readonly<WorkspaceEnvelope>
  readonly watchdogTimeoutMs: number

  private readonly stepIntervalMs: number
  private readonly monotonicNow: () => number
  private readonly onWatchdogCutoff?: (reason: string) => void

  private joints: SixDofJoints = [0, 0, 0, 0, 0, 0]
  private gripOpenPct = 100
  private gripForcePct = 20
  private torqueEnabled = true
  private moving = false
  private estopLatched = false
  private estopReason: string | null = null
  private hardwareStoActive = false
  private watchdogTripped = false
  private lastHeartbeatMs: number
  private motionEpoch = 0
  private watchdogTimer?: ReturnType<typeof setInterval>
  private disposed = false

  constructor(options: SimArmDriverOptions = {}) {
    this.jointLimits = options.jointLimits ?? DEFAULT_JOINT_LIMITS
    this.workspaceEnvelope = options.workspaceEnvelope ?? DEFAULT_WORKSPACE_ENVELOPE
    this.watchdogTimeoutMs = Math.min(
      MAX_ARM_WATCHDOG_TIMEOUT_MS,
      Math.max(40, options.watchdogTimeoutMs ?? DEFAULT_ARM_WATCHDOG_TIMEOUT_MS),
    )
    this.stepIntervalMs = Math.max(5, options.stepIntervalMs ?? 20)
    this.monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.onWatchdogCutoff = options.onWatchdogCutoff
    this.lastHeartbeatMs = this.monotonicNow()

    if (options.watchdogEnabled !== false) {
      const checkMs = Math.max(10, Math.floor(this.watchdogTimeoutMs / 4))
      this.watchdogTimer = setInterval(() => this.checkWatchdog(), checkMs)
      this.watchdogTimer.unref?.()
    }
  }

  feedWatchdog(): void {
    this.lastHeartbeatMs = this.monotonicNow()
  }

  checkWatchdog(): boolean {
    if (this.disposed) return this.watchdogTripped
    const ageMs = this.monotonicNow() - this.lastHeartbeatMs
    if (ageMs > this.watchdogTimeoutMs && !this.watchdogTripped) {
      const reason = `WATCHDOG_TIMEOUT: local dead-man torque cutoff after ${Math.round(ageMs)}ms (limit ${this.watchdogTimeoutMs}ms)`
      this.watchdogTripped = true
      this.torqueEnabled = false
      this.estopLatched = true
      this.estopReason = reason
      this.moving = false
      this.motionEpoch += 1
      this.onWatchdogCutoff?.(reason)
    }
    return this.watchdogTripped
  }

  triggerHardwareSto(reason = 'Hardware Safe Torque Off engaged'): ArmStatus {
    this.hardwareStoActive = true
    this.torqueEnabled = false
    this.estopLatched = true
    this.estopReason = reason
    this.moving = false
    this.motionEpoch += 1
    return this.getStatus()
  }

  releaseHardwareSto(): ArmStatus {
    this.hardwareStoActive = false
    return this.getStatus()
  }

  estop(reason: string): ArmStatus {
    this.torqueEnabled = false
    this.estopLatched = true
    this.estopReason = reason || 'Emergency stop triggered'
    this.moving = false
    this.motionEpoch += 1
    return this.getStatus()
  }

  resetEstop(_reason?: string): ArmStatus {
    if (this.hardwareStoActive) {
      throw new Error('HARDWARE_STO_ACTIVE: cannot reset software E-Stop while hardware STO is engaged')
    }
    this.estopLatched = false
    this.estopReason = null
    this.watchdogTripped = false
    this.torqueEnabled = true
    this.lastHeartbeatMs = this.monotonicNow()
    return this.getStatus()
  }

  getStatus(): ArmStatus {
    this.checkWatchdog()
    return {
      joints: [...this.joints] as SixDofJoints,
      pose: computeForwardKinematics(this.joints),
      gripOpenPct: this.gripOpenPct,
      gripForcePct: this.gripForcePct,
      torqueEnabled: this.torqueEnabled,
      moving: this.moving,
      estopLatched: this.estopLatched,
      estopReason: this.estopReason,
      hardwareStoActive: this.hardwareStoActive,
      watchdogTripped: this.watchdogTripped,
      lastHeartbeatAgeMs: Math.max(0, Math.round(this.monotonicNow() - this.lastHeartbeatMs)),
    }
  }

  getTelemetrySample(): ArmTelemetrySample {
    const st = this.getStatus()
    return {
      joints: st.joints,
      pose: st.pose,
      gripOpenPct: st.gripOpenPct,
      torqueEnabled: st.torqueEnabled,
      moving: st.moving,
      estopLatched: st.estopLatched,
      hardwareStoActive: st.hardwareStoActive,
      watchdogTripped: st.watchdogTripped,
      ts: Date.now(),
    }
  }

  async home(options?: { speedPct?: number; durationMs?: number }): Promise<ArmStatus> {
    return this.moveJoints([0, 0, 0, 0, 0, 0], options?.speedPct ?? 20, options?.durationMs)
  }

  async moveJoints(jointsDeg: readonly number[], speedPct: number, durationMs?: number): Promise<ArmStatus> {
    this.assertReadyForMotion()
    if (!Array.isArray(jointsDeg) || jointsDeg.length !== 6) {
      throw new Error('PHYSICAL_BOUNDS_EXCEEDED: joints must be a 6-element numeric array')
    }
    if (!isFiniteNum(speedPct) || speedPct <= 0 || speedPct > 100) {
      throw new Error('PHYSICAL_BOUNDS_EXCEEDED: speedPct must be within (0, 100]')
    }
    const target = [...jointsDeg] as SixDofJoints
    for (let i = 0; i < 6; i += 1) {
      const val = target[i]
      const [min, max] = this.jointLimits[i]!
      if (!isFiniteNum(val) || val < min || val > max) {
        throw new Error(`PHYSICAL_BOUNDS_EXCEEDED: joint[${i}]=${String(val)} outside [${min}, ${max}]`)
      }
    }
    const targetPose = computeForwardKinematics(target)
    this.assertPoseInEnvelope(targetPose)
    return this.interpolateTo(target, speedPct, durationMs)
  }

  async movePose(
    pose: { x: number; y: number; z: number; rx?: number; ry?: number; rz?: number },
    speedPct: number,
    durationMs?: number,
  ): Promise<ArmStatus> {
    this.assertReadyForMotion()
    if (!isFiniteNum(pose.x) || !isFiniteNum(pose.y) || !isFiniteNum(pose.z)) {
      throw new Error('PHYSICAL_BOUNDS_EXCEEDED: pose x/y/z must be finite numbers')
    }
    if (!isFiniteNum(speedPct) || speedPct <= 0 || speedPct > 100) {
      throw new Error('PHYSICAL_BOUNDS_EXCEEDED: speedPct must be within (0, 100]')
    }
    this.assertPoseInEnvelope(pose)
    const targetJoints = solveInverseKinematics(pose, this.jointLimits)
    return this.interpolateTo(targetJoints, speedPct, durationMs)
  }

  async setGrip(openPct: number, forcePct = 25): Promise<ArmStatus> {
    this.assertReadyForMotion()
    if (!isFiniteNum(openPct) || openPct < 0 || openPct > 100) {
      throw new Error('PHYSICAL_BOUNDS_EXCEEDED: openPct must be within [0, 100]')
    }
    if (!isFiniteNum(forcePct) || forcePct < 1 || forcePct > 100) {
      throw new Error('PHYSICAL_BOUNDS_EXCEEDED: forcePct must be within [1, 100]')
    }
    this.gripOpenPct = round3(openPct)
    this.gripForcePct = round3(forcePct)
    return this.getStatus()
  }

  dispose(): void {
    this.disposed = true
    this.motionEpoch += 1
    this.moving = false
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = undefined
    }
  }

  private assertReadyForMotion(): void {
    this.checkWatchdog()
    if (this.hardwareStoActive) throw new Error('ESTOP_LATCHED: hardware STO is active')
    if (this.watchdogTripped) throw new Error('WATCHDOG_TIMEOUT: dead-man torque cutoff active')
    if (this.estopLatched || !this.torqueEnabled) {
      throw new Error(`ESTOP_LATCHED: ${this.estopReason ?? 'torque disabled'}`)
    }
  }

  private assertPoseInEnvelope(pose: { x: number; y: number; z: number }): void {
    for (const axis of ['x', 'y', 'z'] as const) {
      const [min, max] = this.workspaceEnvelope[axis]
      if (pose[axis] < min || pose[axis] > max) {
        throw new Error(`PHYSICAL_BOUNDS_EXCEEDED: workspace ${axis}=${pose[axis]} outside [${min}, ${max}]`)
      }
    }
  }

  private async interpolateTo(target: SixDofJoints, speedPct: number, durationMs?: number): Promise<ArmStatus> {
    const start = [...this.joints] as SixDofJoints
    const maxDelta = Math.max(...start.map((s, i) => Math.abs(target[i]! - s)))
    if (maxDelta < 1e-6) return this.getStatus()

    const degPerSec = Math.max(5, (speedPct / 100) * 90)
    const totalMs =
      durationMs !== undefined && isFiniteNum(durationMs) && durationMs > 0
        ? durationMs
        : Math.max(this.stepIntervalMs, (maxDelta / degPerSec) * 1000)
    const steps = Math.max(1, Math.ceil(totalMs / this.stepIntervalMs))
    const stepDelay = totalMs / steps
    const epoch = ++this.motionEpoch
    this.moving = true

    try {
      for (let step = 1; step <= steps; step += 1) {
        await new Promise((r) => setTimeout(r, stepDelay))
        this.checkWatchdog()
        if (this.disposed || epoch !== this.motionEpoch || this.estopLatched || this.hardwareStoActive || !this.torqueEnabled) {
          throw new Error(
            this.watchdogTripped
              ? 'WATCHDOG_TIMEOUT: motion halted by dead-man torque cutoff'
              : `ESTOP_LATCHED: motion aborted (${this.estopReason ?? 'interrupted'})`,
          )
        }
        const t = step / steps
        // Smoothstep S-curve interpolation 3t^2 - 2t^3
        const alpha = t * t * (3 - 2 * t)
        const next: SixDofJoints = [
          round3(start[0] + (target[0] - start[0]) * alpha),
          round3(start[1] + (target[1] - start[1]) * alpha),
          round3(start[2] + (target[2] - start[2]) * alpha),
          round3(start[3] + (target[3] - start[3]) * alpha),
          round3(start[4] + (target[4] - start[4]) * alpha),
          round3(start[5] + (target[5] - start[5]) * alpha),
        ]
        this.assertPoseInEnvelope(computeForwardKinematics(next))
        this.joints = next
      }
      return this.getStatus()
    } finally {
      if (epoch === this.motionEpoch) this.moving = false
    }
  }
}
