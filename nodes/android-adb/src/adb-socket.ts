import { execFile } from 'node:child_process'
import net from 'node:net'
import {
  buildSafeAdbEnv,
  parseAdbDevices,
  resolveAdbBinary,
  type AdbDeviceInfo,
} from './adb.js'
import {
  BufferedSocketReader,
  buildSymlinkCheckPaths,
  runSyncListRequest,
  runSyncRecvRequest,
  runSyncStatRequest,
  type SyncDirEntry,
  type SyncSessionHandle,
  type SyncStatResult,
} from './adb-sync.js'

export type { SyncDirEntry, SyncStatResult } from './adb-sync.js'

export interface AdbSocketClientOptions {
  host?: string
  port?: number
  adbPath?: string
  autoStartServer?: boolean
  connectTimeoutMs?: number
  startServerFn?: () => Promise<void>
}

export interface AdbTransportTarget {
  serial: string
  transportId?: string
}

export interface ShellV2Result {
  stdout: Buffer
  stderr: Buffer
  exitCode: number
}

export interface ShellV2TextResult {
  stdout: string
  stderr: string
  exitCode: number
}

const SHELL_V2_STDOUT = 0x01
const SHELL_V2_STDERR = 0x02
const SHELL_V2_EXIT = 0x03

function encodeAdbCommand(cmd: string): Buffer {
  const payload = Buffer.from(cmd, 'utf8')
  if (payload.length > 0xffff) {
    throw new Error('ADB_COMMAND_TOO_LONG: command exceeds 65535 bytes')
  }
  const lenHex = payload.length.toString(16).padStart(4, '0')
  return Buffer.concat([Buffer.from(lenHex, 'ascii'), payload])
}

function defaultStartServer(adbPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      adbPath,
      ['start-server'],
      {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
        env: buildSafeAdbEnv(),
      },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error(`ADB_START_SERVER_FAILED: ${(stderr || err.message).trim()}`))
          return
        }
        resolve()
      },
    )
  })
}

export class AdbSocketClient {
  readonly host: string
  readonly port: number
  readonly adbPath: string
  private readonly autoStartServer: boolean
  private readonly connectTimeoutMs: number
  private readonly startServerFn: () => Promise<void>
  private startServerInflight: Promise<void> | null = null

  private cachedDevices: AdbDeviceInfo[] = []
  private trackingReady = false
  private trackingSocket: net.Socket | null = null
  private trackingPromise: Promise<void> | null = null
  private closed = false
  private readonly disconnectListeners = new Set<(serial: string, transportId?: string) => void>()
  private readonly devicesListeners = new Set<(devices: AdbDeviceInfo[]) => void>()
  private readonly syncV2Support = new Map<string, boolean>()

  constructor(options: AdbSocketClientOptions = {}) {
    this.host = options.host ?? '127.0.0.1'
    this.port = options.port ?? 5037
    this.adbPath = resolveAdbBinary(options.adbPath)
    this.autoStartServer = options.autoStartServer ?? true
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000
    this.startServerFn = options.startServerFn ?? (() => defaultStartServer(this.adbPath))
  }

  onDeviceDisconnected(listener: (serial: string, transportId?: string) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => this.disconnectListeners.delete(listener)
  }

  onDevicesChanged(listener: (devices: AdbDeviceInfo[]) => void): () => void {
    this.devicesListeners.add(listener)
    return () => this.devicesListeners.delete(listener)
  }

  close(): void {
    this.closed = true
    this.trackingSocket?.destroy()
    this.trackingSocket = null
    this.trackingReady = false
    this.trackingPromise = null
  }

  private async ensureServerStarted(): Promise<void> {
    if (!this.startServerInflight) {
      this.startServerInflight = this.startServerFn().finally(() => {
        this.startServerInflight = null
      })
    }
    await this.startServerInflight
  }

