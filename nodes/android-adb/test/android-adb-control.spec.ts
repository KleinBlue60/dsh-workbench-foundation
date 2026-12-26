import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isAgentToolAllowed, type AccessPolicy } from '@workbench/protocol'
import {
  AdbSocketClient,
  assertUsbOnlySerial,
  buildSafeAdbEnv,
  createAndroidAdbHandlers,
  createAndroidAdbManifest,
  createAndroidAdbNode,
  decodeRawScreencapToPng,
  parseLockState,
  parsePngDimensions,
  parseUiTreeXml,
  resolveEffectiveScreenSize,
  type AdbRunner,
} from '../src/index.js'
import {
  ANDROID17_LOCKED_POLICY,
  ANDROID17_UNLOCKED_POLICY,
  MockAdbServer,
  XIAOMI_ANDROID17_DEVICE_LINE,
  extractIdatPayload,
  getFreeLoopbackPort,
  makeGzippedScreencap,
  makeRawScreencap,
} from './mock-adb-server.js'

const DUMMY_RUNNER: AdbRunner = {
  adbPath: 'mock-adb',
  async execText() {
    throw new Error('RUNNER_SHOULD_NOT_BE_CALLED')
  },
  async execBuffer() {
    throw new Error('RUNNER_SHOULD_NOT_BE_CALLED')
  },
}

