/**
 * Pure-Node ISO/IEC 18004 QR Code encoder & renderers (zero external deps).
 * Byte mode, Error Correction Level M, Versions 1..20 (max 666 bytes).
 */

import { deflateSync } from 'node:zlib'

export const MAX_QR_BYTES = 666

// ISO/IEC 18004 Table 9 Level M (V1..V20): [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const VERSION_M = [
  null,
  [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37], [26, 4, 43, 1, 44], [30, 1, 50, 4, 51], [22, 6, 36, 2, 37],
  [22, 8, 37, 1, 38], [24, 4, 40, 5, 41], [24, 5, 41, 5, 42], [28, 7, 45, 3, 46],
  [28, 10, 46, 1, 47], [26, 9, 43, 4, 44], [26, 3, 44, 11, 45], [26, 3, 41, 13, 42],
]

// ISO/IEC 18004 Annex E alignment centers (V1..V20)
const ALIGN_CENTERS = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78],
  [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90],
]

// GF(256) exp/log tables (primitive polynomial 0x11d)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x
  GF_LOG[x] = i
  x = x & 0x80 ? (x << 1) ^ 0x11d : x << 1
}
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]

/** @type {Map<number, Uint8Array>} */
const rsGenCache = new Map()
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]])

function getRsGen(deg) {
  let poly = rsGenCache.get(deg)
  if (poly) return poly
  poly = new Uint8Array([1])
  for (let i = 0; i < deg; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  rsGenCache.set(deg, poly)
  return poly
}

function rsRemainder(data, ecLen) {
  const gen = getRsGen(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

// Precompute 15-bit BCH format info (Level M = 0b00) and 18-bit version info (V7..V20)
const FORMAT_M = new Uint16Array(8)
for (let mask = 0; mask < 8; mask++) {
  let rem = mask << 10
  for (let bit = 14; bit >= 10; bit--) if ((rem >> bit) & 1) rem ^= 0x537 << (bit - 10)
  FORMAT_M[mask] = ((mask << 10) | rem) ^ 0x5412
}
const VERSION_BCH = new Uint32Array(21)
for (let v = 7; v <= 20; v++) {
  let rem = v << 12
  for (let bit = 17; bit >= 12; bit--) if ((rem >> bit) & 1) rem ^= 0x1f25 << (bit - 12)
  VERSION_BCH[v] = (v << 12) | rem
}

// IEEE 802.3 CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function selectVersion(byteLen) {
  if (byteLen > MAX_QR_BYTES) {
    throw Object.assign(
      new Error(`QR_PAYLOAD_TOO_LARGE: ${byteLen} bytes exceeds V20-M maximum of ${MAX_QR_BYTES} bytes`),
      { code: 'QR_PAYLOAD_TOO_LARGE', byteLength: byteLen, maxBytes: MAX_QR_BYTES },
    )
  }
  for (let v = 1; v <= 20; v++) {
    const [, g1B, g1D, g2B, g2D] = VERSION_M[v]
    const cap = Math.floor(((g1B * g1D + g2B * g2D) * 8 - (v >= 10 ? 20 : 12)) / 8)
    if (byteLen <= cap) return v
  }
  throw Object.assign(new Error('QR_PAYLOAD_TOO_LARGE'), { code: 'QR_PAYLOAD_TOO_LARGE' })
}

function buildCodewordStream(bytes, version) {
  const [ecLen, g1B, g1D, g2B, g2D] = VERSION_M[version]
  const totalDataCw = g1B * g1D + g2B * g2D
  const dataCw = new Uint8Array(totalDataCw)
  let bitPos = 0
  const writeBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) {
      if ((val >>> i) & 1) dataCw[bitPos >> 3] |= 0x80 >> (bitPos & 7)
      bitPos++
    }
  }
  writeBits(0b0100, 4)
  writeBits(bytes.length, version >= 10 ? 16 : 8)
  for (let i = 0; i < bytes.length; i++) writeBits(bytes[i], 8)
  bitPos += Math.min(4, totalDataCw * 8 - bitPos)
  if ((bitPos & 7) !== 0) bitPos += 8 - (bitPos & 7)
  for (let idx = bitPos >> 3, toggle = 0; idx < totalDataCw; idx++, toggle ^= 1) {
    dataCw[idx] = toggle === 0 ? 0xec : 0x11
  }

  const totalBlocks = g1B + g2B
  const dataBlocks = new Array(totalBlocks)
  const ecBlocks = new Array(totalBlocks)
  for (let b = 0, off = 0; b < totalBlocks; b++) {
    const len = b < g1B ? g1D : g2D
    dataBlocks[b] = dataCw.subarray(off, off + len)
    ecBlocks[b] = rsRemainder(dataBlocks[b], ecLen)
    off += len
  }
  const stream = new Uint8Array(totalDataCw + totalBlocks * ecLen)
  let pos = 0
  for (let i = 0; i < Math.max(g1D, g2D); i++) {
    for (let b = 0; b < totalBlocks; b++) if (i < dataBlocks[b].length) stream[pos++] = dataBlocks[b][i]
  }
  for (let i = 0; i < ecLen; i++) {
    for (let b = 0; b < totalBlocks; b++) stream[pos++] = ecBlocks[b][i]
  }
  return stream
}

