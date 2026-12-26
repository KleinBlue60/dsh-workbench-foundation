import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface AdbRunner {
  readonly adbPath: string
  execText(args: string[], timeoutMs?: number): Promise<string>
  execBuffer(args: string[], timeoutMs?: number): Promise<Buffer>
}

export interface AdbDeviceInfo {
  serial: string
  state: string
  usb?: string
  product?: string
  model?: string
  device?: string
  transportId?: string
}

export interface EffectiveScreenSize {
  width: number
  height: number
  baseWidth: number
  baseHeight: number
  orientation: number
  source: 'override' | 'physical'
}

export interface DeviceLockState {
  unlocked: boolean
  wakefulness: string | null
  dreamingLockscreen: boolean | null
  isStatusBarKeyguard: boolean | null
  keyguardDelegateShowing: boolean | null
  mKeyguardShowing: boolean | null
  reason?: string
}

export interface BatteryInfo {
  level: number | null
  status: string | null
  temperatureC: number | null
  voltageMv: number | null
  acPowered: boolean
  usbPowered: boolean
  wirelessPowered: boolean
}

export interface MemInfo {
  totalMb: number | null
  availableMb: number | null
}

export interface WmSizeInfo {
  physical?: string
  override?: string
}

export interface AndroidSensorInfo {
  name: string
  vendor: string
  type?: string
}

export interface SensorServiceSummary {
  totalCount: number
  sensors: AndroidSensorInfo[]
  activeConnections: string[]
}

export const DEFAULT_ALLOWED_PHONE_ROOTS = ['/sdcard/Download', '/sdcard/Documents']

