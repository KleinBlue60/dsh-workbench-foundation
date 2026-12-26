import { BoardDomainError } from './types.js'

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024 // 10 MiB
export const MAX_IMAGE_DIMENSION = 8192
export const MAX_IMAGE_PIXELS = 33_500_000 // 33.5M pixels
export const MAX_GIF_DIMENSION = 4096
export const MAX_PNG_METADATA_BYTES = 256 * 1024 // 256 KiB cumulative zTXt/iCCP/iTXt/tEXt

export type AllowedAttachmentMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'text/plain'

const MIME_TO_EXT: Record<AllowedAttachmentMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'text/plain': 'txt',
}

const FORBIDDEN_MIMES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'application/x-javascript',
])

const FORBIDDEN_EXTENSIONS = new Set([
  '.svg',
  '.svgz',
  '.html',
  '.htm',
  '.xhtml',
  '.js',
  '.mjs',
  '.cjs',
])

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_METADATA_CHUNKS = new Set(['zTXt', 'iCCP', 'iTXt', 'tEXt'])
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export interface ValidatedAttachmentMeta {
  mimeType: AllowedAttachmentMime
  extension: string
  width: number | null
  height: number | null
  sizeBytes: number
}

function rejectMime(message: string, details?: Record<string, unknown>): never {
  throw new BoardDomainError('ATTACHMENT_MIME_MISMATCH', message, 415, details)
}

export function normalizeDeclaredMime(raw?: string | null): string {
  if (!raw) return ''
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (base === 'image/jpg') return 'image/jpeg'
  return base
}

export function sanitizeAttachmentFilename(rawName?: string | null): string {
  const raw = (rawName ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim()
  const base = raw.split(/[\\/]/).pop()?.trim() ?? ''
  const cleaned = base
    .replace(/[:<>|?*"]/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120)
  return cleaned || 'attachment'
}

export function buildAttachmentContentDisposition(
  filename: string,
  disposition: 'attachment' | 'inline',
): string {
  const safe = sanitizeAttachmentFilename(filename)
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'attachment'
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}

function assertDimensionsWithinCap(
  width: number,
  height: number,
  maxDim: number,
  format: string,
): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    rejectMime(`Invalid ${format} image dimensions`, { format, width, height })
  }
  if (width > maxDim || height > maxDim) {
    rejectMime(`${format} dimensions ${width}x${height} exceed ${maxDim}x${maxDim} limit`, {
      reason: 'PIXEL_BOMB',
      format,
      width,
      height,
      maxDim,
    })
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    rejectMime(
      `${format} total pixel count (${width * height}) exceeds ${MAX_IMAGE_PIXELS} limit`,
      { reason: 'PIXEL_BOMB', format, width, height, maxPixels: MAX_IMAGE_PIXELS },
    )
  }
}

function inspectPng(buf: Buffer): { width: number; height: number } {
  if (buf.length < 33) {
    rejectMime('Truncated PNG image')
  }
  let offset = 8
  let width = 0
  let height = 0
  let sawIhdr = false
  let sawIend = false
  let cumulativeMetadataBytes = 0

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      rejectMime('Truncated PNG chunk header')
    }
    const chunkLen = buf.readUInt32BE(offset)
    const chunkType = buf.subarray(offset + 4, offset + 8).toString('latin1')
    const dataStart = offset + 8
    const chunkEnd = dataStart + chunkLen + 4
    if (chunkLen > 0x7fffffff || chunkEnd > buf.length) {
      rejectMime(`Malformed PNG chunk "${chunkType}" extends beyond file boundary`)
    }

    if (!sawIhdr) {
      if (chunkType !== 'IHDR' || chunkLen !== 13) {
        rejectMime('PNG must begin with a valid 13-byte IHDR chunk')
      }
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      assertDimensionsWithinCap(width, height, MAX_IMAGE_DIMENSION, 'PNG')
      sawIhdr = true
    } else if (PNG_METADATA_CHUNKS.has(chunkType)) {
      cumulativeMetadataBytes += chunkLen
      if (cumulativeMetadataBytes > MAX_PNG_METADATA_BYTES) {
        rejectMime(
          `PNG metadata chunks (${cumulativeMetadataBytes} B) exceed ${MAX_PNG_METADATA_BYTES} B limit`,
          { reason: 'PNG_METADATA_BOMB', metadataBytes: cumulativeMetadataBytes },
        )
      }
    }

    if (chunkType === 'IEND') {
      if (chunkLen !== 0) {
        rejectMime('PNG IEND chunk must have zero length')
      }
      if (chunkEnd < buf.length) {
        rejectMime('Trailing bytes detected after PNG IEND chunk (polyglot payload rejected)', {
          reason: 'TRAILING_BYTES_POLYGLOT',
          format: 'PNG',
          trailingBytes: buf.length - chunkEnd,
        })
      }
      sawIend = true
      break
    }

    offset = chunkEnd
  }

  if (!sawIhdr || !sawIend) {
    rejectMime('PNG image missing required IHDR or IEND chunk')
  }
  return { width, height }
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

