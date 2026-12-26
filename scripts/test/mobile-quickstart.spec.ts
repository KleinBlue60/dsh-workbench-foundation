import { EventEmitter } from 'node:events'
import { request as httpRequest } from 'node:http'
import { inflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { encodeQrMatrix, MAX_QR_BYTES, renderQrPng, renderQrSvg, renderTerminalQr } from '../mobile-qr.mjs'
import { createMemoryQrServer, evaluateFirewallRules, parseCliArgs, selectLanInterface, startMobileWeb } from '../start-mobile-web.mjs'

// Independent ISO/IEC 18004 Table 9 Level M specs & alignment centers
const SPECS: ReadonlyArray<readonly [number, number, number, number, number] | null> = [
  null,
  [10, 1, 16, 0, 0], [16, 1, 28, 0, 0], [26, 1, 44, 0, 0], [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0], [16, 4, 27, 0, 0], [18, 4, 31, 0, 0], [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37], [26, 4, 43, 1, 44], [30, 1, 50, 4, 51], [22, 6, 36, 2, 37],
  [22, 8, 37, 1, 38], [24, 4, 40, 5, 41], [24, 5, 41, 5, 42], [28, 7, 45, 3, 46],
  [28, 10, 46, 1, 47], [26, 9, 43, 4, 44], [26, 3, 44, 11, 45], [26, 3, 41, 13, 42],
]
const ALIGN: ReadonlyArray<readonly number[]> = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78],
  [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90],
]

function gfMul(a: number, b: number): number {
  let res = 0
  for (let aa = a, bb = b; bb > 0; bb >>>= 1) {
    if (bb & 1) res ^= aa
    aa = aa & 0x80 ? (aa << 1) ^ 0x11d : aa << 1
  }
  return res
}

function gfPowAlpha(exp: number): number {
  let v = 1
  for (let i = 0; i < exp; i++) v = gfMul(v, 2)
  return v
}

function bchRem(val: number, poly: number, shift: number): number {
  let r = val
  for (let bit = 17; bit >= shift; bit--) if ((r >>> bit) & 1) r ^= poly << (bit - shift)
  return r
}