const UNSAFE_PHONE_PATH_RE = /[\x00-\x1f\x7f\\;|&$`'"<>(){}\[\]*?~!]/

export function resolveAdbBinary(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return explicitPath.trim()
  }
  const envPath = process.env.ADB_PATH?.trim()
  if (envPath) return envPath

  const exeName = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const candidates = [
    path.join(os.homedir(), '.workbench-tools', 'platform-tools', exeName),
    ...(process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', exeName)]
      : []),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return exeName
}

const ALLOWED_ADB_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'SYSTEMDRIVE',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'ANDROID_ADB_SERVER_PORT',
  'ANDROID_ADB_SERVER_ADDRESS',
  'ADB_VENDOR_KEYS',
  'ADB_TRACE',
  'LANG',
  'LC_ALL',
  'TZ',
])

/**
 * Builds a minimal, credential-stripped environment for spawning `adb`.
 * Prevents leaking DSH_*, model API keys, or NODE_OPTIONS across process boundaries.
 */
export function buildSafeAdbEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue
    if (ALLOWED_ADB_ENV_KEYS.has(key.toUpperCase())) {
      out[key] = value
    }
  }
  return out
}

export function createRealAdbRunner(adbPath: string): AdbRunner {
  return {
    adbPath,
    execText(args: string[], timeoutMs = 15_000): Promise<string> {
      return new Promise<string>((resolve, reject) => {
        execFile(
          adbPath,
          args,
          {
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
            timeout: timeoutMs,
            windowsHide: true,
            env: buildSafeAdbEnv(),
          },
          (err, stdout, stderr) => {
            if (err) {
              const detail = (stderr || err.message || '').trim()
              reject(new Error(`ADB_EXEC_FAILED: ${detail}`))
              return
            }
            resolve(stdout)
          },
        )
      })
    },
    execBuffer(args: string[], timeoutMs = 20_000): Promise<Buffer> {
      return new Promise<Buffer>((resolve, reject) => {
        execFile(
          adbPath,
          args,
          {
            encoding: 'buffer',
            maxBuffer: 32 * 1024 * 1024,
            timeout: timeoutMs,
            windowsHide: true,
            env: buildSafeAdbEnv(),
          },
          (err, stdout, stderr) => {
            if (err) {
              const detail = (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : err.message).trim()
              reject(new Error(`ADB_EXEC_FAILED: ${detail}`))
              return
            }
            resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
          },
        )
      })
    },
  }
}

/**
 * Normalizes and validates an Android device path against explicit allowlisted roots.
 * Blocks relative paths, `..` traversal, backslashes, control chars, and shell metacharacters.
 */
export function normalizeAllowedPhonePath(
  rawPath: unknown,
  allowedRoots: readonly string[] = DEFAULT_ALLOWED_PHONE_ROOTS,
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('INVALID_PHONE_PATH: path must be a non-empty string')
  }
  const trimmed = rawPath.trim()
  if (UNSAFE_PHONE_PATH_RE.test(trimmed)) {
    throw new Error('INVALID_PHONE_PATH: forbidden characters in path')
  }
  if (!trimmed.startsWith('/')) {
    throw new Error('INVALID_PHONE_PATH: path must be absolute')
  }
  const segments = trimmed.split('/')
  if (segments.includes('..')) {
    throw new Error('INVALID_PHONE_PATH: parent traversal ".." is forbidden')
  }

  let normalized = path.posix.normalize(trimmed)
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }

  const normalizedRoots = allowedRoots.map((r) => {
    const nr = path.posix.normalize(r.trim())
    return nr.length > 1 && nr.endsWith('/') ? nr.slice(0, -1) : nr
  })

  const allowed = normalizedRoots.some(
    (root) => normalized === root || normalized.startsWith(`${root}/`),
  )
  if (!allowed) {
    throw new Error(`PHONE_PATH_OUT_OF_BOUNDS: "${normalized}" is outside allowed roots`)
  }
  return normalized
}

export function parseAdbDevices(output: string): AdbDeviceInfo[] {
  const devices: AdbDeviceInfo[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue
    const tokens = line.split(/\s+/)
    if (tokens.length < 2) continue
    const serial = tokens[0]
    const state = tokens[1]
    const info: AdbDeviceInfo = { serial, state }
    for (const token of tokens.slice(2)) {
      const idx = token.indexOf(':')
      if (idx <= 0) continue
      const k = token.slice(0, idx)
      const v = token.slice(idx + 1)
      if (k === 'usb') info.usb = v
      else if (k === 'product') info.product = v
      else if (k === 'model') info.model = v
      else if (k === 'device') info.device = v
      else if (k === 'transport_id') info.transportId = v
    }
    devices.push(info)
  }
  return devices
}

const BATTERY_STATUS_MAP: Record<string, string> = {
  '1': 'unknown',
  '2': 'charging',
  '3': 'discharging',
  '4': 'not-charging',
  '5': 'full',
}

export function parseBatteryDump(output: string): BatteryInfo {
  const info: BatteryInfo = {
    level: null,
    status: null,
    temperatureC: null,
    voltageMv: null,
    acPowered: false,
    usbPowered: false,
    wirelessPowered: false,
  }
  for (const rawLine of output.split(/\r?\n/)) {
    const idx = rawLine.indexOf(':')
    if (idx <= 0) continue
    const key = rawLine.slice(0, idx).trim().toLowerCase()
    const val = rawLine.slice(idx + 1).trim()
    if (key === 'level') {
      const n = Number(val)
      if (Number.isFinite(n)) info.level = n
    } else if (key === 'status') {
      info.status = BATTERY_STATUS_MAP[val] ?? val
    } else if (key === 'temperature') {
      const n = Number(val)
      if (Number.isFinite(n)) info.temperatureC = Math.round((n / 10) * 10) / 10
    } else if (key === 'voltage') {
      const n = Number(val)
      if (Number.isFinite(n)) info.voltageMv = n
    } else if (key === 'ac powered') {
      info.acPowered = val === 'true'
    } else if (key === 'usb powered') {
      info.usbPowered = val === 'true'
    } else if (key === 'wireless powered') {
      info.wirelessPowered = val === 'true'
    }
  }
  return info
}

export function parseMemInfo(output: string): MemInfo {
  let totalKb: number | null = null
  let availKb: number | null = null
  for (const line of output.split(/\r?\n/)) {
    const mTotal = /^MemTotal:\s+(\d+)\s+kB/i.exec(line.trim())
    if (mTotal) totalKb = Number(mTotal[1])
    const mAvail = /^MemAvailable:\s+(\d+)\s+kB/i.exec(line.trim())
    if (mAvail) availKb = Number(mAvail[1])
  }
  return {
    totalMb: totalKb === null ? null : Math.round(totalKb / 1024),
    availableMb: availKb === null ? null : Math.round(availKb / 1024),
  }
}

export function parseWmSize(output: string): WmSizeInfo {
  const out: WmSizeInfo = {}
  for (const line of output.split(/\r?\n/)) {
    const phys = /^Physical size:\s*(.+)$/i.exec(line.trim())
    if (phys) out.physical = phys[1].trim()
    const ovr = /^Override size:\s*(.+)$/i.exec(line.trim())
    if (ovr) out.override = ovr[1].trim()
  }
  return out
}

export function parseSensorService(output: string, maxSensors = 40): SensorServiceSummary {
  const allSensors: AndroidSensorInfo[] = []
  const activeConnections: string[] = []
  let inSensorList = false
  let inActiveConns = false

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^Sensor List:/i.test(line)) {
      inSensorList = true
      inActiveConns = false
      continue
    }
    if (/^Fusion States:/i.test(line) || /^Active sensors:/i.test(line)) {
      inSensorList = false
    }
    if (/^Active sensors:/i.test(line) || /^Socket Buffer size:/i.test(line)) {
      inActiveConns = /^Active sensors:/i.test(line)
      continue
    }
    if (/^\d+\s+active connections/i.test(line)) {
      inActiveConns = true
      continue
    }

    if (inSensorList && line.startsWith('0x')) {
      const parts = line.split('|').map((p) => p.trim())
      if (parts.length >= 2) {
        const name = parts[0].replace(/^0x[0-9a-fA-F]+\)\s*/, '').trim()
        const vendor = parts[1] || 'unknown'
        const typePart = parts.find((p) => /^type:\s*/i.test(p))
        const type = typePart ? typePart.replace(/^type:\s*/i, '').trim() : parts[2] || undefined
        allSensors.push({ name, vendor, type })
      }
      continue
    }

    if (inActiveConns && /connection/i.test(line)) {
      activeConnections.push(line)
    }
  }

  return {
    totalCount: allSensors.length,
    sensors: allSensors.slice(0, Math.max(1, maxSensors)),
    activeConnections: activeConnections.slice(0, 20),
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function parsePngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('INVALID_PNG: buffer does not start with valid PNG signature')
  }
  const ihdr = buf.subarray(12, 16).toString('ascii')
  if (ihdr !== 'IHDR') {
    throw new Error('INVALID_PNG: missing IHDR chunk')
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { width, height }
}

const DIM_PAIR_RE = /^\s*(\d+)\s*x\s*(\d+)\s*$/i

function parseDimPair(raw?: string): { width: number; height: number } | null {
  if (!raw) return null
  const m = DIM_PAIR_RE.exec(raw)
  if (!m) return null
  const width = Number(m[1])
  const height = Number(m[2])
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null
  }
  return { width, height }
}

/**
 * Resolves effective display dimensions, always preferring `Override size` over `Physical size`,
 * and swapping width/height when orientation is landscape (1 or 3).
 */
export function resolveEffectiveScreenSize(
  wmSize: WmSizeInfo,
  orientation = 0,
): EffectiveScreenSize {
  const overrideDims = parseDimPair(wmSize.override)
  const physicalDims = parseDimPair(wmSize.physical)
  const chosen = overrideDims ?? physicalDims
  if (!chosen) {
    throw new Error('ADB_SCREEN_SIZE_UNAVAILABLE: could not parse wm size dimensions')
  }
  const normOrientation =
    Number.isInteger(orientation) && orientation >= 0 && orientation <= 3 ? orientation : 0
  const rotated = normOrientation === 1 || normOrientation === 3
  return {
    width: rotated ? chosen.height : chosen.width,
    height: rotated ? chosen.width : chosen.height,
    baseWidth: chosen.width,
    baseHeight: chosen.height,
    orientation: normOrientation,
    source: overrideDims ? 'override' : 'physical',
  }
}

const ROTATION_NAME_MAP: Record<string, number> = {
  '0': 0,
  '90': 1,
  '180': 2,
  '270': 3,
}

export function parseScreenOrientation(output: string): number {
  const mOrient = /\bmCurrentOrientation\s*=\s*([0-3])\b/.exec(output)
  if (mOrient) return Number(mOrient[1])

  const mSurf = /\bSurfaceOrientation\s*:\s*([0-3])\b/.exec(output)
  if (mSurf) return Number(mSurf[1])

  const mCurRotName = /\bmCurrentRotation\s*=\s*ROTATION_(0|90|180|270)\b/.exec(output)
  if (mCurRotName) return ROTATION_NAME_MAP[mCurRotName[1]] ?? 0

  const mCurRotNum = /\bmCurrentRotation\s*=\s*([0-3])\b/.exec(output)
  if (mCurRotNum) return Number(mCurRotNum[1])

  const mRotName = /\bmRotation\s*=\s*ROTATION_(0|90|180|270)\b/.exec(output)
  if (mRotName) return ROTATION_NAME_MAP[mRotName[1]] ?? 0

  const mRotNum = /\bmRotation\s*=\s*([0-3])\b/.exec(output)
  if (mRotNum) return Number(mRotNum[1])

  return 0
}

function parseBoolFlag(output: string, re: RegExp): boolean | null {
  const m = re.exec(output)
  if (!m) return null
  return m[1].toLowerCase() === 'true'
}

function parseKeyguardDelegateShowing(output: string): boolean | null {
  const lines = output.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!/\bKeyguardServiceDelegate\b/.test(line)) continue
    const inline = /\bshowing=(true|false)\b/i.exec(line)
    if (inline) return inline[1].toLowerCase() === 'true'

    const headerIndent = line.search(/\S/)
    for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
      const sub = lines[j]
      if (!sub.trim()) break
      const subIndent = sub.search(/\S/)
      if (headerIndent >= 0 && subIndent <= headerIndent) break
      const m = /^\s*showing=(true|false)\b/i.exec(sub)
      if (m) return m[1].toLowerCase() === 'true'
    }
  }
  return null
}

/**
 * Multi-source Fail-Closed lockscreen check (calibrated for Android <=16 and Android 17):
 * Unlocked ONLY when `mWakefulness === 'Awake'` AND `mDreamingLockscreen === false` AND
 * no keyguard indicator reports `true` AND at least one of
 * (`isStatusBarKeyguard`, `KeyguardServiceDelegate showing`, `mKeyguardShowing`) is explicitly `false`.
 */
export function parseLockState(combinedDump: string): DeviceLockState {
  const wakeMatch = /\bmWakefulness=([A-Za-z]+)/.exec(combinedDump)
  const wakefulness = wakeMatch ? wakeMatch[1] : null
  const dreamingLockscreen = parseBoolFlag(combinedDump, /\bmDreamingLockscreen=(true|false)\b/i)
  const isStatusBarKeyguard = parseBoolFlag(combinedDump, /\bisStatusBarKeyguard=(true|false)\b/i)
  const mKeyguardShowing = parseBoolFlag(combinedDump, /\bmKeyguardShowing=(true|false)\b/i)
  const keyguardDelegateShowing = parseKeyguardDelegateShowing(combinedDump)

  const base: Omit<DeviceLockState, 'unlocked' | 'reason'> = {
    wakefulness,
    dreamingLockscreen,
    isStatusBarKeyguard,
    keyguardDelegateShowing,
    mKeyguardShowing,
  }

  if (wakefulness !== 'Awake') {
    return { ...base, unlocked: false, reason: `wakefulness=${wakefulness ?? 'unknown'}` }
  }
  if (dreamingLockscreen !== false) {
    return {
      ...base,
      unlocked: false,
      reason: `mDreamingLockscreen=${dreamingLockscreen === null ? 'missing' : 'true'}`,
    }
  }
  if (isStatusBarKeyguard === true || keyguardDelegateShowing === true || mKeyguardShowing === true) {
    return { ...base, unlocked: false, reason: 'keyguard_showing' }
  }
  const hasExplicitUnlockedSignal =
    isStatusBarKeyguard === false ||
    keyguardDelegateShowing === false ||
    mKeyguardShowing === false
  if (!hasExplicitUnlockedSignal) {
    return { ...base, unlocked: false, reason: 'no_keyguard_unlocked_signal' }
  }
  return { ...base, unlocked: true }
}
