import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isAgentToolAllowed, type AccessPolicy } from '@workbench/protocol'
import {
  ANDROID_ADB_MANIFEST,
  createAndroidAdbHandlers,
  normalizeAllowedPhonePath,
  parseAdbDevices,
  parseBatteryDump,
  parseMemInfo,
  parsePngDimensions,
  parseSensorService,
  parseWmSize,
  type AdbRunner,
} from '../src/index.js'

function makeFakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('@workbench/node-android-adb', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs.length = 0
  })

  it('parses adb devices, battery, meminfo, wm size, sensorservice, and PNG dimensions', () => {
    const devices = parseAdbDevices(
      [
        '* daemon started successfully',
        'List of devices attached',
        'R5CX12345AB\tdevice product:dm1q model:SM_S9110 device:dm1q transport_id:2',
        '192.168.1.50:5555\tunauthorized transport_id:3',
      ].join('\n'),
    )
    expect(devices).toEqual([
      {
        serial: 'R5CX12345AB',
        state: 'device',
        product: 'dm1q',
        model: 'SM_S9110',
        device: 'dm1q',
        transportId: '2',
      },
      {
        serial: '192.168.1.50:5555',
        state: 'unauthorized',
        transportId: '3',
      },
    ])

    const battery = parseBatteryDump(
      'Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  status: 2\n  level: 86\n  voltage: 4120\n  temperature: 315\n',
    )
    expect(battery).toEqual({
      level: 86,
      status: 'charging',
      temperatureC: 31.5,
      voltageMv: 4120,
      acPowered: false,
      usbPowered: true,
      wirelessPowered: false,
    })

    expect(parseMemInfo('MemTotal:       12288000 kB\nMemAvailable:    4096000 kB\n')).toEqual({
      totalMb: 12000,
      availableMb: 4000,
    })

    expect(parseWmSize('Physical size: 1080x2340\nOverride size: 720x1560\n')).toEqual({
      physical: '1080x2340',
      override: '720x1560',
    })

    const sensors = parseSensorService(
      [
        'Sensor List:',
        '0x00000001) ICM42607 Accelerometer | TDK-InvenSense  | ver: 1 | type: android.sensor.accelerometer(1)',
        '0x00000005) TCS3701 Light           | AMS             | ver: 1 | type: android.sensor.light(5)',
        'Fusion States:',
        'Active sensors:',
        '1 active connections',
        'Connection 0: com.android.systemui (1 sensors)',
      ].join('\n'),
    )
    expect(sensors.totalCount).toBe(2)
    expect(sensors.sensors[0].name).toContain('ICM42607 Accelerometer')
    expect(sensors.activeConnections).toEqual(['Connection 0: com.android.systemui (1 sensors)'])

    expect(parsePngDimensions(makeFakePng(1080, 2400))).toEqual({ width: 1080, height: 2400 })
    expect(() => parsePngDimensions(Buffer.from('not-a-png'))).toThrow(/INVALID_PNG/)
  })

  it('strictly enforces allowlisted phone paths and rejects traversal/injection', () => {
    expect(normalizeAllowedPhonePath('/sdcard/Download/report.txt')).toBe('/sdcard/Download/report.txt')
    expect(normalizeAllowedPhonePath('/sdcard/Documents/sub/note.md')).toBe(
      '/sdcard/Documents/sub/note.md',
    )

    expect(() => normalizeAllowedPhonePath('/sdcard/Download/../DCIM/secret.jpg')).toThrow(
      /INVALID_PHONE_PATH/,
    )
    expect(() => normalizeAllowedPhonePath('/etc/passwd')).toThrow(/PHONE_PATH_OUT_OF_BOUNDS/)
    expect(() => normalizeAllowedPhonePath('/sdcard/Download/a;rm -rf /')).toThrow(
      /INVALID_PHONE_PATH/,
    )
    expect(() => normalizeAllowedPhonePath('\\sdcard\\Download\\a.txt')).toThrow(
      /INVALID_PHONE_PATH/,
    )
  })

  it('executes status, screenshot, list_files, read_file, and sensors handlers via mocked AdbRunner', async () => {
    const shotDir = mkdtempSync(path.join(os.tmpdir(), 'adb-shots-'))
    tempDirs.push(shotDir)

    const runner: AdbRunner = {
      adbPath: 'mock-adb',
      async execText(args) {
        if (args[0] === 'devices') {
          return 'List of devices attached\nPHONE01\tdevice model:Pixel_9\n'
        }
        const cmd = args.slice(2).join(' ')
        if (cmd.includes('getprop')) return 'Google\n__SEP__\nPixel 9\n__SEP__\n15\n'
        if (cmd.includes('dumpsys battery')) return '  level: 92\n  status: 3\n  temperature: 290\n'
        if (cmd.includes('wm size')) return 'Physical size: 1080x2424\n'
        if (cmd.includes('dumpsys power')) return 'mWakefulness=Awake\n'
        if (cmd.includes('/proc/meminfo')) return 'MemTotal: 8192000 kB\nMemAvailable: 3072000 kB\n'
        if (cmd.includes('df -h /data')) return 'Filesystem Size Used Avail Use%\n/dev/block 110G 40G 70G 36%\n'
        if (cmd.includes('ls -la')) return 'total 4\n-rw-rw---- 1 u0_a1 12 2026-12-15 note.txt\n'
        if (cmd.includes('dumpsys sensorservice')) {
          return 'Sensor List:\n0x1) BMI260 Accel | Bosch | android.sensor.accelerometer\nFusion States:\n'
        }
        return ''
      },
      async execBuffer(args) {
        const cmd = args.slice(2).join(' ')
        if (cmd.includes('screencap')) return makeFakePng(1080, 2424)
        if (cmd.includes('head -c')) {
          if (cmd.includes('bin.dat')) return Buffer.from([0x41, 0x00, 0x42])
          return Buffer.from('hello from android phone', 'utf8')
        }
        return Buffer.alloc(0)
      },
    }

    const handlers = createAndroidAdbHandlers({ runner, screenshotDir: shotDir })

    const status = (await handlers['phone.status']({})) as {
      serial: string
      model: string
      battery: { level: number }
    }
    expect(status.serial).toBe('PHONE01')
    expect(status.model).toBe('Pixel 9')
    expect(status.battery.level).toBe(92)

    const shot = (await handlers['phone.screenshot']({})) as {
      path: string
      width: number
      height: number
      bytes: number
    }
    expect(shot.width).toBe(1080)
    expect(shot.height).toBe(2424)
    expect(existsSync(shot.path)).toBe(true)
    expect(readFileSync(shot.path).length).toBe(shot.bytes)

    const files = (await handlers['phone.list_files']({})) as { path: string; entries: string[] }
    expect(files.path).toBe('/sdcard/Download')
    expect(files.entries).toHaveLength(1)

    const text = (await handlers['phone.read_file']({
      path: '/sdcard/Download/note.txt',
      maxBytes: 10,
    })) as { content: string; truncated: boolean }
    expect(text.content).toBe('hello from')
    expect(text.truncated).toBe(true)

    await expect(
      handlers['phone.read_file']({ path: '/sdcard/Download/bin.dat' }),
    ).rejects.toThrow(/BINARY_FILE_FORBIDDEN/)

    const sensors = (await handlers['phone.sensors']({})) as { totalCount: number }
    expect(sensors.totalCount).toBe(1)
  })

  it('keeps phone.shell_raw non-agent-exposed even if listed in allowAgentTools', () => {
    const policy: AccessPolicy = {
      rules: [
        {
          nodeId: 'android-adb',
          allowActions: [],
          allowAgentTools: ['phone.devices', 'phone.shell_raw'],
        },
      ],
    }

    const devicesCap = ANDROID_ADB_MANIFEST.provides.find((c) => c.id === 'phone.devices')!
    const rawCap = ANDROID_ADB_MANIFEST.provides.find((c) => c.id === 'phone.shell_raw')!

    expect(isAgentToolAllowed(policy, 'android-adb', devicesCap)).toBe(true)
    expect(rawCap.exposeToAgent).toBe(false)
    expect(isAgentToolAllowed(policy, 'android-adb', rawCap)).toBe(false)
  })
})
