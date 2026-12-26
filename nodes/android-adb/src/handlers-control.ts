import type { CommandHandler } from '@workbench/node-sdk'
import {
  parseAdbDevices,
  parseLockState,
  parseScreenOrientation,
  parseWmSize,
  resolveEffectiveScreenSize,
  type AdbDeviceInfo,
  type AdbRunner,
  type DeviceLockState,
  type EffectiveScreenSize,
  type WmSizeInfo,
} from './adb.js'
import type { AdbSocketClient, AdbTransportTarget } from './adb-socket.js'
import { captureUiTree } from './ui-tree.js'

export interface AndroidAdbControlDeps {
  runner: AdbRunner
  socketClient?: AdbSocketClient
  allowedPackages?: readonly string[]
  getCachedWmSize?: (serial: string, transportId?: string) => WmSizeInfo | undefined
  setCachedWmSize?: (serial: string, transportId: string | undefined, size: WmSizeInfo) => void
  uiTreeTimeoutMs?: number
}

const SAFE_USB_SERIAL_RE = /^[A-Za-z0-9._-]{1,128}$/
const WIRELESS_MDNS_RE = /_adb-tls-connect|_adb\._tcp/i
const EMULATOR_RE = /^emulator-/i
const NON_USB_TRANSPORT_RE = /^(?:tcp|wifi|tls|mdns)/i

export function isWirelessOrEmulatorSerial(serial: string): boolean {
  return serial.includes(':') || WIRELESS_MDNS_RE.test(serial) || EMULATOR_RE.test(serial)
}

/**
 * Windows-compatible USB-only serial guard:
 * Rejects IPv4/IPv6 `ip:port` (`:`), mDNS TLS wireless (`_adb-tls-connect`, `_adb._tcp`),
 * emulators (`emulator-*`), and non-USB transports, while allowing WinUSB devices where
 * ADB omits the `usb:` attribute.
 */
export function assertUsbOnlySerial(
  serial: unknown,
  devices?: readonly AdbDeviceInfo[],
): string {
  if (typeof serial !== 'string' || serial.trim().length === 0) {
    throw new Error('INVALID_SERIAL: serial must be a non-empty string')
  }
  const s = serial.trim()
  if (isWirelessOrEmulatorSerial(s)) {
    throw new Error(
      `ADB_WIRELESS_SERIAL_FORBIDDEN: non-USB serial "${s}" is forbidden (USB wired devices only)`,
    )
  }
  if (!SAFE_USB_SERIAL_RE.test(s)) {
    throw new Error('INVALID_SERIAL: serial contains unsafe characters')
  }

  if (devices) {
    const match = devices.find((d) => d.serial === s)
    if (!match) {
      throw new Error(`ADB_DEVICE_DISCONNECTED: USB device "${s}" is not connected`)
    }
    if (match.usb && NON_USB_TRANSPORT_RE.test(match.usb)) {
      throw new Error(
        `ADB_WIRELESS_SERIAL_FORBIDDEN: device "${s}" uses non-USB transport "${match.usb}"`,
      )
    }
    if (match.state !== 'device') {
      throw new Error(
        `ADB_DEVICE_DISCONNECTED: USB device "${s}" is "${match.state}" (expected "device")`,
      )
    }
  }
  return s
}

export async function resolveUsbTarget(
  deps: Pick<AndroidAdbControlDeps, 'runner' | 'socketClient'>,
  explicitSerial?: unknown,
): Promise<AdbTransportTarget> {
  if (typeof explicitSerial === 'string' && explicitSerial.trim().length > 0) {
    const s = assertUsbOnlySerial(explicitSerial)
    if (deps.socketClient) {
      const devices = await deps.socketClient.listDevices()
      assertUsbOnlySerial(s, devices)
      const match = devices.find((d) => d.serial === s)
      return { serial: s, transportId: match?.transportId }
    }
    return { serial: s }
  }

  const devices = deps.socketClient
    ? await deps.socketClient.listDevices()
    : parseAdbDevices(await deps.runner.execText(['devices', '-l']))

  const online = devices.filter((d) => d.state === 'device')
  if (online.length === 0) {
    throw new Error(
      'NO_ANDROID_DEVICE: no authorized online USB Android device found (connect via USB cable, enable USB debugging, and accept RSA prompt)',
    )
  }

  const usbOnline = online.filter(
    (d) => !isWirelessOrEmulatorSerial(d.serial) && !(d.usb && NON_USB_TRANSPORT_RE.test(d.usb)),
  )
  if (usbOnline.length === 0) {
    throw new Error(
      `ADB_WIRELESS_SERIAL_FORBIDDEN: only non-USB ADB devices detected (${online.map((d) => d.serial).join(', ')}); connect a USB wired device`,
    )
  }
  if (usbOnline.length > 1) {
    throw new Error(
      `MULTIPLE_DEVICES_SPECIFY_SERIAL: ${usbOnline.map((d) => d.serial).join(', ')}`,
    )
  }

  assertUsbOnlySerial(usbOnline[0].serial, devices)
  return { serial: usbOnline[0].serial, transportId: usbOnline[0].transportId }
}

