import { promises as fs } from 'node:fs'
import path from 'node:path'
import { deflateSync, gunzipSync } from 'node:zlib'
import { parsePngDimensions } from './adb.js'
import type { AdbSocketClient, AdbTransportTarget } from './adb-socket.js'

export type ScreenshotTierMode = 'auto' | 'gzip-raw' | 'raw' | 'png'
export type ScreenshotCaptureTier = 'gzip-raw' | 'raw' | 'png'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PIXEL_FORMAT_RGBA_8888 = 1
const SHOT_FILE_RE = /^shot-.*\.png$/
const MAX_RAW_SCREENCAP_BYTES = 64 * 1024 * 1024

export const DEFAULT_MAX_SCREENSHOT_FILES = 20
export const DEFAULT_MAX_SCREENSHOT_AGE_MS = 30 * 60 * 1000

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const crcInput = Buffer.concat([typeBuf, data])
  const chunk = Buffer.allocUnsafe(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  typeBuf.copy(chunk, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(crcInput), 8 + data.length)
  return chunk
}

/**
 * Zero-dependency RGBA_8888 to PNG encoder using zlib deflateSync({ level: 1 }).
 */
export function encodeRgbaToPng(rgba: Buffer, width: number, height: number): Buffer {
  const rowBytes = width * 4
  const expected = rowBytes * height
  if (rgba.length !== expected) {
    throw new Error(`INVALID_RGBA_BUFFER: expected ${expected} bytes, got ${rgba.length}`)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = rowBytes + 1
  const scanlines = Buffer.allocUnsafe(stride * height)
  for (let y = 0; y < height; y++) {
    const dst = y * stride
    scanlines[dst] = 0 // filter None
    rgba.copy(scanlines, dst + 1, y * rowBytes, (y + 1) * rowBytes)
  }

  const compressed = deflateSync(scanlines, { level: 1 })
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Decodes Android `exec:screencap` raw framebuffer dynamically supporting both
 * 12-byte headers (Android <=9) and 16-byte headers (Android 10+, incl. Android 17).
 * Returns null if format is not RGBA_8888 or header size is not 12/16.
 */
export function decodeRawScreencapToPng(
  raw: Buffer,
): { png: Buffer; width: number; height: number; headerSize: 12 | 16 } | null {
  if (raw.length < 16) return null
  const width = raw.readUInt32LE(0)
  const height = raw.readUInt32LE(4)
  const format = raw.readUInt32LE(8)
  if (width === 0 || height === 0 || width > 16_384 || height > 16_384) return null
  if (format !== PIXEL_FORMAT_RGBA_8888) return null

  const pixelBytes = width * height * 4
  const headerSize = raw.length - pixelBytes
  if (headerSize !== 12 && headerSize !== 16) return null

  const rgba = raw.subarray(headerSize)
  const png = encodeRgbaToPng(rgba, width, height)
  return { png, width, height, headerSize }
}

/**
 * Adaptive 3-tier screenshot over unframed `exec:`:
 * - USB 2.0 / default: `screencap | gzip -1` -> `raw` -> `screencap -p`
 * - USB 3.x (`super-speed*`): `raw` -> `screencap | gzip -1` -> `screencap -p`
 */
export async function captureAdaptiveScreenshot(
  socketClient: AdbSocketClient,
  target: AdbTransportTarget,
  mode: ScreenshotTierMode,
  usbSpeed?: string,
): Promise<{ pngBuf: Buffer; width: number; height: number; tier: ScreenshotCaptureTier }> {
  const isUsb3 = typeof usbSpeed === 'string' && /^super-speed/i.test(usbSpeed.trim())
  const order: ScreenshotCaptureTier[] =
    mode === 'png'
      ? ['png']
      : mode === 'raw'
        ? ['raw', 'gzip-raw', 'png']
        : mode === 'gzip-raw'
          ? ['gzip-raw', 'raw', 'png']
          : isUsb3
            ? ['raw', 'gzip-raw', 'png']
            : ['gzip-raw', 'raw', 'png']

  let lastErr: unknown
  for (const tier of order) {
    try {
      if (tier === 'gzip-raw') {
        const gzBuf = await socketClient.exec(target, 'screencap | gzip -1', 15_000, 32 * 1024 * 1024)
        if (gzBuf.length < 18 || gzBuf[0] !== 0x1f || gzBuf[1] !== 0x8b) {
          throw new Error('INVALID_GZIP_SCREENCAP')
        }
        const raw = gunzipSync(gzBuf, { maxOutputLength: MAX_RAW_SCREENCAP_BYTES })
        const decoded = decodeRawScreencapToPng(raw)
        if (!decoded) throw new Error('UNSUPPORTED_RAW_SCREENCAP_FORMAT')
        return { pngBuf: decoded.png, width: decoded.width, height: decoded.height, tier }
      }
      if (tier === 'raw') {
        const raw = await socketClient.exec(target, 'screencap', 20_000, MAX_RAW_SCREENCAP_BYTES)
        const decoded = decodeRawScreencapToPng(raw)
        if (!decoded) throw new Error('UNSUPPORTED_RAW_SCREENCAP_FORMAT')
        return { pngBuf: decoded.png, width: decoded.width, height: decoded.height, tier }
      }
      const pngBuf = await socketClient.exec(target, 'screencap -p', 25_000, 32 * 1024 * 1024)
      const { width, height } = parsePngDimensions(pngBuf)
      return { pngBuf, width, height, tier: 'png' }
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('ADB_SCREENSHOT_FAILED')
}

export async function cleanupOldScreenshots(
  dir: string,
  maxFiles = DEFAULT_MAX_SCREENSHOT_FILES,
  maxAgeMs = DEFAULT_MAX_SCREENSHOT_AGE_MS,
): Promise<void> {
  try {
    const names = await fs.readdir(dir)
    const now = Date.now()
    const entries: Array<{ name: string; fullPath: string; mtimeMs: number }> = []
    for (const name of names) {
      if (!SHOT_FILE_RE.test(name)) continue
      const fullPath = path.join(dir, name)
      try {
        const st = await fs.stat(fullPath)
        if (!st.isFile()) continue
        if (now - st.mtimeMs > maxAgeMs) {
          await fs.unlink(fullPath).catch(() => {})
        } else {
          entries.push({ name, fullPath, mtimeMs: st.mtimeMs })
        }
      } catch {
        // Ignore files removed concurrently
      }
    }
    if (entries.length > maxFiles) {
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
      for (const stale of entries.slice(maxFiles)) {
        await fs.unlink(stale.fullPath).catch(() => {})
      }
    }
  } catch {
    // Cleanup is best-effort
  }
}