function inspectJpeg(buf: Buffer): { width: number; height: number } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    rejectMime('Malformed JPEG header')
  }
  let pos = 2
  let width = 0
  let height = 0
  let sawSof = false
  let sawEoi = false

  while (pos < buf.length) {
    if (buf[pos] !== 0xff) {
      rejectMime('Malformed JPEG marker alignment')
    }
    while (pos < buf.length && buf[pos] === 0xff) pos += 1
    if (pos >= buf.length) {
      rejectMime('Truncated JPEG marker')
    }
    const marker = buf[pos]!
    pos += 1

    if (marker === 0xd9) {
      if (pos < buf.length) {
        rejectMime('Trailing bytes detected after JPEG EOI marker (polyglot payload rejected)', {
          reason: 'TRAILING_BYTES_POLYGLOT',
          format: 'JPEG',
          trailingBytes: buf.length - pos,
        })
      }
      sawEoi = true
      break
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }

    if (pos + 2 > buf.length) {
      rejectMime('Truncated JPEG segment length')
    }
    const segLen = buf.readUInt16BE(pos)
    if (segLen < 2 || pos + segLen > buf.length) {
      rejectMime('Invalid JPEG segment length')
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 7) rejectMime('Truncated JPEG SOF segment')
      height = buf.readUInt16BE(pos + 3)
      width = buf.readUInt16BE(pos + 5)
      assertDimensionsWithinCap(width, height, MAX_IMAGE_DIMENSION, 'JPEG')
      sawSof = true
    }

    pos += segLen

    if (marker === 0xda) {
      // Entropy-coded scan data: advance until an unescaped marker (0xFF followed by non-0x00 and non-RST)
      let foundNextMarker = false
      while (pos < buf.length) {
        if (buf[pos] !== 0xff) {
          pos += 1
          continue
        }
        const markerStart = pos
        while (pos < buf.length && buf[pos] === 0xff) pos += 1
        if (pos >= buf.length) {
          rejectMime('Truncated JPEG entropy scan data')
        }
        const nextByte = buf[pos]!
        if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
          pos += 1
          continue
        }
        // Rewind to the 0xFF marker byte so the outer loop handles EOI or next segment
        pos = markerStart
        foundNextMarker = true
        break
      }
      if (!foundNextMarker) {
        rejectMime('JPEG image missing EOI marker')
      }
    }
  }

  if (!sawSof || !sawEoi) {
    rejectMime('JPEG image missing required SOF frame dimensions or EOI marker')
  }
  return { width, height }
}

function inspectWebp(buf: Buffer): { width: number; height: number } {
  if (buf.length < 21) rejectMime('Truncated WebP image')
  const riffSize = buf.readUInt32LE(4)
  const expectedLen = 8 + riffSize
  if (expectedLen < buf.length) {
    rejectMime('Trailing bytes detected after WebP RIFF container (polyglot payload rejected)', {
      reason: 'TRAILING_BYTES_POLYGLOT',
      format: 'WebP',
      trailingBytes: buf.length - expectedLen,
    })
  }
  if (expectedLen > buf.length) {
    rejectMime('Truncated WebP RIFF container')
  }

  const chunk = buf.subarray(12, 16).toString('latin1')
  let width = 0
  let height = 0

  if (chunk === 'VP8X') {
    if (buf.length < 30) rejectMime('Truncated WebP VP8X header')
    width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16))
    height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16))
  } else if (chunk === 'VP8 ') {
    if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      rejectMime('Malformed WebP VP8 keyframe header')
    }
    width = buf.readUInt16LE(26) & 0x3fff
    height = buf.readUInt16LE(28) & 0x3fff
  } else if (chunk === 'VP8L') {
    if (buf.length < 25 || buf[20] !== 0x2f) {
      rejectMime('Malformed WebP VP8L header')
    }
    const bits = buf.readUInt32LE(21)
    width = (bits & 0x3fff) + 1
    height = ((bits >> 14) & 0x3fff) + 1
  } else {
    rejectMime(`Unsupported WebP chunk "${chunk}"`)
  }

  assertDimensionsWithinCap(width, height, MAX_IMAGE_DIMENSION, 'WebP')
  return { width, height }
}