const SAFE_KEYEVENTS: Record<string, string> = {
  '3': 'KEYCODE_HOME',
  HOME: 'KEYCODE_HOME',
  KEYCODE_HOME: 'KEYCODE_HOME',
  '4': 'KEYCODE_BACK',
  BACK: 'KEYCODE_BACK',
  KEYCODE_BACK: 'KEYCODE_BACK',
  '19': 'KEYCODE_DPAD_UP',
  DPAD_UP: 'KEYCODE_DPAD_UP',
  KEYCODE_DPAD_UP: 'KEYCODE_DPAD_UP',
  '20': 'KEYCODE_DPAD_DOWN',
  DPAD_DOWN: 'KEYCODE_DPAD_DOWN',
  KEYCODE_DPAD_DOWN: 'KEYCODE_DPAD_DOWN',
  '21': 'KEYCODE_DPAD_LEFT',
  DPAD_LEFT: 'KEYCODE_DPAD_LEFT',
  KEYCODE_DPAD_LEFT: 'KEYCODE_DPAD_LEFT',
  '22': 'KEYCODE_DPAD_RIGHT',
  DPAD_RIGHT: 'KEYCODE_DPAD_RIGHT',
  KEYCODE_DPAD_RIGHT: 'KEYCODE_DPAD_RIGHT',
  '23': 'KEYCODE_DPAD_CENTER',
  DPAD_CENTER: 'KEYCODE_DPAD_CENTER',
  KEYCODE_DPAD_CENTER: 'KEYCODE_DPAD_CENTER',
  '24': 'KEYCODE_VOLUME_UP',
  VOLUME_UP: 'KEYCODE_VOLUME_UP',
  KEYCODE_VOLUME_UP: 'KEYCODE_VOLUME_UP',
  '25': 'KEYCODE_VOLUME_DOWN',
  VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN',
  KEYCODE_VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN',
  '61': 'KEYCODE_TAB',
  TAB: 'KEYCODE_TAB',
  KEYCODE_TAB: 'KEYCODE_TAB',
  '62': 'KEYCODE_SPACE',
  SPACE: 'KEYCODE_SPACE',
  KEYCODE_SPACE: 'KEYCODE_SPACE',
  '66': 'KEYCODE_ENTER',
  ENTER: 'KEYCODE_ENTER',
  KEYCODE_ENTER: 'KEYCODE_ENTER',
  '67': 'KEYCODE_DEL',
  DEL: 'KEYCODE_DEL',
  KEYCODE_DEL: 'KEYCODE_DEL',
  '85': 'KEYCODE_MEDIA_PLAY_PAUSE',
  MEDIA_PLAY_PAUSE: 'KEYCODE_MEDIA_PLAY_PAUSE',
  KEYCODE_MEDIA_PLAY_PAUSE: 'KEYCODE_MEDIA_PLAY_PAUSE',
  '92': 'KEYCODE_PAGE_UP',
  PAGE_UP: 'KEYCODE_PAGE_UP',
  KEYCODE_PAGE_UP: 'KEYCODE_PAGE_UP',
  '93': 'KEYCODE_PAGE_DOWN',
  PAGE_DOWN: 'KEYCODE_PAGE_DOWN',
  KEYCODE_PAGE_DOWN: 'KEYCODE_PAGE_DOWN',
  '111': 'KEYCODE_ESCAPE',
  ESCAPE: 'KEYCODE_ESCAPE',
  KEYCODE_ESCAPE: 'KEYCODE_ESCAPE',
  '112': 'KEYCODE_FORWARD_DEL',
  FORWARD_DEL: 'KEYCODE_FORWARD_DEL',
  KEYCODE_FORWARD_DEL: 'KEYCODE_FORWARD_DEL',
  '122': 'KEYCODE_MOVE_HOME',
  MOVE_HOME: 'KEYCODE_MOVE_HOME',
  KEYCODE_MOVE_HOME: 'KEYCODE_MOVE_HOME',
  '123': 'KEYCODE_MOVE_END',
  MOVE_END: 'KEYCODE_MOVE_END',
  KEYCODE_MOVE_END: 'KEYCODE_MOVE_END',
  '187': 'KEYCODE_APP_SWITCH',
  APP_SWITCH: 'KEYCODE_APP_SWITCH',
  KEYCODE_APP_SWITCH: 'KEYCODE_APP_SWITCH',
}