function buildTemplate(version, size) {
  const modules = new Uint8Array(size * size)
  const isFunc = new Uint8Array(size * size)
  const setF = (r, c, dark) => {
    if (r >= 0 && c >= 0 && r < size && c < size) {
      const idx = r * size + c
      isFunc[idx] = 1
      modules[idx] = dark ? 1 : 0
    }
  }
  const finder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const ring = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setF(top + dr, left + dc, inBox && (ring || core))
      }
    }
  }
  finder(0, 0)
  finder(0, size - 7)
  finder(size - 7, 0)

  for (let i = 8; i < size - 8; i++) {
    setF(6, i, (i & 1) === 0)
    setF(i, 6, (i & 1) === 0)
  }
  for (const cr of ALIGN_CENTERS[version]) {
    for (const cc of ALIGN_CENTERS[version]) {
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 8) || (cr >= size - 8 && cc <= 8)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) setF(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
      }
    }
  }
  for (let i = 0; i <= 8; i++) if (i !== 6) { setF(8, i, false); setF(i, 8, false) }
  for (let i = size - 8; i < size; i++) { setF(8, i, false); setF(i, 8, false) }
  setF(size - 8, 8, true)
  if (version >= 7) {
    const bits = VERSION_BCH[version]
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      setF(a, b, dark)
      setF(b, a, dark)
    }
  }
  return { modules, isFunc }
}

function writeFormat(modules, size, mask) {
  const bits = FORMAT_M[mask]
  for (let i = 0; i <= 5; i++) modules[8 * size + i] = (bits >>> (14 - i)) & 1
  modules[8 * size + 7] = (bits >>> 8) & 1
  modules[8 * size + 8] = (bits >>> 7) & 1
  modules[7 * size + 8] = (bits >>> 6) & 1
  for (let i = 0; i <= 5; i++) modules[(5 - i) * size + 8] = (bits >>> (5 - i)) & 1
  for (let i = 0; i < 7; i++) modules[(size - 1 - i) * size + 8] = (bits >>> (14 - i)) & 1
  modules[(size - 8) * size + 8] = 1
  for (let i = 0; i < 8; i++) modules[8 * size + (size - 8 + i)] = (bits >>> (7 - i)) & 1
}

/** @type {Map<number, { base: Uint8Array; dataPos: Int32Array; masks: Uint8Array[] }>} */
const templateCache = new Map()