/** Independently decodes QR matrix, checking BCH format/version & GF(256) RS syndromes. */
function verifyAndDecodeQr(matrix: { version: number; size: number; modules: Uint8Array }): Uint8Array {
  const { version, size, modules } = matrix
  expect(size).toBe(version * 4 + 17)
  expect(modules.length).toBe(size * size)

  const fmtCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8],
    [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  let fmt1 = 0
  for (const [r, c] of fmtCoords) fmt1 = (fmt1 << 1) | modules[r * size + c]
  let fmt2 = 0
  for (let i = 0; i < 7; i++) fmt2 = (fmt2 << 1) | modules[(size - 1 - i) * size + 8]
  for (let i = 0; i < 8; i++) fmt2 = (fmt2 << 1) | modules[8 * size + (size - 8 + i)]
  expect(fmt1).toBe(fmt2)
  expect(modules[(size - 8) * size + 8]).toBe(1)

  const unmaskedFmt = fmt1 ^ 0x5412
  expect(bchRem(unmaskedFmt, 0x537, 10)).toBe(0)
  expect((unmaskedFmt >>> 13) & 3).toBe(0) // Level M
  const mask = (unmaskedFmt >>> 10) & 7

  if (version >= 7) {
    let verTR = 0
    let verBL = 0
    for (let i = 17; i >= 0; i--) {
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      verTR = (verTR << 1) | modules[a * size + b]
      verBL = (verBL << 1) | modules[b * size + a]
    }
    expect(verTR).toBe(verBL)
    expect(bchRem(verTR, 0x1f25, 12)).toBe(0)
    expect(verTR >>> 12).toBe(version)
  }

  const isFunc = new Uint8Array(size * size)
  const mark = (r0: number, c0: number, r1: number, c1: number) => {
    for (let r = Math.max(0, r0); r <= Math.min(size - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(size - 1, c1); c++) isFunc[r * size + c] = 1
    }
  }
  mark(0, 0, 8, 8)
  mark(0, size - 8, 8, size - 1)
  mark(size - 8, 0, size - 1, 8)
  for (let i = 0; i < size; i++) { isFunc[6 * size + i] = 1; isFunc[i * size + 6] = 1 }
  for (const cr of ALIGN[version]) {
    for (const cc of ALIGN[version]) {
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 8) || (cr >= size - 8 && cc <= 8)) continue
      mark(cr - 2, cc - 2, cr + 2, cc + 2)
    }
  }
  if (version >= 7) { mark(0, size - 11, 5, size - 9); mark(size - 11, 0, size - 9, 5) }

  const maskBit = (r: number, c: number) =>
    [
      (r + c) % 2 === 0, r % 2 === 0, c % 3 === 0, (r + c) % 3 === 0,
      (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      ((r * c) % 2) + ((r * c) % 3) === 0,
      (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
    ][mask] ? 1 : 0

  const [ecLen, g1B, g1D, g2B, g2D] = SPECS[version]!
  const totalBlocks = g1B + g2B
  const totalDataCw = g1B * g1D + g2B * g2D
  const totalCw = totalDataCw + totalBlocks * ecLen
  const bits: number[] = []
  for (let right = size - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step
      for (const c of [right, right - 1]) {
        const idx = r * size + c
        if (!isFunc[idx]) bits.push(modules[idx] ^ maskBit(r, c))
      }
    }
  }
  const cw = new Uint8Array(totalCw)
  for (let i = 0; i < totalCw; i++) {
    let b = 0
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k]
    cw[i] = b
  }

  const dataBlocks = Array.from({ length: totalBlocks }, (_, b) => new Uint8Array(b < g1B ? g1D : g2D))
  const ecBlocks = Array.from({ length: totalBlocks }, () => new Uint8Array(ecLen))
  let pos = 0
  for (let i = 0; i < Math.max(g1D, g2D); i++) {
    for (let b = 0; b < totalBlocks; b++) if (i < dataBlocks[b].length) dataBlocks[b][i] = cw[pos++]
  }
  for (let i = 0; i < ecLen; i++) {
    for (let b = 0; b < totalBlocks; b++) ecBlocks[b][i] = cw[pos++]
  }

  // Independent GF(256) RS syndrome check at roots alpha^0..alpha^(ecLen-1)
  for (let b = 0; b < totalBlocks; b++) {
    const full = new Uint8Array(dataBlocks[b].length + ecLen)
    full.set(dataBlocks[b], 0)
    full.set(ecBlocks[b], dataBlocks[b].length)
    for (let j = 0; j < ecLen; j++) {
      const root = gfPowAlpha(j)
      let acc = 0
      for (let k = 0; k < full.length; k++) acc = gfMul(acc, root) ^ full[k]
      expect(acc).toBe(0)
    }
  }

  const dataAll = new Uint8Array(totalDataCw)
  for (let b = 0, off = 0; b < totalBlocks; off += dataBlocks[b].length, b++) dataAll.set(dataBlocks[b], off)
  let cur = 0
  const readBits = (n: number) => {
    let out = 0
    for (let i = 0; i < n; i++, cur++) out = (out << 1) | ((dataAll[cur >> 3] >>> (7 - (cur & 7))) & 1)
    return out
  }
  expect(readBits(4)).toBe(0b0100)
  const byteLen = readBits(version >= 10 ? 16 : 8)
  const decoded = new Uint8Array(byteLen)
  for (let i = 0; i < byteLen; i++) decoded[i] = readBits(8)
  return decoded
}

function rawHttp(port: number, path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((ok, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', fail)
    req.end()
  })
}

describe('R0-B Pure-Node QR Generator', () => {
  for (const len of [14, 76, 200, 412, 666]) {
    it(`round-trips ${len}B payload with zero RS syndromes`, () => {
      const input = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 19) & 0xff)
      const decoded = verifyAndDecodeQr(encodeQrMatrix(input))
      expect(Buffer.from(decoded).equals(Buffer.from(input))).toBe(true)
    })
  }

  it('rejects 667B payload with structured QR_PAYLOAD_TOO_LARGE error', () => {
    expect(MAX_QR_BYTES).toBe(666)
    let caught: unknown
    try { encodeQrMatrix(new Uint8Array(667)) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as { code?: string }).code).toBe('QR_PAYLOAD_TOO_LARGE')
  })

  it('renders single-path SVG (>=4 quietZone), valid 1-bit PNG, and dark-bg terminal QR', () => {
    const matrix = encodeQrMatrix('http://192.168.1.42:3080/')
    const svg = renderQrSvg(matrix, { quietZone: 1 })
    expect((svg.match(/<path\b/g) ?? []).length).toBe(1)
    const expectedTotal = matrix.size + 8
    expect(svg).toContain(`viewBox="0 0 ${expectedTotal} ${expectedTotal}"`)

    const png = renderQrPng(matrix, { quietZone: 4, scale: 3 })
    const imgSize = expectedTotal * 3
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(imgSize)
    expect(png.readUInt32BE(20)).toBe(imgSize)
    expect(png[24]).toBe(1)
    expect(png[25]).toBe(0)
    expect(png.subarray(png.length - 12).toString('hex')).toBe('0000000049454e44ae426082')
    const idatLen = png.readUInt32BE(33)
    expect(png.subarray(37, 41).toString('ascii')).toBe('IDAT')
    expect(inflateSync(png.subarray(41, 41 + idatLen)).length).toBe(imgSize * (1 + Math.ceil(imgSize / 8)))

    const term = renderTerminalQr(matrix)
    expect(term).toContain('\x1b[97;40m')
    expect(term).toMatch(/[▀▄█ ]/)
  })
})