export function normalizeSafeKeyevent(raw: unknown): string {
  const key =
    typeof raw === 'number' && Number.isInteger(raw)
      ? String(raw)
      : typeof raw === 'string'
        ? raw.trim().toUpperCase()
        : ''
  const canonical = SAFE_KEYEVENTS[key]
  if (!canonical) {
    throw new Error(
      `ADB_DISALLOWED_KEYEVENT: keyevent "${String(raw)}" is not in the safe allowlist`,
    )
  }
  return canonical
}

const SAFE_INPUT_TEXT_RE = /^[A-Za-z0-9.,@:/_+][A-Za-z0-9 .,@:/_+-]{0,255}$/

export function validateAndEncodeInputText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('ADB_INVALID_INPUT_TEXT: text must be a non-empty string')
  }
  if (raw.startsWith('-')) {
    throw new Error('ADB_INVALID_INPUT_TEXT: leading "-" is forbidden to prevent option injection')
  }
  if (!SAFE_INPUT_TEXT_RE.test(raw)) {
    throw new Error(
      'ADB_INVALID_INPUT_TEXT: text must be 1..256 safe ASCII characters without shell metacharacters',
    )
  }
  return raw.replace(/ /g, '%s')
}

const PACKAGE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/
const SENSITIVE_SYSTEM_PACKAGES = new Set([
  'com.android.settings',
  'com.miui.securitycenter',
  'com.android.shell',
  'com.xiaomi.market',
  'com.android.vending',
  'com.termux',
])
const SENSITIVE_PACKAGE_PATTERN = /packageinstaller|dialer|mms/i

export function validateLaunchPackage(
  raw: unknown,
  allowedPackages: ReadonlySet<string>,
): string {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim().length > 128) {
    throw new Error('ADB_INVALID_PACKAGE_NAME: packageName must be a valid Android package name')
  }
  const pkg = raw.trim()
  if (!PACKAGE_NAME_RE.test(pkg)) {
    throw new Error(`ADB_INVALID_PACKAGE_NAME: "${pkg}" does not match Android package syntax`)
  }
  if (SENSITIVE_SYSTEM_PACKAGES.has(pkg.toLowerCase()) || SENSITIVE_PACKAGE_PATTERN.test(pkg)) {
    throw new Error(
      `ADB_FORBIDDEN_PACKAGE: sensitive system package "${pkg}" is permanently denied`,
    )
  }
  if (!allowedPackages.has(pkg)) {
    throw new Error(
      `ADB_PACKAGE_NOT_ALLOWED: package "${pkg}" is not present in allowedPackages allowlist`,
    )
  }
  return pkg
}

function assertNotInjectEventsDenied(stdout: string, stderr: string): void {
  const combined = `${stdout}\n${stderr}`
  if (
    /INJECT_EVENTS/i.test(combined) ||
    (/SecurityException/i.test(combined) && /injectInputEvent|permission/i.test(combined))
  ) {
    throw new Error(
      'ADB_SECURITY_SETTINGS_REQUIRED: device denied INJECT_EVENTS permission. On Xiaomi HyperOS/MIUI, enable "USB debugging (Security settings)" in Developer Options.',
    )
  }
}

async function runShell(
  deps: Pick<AndroidAdbControlDeps, 'runner' | 'socketClient'>,
  target: AdbTransportTarget,
  command: string,
  timeoutMs = 10_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (deps.socketClient) {
    return deps.socketClient.shellV2Text(target, command, timeoutMs)
  }
  try {
    const stdout = await deps.runner.execText(['-s', target.serial, 'shell', command], timeoutMs)
    return { stdout, stderr: '', exitCode: 0 }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { stdout: '', stderr: msg, exitCode: 1 }
  }
}