  private openRawSocket(): Promise<net.Socket> {
    return new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port })
      sock.setNoDelay(true)
      let settled = false
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(sock)
      }
      const timer = setTimeout(() => {
        sock.destroy()
        done(new Error(`ADB_TIMEOUT: connect to ${this.host}:${this.port} timed out`))
      }, this.connectTimeoutMs)
      sock.once('connect', () => done())
      sock.once('error', (err) => done(err))
    })
  }

  private isConnRefusedError(err: unknown): boolean {
    if ((err as NodeJS.ErrnoException)?.code === 'ECONNREFUSED') return true
    if (err instanceof AggregateError) {
      return err.errors.some((e) => (e as NodeJS.ErrnoException)?.code === 'ECONNREFUSED')
    }
    return false
  }

  private async connectWithAutoStart(): Promise<{ socket: net.Socket; reader: BufferedSocketReader }> {
    try {
      const socket = await this.openRawSocket()
      return { socket, reader: new BufferedSocketReader(socket) }
    } catch (err) {
      if (this.isConnRefusedError(err) && this.autoStartServer && !this.closed) {
        await this.ensureServerStarted()
        const socket = await this.openRawSocket()
        return { socket, reader: new BufferedSocketReader(socket) }
      }
      throw err
    }
  }

  private async sendCommand(
    socket: net.Socket,
    reader: BufferedSocketReader,
    cmd: string,
    timeoutMs = 5_000,
  ): Promise<void> {
    socket.write(encodeAdbCommand(cmd))
    const status = (await reader.readExact(4, timeoutMs)).toString('ascii')
    if (status === 'OKAY') return
    if (status === 'FAIL') {
      const lenHex = (await reader.readExact(4, timeoutMs)).toString('ascii')
      const len = Number.parseInt(lenHex, 16)
      const msg =
        Number.isFinite(len) && len > 0
          ? (await reader.readExact(len, timeoutMs)).toString('utf8')
          : 'unknown error'
      throw new Error(`ADB_PROTOCOL_FAIL: ${msg}`)
    }
    throw new Error(`ADB_PROTOCOL_ERROR: unexpected response status "${status}"`)
  }

  private updateTrackedDevices(nextDevices: AdbDeviceInfo[]): void {
    const prevOnline = new Map<string, string | undefined>()
    for (const d of this.cachedDevices) {
      if (d.state === 'device') prevOnline.set(d.serial, d.transportId)
    }
    const nextOnline = new Map<string, string | undefined>()
    for (const d of nextDevices) {
      if (d.state === 'device') nextOnline.set(d.serial, d.transportId)
    }

    for (const [serial, oldTransportId] of prevOnline) {
      if (!nextOnline.has(serial) || nextOnline.get(serial) !== oldTransportId) {
        if (oldTransportId) this.syncV2Support.delete(oldTransportId)
        this.syncV2Support.delete(serial)
        for (const cb of this.disconnectListeners) {
          cb(serial, oldTransportId)
        }
      }
    }
    this.cachedDevices = nextDevices
    for (const cb of this.devicesListeners) {
      cb(nextDevices.map((d) => ({ ...d })))
    }
  }

  async startTracking(): Promise<void> {
    if (this.closed) return
    if (this.trackingReady && this.trackingSocket && !this.trackingSocket.destroyed) return
    if (this.trackingPromise) return this.trackingPromise

    this.trackingPromise = (async () => {
      const { socket, reader } = await this.connectWithAutoStart()
      socket.unref()
      this.trackingSocket = socket

      await this.sendCommand(socket, reader, 'host:track-devices-l', this.connectTimeoutMs)
      const readOneUpdate = async (timeoutMs?: number): Promise<boolean> => {
        const lenBuf = await reader.readExactOrEof(4, timeoutMs)
        if (!lenBuf) return false
        const len = Number.parseInt(lenBuf.toString('ascii'), 16)
        if (!Number.isFinite(len) || len < 0 || len > 1024 * 1024) {
          throw new Error('ADB_PROTOCOL_ERROR: invalid track-devices payload length')
        }
        const payload = len > 0 ? (await reader.readExact(len, timeoutMs)).toString('utf8') : ''
        this.updateTrackedDevices(parseAdbDevices(payload))
        this.trackingReady = true
        return true
      }

      await readOneUpdate(this.connectTimeoutMs)

      void (async () => {
        try {
          while (!this.closed && !socket.destroyed) {
            const ok = await readOneUpdate()
            if (!ok) break
          }
        } catch {
          // Tracking socket dropped; will re-establish lazily on next listDevices()
        } finally {
          if (this.trackingSocket === socket) {
            this.trackingSocket = null
            this.trackingReady = false
            this.trackingPromise = null
          }
        }
      })()
    })().catch((err) => {
      if (this.trackingSocket) {
        this.trackingSocket.destroy()
        this.trackingSocket = null
      }
      this.trackingReady = false
      this.trackingPromise = null
      throw err
    })

    return this.trackingPromise
  }

  async listDevices(options?: { forceRefresh?: boolean }): Promise<AdbDeviceInfo[]> {
    if (
      !options?.forceRefresh &&
      this.trackingReady &&
      this.trackingSocket &&
      !this.trackingSocket.destroyed
    ) {
      return this.cachedDevices.map((d) => ({ ...d }))
    }

    if (!options?.forceRefresh && !this.closed) {
      try {
        await this.startTracking()
        if (this.trackingReady) {
          return this.cachedDevices.map((d) => ({ ...d }))
        }
      } catch {
        // Fallback to one-shot host:devices-l
      }
    }

    const { socket, reader } = await this.connectWithAutoStart()
    try {
      await this.sendCommand(socket, reader, 'host:devices-l', this.connectTimeoutMs)
      const lenHex = (await reader.readExact(4, this.connectTimeoutMs)).toString('ascii')
      const len = Number.parseInt(lenHex, 16)
      const payload =
        len > 0 ? (await reader.readExact(len, this.connectTimeoutMs)).toString('utf8') : ''
      const parsed = parseAdbDevices(payload)
      this.updateTrackedDevices(parsed)
      return parsed.map((d) => ({ ...d }))
    } finally {
      socket.destroy()
    }
  }

  private async openBoundTransport(
    target: AdbTransportTarget,
    timeoutMs: number,
  ): Promise<{ socket: net.Socket; reader: BufferedSocketReader; transportId?: string }> {
    const attempt = async (t: AdbTransportTarget) => {
      const { socket, reader } = await this.connectWithAutoStart()
      const bindCmd = t.transportId
        ? `host:transport-id:${t.transportId}`
        : `host:transport:${t.serial}`
      try {
        await this.sendCommand(socket, reader, bindCmd, timeoutMs)
        return { socket, reader, transportId: t.transportId }
      } catch (err) {
        socket.destroy()
        throw err
      }
    }

    const resolved: AdbTransportTarget = { ...target }
    if (!resolved.transportId) {
      const cached = this.cachedDevices.find(
        (d) => d.serial === target.serial && d.state === 'device',
      )
      if (cached?.transportId) resolved.transportId = cached.transportId
    }

    try {
      return await attempt(resolved)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('ADB_PROTOCOL_FAIL')) throw err
      const refreshed = await this.listDevices({ forceRefresh: true })
      const match = refreshed.find((d) => d.serial === target.serial && d.state === 'device')
      if (!match) {
        throw new Error(`ADB_DEVICE_DISCONNECTED: device "${target.serial}" is offline or disconnected`)
      }
      return attempt({ serial: match.serial, transportId: match.transportId })
    }
  }

  async shellV2(
    target: AdbTransportTarget,
    command: string,
    timeoutMs = 15_000,
    maxOutputBytes = 8 * 1024 * 1024,
  ): Promise<ShellV2Result> {
    const { socket, reader } = await this.openBoundTransport(target, Math.min(timeoutMs, 5_000))
    const deadline = Date.now() + timeoutMs
    try {
      await this.sendCommand(
        socket,
        reader,
        `shell,v2,raw:${command}`,
        Math.max(500, deadline - Date.now()),
      )
      const stdoutParts: Buffer[] = []
      const stderrParts: Buffer[] = []
      let totalBytes = 0
      let exitCode = -1

      while (true) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw new Error(`ADB_TIMEOUT: shell,v2,raw timed out after ${timeoutMs}ms`)
        }
        const hdr = await reader.readExactOrEof(5, remaining)
        if (!hdr) break
        const id = hdr[0]
        const len = hdr.readUInt32LE(1)
        if (len > maxOutputBytes) {
          throw new Error(`ADB_OUTPUT_TOO_LARGE: shell frame size ${len} exceeds ${maxOutputBytes}`)
        }
        const payload =
          len > 0 ? await reader.readExact(len, Math.max(100, deadline - Date.now())) : Buffer.alloc(0)
        if (id === SHELL_V2_STDOUT || id === SHELL_V2_STDERR) {
          totalBytes += payload.length
          if (totalBytes > maxOutputBytes) {
            throw new Error(`ADB_OUTPUT_TOO_LARGE: shell output exceeded ${maxOutputBytes} bytes`)
          }
          if (id === SHELL_V2_STDOUT) stdoutParts.push(payload)
          else stderrParts.push(payload)
        } else if (id === SHELL_V2_EXIT && payload.length >= 1) {
          exitCode = payload[0]
        }
      }

      return {
        stdout: stdoutParts.length === 1 ? stdoutParts[0] : Buffer.concat(stdoutParts),
        stderr: stderrParts.length === 1 ? stderrParts[0] : Buffer.concat(stderrParts),
        exitCode,
      }
    } finally {
      socket.destroy()
    }
  }

  async shellV2Text(
    target: AdbTransportTarget,
    command: string,
    timeoutMs = 15_000,
    maxOutputBytes = 8 * 1024 * 1024,
  ): Promise<ShellV2TextResult> {
    const res = await this.shellV2(target, command, timeoutMs, maxOutputBytes)
    return {
      stdout: res.stdout.toString('utf8'),
      stderr: res.stderr.toString('utf8'),
      exitCode: res.exitCode,
    }
  }

  async exec(
    target: AdbTransportTarget,
    command: string,
    timeoutMs = 20_000,
    maxBytes = 32 * 1024 * 1024,
  ): Promise<Buffer> {
    const { socket, reader } = await this.openBoundTransport(target, Math.min(timeoutMs, 5_000))
    const deadline = Date.now() + timeoutMs
    try {
      await this.sendCommand(socket, reader, `exec:${command}`, Math.max(500, deadline - Date.now()))
      return await reader.readRemaining(maxBytes, Math.max(100, deadline - Date.now()))
    } finally {
      socket.destroy()
    }
  }

  private async openSyncSession(
    target: AdbTransportTarget,
    timeoutMs: number,
  ): Promise<SyncSessionHandle> {
    const bound = await this.openBoundTransport(target, Math.min(timeoutMs, 5_000))
    try {
      await this.sendCommand(bound.socket, bound.reader, 'sync:', timeoutMs)
      return {
        socket: bound.socket,
        reader: bound.reader,
        cacheKey: target.transportId ?? target.serial,
      }
    } catch (err) {
      bound.socket.destroy()
      throw err
    }
  }

  async syncStat(
    target: AdbTransportTarget,
    remotePath: string,
    mode: 'lstat' | 'stat' = 'lstat',
    timeoutMs = 10_000,
  ): Promise<SyncStatResult> {
    const cacheKey = target.transportId ?? target.serial
    const tryV2 = this.syncV2Support.get(cacheKey) !== false
    const preferred: 'LST2' | 'STA2' | 'STAT' = tryV2 ? (mode === 'stat' ? 'STA2' : 'LST2') : 'STAT'

    const session = await this.openSyncSession(target, timeoutMs)
    try {
      const res = await runSyncStatRequest(session, preferred, remotePath, timeoutMs)
      if (preferred !== 'STAT') this.syncV2Support.set(cacheKey, true)
      return res
    } catch (err) {
      if (preferred === 'STAT') throw err
      this.syncV2Support.set(cacheKey, false)
    } finally {
      session.socket.destroy()
    }

    const fallback = await this.openSyncSession(target, timeoutMs)
    try {
      return await runSyncStatRequest(fallback, 'STAT', remotePath, timeoutMs)
    } finally {
      fallback.socket.destroy()
    }
  }

  async syncAssertNoSymlinkEscape(
    target: AdbTransportTarget,
    allowedRoot: string,
    targetPath: string,
    timeoutMs = 10_000,
  ): Promise<SyncStatResult> {
    const checks = buildSymlinkCheckPaths(allowedRoot, targetPath)
    let lastStat: SyncStatResult | null = null
    for (const checkPath of checks) {
      const lstatRes = await this.syncStat(target, checkPath, 'lstat', timeoutMs)
      if (!lstatRes.exists) {
        throw new Error(`FILE_NOT_FOUND: "${checkPath}" does not exist on device`)
      }
      if (lstatRes.isSymlink) {
        throw new Error(`SYMLINK_ESCAPE_FORBIDDEN: symlink blocked at "${checkPath}"`)
      }
      lastStat = lstatRes
    }
    return lastStat!
  }

  async syncList(
    target: AdbTransportTarget,
    remoteDir: string,
    timeoutMs = 10_000,
  ): Promise<SyncDirEntry[]> {
    const cacheKey = target.transportId ?? target.serial
    if (this.syncV2Support.get(cacheKey) !== false) {
      const s2 = await this.openSyncSession(target, timeoutMs)
      try {
        const res = await runSyncListRequest(s2, 'LIS2', remoteDir, timeoutMs)
        this.syncV2Support.set(cacheKey, true)
        return res
      } catch {
        this.syncV2Support.set(cacheKey, false)
      } finally {
        s2.socket.destroy()
      }
    }
    const s1 = await this.openSyncSession(target, timeoutMs)
    try {
      return await runSyncListRequest(s1, 'LIST', remoteDir, timeoutMs)
    } finally {
      s1.socket.destroy()
    }
  }

  async syncRecv(
    target: AdbTransportTarget,
    remotePath: string,
    maxBytes: number,
    timeoutMs = 15_000,
  ): Promise<{ data: Buffer; truncated: boolean }> {
    const session = await this.openSyncSession(target, timeoutMs)
    try {
      return await runSyncRecvRequest(session, remotePath, maxBytes, timeoutMs)
    } finally {
      session.socket.destroy()
    }
  }
}
