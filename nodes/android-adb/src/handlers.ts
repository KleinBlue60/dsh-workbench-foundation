import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { CommandHandler } from '@workbench/node-sdk'
import {
  DEFAULT_ALLOWED_PHONE_ROOTS,
  normalizeAllowedPhonePath,
  parseAdbDevices,
  parseBatteryDump,
  parseLockState,
  parseMemInfo,
  parsePngDimensions,
  parseScreenOrientation,
  parseSensorService,
  parseWmSize,
  resolveEffectiveScreenSize,
  type AdbRunner,
  type WmSizeInfo,
} from './adb.js'
import type { AdbSocketClient, SyncDirEntry } from './adb-socket.js'
import { createAndroidAdbControlHandlers, resolveUsbTarget } from './handlers-control.js'
import {
  DEFAULT_MAX_SCREENSHOT_AGE_MS,
  DEFAULT_MAX_SCREENSHOT_FILES,
  captureAdaptiveScreenshot,
  cleanupOldScreenshots,
  type ScreenshotTierMode,
} from './screenshot.js'

export type { ScreenshotTierMode } from './screenshot.js'
export { decodeRawScreencapToPng, encodeRgbaToPng } from './screenshot.js'

export interface AndroidAdbHandlersDeps {
  runner: AdbRunner
  socketClient?: AdbSocketClient
  screenshotDir: string
  allowedRoots?: string[]
  allowedPackages?: readonly string[]
  screenshotMode?: ScreenshotTierMode
  uiTreeTimeoutMs?: number
  maxRetainedScreenshots?: number
  maxScreenshotAgeMs?: number
}

interface CachedDeviceProps {
  staticLoaded: boolean
  manufacturer: string | null
  model: string | null
  androidVersion: string | null
  screen: WmSizeInfo
  usbSpeed?: string
}

function findMatchedRoot(normalizedPath: string, allowedRoots: readonly string[]): string {
  for (const root of allowedRoots) {
    const nr = path.posix.normalize(root.trim()).replace(/\/+$/, '')
    if (normalizedPath === nr || normalizedPath.startsWith(`${nr}/`)) {
      return nr
    }
  }
  throw new Error(`PHONE_PATH_OUT_OF_BOUNDS: "${normalizedPath}" is outside allowed roots`)
}

function formatSyncEntry(entry: SyncDirEntry): string {
  const prefix =
    entry.type === 'dir' ? 'd' : entry.type === 'symlink' ? 'l' : entry.type === 'file' ? '-' : '?'
  const iso = entry.mtime > 0 ? new Date(entry.mtime * 1000).toISOString() : '-'
  return `${prefix} ${entry.size} ${iso} ${entry.name}`
}

