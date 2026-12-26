import net from 'node:net'
import { gzipSync } from 'node:zlib'

export interface MockSyncNode {
  mode: number
  size?: number
  mtime?: number
  data?: Buffer
  entries?: Array<{ name: string; mode: number; size: number; mtime: number }>
}

export interface MockAdbServerOptions {
  devicesPayload: string
  syncV2?: boolean
  syncFs?: Record<string, MockSyncNode>
  onShell?: (
    command: string,
    transportKey: string,
  ) => { stdout?: string; stderr?: string; exitCode?: number; delayMs?: number } | Promise<{
    stdout?: string
    stderr?: string
    exitCode?: number
    delayMs?: number
  }>
  onExec?: (
    command: string,
    transportKey: string,
  ) => Buffer | Promise<Buffer>
}

function writeOkay(sock: net.Socket): void {
  sock.write(Buffer.from('OKAY', 'ascii'))
}

function writeFail(sock: net.Socket, message: string): void {
  const msg = Buffer.from(message, 'utf8')
  const lenHex = msg.length.toString(16).padStart(4, '0')
  sock.write(Buffer.concat([Buffer.from(`FAIL${lenHex}`, 'ascii'), msg]))
}

function writeHexFrame(sock: net.Socket, payload: string): void {
  const body = Buffer.from(payload, 'utf8')
  const lenHex = body.length.toString(16).padStart(4, '0')
  sock.write(Buffer.concat([Buffer.from(lenHex, 'ascii'), body]))
}

function encodeShellV2Frame(id: number, payload: Buffer): Buffer {
  const hdr = Buffer.allocUnsafe(5)
  hdr[0] = id
  hdr.writeUInt32LE(payload.length, 1)
  return Buffer.concat([hdr, payload])
}

function encodeStatV1(node: MockSyncNode | undefined): Buffer {
  const buf = Buffer.alloc(16)
  buf.write('STAT', 0, 4, 'ascii')
  if (node) {
    buf.writeUInt32LE(node.mode, 4)
    buf.writeUInt32LE(node.size ?? node.data?.length ?? 0, 8)
    buf.writeUInt32LE(node.mtime ?? 1700000000, 12)
  }
  return buf
}

function encodeStatV2(id: 'STA2' | 'LST2', node: MockSyncNode | undefined): Buffer {
  const buf = Buffer.alloc(72)
  buf.write(id, 0, 4, 'ascii')
  if (!node) {
    buf.writeUInt32LE(2, 4) // ENOENT
    return buf
  }
  buf.writeUInt32LE(0, 4)
  buf.writeUInt32LE(node.mode, 24)
  buf.writeBigUInt64LE(BigInt(node.size ?? node.data?.length ?? 0), 40)
  buf.writeBigInt64LE(BigInt(node.mtime ?? 1700000000), 56)
  return buf
}

function encodeDentV1(e: { name: string; mode: number; size: number; mtime: number }): Buffer {
  const nameBuf = Buffer.from(e.name, 'utf8')
  const buf = Buffer.allocUnsafe(20 + nameBuf.length)
  buf.write('DENT', 0, 4, 'ascii')
  buf.writeUInt32LE(e.mode, 4)
  buf.writeUInt32LE(e.size, 8)
  buf.writeUInt32LE(e.mtime, 12)
  buf.writeUInt32LE(nameBuf.length, 16)
  nameBuf.copy(buf, 20)
  return buf
}

function encodeDentV2(e: { name: string; mode: number; size: number; mtime: number }): Buffer {
  const nameBuf = Buffer.from(e.name, 'utf8')
  const buf = Buffer.alloc(76 + nameBuf.length)
  buf.write('DNT2', 0, 4, 'ascii')
  buf.writeUInt32LE(0, 4)
  buf.writeUInt32LE(e.mode, 24)
  buf.writeBigUInt64LE(BigInt(e.size), 40)
  buf.writeBigInt64LE(BigInt(e.mtime), 56)
  buf.writeUInt32LE(nameBuf.length, 72)
  nameBuf.copy(buf, 76)
  return buf
}

function encodeSyncFail(message: string): Buffer {
  const msg = Buffer.from(message, 'utf8')
  const hdr = Buffer.allocUnsafe(8)
  hdr.write('FAIL', 0, 4, 'ascii')
  hdr.writeUInt32LE(msg.length, 4)
  return Buffer.concat([hdr, msg])
}

export const XIAOMI_ANDROID17_DEVICE_LINE =
  'ff6d6e82\tdevice product:ishtar model:2304FPN6DC device:ishtar transport_id:7\n'

export const ANDROID17_UNLOCKED_POLICY = [
  'KeyguardServiceDelegate',
  '  showing=false',
  '  showingAndNotOccluded=false',
  '  occluded=false',
  '  secure=true',
].join('\n')