async function runInputCommand(
  deps: Pick<AndroidAdbControlDeps, 'runner' | 'socketClient'>,
  target: AdbTransportTarget,
  inputSubCmd: string,
): Promise<void> {
  const primary = await runShell(deps, target, `cmd input ${inputSubCmd}`, 10_000)
  assertNotInjectEventsDenied(primary.stdout, primary.stderr)
  if (primary.exitCode === 0) return

  // Legacy Android fallback when `cmd input` is unavailable
  const fallback = await runShell(deps, target, `input ${inputSubCmd}`, 10_000)
  assertNotInjectEventsDenied(fallback.stdout, fallback.stderr)
  if (fallback.exitCode !== 0) {
    const detail = (fallback.stderr || fallback.stdout || primary.stderr || 'unknown error').trim()
    throw new Error(`ADB_INPUT_FAILED: input "${inputSubCmd}" failed (exit=${fallback.exitCode}): ${detail}`)
  }
}

async function assertDeviceUnlockedAndScreen(
  deps: AndroidAdbControlDeps,
  target: AdbTransportTarget,
  needScreenBounds: boolean,
): Promise<{ lockState: DeviceLockState; screen?: EffectiveScreenSize }> {
  const cachedSize = deps.getCachedWmSize?.(target.serial, target.transportId)
  const queryWm = needScreenBounds && !cachedSize
  const cmdParts = [
    ...(queryWm ? ['wm size'] : []),
    'dumpsys power | grep -m1 mWakefulness',
    "dumpsys window | grep -E -m6 'isStatusBarKeyguard|mDreamingLockscreen|mKeyguardShowing|mCurrentOrientation|SurfaceOrientation|mCurrentRotation|mRotation'",
    'dumpsys window policy',
  ]
  const res = await runShell(deps, target, cmdParts.join('; echo __S__; '), 8_000)
  const combined = `${res.stdout}\n${res.stderr}`
  const lockState = parseLockState(combined)
  if (!lockState.unlocked) {
    throw new Error(
      `ADB_DEVICE_LOCKED: device "${target.serial}" is locked or not awake (${lockState.reason ?? 'unknown'})`,
    )
  }

  if (!needScreenBounds) {
    return { lockState }
  }

  let wmSize = cachedSize
  if (!wmSize) {
    wmSize = parseWmSize(res.stdout)
    if (wmSize.override || wmSize.physical) {
      deps.setCachedWmSize?.(target.serial, target.transportId, wmSize)
    }
  }
  const orientation = parseScreenOrientation(combined)
  const screen = resolveEffectiveScreenSize(wmSize, orientation)
  return { lockState, screen }
}

function assertCoordInBounds(
  xRaw: unknown,
  yRaw: unknown,
  screen: EffectiveScreenSize,
  label: string,
): { x: number; y: number } {
  if (typeof xRaw !== 'number' || typeof yRaw !== 'number' || !Number.isFinite(xRaw) || !Number.isFinite(yRaw)) {
    throw new Error(`ADB_COORDS_OUT_OF_BOUNDS: ${label} coordinates must be finite numbers`)
  }
  const x = Math.round(xRaw)
  const y = Math.round(yRaw)
  if (x < 0 || x >= screen.width || y < 0 || y >= screen.height) {
    throw new Error(
      `ADB_COORDS_OUT_OF_BOUNDS: ${label} (${x}, ${y}) outside ${screen.width}x${screen.height} (orientation=${screen.orientation}, source=${screen.source})`,
    )
  }
  return { x, y }
}

const RESOLVED_COMPONENT_RE = /^([a-zA-Z][a-zA-Z0-9_.]*\/[a-zA-Z0-9_.$]+)$/