function skipGifSubBlocks(buf: Buffer, startPos: number): number {
  let pos = startPos
  while (pos < buf.length) {
    const subLen = buf[pos++]!
    if (subLen === 0) return pos
    if (pos + subLen > buf.length) {
      rejectMime('Truncated GIF data sub-block')
    }
    pos += subLen
  }
  rejectMime('Unterminated GIF data sub-block sequence')
}

function inspectGif(buf: Buffer): { width: number; height: number } {
  if (buf.length < 14) rejectMime('Truncated GIF image')
  const width = buf.readUInt16LE(6)
  const height = buf.readUInt16LE(8)
  assertDimensionsWithinCap(width, height, MAX_GIF_DIMENSION, 'GIF')

  const packed = buf[10]!
  let pos = 13
  if ((packed & 0x80) !== 0) {
    const gctBytes = 3 * (1 << ((packed & 0x07) + 1))
    pos += gctBytes
    if (pos >= buf.length) {
      rejectMime('Truncated GIF global color table')
    }
  }

  let sawTrailer = false
  while (pos < buf.length) {
    const introducer = buf[pos++]!
    if (introducer === 0x3b) {
      if (pos < buf.length) {
        rejectMime('Trailing bytes detected after GIF trailer (polyglot payload rejected)', {
          reason: 'TRAILING_BYTES_POLYGLOT',
          format: 'GIF',
          trailingBytes: buf.length - pos,
        })
      }
      sawTrailer = true
      break
    }

    if (introducer === 0x2c) {
      if (pos + 9 > buf.length) {
        rejectMime('Truncated GIF image descriptor')
      }
      const frameW = buf.readUInt16LE(pos + 4)
      const frameH = buf.readUInt16LE(pos + 6)
      if (frameW > MAX_GIF_DIMENSION || frameH > MAX_GIF_DIMENSION || frameW * frameH > MAX_IMAGE_PIXELS) {
        rejectMime(`GIF frame dimensions ${frameW}x${frameH} exceed limit`, {
          reason: 'PIXEL_BOMB',
          format: 'GIF',
          width: frameW,
          height: frameH,
        })
      }
      const imgPacked = buf[pos + 8]!
      pos += 9
      if ((imgPacked & 0x80) !== 0) {
        const lctBytes = 3 * (1 << ((imgPacked & 0x07) + 1))
        pos += lctBytes
      }
      if (pos >= buf.length) {
        rejectMime('Truncated GIF image LZW data')
      }
      pos += 1 // LZW minimum code size
      pos = skipGifSubBlocks(buf, pos)
      continue
    }

    if (introducer === 0x21) {
      if (pos >= buf.length) {
        rejectMime('Truncated GIF extension block')
      }
      pos += 1 // Extension label
      pos = skipGifSubBlocks(buf, pos)
      continue
    }

    rejectMime(`Malformed GIF block introducer 0x${introducer.toString(16)}`, {
      format: 'GIF',
    })
  }

  if (!sawTrailer) {
    rejectMime('GIF image missing trailer byte', {
      reason: 'TRAILING_BYTES_POLYGLOT',
      format: 'GIF',
    })
  }
  return { width, height }
}