export const ANDROID17_LOCKED_POLICY = [
  'KeyguardServiceDelegate',
  '  showing=true',
  '  showingAndNotOccluded=true',
].join('\n')

export function extractIdatPayload(png: Buffer): Buffer {
  let offset = 8
  const parts: Buffer[] = []
  while (offset + 12 <= png.length) {
    const len = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString('ascii')
    const data = png.subarray(offset + 8, offset + 8 + len)
    if (type === 'IDAT') parts.push(data)
    offset += 12 + len
  }
  return Buffer.concat(parts)
}

export async function getFreeLoopbackPort(): Promise<number> {
  const srv = net.createServer()
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const addr = srv.address() as net.AddressInfo
  const port = addr.port
  await new Promise<void>((resolve) => srv.close(() => resolve()))
  return port
}

export function makeRawScreencap(
  width: number,
  height: number,
  headerSize: 12 | 16,
  format = 1,
): Buffer {
  const hdr = Buffer.alloc(headerSize)
  hdr.writeUInt32LE(width, 0)
  hdr.writeUInt32LE(height, 4)
  hdr.writeUInt32LE(format, 8)
  if (headerSize === 16) hdr.writeUInt32LE(143261696, 12) // dataspace sRGB
  const pixels = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    pixels[i * 4] = (i * 17) & 0xff
    pixels[i * 4 + 1] = (i * 31) & 0xff
    pixels[i * 4 + 2] = (i * 47) & 0xff
    pixels[i * 4 + 3] = 255
  }
  return Buffer.concat([hdr, pixels])
}

export function makeGzippedScreencap(width: number, height: number, headerSize: 12 | 16): Buffer {
  return gzipSync(makeRawScreencap(width, height, headerSize, 1), { level: 1 })
}

export class MockAdbServer {
  readonly server: net.Server
  port = 0
  devicesPayload: string
  syncV2: boolean
  syncFs: Record<string, MockSyncNode>
  readonly boundCommands: string[] = []
  readonly shellCommands: string[] = []
  readonly execCommands: string[] = []
  readonly syncCommands: Array<{ id: string; path: string }> = []
  private readonly trackSockets = new Set<net.Socket>()
  private readonly allSockets = new Set<net.Socket>()
  private readonly opts: MockAdbServerOptions

  constructor(opts: MockAdbServerOptions) {
    this.opts = opts
    this.devicesPayload = opts.devicesPayload
    this.syncV2 = opts.syncV2 ?? true
    this.syncFs = opts.syncFs ?? {}
    this.server = net.createServer((sock) => this.handleConnection(sock))
  }