export function createAndroidAdbControlHandlers(
  deps: AndroidAdbControlDeps,
): Record<string, CommandHandler> {
  const allowedPackages = new Set(
    (deps.allowedPackages ?? []).map((p) => p.trim()).filter((p) => p.length > 0),
  )

  return {
    'phone.ui_tree': async (rawParams) => {
      const params = (rawParams ?? {}) as {
        serial?: unknown
        maxNodes?: unknown
        maxBytes?: unknown
      }
      const target = await resolveUsbTarget(deps, params.serial)
      return captureUiTree({
        target,
        socketClient: deps.socketClient,
        runner: deps.runner,
        timeoutMs: deps.uiTreeTimeoutMs,
        maxNodes: typeof params.maxNodes === 'number' ? params.maxNodes : undefined,
        maxBytes: typeof params.maxBytes === 'number' ? params.maxBytes : undefined,
      })
    },

    'phone.tap': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; x?: unknown; y?: unknown }
      const target = await resolveUsbTarget(deps, params.serial)
      const { screen } = await assertDeviceUnlockedAndScreen(deps, target, true)
      const pt = assertCoordInBounds(params.x, params.y, screen!, 'tap')
      await runInputCommand(deps, target, `tap ${pt.x} ${pt.y}`)
      return {
        serial: target.serial,
        action: 'tap',
        x: pt.x,
        y: pt.y,
        screen: screen!,
      }
    },

    'phone.swipe': async (rawParams) => {
      const params = (rawParams ?? {}) as {
        serial?: unknown
        x1?: unknown
        y1?: unknown
        x2?: unknown
        y2?: unknown
        durationMs?: unknown
      }
      const target = await resolveUsbTarget(deps, params.serial)
      const { screen } = await assertDeviceUnlockedAndScreen(deps, target, true)
      const p1 = assertCoordInBounds(params.x1, params.y1, screen!, 'swipe start')
      const p2 = assertCoordInBounds(params.x2, params.y2, screen!, 'swipe end')
      const rawDur = params.durationMs === undefined ? 300 : params.durationMs
      if (typeof rawDur !== 'number' || !Number.isFinite(rawDur) || rawDur < 50 || rawDur > 5_000) {
        throw new Error('ADB_INVALID_PARAMS: durationMs must be a finite number in [50, 5000]')
      }
      const durationMs = Math.round(rawDur)
      await runInputCommand(deps, target, `swipe ${p1.x} ${p1.y} ${p2.x} ${p2.y} ${durationMs}`)
      return {
        serial: target.serial,
        action: 'swipe',
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        durationMs,
        screen: screen!,
      }
    },

    'phone.keyevent': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; keycode?: unknown }
      const keycode = normalizeSafeKeyevent(params.keycode)
      const target = await resolveUsbTarget(deps, params.serial)
      await assertDeviceUnlockedAndScreen(deps, target, false)
      await runInputCommand(deps, target, `keyevent ${keycode}`)
      return {
        serial: target.serial,
        action: 'keyevent',
        keycode,
      }
    },

    'phone.input_text': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; text?: unknown }
      const encoded = validateAndEncodeInputText(params.text)
      const target = await resolveUsbTarget(deps, params.serial)
      await assertDeviceUnlockedAndScreen(deps, target, false)
      await runInputCommand(deps, target, `text ${encoded}`)
      return {
        serial: target.serial,
        action: 'input_text',
        length: (params.text as string).length,
      }
    },

    'phone.launch_app': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; packageName?: unknown }
      const packageName = validateLaunchPackage(params.packageName, allowedPackages)
      const target = await resolveUsbTarget(deps, params.serial)
      await assertDeviceUnlockedAndScreen(deps, target, false)

      const resolved = await runShell(
        deps,
        target,
        `cmd package resolve-activity --brief ${packageName}`,
        8_000,
      )
      const componentLine = resolved.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .pop()

      if (resolved.exitCode === 0 && componentLine && RESOLVED_COMPONENT_RE.test(componentLine)) {
        const quotedComponent = componentLine.replace(/'/g, "'\\''")
        const startRes = await runShell(deps, target, `am start -n '${quotedComponent}'`, 10_000)
        assertNotInjectEventsDenied(startRes.stdout, startRes.stderr)
        if (startRes.exitCode === 0 && !/^Error:/m.test(startRes.stdout)) {
          return {
            serial: target.serial,
            action: 'launch_app',
            packageName,
            component: componentLine,
          }
        }
      }

      const monkeyRes = await runShell(
        deps,
        target,
        `monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`,
        10_000,
      )
      assertNotInjectEventsDenied(monkeyRes.stdout, monkeyRes.stderr)
      if (monkeyRes.exitCode !== 0 || /No activities found to run/i.test(monkeyRes.stdout)) {
        const detail = (monkeyRes.stderr || monkeyRes.stdout || 'launch failed').trim()
        throw new Error(`ADB_LAUNCH_FAILED: could not launch "${packageName}": ${detail}`)
      }
      return {
        serial: target.serial,
        action: 'launch_app',
        packageName,
      }
    },
  }
}