describe('R0-B LAN Quickstart NIC, Profile, Firewall & Memory QR Server', () => {
  it('filters loopback, link-local, TUN/VPN, CGNAT, zero-MAC and virtual adapters', () => {
    const selected = selectLanInterface({
      Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true, mac: '00:00:00:00:00:00' }],
      'vEthernet (WSL)': [{ address: '172.28.112.1', family: 'IPv4', internal: false, mac: '00:15:5d:11:22:33' }],
      'Hyper-V Virtual Ethernet': [{ address: '192.168.100.1', family: 'IPv4', internal: false, mac: '00:15:5d:aa:bb:cc' }],
      DockerNAT: [{ address: '10.0.75.1', family: 'IPv4', internal: false, mac: '02:42:ac:11:00:01' }],
      'VMware Network Adapter VMnet8': [{ address: '192.168.188.1', family: 'IPv4', internal: false, mac: '00:50:56:c0:00:08' }],
      'VirtualBox Host-Only': [{ address: '192.168.56.1', family: 'IPv4', internal: false, mac: '0a:00:27:00:00:00' }],
      ClashTun: [{ address: '198.18.0.1', family: 'IPv4', internal: false, mac: 'aa:bb:cc:00:00:01' }],
      Tailscale: [{ address: '100.100.10.2', family: 'IPv4', internal: false, mac: 'aa:bb:cc:00:00:02' }],
      LinkLocal: [{ address: '169.254.12.34', family: 'IPv4', internal: false, mac: 'aa:bb:cc:00:00:03' }],
      ZeroMac: [{ address: '192.168.1.99', family: 'IPv4', internal: false, mac: '00:00:00:00:00:00' }],
      'Wi-Fi': [{ address: '192.168.31.88', family: 'IPv4', internal: false, mac: 'ac:de:48:11:22:33' }],
    })
    expect(selected).toEqual({ name: 'Wi-Fi', address: '192.168.31.88', mac: 'ac:de:48:11:22:33' })
  })

  it('refuses Public NIC before spawning dsh web and supports --tailscale-serve', async () => {
    const spawnDsh = vi.fn()
    const baseOps = {
      listNetworkInterfaces: () => ({ 'Wi-Fi': [{ address: '192.168.31.88', family: 'IPv4', internal: false, mac: 'ac:de:48:11:22:33' }] }),
      queryNicProfile: vi.fn(async () => ({ category: 'Public', interfaceAlias: 'Wi-Fi', interfaceIndex: 7 })),
      queryFirewallRules: vi.fn(async () => ({ allowed: true, reason: 'explicit_allow' })),
      detectConflictingDsh: vi.fn(async () => ({ hasConflict: false })),
      spawnDsh,
      killProcessTree: vi.fn(async () => {}),
      killProcessTreeSync: vi.fn(),
      openBrowser: vi.fn(),
      getUserSid: vi.fn(async () => 'S-1-5-21-1'),
    }
    await expect(startMobileWeb(parseCliArgs([]), baseOps)).rejects.toMatchObject({ code: 'FIREWALL_BLOCKED' })
    expect(spawnDsh).not.toHaveBeenCalled()

    const fakeChild = Object.assign(new EventEmitter(), { pid: 42424, stdout: new EventEmitter(), stderr: new EventEmitter() })
    const tsOps = {
      ...baseOps,
      spawnDsh: vi.fn(() => {
        queueMicrotask(() => fakeChild.stdout.emit('data', Buffer.from('Listening on http://127.0.0.1:3080/\n')))
        return { child: fakeChild, args: ['web', '--host', '127.0.0.1', '--port', '3080', '--no-open', '--trusted-host', 'pc.tailnet.ts.net', '--public-url', 'https://pc.tailnet.ts.net/'] }
      }),
    }
    const session = await startMobileWeb(parseCliArgs(['--tailscale-serve', 'pc.tailnet.ts.net']), tsOps)
    expect(tsOps.spawnDsh).toHaveBeenCalledWith(expect.objectContaining({ tailscaleServe: 'pc.tailnet.ts.net', host: '127.0.0.1' }))
    expect(session.targetUrl).toBe('https://pc.tailnet.ts.net/')
    await session.teardownAsync()
  })

  it('buffers stdout/stderr line-by-line for chunk-split ready URLs and ignores unrelated ports', async () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 42425,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    })
    const ops = {
      listNetworkInterfaces: () => ({
        'Wi-Fi': [{ address: '192.168.31.88', family: 'IPv4', internal: false, mac: 'ac:de:48:11:22:33' }],
      }),
      queryNicProfile: vi.fn(async () => ({ category: 'Private', interfaceAlias: 'Wi-Fi', interfaceIndex: 7 })),
      queryFirewallRules: vi.fn(async () => ({ allowed: true, reason: 'explicit_allow' })),
      detectConflictingDsh: vi.fn(async () => ({ hasConflict: false })),
      spawnDsh: vi.fn(() => {
        queueMicrotask(() => {
          // Unrelated URLs (docs, different port, prefix-colliding port 30800) MUST be ignored
          fakeChild.stderr.emit('data', Buffer.from('Docs: https://docs.example.com/start\n'))
          fakeChild.stdout.emit('data', Buffer.from('Health proxy: http://127.0.0.1:9999/health http://192.168.31.88:30800/\n'))
          // Target ready URL split mid-port and mid-path across multiple chunks
          fakeChild.stdout.emit('data', Buffer.from('Listening on http://192.168.31.88:30'))
          fakeChild.stdout.emit('data', Buffer.from('80/mobile'))
          fakeChild.stdout.emit('data', Buffer.from('/workspace?tab=board\r\n'))
        })
        return { child: fakeChild, args: ['web', '--host', '192.168.31.88', '--port', '3080', '--no-open'] }
      }),
      killProcessTree: vi.fn(async () => {}),
      killProcessTreeSync: vi.fn(),
      openBrowser: vi.fn(),
      getUserSid: vi.fn(async () => 'S-1-5-21-1'),
    }

    const session = await startMobileWeb(parseCliArgs(['--port', '3080']), ops)
    expect(session.targetUrl).toBe('http://192.168.31.88:3080/mobile/workspace?tab=board')
    expect(fakeChild.stdout.listenerCount('data')).toBe(0)
    expect(fakeChild.stderr.listenerCount('data')).toBe(0)
    await session.teardownAsync()
  })

  it('enforces Windows Firewall Block-overrides-Allow precedence and ignores unrelated app rules', () => {
    const unrelated = evaluateFirewallRules(
      [{ name: 'Game', enabled: true, direction: 1, protocol: 6, profiles: 2, localPorts: '*', applicationName: 'C:\\Game\\game.exe', action: 1 }],
      3080, 2, { firewallEnabled: true, defaultInboundAction: 0 },
    )
    expect(unrelated).toEqual({ allowed: false, reason: 'no_allow_rule' })

    const verdict = evaluateFirewallRules(
      [
        { name: 'Allow 3080', enabled: true, direction: 1, protocol: 6, profiles: 2, localPorts: '3080', action: 1 },
        { name: 'Block 3080-3090', enabled: true, direction: 1, protocol: 6, profiles: 2, localPorts: '3080-3090', action: 0 },
      ],
      3080, 2, { firewallEnabled: true, defaultInboundAction: 0 },
    )
    expect(verdict).toEqual({ allowed: false, reason: 'explicit_block', blockedByRule: 'Block 3080-3090' })
  })

  it('enforces in-memory QR server Host validation, TTL auto-destroy, and manual destroy', async () => {
    const qr = await createMemoryQrServer({ targetUrl: 'http://192.168.31.88:3080/', ttlMs: 30_000 })
    expect((await rawHttp(qr.port, `/qr/${qr.token}`, 'GET', { Host: 'attacker.invalid:3080' })).status).toBe(403)

    const ok = await rawHttp(qr.port, `/qr/${qr.token}`, 'GET', { Host: `127.0.0.1:${qr.port}` })
    expect(ok.status).toBe(200)
    expect(ok.headers['cache-control']).toBe('no-store')
    expect(String(ok.headers['content-security-policy'])).toContain("default-src 'none'")
    expect(ok.body.toString('utf8')).toContain("execCommand('copy')")

    expect((await rawHttp(qr.port, `/qr/${qr.token}/destroy`, 'POST', { Host: `127.0.0.1:${qr.port}` })).status).toBe(200)
    expect(qr.isDestroyed()).toBe(true)

    const ttlQr = await createMemoryQrServer({ targetUrl: 'http://192.168.31.88:3080/', ttlMs: 110 })
    await new Promise((r) => setTimeout(r, 220))
    expect(ttlQr.isDestroyed()).toBe(true)
  })
})
