import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { CommandHandler } from '@workbench/node-sdk'
import {
  DEFAULT_ALLOWED_PHONE_ROOTS,
  normalizeAllowedPhonePath,
  parseAdbDevices,
  parseBatteryDump,
  parseMemInfo,
  parsePngDimensions,
  parseSensorService,
  parseWmSize,
  type AdbRunner,
} from './adb.js'

export interface AndroidAdbHandlersDeps {
  runner: AdbRunner
  screenshotDir: string
  allowedRoots?: string[]
}

const SAFE_SERIAL_RE = /^[A-Za-z0-9._:-]{1,128}$/

async function resolveTargetSerial(runner: AdbRunner, explicitSerial?: unknown): Promise<string> {
  if (typeof explicitSerial === 'string' && explicitSerial.trim().length > 0) {
    const s = explicitSerial.trim()
    if (!SAFE_SERIAL_RE.test(s)) {
      throw new Error('INVALID_SERIAL: serial contains unsafe characters')
    }
    return s
  }

  const out = await runner.execText(['devices', '-l'])
  const online = parseAdbDevices(out).filter((d) => d.state === 'device')
  if (online.length === 0) {
    throw new Error(
      'NO_ANDROID_DEVICE: no authorized online Android device found (enable USB/Wireless debugging and accept RSA prompt)',
    )
  }
  if (online.length > 1) {
    throw new Error(
      `MULTIPLE_DEVICES_SPECIFY_SERIAL: ${online.map((d) => d.serial).join(', ')}`,
    )
  }
  return online[0].serial
}

export function createAndroidAdbHandlers(
  deps: AndroidAdbHandlersDeps,
): Record<string, CommandHandler> {
  const allowedRoots = deps.allowedRoots ?? DEFAULT_ALLOWED_PHONE_ROOTS

  return {
    'phone.devices': async () => {
      const out = await deps.runner.execText(['devices', '-l'])
      return {
        adbPath: deps.runner.adbPath,
        devices: parseAdbDevices(out),
      }
    },

    'phone.status': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown }
      const serial = await resolveTargetSerial(deps.runner, params.serial)

      const [propsRaw, batteryRaw, wmSizeRaw, powerRaw, memRaw, dfRaw] = await Promise.all([
        deps.runner.execText([
          '-s',
          serial,
          'shell',
          'getprop ro.product.manufacturer; echo __SEP__; getprop ro.product.model; echo __SEP__; getprop ro.build.version.release',
        ]),
        deps.runner.execText(['-s', serial, 'shell', 'dumpsys', 'battery']),
        deps.runner.execText(['-s', serial, 'shell', 'wm', 'size']),
        deps.runner.execText(['-s', serial, 'shell', 'dumpsys', 'power']),
        deps.runner.execText(['-s', serial, 'shell', 'head', '-n', '5', '/proc/meminfo']),
        deps.runner.execText(['-s', serial, 'shell', 'df', '-h', '/data']),
      ])

      const [manufacturer = '', model = '', androidVersion = ''] = propsRaw
        .split('__SEP__')
        .map((s) => s.trim())
      const wakeMatch = /mWakefulness=([A-Za-z]+)/.exec(powerRaw)
      const dfLines = dfRaw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)

      return {
        serial,
        manufacturer: manufacturer || null,
        model: model || null,
        androidVersion: androidVersion || null,
        wakefulness: wakeMatch ? wakeMatch[1] : null,
        battery: parseBatteryDump(batteryRaw),
        screen: parseWmSize(wmSizeRaw),
        memory: parseMemInfo(memRaw),
        storageData: dfLines[dfLines.length - 1] ?? null,
      }
    },

    'phone.screenshot': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown }
      const serial = await resolveTargetSerial(deps.runner, params.serial)
      const pngBuf = await deps.runner.execBuffer(['-s', serial, 'exec-out', 'screencap', '-p'], 25_000)
      const { width, height } = parsePngDimensions(pngBuf)

      mkdirSync(deps.screenshotDir, { recursive: true })
      const safeSerial = serial.replace(/[^A-Za-z0-9._-]/g, '_')
      const filePath = path.join(deps.screenshotDir, `shot-${safeSerial}-${Date.now()}.png`)
      writeFileSync(filePath, pngBuf)
      const sha256 = createHash('sha256').update(pngBuf).digest('hex')

      return {
        serial,
        path: filePath,
        bytes: pngBuf.length,
        width,
        height,
        sha256,
        mimeType: 'image/png',
      }
    },

    'phone.list_files': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; path?: unknown }
      const serial = await resolveTargetSerial(deps.runner, params.serial)
      const targetPath = normalizeAllowedPhonePath(params.path ?? allowedRoots[0], allowedRoots)
      const out = await deps.runner.execText(['-s', serial, 'shell', `ls -la '${targetPath}'`])
      const lines = out
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0 && !l.startsWith('total '))
      return {
        serial,
        path: targetPath,
        entries: lines.slice(0, 100),
        truncated: lines.length > 100,
      }
    },

    'phone.read_file': async (rawParams) => {
      const params = (rawParams ?? {}) as {
        serial?: unknown
        path?: unknown
        maxBytes?: unknown
      }
      const serial = await resolveTargetSerial(deps.runner, params.serial)
      const targetPath = normalizeAllowedPhonePath(params.path, allowedRoots)
      const requestedMax = typeof params.maxBytes === 'number' ? Math.floor(params.maxBytes) : 16_384
      const limit = Math.min(65_536, Math.max(1, requestedMax))

      const rawBuf = await deps.runner.execBuffer([
        '-s',
        serial,
        'exec-out',
        `head -c ${limit + 1} '${targetPath}'`,
      ])
      if (rawBuf.includes(0x00)) {
        throw new Error('BINARY_FILE_FORBIDDEN: file contains NUL bytes and cannot be read as UTF-8 text')
      }
      const truncated = rawBuf.length > limit
      const slice = truncated ? rawBuf.subarray(0, limit) : rawBuf

      return {
        serial,
        path: targetPath,
        bytes: slice.length,
        truncated,
        content: slice.toString('utf8'),
      }
    },

    'phone.sensors': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; maxSensors?: unknown }
      const serial = await resolveTargetSerial(deps.runner, params.serial)
      const maxSensors =
        typeof params.maxSensors === 'number'
          ? Math.min(100, Math.max(1, Math.floor(params.maxSensors)))
          : 40
      const out = await deps.runner.execText(['-s', serial, 'shell', 'dumpsys', 'sensorservice'])
      const summary = parseSensorService(out, maxSensors)
      return {
        serial,
        ...summary,
      }
    },

    'phone.shell_raw': async () => {
      throw new Error('DISABLED_BY_POLICY: arbitrary raw phone shell is never exposed')
    },
  }
}