describe('@workbench/node-android-adb R1 USB-only control & smartsocket', () => {
  const servers: MockAdbServer[] = []
  const clients: AdbSocketClient[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const c of clients) c.close()
    clients.length = 0
    for (const s of servers) await s.stop()
    servers.length = 0
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    tempDirs.length = 0
  })

  it('enforces Windows-compatible USB-only serial policy and rejects wireless/emulator serials', () => {
    const devices = [
      { serial: 'ff6d6e82', state: 'device', model: '2304FPN6DC', transportId: '7' },
      { serial: '192.168.1.50:5555', state: 'device', transportId: '8' },
      { serial: 'adb-ff6d6e82-xY12._adb-tls-connect._tcp', state: 'device', transportId: '9' },
      { serial: 'emulator-5554', state: 'device', transportId: '10' },
    ]
    expect(assertUsbOnlySerial('ff6d6e82', devices)).toBe('ff6d6e82')

    for (const bad of [
      '192.168.1.50:5555',
      '[::1]:5555',
      'adb-ff6d6e82-xY12._adb-tls-connect._tcp',
      'phone._adb._tcp',
      'emulator-5554',
    ]) {
      expect(() => assertUsbOnlySerial(bad)).toThrow(/ADB_WIRELESS_SERIAL_FORBIDDEN/)
    }

    expect(() =>
      assertUsbOnlySerial('fakeusb', [
        { serial: 'fakeusb', state: 'device', usb: 'tcp:192.168.1.2' },
      ]),
    ).toThrow(/ADB_WIRELESS_SERIAL_FORBIDDEN/)
  })

  it('enforces Android 17 KeyguardServiceDelegate multi-source Fail-Closed lockscreen check', () => {
    const unlocked17 = parseLockState(
      `mWakefulness=Awake\nmShowingDream=false mDreamingLockscreen=false\n${ANDROID17_UNLOCKED_POLICY}`,
    )
    expect(unlocked17.unlocked).toBe(true)
    expect(unlocked17.keyguardDelegateShowing).toBe(false)

    expect(
      parseLockState(`mWakefulness=Awake\nmDreamingLockscreen=false\n${ANDROID17_LOCKED_POLICY}`).unlocked,
    ).toBe(false)
    expect(
      parseLockState('mWakefulness=Awake\nmDreamingLockscreen=false\nisStatusBarKeyguard=false').unlocked,
    ).toBe(true)
    expect(
      parseLockState(
        `mWakefulness=Awake\nmDreamingLockscreen=false\nisStatusBarKeyguard=false\n${ANDROID17_LOCKED_POLICY}`,
      ).unlocked,
    ).toBe(false)
    expect(parseLockState('mWakefulness=Awake\nmDreamingLockscreen=false\n').unlocked).toBe(false)
    expect(
      parseLockState(`mWakefulness=Asleep\nmDreamingLockscreen=false\n${ANDROID17_UNLOCKED_POLICY}`).unlocked,
    ).toBe(false)
  })

  it('prefers Override size over Physical size and swaps dimensions in landscape orientations', () => {
    const wm = { physical: '1440x3200', override: '1080x2400' }
    expect(resolveEffectiveScreenSize(wm, 0)).toMatchObject({ width: 1080, height: 2400, source: 'override' })
    expect(resolveEffectiveScreenSize(wm, 1)).toMatchObject({ width: 2400, height: 1080, source: 'override' })
    expect(resolveEffectiveScreenSize(wm, 3)).toMatchObject({ width: 2400, height: 1080, source: 'override' })
  })

  it('strips XXE/DOCTYPE entity bombs, redacts passwords, and prunes ui_tree to maxNodes & maxBytes', () => {
    const billionLaughs = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE lolz [ <!ENTITY lol "lol"> <!ENTITY lol2 "&lol;&lol;&lol;&lol;"> ]>',
      '<hierarchy rotation="0">',
      '  <node class="android.widget.Button" text="Pay &amp; Confirm &lol2;" clickable="true" bounds="[10,20][110,80]" />',
      '  <node class="android.widget.EditText" text="super-secret-pin" password="true" bounds="[10,100][300,160]" />',
      '</hierarchy>',
    ].join('\n')

    const parsed = parseUiTreeXml(billionLaughs)
    expect(parsed.nodes).toHaveLength(2)
    expect(parsed.nodes[0].text).toBe('Pay & Confirm &lol2;')
    expect(parsed.nodes[0].bounds).toEqual({ left: 10, top: 20, right: 110, bottom: 80, centerX: 60, centerY: 50 })
    expect(parsed.nodes[1].text).toBe('[REDACTED]')

    const manyNodes = Array.from(
      { length: 260 },
      (_, i) => `<node class="android.widget.TextView" text="Item ${i} ${'x'.repeat(180)}" bounds="[0,0][100,40]" />`,
    ).join('')
    expect(parseUiTreeXml(`<hierarchy>${manyNodes}</hierarchy>`, { maxNodes: 200, maxBytes: 256 * 1024 })).toMatchObject({
      nodeCount: 200,
      truncated: true,
    })
    const prunedByBytes = parseUiTreeXml(`<hierarchy>${manyNodes}</hierarchy>`, { maxNodes: 200, maxBytes: 32 * 1024 })
    expect(prunedByBytes.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(prunedByBytes.nodes), 'utf8')).toBeLessThanOrEqual(32 * 1024)

    // Literal ">" inside double-quoted or single-quoted attributes must NOT truncate the node tag
    const quotedGtXml = [
      '<hierarchy rotation="0">',
      '  <node class="android.widget.Button" text="Next >" clickable="true" content-desc="Forward > Step" bounds="[10,20][110,80]" />',
      "  <node class='android.widget.TextView' text='A > B > C' enabled='true' bounds='[0,0][40,40]'>",
      '  </node>',
      '</hierarchy>',
    ].join('\n')
    const quotedGtParsed = parseUiTreeXml(quotedGtXml)
    expect(quotedGtParsed.nodes).toHaveLength(2)
    expect(quotedGtParsed.nodes[0]).toMatchObject({
      className: 'android.widget.Button',
      text: 'Next >',
      contentDesc: 'Forward > Step',
      clickable: true,
      bounds: { left: 10, top: 20, right: 110, bottom: 80, centerX: 60, centerY: 50 },
    })
    expect(quotedGtParsed.nodes[1]).toMatchObject({
      className: 'android.widget.TextView',
      text: 'A > B > C',
      enabled: true,
      bounds: { left: 0, top: 0, right: 40, bottom: 40, centerX: 20, centerY: 20 },
    })
  })

  it('auto-starts adb start-server ONLY on ECONNREFUSED, binds transport-id, and rejects wireless-only daemons', async () => {
    const freePort = await getFreeLoopbackPort()
    let startCalls = 0
    const srv = new MockAdbServer({ devicesPayload: XIAOMI_ANDROID17_DEVICE_LINE })
    servers.push(srv)

    const client = new AdbSocketClient({
      host: '127.0.0.1',
      port: freePort,
      autoStartServer: true,
      startServerFn: async () => {
        startCalls++
        await srv.start(freePort)
      },
    })
    clients.push(client)

    const devices = await client.listDevices()
    expect(startCalls).toBe(1)
    expect(devices[0]).toMatchObject({ serial: 'ff6d6e82', transportId: '7' })

    // Stale transport_id triggers refresh recovery (not startServerFn)
    await expect(client.shellV2Text({ serial: 'ff6d6e82', transportId: '999' }, 'echo hi')).resolves.toBeDefined()
    expect(startCalls).toBe(1)
    expect(srv.boundCommands).toContain('host:transport-id:7')

    // Wireless-only ADB daemon is rejected Fail-Closed
    const wirelessSrv = new MockAdbServer({ devicesPayload: '192.168.1.50:5555\tdevice transport_id:2\n' })
    servers.push(wirelessSrv)
    const wPort = await wirelessSrv.start()
    const wClient = new AdbSocketClient({ host: '127.0.0.1', port: wPort, autoStartServer: false })
    clients.push(wClient)
    const shotDir = mkdtempSync(path.join(os.tmpdir(), 'adb-wonly-'))
    tempDirs.push(shotDir)
    const wHandlers = createAndroidAdbHandlers({ runner: DUMMY_RUNNER, socketClient: wClient, screenshotDir: shotDir })
    await expect(wHandlers['phone.status']({})).rejects.toThrow(/ADB_WIRELESS_SERIAL_FORBIDDEN/)
  })

  it('supports binary sync: (LIS2/LST2 + v1 LIST/STAT fallback + RECV) and blocks symlink escapes with zero shell', async () => {
    const syncFs = {
      '/sdcard/Download': {
        mode: 0o040755,
        entries: [
          { name: '.', mode: 0o040755, size: 0, mtime: 1700000000 },
          { name: '..', mode: 0o040755, size: 0, mtime: 1700000000 },
          { name: 'hello.txt', mode: 0o100644, size: 22, mtime: 1700000100 },
          { name: 'escape_link', mode: 0o120777, size: 11, mtime: 1700000100 },
        ],
      },
      '/sdcard/Download/hello.txt': { mode: 0o100644, data: Buffer.from('hello via binary sync!', 'utf8') },
      '/sdcard/Download/bin.dat': { mode: 0o100644, data: Buffer.from([0x61, 0x00, 0x62]) },
      '/sdcard/Download/escape_link': { mode: 0o120777, data: Buffer.from('secret') },
      '/sdcard/Download/escape_link/passwd': { mode: 0o100644, data: Buffer.from('root:x:0:0') },
      '/sdcard/Documents': { mode: 0o120777 },
      '/sdcard/Documents/leak.txt': { mode: 0o100644, data: Buffer.from('leaked') },
    }

    const srv = new MockAdbServer({ devicesPayload: XIAOMI_ANDROID17_DEVICE_LINE, syncV2: true, syncFs })
    servers.push(srv)
    const client = new AdbSocketClient({ host: '127.0.0.1', port: await srv.start(), autoStartServer: false })
    clients.push(client)
    const shotDir = mkdtempSync(path.join(os.tmpdir(), 'adb-sync-'))
    tempDirs.push(shotDir)
    const handlers = createAndroidAdbHandlers({ runner: DUMMY_RUNNER, socketClient: client, screenshotDir: shotDir })

    const listed = (await handlers['phone.list_files']({ path: '/sdcard/Download' })) as {
      items: Array<{ name: string; type: string }>
    }
    expect(listed.items.map((i) => `${i.name}:${i.type}`)).toEqual(['hello.txt:file', 'escape_link:symlink'])

    expect(
      await handlers['phone.read_file']({ path: '/sdcard/Download/hello.txt', maxBytes: 10 }),
    ).toMatchObject({ content: 'hello via ', truncated: true, bytes: 10 })

    // Direct symlink, intermediate symlink, and symlinked root MUST all be blocked
    await expect(handlers['phone.read_file']({ path: '/sdcard/Download/escape_link' })).rejects.toThrow(/SYMLINK_ESCAPE_FORBIDDEN/)
    await expect(handlers['phone.read_file']({ path: '/sdcard/Download/escape_link/passwd' })).rejects.toThrow(/SYMLINK_ESCAPE_FORBIDDEN/)
    await expect(handlers['phone.read_file']({ path: '/sdcard/Documents/leak.txt' })).rejects.toThrow(/SYMLINK_ESCAPE_FORBIDDEN/)
    await expect(handlers['phone.read_file']({ path: '/sdcard/Download/bin.dat' })).rejects.toThrow(/BINARY_FILE_FORBIDDEN/)
    expect(srv.shellCommands).toHaveLength(0)

    const sta2 = await client.syncStat({ serial: 'ff6d6e82', transportId: '7' }, '/sdcard/Download/hello.txt', 'stat')
    expect(sta2.isFile).toBe(true)

    const srvV1 = new MockAdbServer({ devicesPayload: XIAOMI_ANDROID17_DEVICE_LINE, syncV2: false, syncFs })
    servers.push(srvV1)
    const clientV1 = new AdbSocketClient({ host: '127.0.0.1', port: await srvV1.start(), autoStartServer: false })
    clients.push(clientV1)
    const handlersV1 = createAndroidAdbHandlers({ runner: DUMMY_RUNNER, socketClient: clientV1, screenshotDir: shotDir })
    const listedV1 = (await handlersV1['phone.list_files']({ path: '/sdcard/Download' })) as { items: Array<{ name: string }> }
    expect(listedV1.items.map((i) => i.name)).toEqual(['hello.txt', 'escape_link'])
    expect(srvV1.syncCommands.some((c) => c.id === 'LIST')).toBe(true)
    expect(srvV1.syncCommands.some((c) => c.id === 'STAT')).toBe(true)

    // Normalized syncV2Support cache key prevents repeated v2 probes when target omits transportId
    await clientV1.syncStat({ serial: 'ff6d6e82' }, '/sdcard/Download/hello.txt', 'lstat')
    const lst2CountAfterFirst = srvV1.syncCommands.filter((c) => c.id === 'LST2').length
    await clientV1.syncStat({ serial: 'ff6d6e82' }, '/sdcard/Download/hello.txt', 'lstat')
    expect(srvV1.syncCommands.filter((c) => c.id === 'LST2').length).toBe(lst2CountAfterFirst)
  })

  it('encodes 12B/16B screencap RGBA to valid PNG, adapts 3 tiers (incl. USB 3.x raw), and enforces 20-file/30m cleanup', async () => {
    const raw12 = makeRawScreencap(4, 3, 12, 1)
    const dec12 = decodeRawScreencapToPng(raw12)!
    expect(dec12.headerSize).toBe(12)
    expect(parsePngDimensions(dec12.png)).toEqual({ width: 4, height: 3 })

    const raw16 = makeRawScreencap(4, 3, 16, 1)
    const dec16 = decodeRawScreencapToPng(raw16)!
    expect(dec16.headerSize).toBe(16)
    const inflated = inflateSync(extractIdatPayload(dec16.png))
    expect(inflated.length).toBe(3 * (1 + 4 * 4))
    expect(inflated.subarray(1, 17).equals(raw16.subarray(16, 32))).toBe(true)

    let mode: 'gzip-ok' | 'gzip-fail-raw12' | 'raw-bad-format-png' = 'gzip-ok'
    const srv = new MockAdbServer({
      devicesPayload: XIAOMI_ANDROID17_DEVICE_LINE,
      onShell: (cmd) => {
        if (cmd.includes('dumpsys battery')) {
          return {
            stdout: [
              'Xiaomi', '2304FPN6DC', '17', 'Override size: 1080x2400', 'super-speed',
              'level: 90', 'mWakefulness=Awake', 'mDreamingLockscreen=false', ANDROID17_UNLOCKED_POLICY,
              'MemTotal: 8192000 kB', '/dev/block 512G',
            ].join('\n__S__\n'),
            exitCode: 0,
          }
        }
        return { stdout: '', exitCode: 0 }
      },
      onExec: (cmd) => {
        if (cmd === 'screencap | gzip -1') return mode === 'gzip-ok' ? makeGzippedScreencap(8, 6, 16) : Buffer.from('no gzip')
        if (cmd === 'screencap') return mode === 'raw-bad-format-png' ? makeRawScreencap(6, 4, 16, 5) : makeRawScreencap(6, 4, 12, 1)
        if (cmd === 'screencap -p') return dec16.png
        return Buffer.alloc(0)
      },
    })
    servers.push(srv)
    const client = new AdbSocketClient({ host: '127.0.0.1', port: await srv.start(), autoStartServer: false })
    clients.push(client)
    const shotDir = mkdtempSync(path.join(os.tmpdir(), 'adb-shot-tier-'))
    tempDirs.push(shotDir)

    writeFileSync(path.join(shotDir, 'keep-me.txt'), 'do not delete')
    const expiredPath = path.join(shotDir, 'shot-ff6d6e82-000001.png')
    writeFileSync(expiredPath, dec16.png)
    const oldTime = new Date(Date.now() - 45 * 60 * 1000)
    utimesSync(expiredPath, oldTime, oldTime)

    const handlers = createAndroidAdbHandlers({ runner: DUMMY_RUNNER, socketClient: client, screenshotDir: shotDir })

    // Tier 1: USB 2.0/default -> gzip-raw
    const s1 = (await handlers['phone.screenshot']({})) as { tier: string; width: number; height: number; path: string }
    expect(s1).toMatchObject({ tier: 'gzip-raw', width: 8, height: 6 })
    expect(existsSync(expiredPath)).toBe(false)
    expect(existsSync(path.join(shotDir, 'keep-me.txt'))).toBe(true)
    expect(parsePngDimensions(readFileSync(s1.path))).toEqual({ width: 8, height: 6 })

    // Tier 2: fallback to raw 12B when gzip fails
    mode = 'gzip-fail-raw12'
    expect(await handlers['phone.screenshot']({})).toMatchObject({ tier: 'raw', width: 6, height: 4 })

    // Tier 3: fallback to screencap -p when pixel format is unsupported
    mode = 'raw-bad-format-png'
    expect(await handlers['phone.screenshot']({})).toMatchObject({ tier: 'png', width: 4, height: 3 })

    // USB 3.x (`super-speed` from status) selects `raw` tier directly
    mode = 'gzip-ok'
    await handlers['phone.status']({})
    expect(await handlers['phone.screenshot']({})).toMatchObject({ tier: 'raw', width: 6, height: 4 })

    // Retention cap: 22 captures retain exactly 20 shot-*.png files
    for (let i = 0; i < 22; i++) await handlers['phone.screenshot']({})
    expect(readdirSync(shotDir).filter((f) => /^shot-.*\.png$/.test(f)).length).toBe(20)
  })

  it('validates status caching, landscape bounds, keyevent/text/package policies, HyperOS INJECT_EVENTS, and ui_tree fallbacks', async () => {
    let lockPolicy = ANDROID17_UNLOCKED_POLICY
    let orientation = 0
    let failCmdInput = false
    let injectDenied = false
    let failResolveActivity = false
    let uiTreeMode: 'ok' | 'not-idle' | 'timeout' | 'tempfile' = 'ok'
    let releaseTimeoutExec: (() => void) | null = null

    const srv = new MockAdbServer({
      devicesPayload: XIAOMI_ANDROID17_DEVICE_LINE,
      onShell: async (cmd) => {
        if (cmd.includes('dumpsys battery')) {
          const dyn = [
            'level: 88\nstatus: 2\ntemperature: 320\nvoltage: 4200\nUSB powered: true',
            'mWakefulness=Awake',
            `mDreamingLockscreen=false\nmCurrentOrientation=${orientation}`,
            lockPolicy,
            'MemTotal: 16384000 kB\nMemAvailable: 8192000 kB',
            'Filesystem Size Used Avail\n/dev/block 512G 120G 392G',
          ]
          return {
            stdout: cmd.includes('getprop ro.product.manufacturer')
              ? ['Xiaomi', '2304FPN6DC', '17', 'Physical size: 1440x3200\nOverride size: 1080x2400', 'high-speed', ...dyn].join('\n__S__\n')
              : dyn.join('\n__S__\n'),
            exitCode: 0,
          }
        }
        if (cmd.includes('dumpsys window policy')) {
          return {
            stdout: [
              ...(cmd.includes('wm size') ? ['Physical size: 1440x3200\nOverride size: 1080x2400'] : []),
              'mWakefulness=Awake',
              `mDreamingLockscreen=false\nmCurrentOrientation=${orientation}`,
              lockPolicy,
            ].join('\n__S__\n'),
            exitCode: 0,
          }
        }
        if (cmd.startsWith('cmd input ')) {
          if (injectDenied) return { stderr: 'java.lang.SecurityException: Injecting requires INJECT_EVENTS', exitCode: 1 }
          if (failCmdInput) return { stderr: "cmd: Can't find service: input", exitCode: 1 }
          return { stdout: '', exitCode: 0 }
        }
        if (cmd.startsWith('input ')) return { stdout: '', exitCode: 0 }
        if (cmd.startsWith('cmd package resolve-activity')) {
          if (failResolveActivity) return { stderr: 'cmd not found', exitCode: 1 }
          return { stdout: 'priority=0\ncom.example.notes/.MainActivity$Launcher\n', exitCode: 0 }
        }
        if (cmd.startsWith('am start -n ')) return { stdout: 'Starting: Intent {}\n', exitCode: 0 }
        if (cmd.startsWith('monkey -p ')) return { stdout: 'Events injected: 1\n', exitCode: 0 }
        if (cmd.startsWith('dumpsys activity top')) {
          return { stdout: 'ACTIVITY com.example.anim/.GameActivity 1234\n  Window{abc u0 GameActivity}\n', exitCode: 0 }
        }
        if (cmd.startsWith('uiautomator dump --compressed /data/local/tmp/wb_ui_')) return { stdout: 'dumped\n', exitCode: 0 }
        return { stdout: '', exitCode: 0 }
      },
      onExec: async (cmd) => {
        if (cmd === 'uiautomator dump --compressed /dev/stdout') {
          if (uiTreeMode === 'ok') return Buffer.from('UI dumped\n<hierarchy><node text="OK" clickable="true" bounds="[100,200][300,280]" /></hierarchy>')
          if (uiTreeMode === 'not-idle') return Buffer.from('ERROR: could not get idle state.')
          if (uiTreeMode === 'timeout') {
            await new Promise<void>((r) => { releaseTimeoutExec = r })
            return Buffer.alloc(0)
          }
          return Buffer.from('ERROR: could not create file /dev/stdout')
        }
        if (cmd.startsWith('cat /data/local/tmp/wb_ui_')) {
          return Buffer.from('<hierarchy><node text="FromTmp" bounds="[0,0][50,50]" /></hierarchy>')
        }
        return Buffer.alloc(0)
      },
    })
    servers.push(srv)
    const client = new AdbSocketClient({ host: '127.0.0.1', port: await srv.start(), autoStartServer: false })
    clients.push(client)
    const shotDir = mkdtempSync(path.join(os.tmpdir(), 'adb-ctrl-'))
    tempDirs.push(shotDir)

    const defaultHandlers = createAndroidAdbHandlers({ runner: DUMMY_RUNNER, socketClient: client, screenshotDir: shotDir })
    await expect(defaultHandlers['phone.launch_app']({ packageName: 'com.example.notes' })).rejects.toThrow(/ADB_PACKAGE_NOT_ALLOWED/)

    const handlers = createAndroidAdbHandlers({
      runner: DUMMY_RUNNER,
      socketClient: client,
      screenshotDir: shotDir,
      allowedPackages: ['com.example.notes', 'com.android.settings', 'com.google.android.packageinstaller'],
      uiTreeTimeoutMs: 120,
    })

    // Status caching
    expect(await handlers['phone.status']({})).toMatchObject({
      model: '2304FPN6DC',
      unlocked: true,
      effectiveScreen: { width: 1080, height: 2400, source: 'override' },
    })
    await handlers['phone.status']({})
    expect(srv.shellCommands.filter((c) => c.includes('getprop ro.product.manufacturer'))).toHaveLength(1)

    // Portrait override bounds & landscape swap
    await expect(handlers['phone.tap']({ x: 1200, y: 500 })).rejects.toThrow(/ADB_COORDS_OUT_OF_BOUNDS/)
    await expect(handlers['phone.tap']({ x: 540, y: 1200 })).resolves.toMatchObject({ x: 540, y: 1200 })
    expect(srv.shellCommands).toContain('cmd input tap 540 1200')

    orientation = 1
    await expect(handlers['phone.tap']({ x: 2000, y: 900 })).resolves.toMatchObject({ x: 2000, y: 900 })
    await expect(handlers['phone.tap']({ x: 900, y: 1200 })).rejects.toThrow(/ADB_COORDS_OUT_OF_BOUNDS/)
    await expect(handlers['phone.swipe']({ x1: 100, y1: 500, x2: 1800, y2: 500, durationMs: 250 })).resolves.toMatchObject({ durationMs: 250 })

    // Legacy input fallback + keyevent/text allowlists
    failCmdInput = true
    await handlers['phone.keyevent']({ keycode: 4 })
    expect(srv.shellCommands).toContain('input keyevent KEYCODE_BACK')
    failCmdInput = false

    await expect(handlers['phone.keyevent']({ keycode: 'KEYCODE_POWER' })).rejects.toThrow(/ADB_DISALLOWED_KEYEVENT/)
    await expect(handlers['phone.keyevent']({ keycode: 26 })).rejects.toThrow(/ADB_DISALLOWED_KEYEVENT/)
    await handlers['phone.input_text']({ text: 'hello world_1.2@a/b' })
    expect(srv.shellCommands).toContain('cmd input text hello%sworld_1.2@a/b')
    await expect(handlers['phone.input_text']({ text: '-rf /' })).rejects.toThrow(/ADB_INVALID_INPUT_TEXT/)
    await expect(handlers['phone.input_text']({ text: 'ok;rm -rf /' })).rejects.toThrow(/ADB_INVALID_INPUT_TEXT/)

    // Package allowlist, single-quoted inner-class component, monkey fallback, and sensitive system denylist
    await expect(handlers['phone.launch_app']({ packageName: 'com.example.notes' })).resolves.toMatchObject({
      component: 'com.example.notes/.MainActivity$Launcher',
    })
    expect(srv.shellCommands).toContain("am start -n 'com.example.notes/.MainActivity$Launcher'")
    failResolveActivity = true
    await expect(handlers['phone.launch_app']({ packageName: 'com.example.notes' })).resolves.toMatchObject({
      packageName: 'com.example.notes',
    })
    failResolveActivity = false
    for (const denied of [
      'com.android.settings', 'com.miui.securitycenter', 'com.google.android.packageinstaller',
      'com.android.dialer', 'com.android.mms', 'com.termux',
    ]) {
      await expect(handlers['phone.launch_app']({ packageName: denied })).rejects.toThrow(/ADB_FORBIDDEN_PACKAGE/)
    }

    // HyperOS INJECT_EVENTS & Android 17 lockscreen rejection
    injectDenied = true
    await expect(handlers['phone.tap']({ x: 100, y: 100 })).rejects.toThrow(/ADB_SECURITY_SETTINGS_REQUIRED/)
    injectDenied = false

    lockPolicy = ANDROID17_LOCKED_POLICY
    await expect(handlers['phone.tap']({ x: 100, y: 100 })).rejects.toThrow(/ADB_DEVICE_LOCKED/)
    lockPolicy = ANDROID17_UNLOCKED_POLICY

    // ui_tree normal, not-idle degraded, timeout degraded, and temp-file + rm -f
    expect(await handlers['phone.ui_tree']({})).toMatchObject({ degraded: false, nodeCount: 1 })
    uiTreeMode = 'not-idle'
    expect(await handlers['phone.ui_tree']({})).toMatchObject({
      degraded: true,
      reason: 'uiautomator_not_idle',
      foregroundActivity: 'com.example.anim/.GameActivity',
    })
    uiTreeMode = 'timeout'
    expect(await handlers['phone.ui_tree']({})).toMatchObject({
      degraded: true,
      reason: 'uiautomator_timeout',
      foregroundActivity: 'com.example.anim/.GameActivity',
    })
    ;(releaseTimeoutExec as (() => void) | null)?.()

    uiTreeMode = 'tempfile'
    expect(await handlers['phone.ui_tree']({})).toMatchObject({ degraded: false, nodes: [{ text: 'FromTmp' }] })
    expect(srv.shellCommands.some((c) => /^rm -f \/data\/local\/tmp\/wb_ui_[0-9a-f]{16}\.xml$/.test(c))).toBe(true)

    // Event-driven disconnect + reconnect via track-devices-l invalidates static prop cache
    const disconnected = new Promise<string>((resolve) => {
      const unsub = client.onDeviceDisconnected((s) => { unsub(); resolve(s) })
    })
    srv.pushDeviceUpdate('')
    expect(await disconnected).toBe('ff6d6e82')

    const reconnected = new Promise<void>((resolve) => {
      const unsub = client.onDevicesChanged((list) => {
        if (list.some((d) => d.transportId === '11')) { unsub(); resolve() }
      })
    })
    srv.pushDeviceUpdate('ff6d6e82\tdevice product:ishtar model:2304FPN6DC device:ishtar transport_id:11\n')
    await reconnected
    await handlers['phone.status']({})
    expect(srv.shellCommands.filter((c) => c.includes('getprop ro.product.manufacturer'))).toHaveLength(2)
  })

  it('defaults allowAgentControl to false (Fail-Closed) and strips sensitive env vars', () => {
    const defaultManifest = createAndroidAdbManifest()
    const enabledManifest = createAndroidAdbManifest({ allowAgentControl: true })
    expect(createAndroidAdbNode({ runner: DUMMY_RUNNER }).manifest.provides.find((c) => c.id === 'phone.tap')?.exposeToAgent).toBe(false)

    const policy: AccessPolicy = {
      rules: [
        {
          nodeId: 'android-adb',
          allowActions: [],
          allowAgentTools: ['phone.ui_tree', 'phone.tap', 'phone.swipe', 'phone.keyevent', 'phone.input_text', 'phone.launch_app', 'phone.shell_raw'],
        },
      ],
    }

    expect(isAgentToolAllowed(policy, 'android-adb', defaultManifest.provides.find((c) => c.id === 'phone.ui_tree')!)).toBe(true)
    for (const id of ['phone.tap', 'phone.swipe', 'phone.keyevent', 'phone.input_text', 'phone.launch_app']) {
      expect(isAgentToolAllowed(policy, 'android-adb', defaultManifest.provides.find((c) => c.id === id)!)).toBe(false)
      expect(isAgentToolAllowed(policy, 'android-adb', enabledManifest.provides.find((c) => c.id === id)!)).toBe(true)
    }
    expect(isAgentToolAllowed(policy, 'android-adb', enabledManifest.provides.find((c) => c.id === 'phone.shell_raw')!)).toBe(false)

    const safeEnv = buildSafeAdbEnv({
      PATH: '/usr/bin',
      DSH_API_TOKEN: 'secret-token',
      OPENAI_API_KEY: 'sk-secret',
      NODE_OPTIONS: '--require evil.js',
      ANDROID_HOME: 'C:\\Android',
    })
    expect(safeEnv).toEqual({ PATH: '/usr/bin', ANDROID_HOME: 'C:\\Android' })
  })
})