const ACTIVE_TEXT_PATTERNS = [
  /^\s*(?:<\?xml[\s\S]{0,400}?)?<svg\b/i,
  /<svg\b[^>]*xmlns\s*=\s*['"]http:\/\/www\.w3\.org\/2000\/svg['"]/i,
  /^\s*<!doctype\s+html\b/i,
  /^\s*<html\b/i,
  /<script\b/i,
  /<iframe\b/i,
  /<object\b/i,
  /<embed\b/i,
]

function inspectPlainUtf8Text(buf: Buffer): void {
  if (buf.includes(0x00)) {
    rejectMime('Binary NUL byte (0x00) rejected in plain text attachment', {
      reason: 'NUL_BYTE_IN_TEXT',
    })
  }
  let decoded: string
  try {
    decoded = UTF8_DECODER.decode(buf)
  } catch {
    rejectMime('Unsupported binary file or invalid UTF-8 text', { reason: 'INVALID_UTF8' })
  }
  const sample = decoded.replace(/^\ufeff/, '').slice(0, 8192)
  for (const pat of ACTIVE_TEXT_PATTERNS) {
    if (pat.test(sample)) {
      rejectMime('Active SVG/HTML/script markup is forbidden in attachments', {
        reason: 'ACTIVE_MARKUP_FORBIDDEN',
      })
    }
  }
}

function getLowerExtension(filename?: string | null): string {
  const safe = sanitizeAttachmentFilename(filename)
  const dot = safe.lastIndexOf('.')
  return dot >= 0 ? safe.slice(dot).toLowerCase() : ''
}

function assertDeclaredCompatibility(
  sniffed: AllowedAttachmentMime,
  declaredMime: string,
  originalName?: string | null,
): void {
  if (declaredMime && declaredMime !== 'application/octet-stream') {
    if (FORBIDDEN_MIMES.has(declaredMime)) {
      rejectMime(`Forbidden attachment MIME type "${declaredMime}"`, { declaredMime })
    }
    if (declaredMime !== sniffed) {
      rejectMime(`Declared MIME "${declaredMime}" does not match sniffed "${sniffed}"`, {
        declaredMime,
        sniffedMime: sniffed,
      })
    }
  }
  const ext = getLowerExtension(originalName)
  if (ext && FORBIDDEN_EXTENSIONS.has(ext)) {
    rejectMime(`Forbidden attachment file extension "${ext}"`, { extension: ext })
  }
  if (sniffed === 'text/plain' && (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif')) {
    rejectMime(`Image file extension "${ext}" does not match plain text content`, {
      extension: ext,
      sniffedMime: sniffed,
    })
  }
}

/**
 * Pre-DSH attachment content inspection:
 * - Magic-bytes sniffing (PNG, JPEG, WebP, GIF, plain UTF-8 text rejecting NUL 0x00)
 * - Active content rejection (SVG / HTML / JS -> 415 ATTACHMENT_MIME_MISMATCH)
 * - Image header pixel-bomb limits (<= 8192x8192 & <= 33.5M px; GIF <= 4096x4096)
 * - PNG cumulative zTXt/iCCP/iTXt/tEXt metadata cap (<= 256 KiB)
 * - PNG IEND / JPEG EOI / WebP RIFF / GIF trailer trailing-byte (Polyglot) rejection
 */
export function sniffAndValidateAttachment(
  buf: Buffer,
  options: { declaredMime?: string | null; originalName?: string | null } = {},
): ValidatedAttachmentMeta {
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new BoardDomainError(
      'ATTACHMENT_TOO_LARGE',
      `Attachment size (${buf.length} B) exceeds ${MAX_ATTACHMENT_BYTES} B limit`,
      413,
      { sizeBytes: buf.length, maxBytes: MAX_ATTACHMENT_BYTES },
    )
  }
  if (buf.length === 0) {
    throw new BoardDomainError('INVALID_INPUT', 'Attachment payload must not be empty', 400)
  }

  const declaredMime = normalizeDeclaredMime(options.declaredMime)
  if (declaredMime && FORBIDDEN_MIMES.has(declaredMime)) {
    rejectMime(`Forbidden attachment MIME type "${declaredMime}"`, { declaredMime })
  }
  const ext = getLowerExtension(options.originalName)
  if (ext && FORBIDDEN_EXTENSIONS.has(ext)) {
    rejectMime(`Forbidden attachment file extension "${ext}"`, { extension: ext })
  }

  // PNG
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    const { width, height } = inspectPng(buf)
    assertDeclaredCompatibility('image/png', declaredMime, options.originalName)
    return {
      mimeType: 'image/png',
      extension: MIME_TO_EXT['image/png'],
      width,
      height,
      sizeBytes: buf.length,
    }
  }

  // JPEG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const { width, height } = inspectJpeg(buf)
    assertDeclaredCompatibility('image/jpeg', declaredMime, options.originalName)
    return {
      mimeType: 'image/jpeg',
      extension: MIME_TO_EXT['image/jpeg'],
      width,
      height,
      sizeBytes: buf.length,
    }
  }

  // WebP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    const { width, height } = inspectWebp(buf)
    assertDeclaredCompatibility('image/webp', declaredMime, options.originalName)
    return {
      mimeType: 'image/webp',
      extension: MIME_TO_EXT['image/webp'],
      width,
      height,
      sizeBytes: buf.length,
    }
  }

  // GIF
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('latin1') === 'GIF87a' ||
      buf.subarray(0, 6).toString('latin1') === 'GIF89a')
  ) {
    const { width, height } = inspectGif(buf)
    assertDeclaredCompatibility('image/gif', declaredMime, options.originalName)
    return {
      mimeType: 'image/gif',
      extension: MIME_TO_EXT['image/gif'],
      width,
      height,
      sizeBytes: buf.length,
    }
  }

  // Plain UTF-8 text (rejects NUL bytes, invalid UTF-8, SVG/HTML/JS markup)
  inspectPlainUtf8Text(buf)
  assertDeclaredCompatibility('text/plain', declaredMime, options.originalName)
  return {
    mimeType: 'text/plain',
    extension: MIME_TO_EXT['text/plain'],
    width: null,
    height: null,
    sizeBytes: buf.length,
  }
}