function getTemplate(version, size) {
  const cached = templateCache.get(version)
  if (cached) return cached
  const { modules: base, isFunc } = buildTemplate(version, size)
  const positions = []
  for (let right = size - 1, upward = true; right >= 1; right -= 2, upward = !upward) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const idx = r * size + (right - dx)
        if (!isFunc[idx]) positions.push(idx)
      }
    }
  }
  const masks = Array.from({ length: 8 }, () => new Uint8Array(size * size))
  for (let r = 0; r < size; r++) {
    const off = r * size
    const rEven = (r & 1) === 0
    const rHalf = r >> 1
    for (let c = 0; c < size; c++) {
      const idx = off + c
      if (isFunc[idx]) continue
      const rcMod = ((r * c) & 1) + ((r * c) % 3)
      if (((r + c) & 1) === 0) masks[0][idx] = 1
      if (rEven) masks[1][idx] = 1
      if (c % 3 === 0) masks[2][idx] = 1
      if ((r + c) % 3 === 0) masks[3][idx] = 1
      if (((rHalf + ((c / 3) | 0)) & 1) === 0) masks[4][idx] = 1
      if (rcMod === 0) masks[5][idx] = 1
      if ((rcMod & 1) === 0) masks[6][idx] = 1
      if (((((r + c) & 1) + ((r * c) % 3)) & 1) === 0) masks[7][idx] = 1
    }
  }
  const entry = { base, dataPos: Int32Array.from(positions), masks }
  templateCache.set(version, entry)
  return entry
}

const SCRATCH_BASE = new Uint8Array(97 * 97)
const SCRATCH_CAND = new Uint8Array(97 * 97)
const TEXT_ENCODER = new TextEncoder()

function computePenalty(m, size) {
  let pen = 0
  let dark = 0
  for (let r = 0; r < size; r++) {
    const off = r * size
    let prev = m[off], run = 1, bits = prev
    dark += prev
    for (let c = 1; c < size; c++) {
      const v = m[off + c]
      dark += v
      if (v === prev) run++; else { if (run >= 5) pen += run - 2; prev = v; run = 1 }
      bits = ((bits << 1) | v) & 0x7ff
      if (c >= 10 && (bits === 0x5d0 || bits === 0x05d)) pen += 40
    }
    if (run >= 5) pen += run - 2
  }
  for (let c = 0; c < size; c++) {
    let prev = m[c], run = 1, bits = prev
    for (let r = 1; r < size; r++) {
      const v = m[r * size + c]
      if (v === prev) run++; else { if (run >= 5) pen += run - 2; prev = v; run = 1 }
      bits = ((bits << 1) | v) & 0x7ff
      if (r >= 10 && (bits === 0x5d0 || bits === 0x05d)) pen += 40
    }
    if (run >= 5) pen += run - 2
  }
  for (let r = 0; r < size - 1; r++) {
    const r0 = r * size, r1 = r0 + size
    for (let c = 0; c < size - 1; c++) {
      const v = m[r0 + c]
      if (v === m[r0 + c + 1] && v === m[r1 + c] && v === m[r1 + c + 1]) pen += 3
    }
  }
  const total = size * size
  return pen + Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10
}

/**
 * Encodes UTF-8 string or byte array into an ISO/IEC 18004 Byte-mode EC-M QR matrix (V1..V20).
 * @param {string | Uint8Array} payload
 * @returns {{ version: number; size: number; modules: Uint8Array }}
 */
