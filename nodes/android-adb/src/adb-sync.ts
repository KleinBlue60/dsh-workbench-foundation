import net from 'node:net'
import path from 'node:path'

export interface SyncStatResult {
  exists: boolean
  mode: number
  size: number
  mtime: number
  isSymlink: boolean
  isDirectory: boolean
  isFile: boolean
}

export interface SyncDirEntry {
  name: string
  type: 'file' | 'dir' | 'symlink' | 'other'
  mode: number
  size: number
  mtime: number
}

export interface SyncSessionHandle {
  socket: net.Socket
  reader: BufferedSocketReader
  cacheKey: string
}

const S_IFMT = 0o170000
const S_IFLNK = 0o120000
const S_IFREG = 0o100000
const S_IFDIR = 0o040000
const MAX_SYNC_CHUNK_BYTES = 4 * 1024 * 1024

function classifyMode(mode: number): SyncDirEntry['type'] {
  const ftype = mode & S_IFMT
  if (ftype === S_IFLNK) return 'symlink'
  if (ftype === S_IFDIR) return 'dir'
  if (ftype === S_IFREG) return 'file'
  return 'other'
}

function encodeSyncReq(id: string, remotePath: string): Buffer {
  const pathBuf = Buffer.from(remotePath, 'utf8')
  const buf = Buffer.allocUnsafe(8 + pathBuf.length)
  buf.write(id, 0, 4, 'ascii')
  buf.writeUInt32LE(pathBuf.length, 4)
  pathBuf.copy(buf, 8)
  return buf
}

export class BufferedSocketReader {
  private readonly chunks: Buffer[] = []
  private bufferedBytes = 0
  private ended = false
  private error: Error | null = null
  private waiter: {
    need: number
    resolve: () => void
    reject: (err: Error) => void
  } | null = null

  constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.chunks.push(chunk)
      this.bufferedBytes += chunk.length
      if (this.waiter && this.bufferedBytes >= this.waiter.need) {
        const w = this.waiter
        this.waiter = null
        w.resolve()
      }
    })
    socket.on('end', () => {
      this.ended = true
      if (this.waiter) {
        const w = this.waiter
        this.waiter = null
        w.resolve()
      }
    })
    socket.on('close', () => {
      this.ended = true
      if (this.waiter) {
        const w = this.waiter
        this.waiter = null
        w.resolve()
      }
    })
    socket.on('error', (err) => {
      this.error = err
      this.ended = true
      if (this.waiter) {
        const w = this.waiter
        this.waiter = null
        w.reject(err)
      }
    })
  }

  private takeBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0)
    if (this.chunks.length === 1 && this.chunks[0].length === count) {
      this.bufferedBytes = 0
      return this.chunks.pop()!
    }
    const out = Buffer.allocUnsafe(count)
    let copied = 0
    while (copied < count && this.chunks.length > 0) {
      const head = this.chunks[0]
      const take = Math.min(head.length, count - copied)
      head.copy(out, copied, 0, take)
      copied += take
      this.bufferedBytes -= take
      if (take === head.length) {
        this.chunks.shift()
      } else {
        this.chunks[0] = head.subarray(take)
      }
    }
    return out
  }

  private waitForBytes(need: number, timeoutMs?: number): Promise<void> {
    if (this.bufferedBytes >= need) return Promise.resolve()
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.resolve()

    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (fn: () => void) => {
        if (timer) clearTimeout(timer)
        fn()
      }
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.waiter) {
            this.waiter = null
            this.socket.destroy()
            reject(new Error(`ADB_TIMEOUT: socket read timed out after ${timeoutMs}ms`))
          }
        }, timeoutMs)
      }
      this.waiter = {
        need,
        resolve: () => done(resolve),
        reject: (err) => done(() => reject(err)),
      }
    })
  }

  async readExact(count: number, timeoutMs?: number): Promise<Buffer> {
    if (count === 0) return Buffer.alloc(0)
    await this.waitForBytes(count, timeoutMs)
    if (this.error && this.bufferedBytes < count) throw this.error
    if (this.bufferedBytes < count) {
      throw new Error(`ADB_UNEXPECTED_EOF: expected ${count} bytes, got ${this.bufferedBytes}`)
    }
    return this.takeBytes(count)
  }

  async readExactOrEof(count: number, timeoutMs?: number): Promise<Buffer | null> {
    await this.waitForBytes(count, timeoutMs)
    if (this.bufferedBytes === 0 && this.ended) {
      if (this.error) throw this.error
      return null
    }
    if (this.bufferedBytes < count) {
      if (this.error) throw this.error
      throw new Error(`ADB_UNEXPECTED_EOF: expected ${count} bytes, got ${this.bufferedBytes}`)
    }
    return this.takeBytes(count)
  }

  async readRemaining(maxBytes: number, timeoutMs: number): Promise<Buffer> {
    const parts: Buffer[] = []
    let total = 0
    if (this.bufferedBytes > 0) {
      const initial = this.takeBytes(this.bufferedBytes)
      total += initial.length
      if (total > maxBytes) {
        this.socket.destroy()
        throw new Error(`ADB_OUTPUT_TOO_LARGE: response exceeded ${maxBytes} bytes`)
      }
      parts.push(initial)
    }
    if (this.error) throw this.error
    if (this.ended) return parts.length === 1 ? parts[0] : Buffer.concat(parts, total)

    return new Promise<Buffer>((resolve, reject) => {
      let settled = false
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.socket.off('data', onData)
        this.socket.off('end', onEnd)
        this.socket.off('close', onEnd)
        this.socket.off('error', onErr)
        if (err) reject(err)
        else resolve(parts.length === 1 ? parts[0] : Buffer.concat(parts, total))
      }
      const timer = setTimeout(() => {
        this.socket.destroy()
        finish(new Error(`ADB_TIMEOUT: exec stream timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const onData = (chunk: Buffer) => {
        const drained = this.takeBytes(this.bufferedBytes)
        const buf = drained.length > 0 ? drained : chunk
        total += buf.length
        if (total > maxBytes) {
          this.socket.destroy()
          finish(new Error(`ADB_OUTPUT_TOO_LARGE: response exceeded ${maxBytes} bytes`))
          return
        }
        parts.push(buf)
      }
      const onEnd = () => {
        if (this.bufferedBytes > 0) {
          const tail = this.takeBytes(this.bufferedBytes)
          total += tail.length
          if (total > maxBytes) {
            finish(new Error(`ADB_OUTPUT_TOO_LARGE: response exceeded ${maxBytes} bytes`))
            return
          }
          parts.push(tail)
        }
        finish(this.error ?? undefined)
      }
      const onErr = (err: Error) => finish(err)

      this.socket.on('data', onData)
      this.socket.on('end', onEnd)
      this.socket.on('close', onEnd)
      this.socket.on('error', onErr)
    })
  }
}

async function readSyncFail(reader: BufferedSocketReader, timeoutMs: number): Promise<string> {
  const lenBuf = await reader.readExact(4, timeoutMs)
  const msgLen = Math.min(4096, lenBuf.readUInt32LE(0))
  return msgLen > 0 ? (await reader.readExact(msgLen, timeoutMs)).toString('utf8') : 'sync failed'
}

export async function runSyncStatRequest(
  session: SyncSessionHandle,
  reqId: 'STAT' | 'STA2' | 'LST2',
  remotePath: string,
  timeoutMs: number,
): Promise<SyncStatResult> {
  session.socket.write(encodeSyncReq(reqId, remotePath))
  const respId = (await session.reader.readExact(4, timeoutMs)).toString('ascii')
  if (respId === 'FAIL') {
    throw new Error(`ADB_SYNC_FAILED: ${await readSyncFail(session.reader, timeoutMs)}`)
  }
  if (respId === 'STAT') {
    const body = await session.reader.readExact(12, timeoutMs)
    const mode = body.readUInt32LE(0)
    const size = body.readUInt32LE(4)
    const mtime = body.readUInt32LE(8)
    const exists = !(mode === 0 && size === 0 && mtime === 0)
    return {
      exists,
      mode,
      size,
      mtime,
      isSymlink: exists && (mode & S_IFMT) === S_IFLNK,
      isDirectory: exists && (mode & S_IFMT) === S_IFDIR,
      isFile: exists && (mode & S_IFMT) === S_IFREG,
    }
  }
  if (respId === 'STA2' || respId === 'LST2') {
    const body = await session.reader.readExact(68, timeoutMs)
    const errno = body.readUInt32LE(0)
    const mode = body.readUInt32LE(20)
    const size = Number(body.readBigUInt64LE(36))
    const mtime = Number(body.readBigInt64LE(52))
    const exists = errno === 0
    return {
      exists,
      mode,
      size,
      mtime,
      isSymlink: exists && (mode & S_IFMT) === S_IFLNK,
      isDirectory: exists && (mode & S_IFMT) === S_IFDIR,
      isFile: exists && (mode & S_IFMT) === S_IFREG,
    }
  }
  throw new Error(`ADB_SYNC_PROTOCOL_ERROR: unexpected stat response "${respId}"`)
}

export async function runSyncListRequest(
  session: SyncSessionHandle,
  reqId: 'LIS2' | 'LIST',
  remoteDir: string,
  timeoutMs: number,
): Promise<SyncDirEntry[]> {
  session.socket.write(encodeSyncReq(reqId, remoteDir))
  const entries: SyncDirEntry[] = []
  while (true) {
    const respId = (await session.reader.readExact(4, timeoutMs)).toString('ascii')
    if (respId === 'DONE') break
    if (respId === 'FAIL') {
      throw new Error(`ADB_SYNC_FAILED: ${await readSyncFail(session.reader, timeoutMs)}`)
    }
    if (respId === 'DENT') {
      const hdr = await session.reader.readExact(16, timeoutMs)
      const mode = hdr.readUInt32LE(0)
      const size = hdr.readUInt32LE(4)
      const mtime = hdr.readUInt32LE(8)
      const nameLen = hdr.readUInt32LE(12)
      if (nameLen > 4096) throw new Error('ADB_SYNC_PROTOCOL_ERROR: entry name too long')
      const name = (await session.reader.readExact(nameLen, timeoutMs)).toString('utf8')
      if (name !== '.' && name !== '..') {
        entries.push({ name, type: classifyMode(mode), mode, size, mtime })
      }
    } else if (respId === 'DNT2') {
      const hdr = await session.reader.readExact(72, timeoutMs)
      const errno = hdr.readUInt32LE(0)
      const mode = hdr.readUInt32LE(20)
      const size = Number(hdr.readBigUInt64LE(36))
      const mtime = Number(hdr.readBigInt64LE(52))
      const nameLen = hdr.readUInt32LE(68)
      if (nameLen > 4096) throw new Error('ADB_SYNC_PROTOCOL_ERROR: entry name too long')
      const name = (await session.reader.readExact(nameLen, timeoutMs)).toString('utf8')
      if (errno === 0 && name !== '.' && name !== '..') {
        entries.push({ name, type: classifyMode(mode), mode, size, mtime })
      }
    } else {
      throw new Error(`ADB_SYNC_PROTOCOL_ERROR: unexpected list response "${respId}"`)
    }
  }
  return entries
}

export async function runSyncRecvRequest(
  session: SyncSessionHandle,
  remotePath: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ data: Buffer; truncated: boolean }> {
  session.socket.write(encodeSyncReq('RECV', remotePath))
  const parts: Buffer[] = []
  let total = 0
  let truncated = false

  while (true) {
    const respId = (await session.reader.readExact(4, timeoutMs)).toString('ascii')
    if (respId === 'DONE') break
    if (respId === 'FAIL') {
      throw new Error(`ADB_SYNC_FAILED: ${await readSyncFail(session.reader, timeoutMs)}`)
    }
    if (respId !== 'DATA') {
      throw new Error(`ADB_SYNC_PROTOCOL_ERROR: unexpected recv response "${respId}"`)
    }
    const chunkLen = (await session.reader.readExact(4, timeoutMs)).readUInt32LE(0)
    if (chunkLen > MAX_SYNC_CHUNK_BYTES) {
      throw new Error(`ADB_SYNC_PROTOCOL_ERROR: recv chunk ${chunkLen} exceeds safety limit`)
    }
    const chunk =
      chunkLen > 0 ? await session.reader.readExact(chunkLen, timeoutMs) : Buffer.alloc(0)
    if (total + chunk.length > maxBytes) {
      const keep = Math.max(0, maxBytes - total)
      if (keep > 0) parts.push(chunk.subarray(0, keep))
      total += keep
      truncated = true
      break
    }
    parts.push(chunk)
    total += chunk.length
  }

  return {
    data: parts.length === 1 ? parts[0] : Buffer.concat(parts, total),
    truncated,
  }
}

export function buildSymlinkCheckPaths(allowedRoot: string, targetPath: string): string[] {
  const normRoot = path.posix.normalize(allowedRoot).replace(/\/+$/, '')
  const normTarget = path.posix.normalize(targetPath).replace(/\/+$/, '')
  if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}/`)) {
    throw new Error(`PHONE_PATH_OUT_OF_BOUNDS: "${normTarget}" is outside "${normRoot}"`)
  }
  const checks: string[] = normRoot === '/sdcard' ? [] : [normRoot]
  if (normTarget === normRoot) return checks.length > 0 ? checks : [normRoot]

  const rel = normTarget.slice(normRoot.length + 1)
  let current = normRoot
  for (const seg of rel.split('/')) {
    current = `${current}/${seg}`
    checks.push(current)
  }
  return checks
}