export function createAndroidAdbHandlers(
  deps: AndroidAdbHandlersDeps,
): Record<string, CommandHandler> {
  const allowedRoots = deps.allowedRoots ?? DEFAULT_ALLOWED_PHONE_ROOTS
  const screenshotMode = deps.screenshotMode ?? 'auto'
  const maxRetainedScreenshots = deps.maxRetainedScreenshots ?? DEFAULT_MAX_SCREENSHOT_FILES
  const maxScreenshotAgeMs = deps.maxScreenshotAgeMs ?? DEFAULT_MAX_SCREENSHOT_AGE_MS
  const propCache = new Map<string, CachedDeviceProps>()
  let shotSeq = 0

  const cacheKey = (serial: string, transportId?: string) => `${serial}#${transportId ?? ''}`

  if (deps.socketClient) {
    deps.socketClient.onDeviceDisconnected((serial, transportId) => {
      propCache.delete(cacheKey(serial, transportId))
      for (const k of propCache.keys()) {
        if (k.startsWith(`${serial}#`)) propCache.delete(k)
      }
    })
  }

  const controlHandlers = createAndroidAdbControlHandlers({
    runner: deps.runner,
    socketClient: deps.socketClient,
    allowedPackages: deps.allowedPackages,
    uiTreeTimeoutMs: deps.uiTreeTimeoutMs,
    getCachedWmSize: (serial, transportId) => propCache.get(cacheKey(serial, transportId))?.screen,
    setCachedWmSize: (serial, transportId, size) => {
      const key = cacheKey(serial, transportId)
      const existing = propCache.get(key)
      if (existing) {
        existing.screen = size
      } else {
        propCache.set(key, {
          staticLoaded: false,
          manufacturer: null,
          model: null,
          androidVersion: null,
          screen: size,
        })
      }
    },
  })

  return {
    'phone.devices': async () => {
      if (deps.socketClient) {
        const devices = await deps.socketClient.listDevices()
        return {
          adbPath: deps.socketClient.adbPath,
          devices,
        }
      }
      const out = await deps.runner.execText(['devices', '-l'])
      return {
        adbPath: deps.runner.adbPath,
        devices: parseAdbDevices(out),
      }
    },

    'phone.status': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown }
      const target = await resolveUsbTarget(deps, params.serial)

      if (deps.socketClient) {
        const key = cacheKey(target.serial, target.transportId)
        const cached = propCache.get(key)
        const hasFullStatic = cached !== undefined && cached.staticLoaded

        const dynamicCmd = [
          'dumpsys battery',
          'dumpsys power | grep -m1 mWakefulness',
          "dumpsys window | grep -E -m6 'isStatusBarKeyguard|mDreamingLockscreen|mKeyguardShowing|mCurrentOrientation|SurfaceOrientation|mCurrentRotation|mRotation'",
          'dumpsys window policy',
          'head -n 5 /proc/meminfo',
          'df -h /data',
        ].join('; echo __S__; ')

        const cmd = hasFullStatic
          ? dynamicCmd
          : [
              'getprop ro.product.manufacturer',
              'getprop ro.product.model',
              'getprop ro.build.version.release',
              'wm size',
              'cat /sys/class/udc/*/current_speed 2>/dev/null | head -n 1',
              dynamicCmd,
            ].join('; echo __S__; ')

        const res = await deps.socketClient.shellV2Text(target, cmd, 12_000)
        const sections = res.stdout.split('__S__').map((s) => s.trim())

        let staticProps: CachedDeviceProps
        let dynOffset: number
        if (hasFullStatic) {
          staticProps = cached
          dynOffset = 0
        } else {
          staticProps = {
            staticLoaded: true,
            manufacturer: sections[0] || null,
            model: sections[1] || null,
            androidVersion: sections[2] || null,
            screen: parseWmSize(sections[3] ?? ''),
            usbSpeed: sections[4] || undefined,
          }
          propCache.set(key, staticProps)
          dynOffset = 5
        }

        const batteryRaw = sections[dynOffset] ?? ''
        const powerRaw = sections[dynOffset + 1] ?? ''
        const windowRaw = sections[dynOffset + 2] ?? ''
        const policyRaw = sections[dynOffset + 3] ?? ''
        const memRaw = sections[dynOffset + 4] ?? ''
        const dfRaw = sections[dynOffset + 5] ?? ''

        const lockDump = `${powerRaw}\n${windowRaw}\n${policyRaw}`
        const lockState = parseLockState(lockDump)
        const orientation = parseScreenOrientation(lockDump)
        let effectiveScreen: ReturnType<typeof resolveEffectiveScreenSize> | null = null
        if (staticProps.screen.override || staticProps.screen.physical) {
          try {
            effectiveScreen = resolveEffectiveScreenSize(staticProps.screen, orientation)
          } catch {
            effectiveScreen = null
          }
        }
        const dfLines = dfRaw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)

        return {
          serial: target.serial,
          manufacturer: staticProps.manufacturer,
          model: staticProps.model,
          androidVersion: staticProps.androidVersion,
          wakefulness: lockState.wakefulness,
          unlocked: lockState.unlocked,
          orientation,
          battery: parseBatteryDump(batteryRaw),
          screen: staticProps.screen,
          effectiveScreen,
          memory: parseMemInfo(memRaw),
          storageData: dfLines[dfLines.length - 1] ?? null,
        }
      }

      const [propsRaw, batteryRaw, wmSizeRaw, powerRaw, memRaw, dfRaw] = await Promise.all([
        deps.runner.execText([
          '-s',
          target.serial,
          'shell',
          'getprop ro.product.manufacturer; echo __SEP__; getprop ro.product.model; echo __SEP__; getprop ro.build.version.release',
        ]),
        deps.runner.execText(['-s', target.serial, 'shell', 'dumpsys', 'battery']),
        deps.runner.execText(['-s', target.serial, 'shell', 'wm', 'size']),
        deps.runner.execText(['-s', target.serial, 'shell', 'dumpsys', 'power']),
        deps.runner.execText(['-s', target.serial, 'shell', 'head', '-n', '5', '/proc/meminfo']),
        deps.runner.execText(['-s', target.serial, 'shell', 'df', '-h', '/data']),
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
        serial: target.serial,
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
      const target = await resolveUsbTarget(deps, params.serial)

      let pngBuf: Buffer
      let width: number
      let height: number
      let tier: 'gzip-raw' | 'raw' | 'png' = 'png'

      if (deps.socketClient) {
        const cachedSpeed = propCache.get(cacheKey(target.serial, target.transportId))?.usbSpeed
        const captured = await captureAdaptiveScreenshot(
          deps.socketClient,
          target,
          screenshotMode,
          cachedSpeed,
        )
        pngBuf = captured.pngBuf
        width = captured.width
        height = captured.height
        tier = captured.tier
      } else {
        pngBuf = await deps.runner.execBuffer(
          ['-s', target.serial, 'exec-out', 'screencap', '-p'],
          25_000,
        )
        const dims = parsePngDimensions(pngBuf)
        width = dims.width
        height = dims.height
      }

      await fs.mkdir(deps.screenshotDir, { recursive: true })
      const safeSerial = target.serial.replace(/[^A-Za-z0-9._-]/g, '_')
      const seqStr = String(++shotSeq).padStart(6, '0')
      const filePath = path.join(deps.screenshotDir, `shot-${safeSerial}-${Date.now()}-${seqStr}.png`)
      await fs.writeFile(filePath, pngBuf)
      await cleanupOldScreenshots(deps.screenshotDir, maxRetainedScreenshots, maxScreenshotAgeMs)
      const sha256 = createHash('sha256').update(pngBuf).digest('hex')

      return {
        serial: target.serial,
        path: filePath,
        bytes: pngBuf.length,
        width,
        height,
        sha256,
        mimeType: 'image/png',
        tier,
      }
    },

    'phone.list_files': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; path?: unknown }
      const target = await resolveUsbTarget(deps, params.serial)
      const targetPath = normalizeAllowedPhonePath(params.path ?? allowedRoots[0], allowedRoots)

      if (deps.socketClient) {
        const matchedRoot = findMatchedRoot(targetPath, allowedRoots)
        const stat = await deps.socketClient.syncAssertNoSymlinkEscape(
          target,
          matchedRoot,
          targetPath,
        )
        if (!stat.isDirectory) {
          throw new Error(`NOT_A_DIRECTORY: "${targetPath}" is not a directory`)
        }
        const allItems = await deps.socketClient.syncList(target, targetPath)
        const sliced = allItems.slice(0, 100)
        return {
          serial: target.serial,
          path: targetPath,
          entries: sliced.map(formatSyncEntry),
          items: sliced,
          truncated: allItems.length > 100,
        }
      }

      const out = await deps.runner.execText(['-s', target.serial, 'shell', `ls -la '${targetPath}'`])
      const lines = out
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0 && !l.startsWith('total '))
      return {
        serial: target.serial,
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
      const target = await resolveUsbTarget(deps, params.serial)
      const targetPath = normalizeAllowedPhonePath(params.path, allowedRoots)
      const requestedMax =
        typeof params.maxBytes === 'number' ? Math.floor(params.maxBytes) : 16_384
      const limit = Math.min(65_536, Math.max(1, requestedMax))

      if (deps.socketClient) {
        const matchedRoot = findMatchedRoot(targetPath, allowedRoots)
        const stat = await deps.socketClient.syncAssertNoSymlinkEscape(
          target,
          matchedRoot,
          targetPath,
        )
        if (!stat.isFile) {
          throw new Error(`NOT_A_REGULAR_FILE: "${targetPath}" is not a regular file`)
        }
        const { data, truncated } = await deps.socketClient.syncRecv(target, targetPath, limit)
        if (data.includes(0x00)) {
          throw new Error(
            'BINARY_FILE_FORBIDDEN: file contains NUL bytes and cannot be read as UTF-8 text',
          )
        }
        return {
          serial: target.serial,
          path: targetPath,
          bytes: data.length,
          truncated,
          content: data.toString('utf8'),
        }
      }

      const rawBuf = await deps.runner.execBuffer([
        '-s',
        target.serial,
        'exec-out',
        `head -c ${limit + 1} '${targetPath}'`,
      ])
      if (rawBuf.includes(0x00)) {
        throw new Error(
          'BINARY_FILE_FORBIDDEN: file contains NUL bytes and cannot be read as UTF-8 text',
        )
      }
      const truncated = rawBuf.length > limit
      const slice = truncated ? rawBuf.subarray(0, limit) : rawBuf

      return {
        serial: target.serial,
        path: targetPath,
        bytes: slice.length,
        truncated,
        content: slice.toString('utf8'),
      }
    },

    'phone.sensors': async (rawParams) => {
      const params = (rawParams ?? {}) as { serial?: unknown; maxSensors?: unknown }
      const target = await resolveUsbTarget(deps, params.serial)
      const maxSensors =
        typeof params.maxSensors === 'number'
          ? Math.min(100, Math.max(1, Math.floor(params.maxSensors)))
          : 40
      const out = deps.socketClient
        ? (await deps.socketClient.shellV2Text(target, 'dumpsys sensorservice')).stdout
        : await deps.runner.execText(['-s', target.serial, 'shell', 'dumpsys', 'sensorservice'])
      const summary = parseSensorService(out, maxSensors)
      return {
        serial: target.serial,
        ...summary,
      }
    },

    ...controlHandlers,

    'phone.shell_raw': async () => {
      throw new Error('DISABLED_BY_POLICY: arbitrary raw phone shell is never exposed')
    },
  }
}