  async start(listenPort = 0): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(listenPort, '127.0.0.1', () => {
        this.server.off('error', reject)
        resolve()
      })
    })
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock ADB server')
    this.port = addr.port
    return this.port
  }

  pushDeviceUpdate(nextPayload: string): void {
    this.devicesPayload = nextPayload
    for (const sock of this.trackSockets) {
      if (!sock.destroyed) writeHexFrame(sock, nextPayload)
    }
  }

  async stop(): Promise<void> {
    for (const sock of this.allSockets) {
      sock.destroy()
    }
    this.allSockets.clear()
    this.trackSockets.clear()
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }

  private handleConnection(socket: net.Socket): void {
    this.allSockets.add(socket)
    socket.on('close', () => {
      this.allSockets.delete(socket)
      this.trackSockets.delete(socket)
    })

    let buf = Buffer.alloc(0)
    let mode: 'adb-cmd' | 'sync' | 'done' = 'adb-cmd'
    let boundTransport = ''
    let processing = false

    const pump = async () => {
      if (processing) return
      processing = true
      try {
        while (!socket.destroyed && mode !== 'done') {
          if (mode === 'adb-cmd') {
            if (buf.length < 4) return
            const len = Number.parseInt(buf.subarray(0, 4).toString('ascii'), 16)
            if (buf.length < 4 + len) return
            const cmd = buf.subarray(4, 4 + len).toString('utf8')
            buf = buf.subarray(4 + len)

            if (cmd === 'host:track-devices-l') {
              writeOkay(socket)
              this.trackSockets.add(socket)
              writeHexFrame(socket, this.devicesPayload)
              mode = 'done'
              return
            }
            if (cmd === 'host:devices-l') {
              writeOkay(socket)
              writeHexFrame(socket, this.devicesPayload)
              socket.end()
              mode = 'done'
              return
            }
            if (cmd.startsWith('host:transport-id:') || cmd.startsWith('host:transport:')) {
              this.boundCommands.push(cmd)
              const requestedId = cmd.startsWith('host:transport-id:')
                ? cmd.slice('host:transport-id:'.length)
                : null
              if (
                requestedId &&
                !this.devicesPayload.includes(`transport_id:${requestedId}`)
              ) {
                writeFail(socket, `device transport_id ${requestedId} not found`)
                socket.end()
                mode = 'done'
                return
              }
              boundTransport = cmd
              writeOkay(socket)
              continue
            }
            if (cmd === 'sync:') {
              writeOkay(socket)
              mode = 'sync'
              continue
            }
            if (cmd.startsWith('shell,v2,raw:')) {
              const shellCmd = cmd.slice('shell,v2,raw:'.length)
              this.shellCommands.push(shellCmd)
              writeOkay(socket)
              const res = (await this.opts.onShell?.(shellCmd, boundTransport)) ?? {
                stdout: '',
                stderr: '',
                exitCode: 0,
              }
              if (res.delayMs && res.delayMs > 0) {
                await new Promise((r) => setTimeout(r, res.delayMs))
              }
              if (!socket.destroyed) {
                if (res.stdout) {
                  // Intentionally split stdout into 2 chunks to exercise framed streaming reassembly
                  const b = Buffer.from(res.stdout, 'utf8')
                  const mid = Math.max(1, Math.floor(b.length / 2))
                  socket.write(encodeShellV2Frame(0x01, b.subarray(0, mid)))
                  if (mid < b.length) socket.write(encodeShellV2Frame(0x01, b.subarray(mid)))
                }
                if (res.stderr) {
                  socket.write(encodeShellV2Frame(0x02, Buffer.from(res.stderr, 'utf8')))
                }
                socket.write(encodeShellV2Frame(0x03, Buffer.from([res.exitCode ?? 0])))
                socket.end()
              }
              mode = 'done'
              return
            }
            if (cmd.startsWith('exec:')) {
              const execCmd = cmd.slice('exec:'.length)
              this.execCommands.push(execCmd)
              writeOkay(socket)
              const data = (await this.opts.onExec?.(execCmd, boundTransport)) ?? Buffer.alloc(0)
              if (!socket.destroyed) {
                if (data.length > 0) socket.write(data)
                socket.end()
              }
              mode = 'done'
              return
            }

            writeFail(socket, `unknown command: ${cmd}`)
            socket.end()
            mode = 'done'
            return
          }

          if (mode === 'sync') {
            if (buf.length < 8) return
            const id = buf.subarray(0, 4).toString('ascii')
            const pathLen = buf.readUInt32LE(4)
            if (buf.length < 8 + pathLen) return
            const remotePath = buf.subarray(8, 8 + pathLen).toString('utf8')
            buf = buf.subarray(8 + pathLen)
            this.syncCommands.push({ id, path: remotePath })

            if (id === 'QUIT') {
              socket.end()
              mode = 'done'
              return
            }
            if (id === 'LST2' || id === 'STA2') {
              if (!this.syncV2) {
                socket.write(encodeSyncFail('unsupported v2 stat'))
                socket.end()
                mode = 'done'
                return
              }
              socket.write(encodeStatV2(id, this.syncFs[remotePath]))
              continue
            }
            if (id === 'STAT') {
              socket.write(encodeStatV1(this.syncFs[remotePath]))
              continue
            }
            if (id === 'LIS2' || id === 'LIST') {
              if (id === 'LIS2' && !this.syncV2) {
                socket.write(encodeSyncFail('unsupported v2 list'))
                socket.end()
                mode = 'done'
                return
              }
              const node = this.syncFs[remotePath]
              if (!node || !node.entries) {
                socket.write(encodeSyncFail('No such directory'))
                continue
              }
              for (const entry of node.entries) {
                socket.write(id === 'LIS2' ? encodeDentV2(entry) : encodeDentV1(entry))
              }
              socket.write(Buffer.concat([Buffer.from('DONE', 'ascii'), Buffer.alloc(id === 'LIS2' ? 72 : 16)]))
              continue
            }
            if (id === 'RECV') {
              const node = this.syncFs[remotePath]
              if (!node || !node.data) {
                socket.write(encodeSyncFail('No such file'))
                continue
              }
              const chunkSize = 8
              for (let off = 0; off < node.data.length; off += chunkSize) {
                const slice = node.data.subarray(off, Math.min(node.data.length, off + chunkSize))
                const hdr = Buffer.allocUnsafe(8)
                hdr.write('DATA', 0, 4, 'ascii')
                hdr.writeUInt32LE(slice.length, 4)
                socket.write(Buffer.concat([hdr, slice]))
              }
              socket.write(Buffer.concat([Buffer.from('DONE', 'ascii'), Buffer.alloc(4)]))
              continue
            }
            socket.write(encodeSyncFail(`unknown sync id: ${id}`))
            socket.end()
            mode = 'done'
            return
          }
        }
      } finally {
        processing = false
      }
    }

    socket.on('data', (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      void pump()
    })
  }
}