export function encodeQrMatrix(payload) {
  const bytes =
    typeof payload === 'string'
      ? TEXT_ENCODER.encode(payload)
      : payload instanceof Uint8Array
        ? payload
        : new Uint8Array(payload)
  const version = selectVersion(bytes.length)
  const stream = buildCodewordStream(bytes, version)
  const size = version * 4 + 17
  const totalMods = size * size
  const { base: tmplBase, dataPos, masks } = getTemplate(version, size)
  const base = SCRATCH_BASE.subarray(0, totalMods)
  base.set(tmplBase)

  const totalBits = stream.length * 8
  for (let bitIdx = 0; bitIdx < dataPos.length; bitIdx++) {
    base[dataPos[bitIdx]] = bitIdx < totalBits ? (stream[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1 : 0
  }

  const cand = SCRATCH_CAND.subarray(0, totalMods)
  const best = new Uint8Array(totalMods)
  let bestPenalty = Number.MAX_SAFE_INTEGER
  for (let mask = 0; mask < 8; mask++) {
    const maskArr = masks[mask]
    for (let i = 0; i < totalMods; i++) cand[i] = base[i] ^ maskArr[i]
    writeFormat(cand, size, mask)
    const p = computePenalty(cand, size)
    if (p < bestPenalty) {
      bestPenalty = p
      best.set(cand)
    }
  }
  return { version, size, modules: best }
}

/**
 * Renders a QR matrix as a single-`<path>` SVG with `quietZone >= 4`.
 * @param {{ size: number; modules: Uint8Array }} matrix
 * @param {{ quietZone?: number; moduleSize?: number; darkColor?: string; lightColor?: string }} [opts]
 */
export function renderQrSvg(matrix, opts = {}) {
  const qz = Math.max(4, Math.floor(opts.quietZone ?? 4))
  const ms = Math.max(1, Math.floor(opts.moduleSize ?? 6))
  const { size, modules } = matrix
  const total = size + qz * 2
  const parts = []
  for (let r = 0; r < size; r++) {
    const off = r * size
    for (let c = 0; c < size; ) {
      if (!modules[off + c]) { c++; continue }
      const start = c
      while (c < size && modules[off + c]) c++
      parts.push(`M${start + qz} ${r + qz}h${c - start}v1h-${c - start}z`)
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total * ms}" height="${total * ms}" ` +
    `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="100%" height="100%" fill="${opts.lightColor ?? '#ffffff'}"/>` +
    `<path fill="${opts.darkColor ?? '#000000'}" d="${parts.join('')}"/></svg>`
  )
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/**
 * Renders a QR matrix as a compact zero-dep 1-bit grayscale PNG.
 * @param {{ size: number; modules: Uint8Array }} matrix
 * @param {{ quietZone?: number; scale?: number }} [opts]
 */
export function renderQrPng(matrix, opts = {}) {
  const qz = Math.max(4, Math.floor(opts.quietZone ?? 4))
  const scale = Math.max(1, Math.floor(opts.scale ?? 6))
  const { size, modules } = matrix
  const imgSize = (size + qz * 2) * scale
  const stride = 1 + Math.ceil(imgSize / 8)
  const raw = Buffer.alloc(imgSize * stride, 0xff)
  for (let py = 0; py < imgSize; py++) raw[py * stride] = 0
  for (let r = 0; r < size; r++) {
    const off = r * size
    const basePy = (r + qz) * scale
    const row0 = basePy * stride
    for (let c = 0; c < size; c++) {
      if (!modules[off + c]) continue
      for (let dx = 0, px = (c + qz) * scale; dx < scale; dx++, px++) {
        raw[row0 + 1 + (px >> 3)] &= ~(0x80 >> (px & 7))
      }
    }
    for (let dy = 1; dy < scale; dy++) raw.copy(raw, (basePy + dy) * stride, row0, row0 + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(imgSize, 0)
  ihdr.writeUInt32BE(imgSize, 4)
  ihdr[8] = 1
  ihdr[9] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Renders dark-background ANSI Unicode half-block terminal QR (bright white fg on black bg).
 * @param {{ size: number; modules: Uint8Array }} matrix
 * @param {{ quietZone?: number }} [opts]
 */
export function renderTerminalQr(matrix, opts = {}) {
  const qz = Math.max(2, Math.floor(opts.quietZone ?? 4))
  const { size, modules } = matrix
  const total = size + qz * 2
  const darkAt = (r, c) => {
    const mr = r - qz
    const mc = c - qz
    return mr < 0 || mc < 0 || mr >= size || mc >= size ? 0 : modules[mr * size + mc]
  }
  const lines = []
  for (let r = 0; r < total; r += 2) {
    let line = '\x1b[97;40m'
    for (let c = 0; c < total; c++) {
      const t = darkAt(r, c)
      const b = r + 1 < total ? darkAt(r + 1, c) : 0
      line += t === 0 ? (b === 0 ? '█' : '▀') : b === 0 ? '▄' : ' '
    }
    lines.push(`${line}\x1b[0m`)
  }
  return lines.join('\n')
}
