import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { createFakeDshWebServer } from './helpers/dsh-webserver-mock.js'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

async function getFreePort(): Promise<number> {
  return await new Promise((res, rej) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? rej(err) : res(port)))
    })
    srv.on('error', rej)
  })
}

async function makeBridgeHarness() {
  const webSrv = await createFakeDshWebServer()
  const disposers: Array<() => any> = [() => webSrv.close()]
  const ctx = {
    effect(fn: () => any) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {}
    },
    inject(_deps: string[], fn: (scoped: any) => void) {
      fn({
        effect(inner: () => any) {
          const cleanup = inner()
          if (typeof cleanup === 'function') disposers.push(cleanup)
          return () => {}
        },
        webServer: {
          register: (spec: any) => webSrv.register(spec),
        },
      })
    },
    logger() {
      return { info() {}, warn() {}, error() {} }
    },
  }
  return {
    ctx,
    baseUrl: webSrv.baseUrl,
    dispose: async () => {
      for (const d of [...disposers].reverse()) {
        await d()
      }
    },
  }
}

describe('Bridge Resilience: Crash Auto-Recovery, External Takeover & Port Fallback', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void>> = []

  afterAll(async () => {
    for (const fn of cleanups.reverse()) {
      await fn().catch(() => {})
    }
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it(
    'auto-recovers a crashed managed kernel, falls back when port+1 is occupied, and promotes offline external mode to managed',
    async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'wb-resilience-'))
      tempDirs.push(tmpDir)

      const shimPath = join(tmpDir, 'resilient-cli.mjs')
      writeFileSync(
        shimPath,
        `
import http from 'node:http'
const args = process.argv.slice(2)
const portIdx = args.indexOf('--port')
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3090
const token = 'a'.repeat(64)
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, mode: 'prod', port, ts: Date.now() }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<html><head><title>DSH Workbench</title></head><body>ok</body></html>')
})
srv.listen(port, '127.0.0.1', () => {
  process.send?.({ type: 'workbench:ready', host: '127.0.0.1', port, token })
})
const shutdown = () => { srv.closeIdleConnections?.(); srv.close(() => process.exit(0)) }
process.on('message', (m) => { if (m && m.type === 'workbench:shutdown') shutdown() })
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
`,
        'utf8',
      )

      // Reserve basePort and occupy basePort + 1 to force embed-proxy ephemeral port fallback
      const basePort = await getFreePort()
      const blocker = http.createServer((_, res) => res.end('busy'))
      let blockerBound = false
      await new Promise<void>((res) => {
        blocker.once('error', () => res())
        blocker.listen(basePort + 1, '127.0.0.1', () => {
          blockerBound = true
          res()
        })
      })
      if (blockerBound) {
        cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())))
      }

      const bridgeMod = await import(
        pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/index.js')).href
      )

      // 1. Managed bridge starts with ephemeral embed-proxy fallback when basePort+1 is busy
      const primary = await makeBridgeHarness()
      cleanups.push(() => primary.dispose())

      bridgeMod.apply(primary.ctx, {
        host: '127.0.0.1',
        port: basePort,
        cliPath: shimPath,
        autoStart: true,
        embedProxy: true,
        themeSync: true,
        crashRestartBaseMs: 120,
        healthCheckMs: 250,
      })

      let st1: any = null
      for (let i = 0; i < 60; i += 1) {
        st1 = await (await fetch(`${primary.baseUrl}/workbench-bridge/status`)).json()
        if (st1.running && st1.phase === 'ready') break
        await sleep(100)
      }
      expect(st1?.mode).toBe('managed')
      expect(st1?.running).toBe(true)
      expect(typeof st1?.embedPort).toBe('number')
      if (blockerBound) {
        expect(st1.embedPort).not.toBe(basePort + 1)
      }
      const pid1 = st1.pid as number
      expect(typeof pid1).toBe('number')

      // 2. Simulate unexpected kernel crash -> Watchdog must auto-recover with a new PID
      process.kill(pid1)
      let stRecovered: any = null
      for (let i = 0; i < 80; i += 1) {
        stRecovered = await (await fetch(`${primary.baseUrl}/workbench-bridge/status`)).json()
        if (stRecovered.running && stRecovered.phase === 'ready' && stRecovered.pid !== pid1) break
        await sleep(100)
      }
      expect(stRecovered?.mode).toBe('managed')
      expect(stRecovered?.running).toBe(true)
      expect(stRecovered?.phase).toBe('ready')
      expect(stRecovered?.pid).not.toBe(pid1)

      // 3. Secondary bridge adopts as `external` (direct same-origin, no embed-proxy 403 loop)
      const secondary = await makeBridgeHarness()
      cleanups.push(() => secondary.dispose())
      bridgeMod.apply(secondary.ctx, {
        host: '127.0.0.1',
        port: basePort,
        cliPath: shimPath,
        autoStart: true,
        embedProxy: true,
        healthCheckMs: 250,
        crashRestartBaseMs: 120,
      })

      let extSt: any = null
      for (let i = 0; i < 40; i += 1) {
        extSt = await (await fetch(`${secondary.baseUrl}/workbench-bridge/status`)).json()
        if (extSt.running && extSt.phase === 'ready') break
        await sleep(100)
      }
      expect(extSt?.mode).toBe('external')
      expect(extSt?.embedPort).toBeNull()
      expect(extSt?.frameUrl).toBe(`http://127.0.0.1:${basePort}/`)

      // 4. Stop primary bridge (killing the external kernel) -> secondary MUST auto-promote to managed!
      await primary.dispose()
      let promoted: any = null
      for (let i = 0; i < 80; i += 1) {
        promoted = await (await fetch(`${secondary.baseUrl}/workbench-bridge/status`)).json()
        if (promoted.mode === 'managed' && promoted.running && promoted.phase === 'ready') break
        await sleep(100)
      }
      expect(promoted?.mode).toBe('managed')
      expect(promoted?.running).toBe(true)
      expect(promoted?.phase).toBe('ready')
      expect(typeof promoted?.embedPort).toBe('number')

      await secondary.dispose()
    },
    30000,
  )

  it(
    'retries multi-attempt crash recovery across startup failures and stops at MAX_AUTO_RECOVERIES (5)',
    async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'wb-recovery-cap-'))
      tempDirs.push(tmpDir)
      const { readFileSync } = await import('node:fs')

      const countFileA = join(tmpDir, 'count-a.txt')
      const shimPathA = join(tmpDir, 'flaky-recover-cli.mjs')
      // Spawn 1: stays healthy until killed. Spawns 2-3: crash during startup. Spawn 4: stays healthy.
      writeFileSync(
        shimPathA,
        `
import { readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
let n = 0
try { n = Number(readFileSync(${JSON.stringify(countFileA)}, 'utf8')) || 0 } catch {}
n += 1
writeFileSync(${JSON.stringify(countFileA)}, String(n), 'utf8')
if (n === 2 || n === 3) process.exit(10 + n)
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, mode: 'prod', port, ts: Date.now() }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('ok')
})
srv.listen(port, '127.0.0.1')
const shutdown = () => { srv.closeIdleConnections?.(); srv.close(() => process.exit(0)) }
process.on('message', (m) => { if (m && m.type === 'workbench:shutdown') shutdown() })
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
`,
        'utf8',
      )

      const bridgeMod = await import(
        pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/index.js')).href
      )
      const portA = await getFreePort()
      const hA = await makeBridgeHarness()
      cleanups.push(() => hA.dispose())
      bridgeMod.apply(hA.ctx, {
        host: '127.0.0.1',
        port: portA,
        cliPath: shimPathA,
        autoStart: true,
        embedProxy: false,
        crashRestartBaseMs: 50,
        startupTimeoutMs: 5000,
      })

      let stA1: any = null
      for (let i = 0; i < 60; i += 1) {
        stA1 = await (await fetch(`${hA.baseUrl}/workbench-bridge/status`)).json()
        if (stA1.running && stA1.phase === 'ready') break
        await sleep(100)
      }
      expect(stA1?.running).toBe(true)
      process.kill(stA1.pid)

      let stA: any = null
      for (let i = 0; i < 80; i += 1) {
        stA = await (await fetch(`${hA.baseUrl}/workbench-bridge/status`)).json()
        let spawns = 0
        try { spawns = Number(readFileSync(countFileA, 'utf8')) || 0 } catch {}
        if (spawns >= 4 && stA.running && stA.phase === 'ready') break
        await sleep(100)
      }
      expect(Number(readFileSync(countFileA, 'utf8'))).toBe(4)
      expect(stA?.mode).toBe('managed')
      expect(stA?.running).toBe(true)
      expect(stA?.phase).toBe('ready')
      await hA.dispose()

      // Cap test: initial run succeeds then is killed; all 5 recovery attempts fail during startup -> phase='error'
      const countFileB = join(tmpDir, 'count-b.txt')
      const shimPathB = join(tmpDir, 'always-fail-recover-cli.mjs')
      writeFileSync(
        shimPathB,
        `
import { readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
let n = 0
try { n = Number(readFileSync(${JSON.stringify(countFileB)}, 'utf8')) || 0 } catch {}
n += 1
writeFileSync(${JSON.stringify(countFileB)}, String(n), 'utf8')
if (n > 1) process.exit(42)
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, mode: 'prod', port, ts: Date.now() }))
})
srv.listen(port, '127.0.0.1')
const shutdown = () => { srv.closeIdleConnections?.(); srv.close(() => process.exit(0)) }
process.on('message', (m) => { if (m && m.type === 'workbench:shutdown') shutdown() })
`,
        'utf8',
      )

      const portB = await getFreePort()
      const hB = await makeBridgeHarness()
      cleanups.push(() => hB.dispose())
      bridgeMod.apply(hB.ctx, {
        host: '127.0.0.1',
        port: portB,
        cliPath: shimPathB,
        autoStart: true,
        embedProxy: false,
        crashRestartBaseMs: 50,
        startupTimeoutMs: 5000,
      })

      let stB1: any = null
      for (let i = 0; i < 60; i += 1) {
        stB1 = await (await fetch(`${hB.baseUrl}/workbench-bridge/status`)).json()
        if (stB1.running && stB1.phase === 'ready') break
        await sleep(100)
      }
      expect(stB1?.running).toBe(true)
      process.kill(stB1.pid)

      let stB: any = null
      for (let i = 0; i < 80; i += 1) {
        stB = await (await fetch(`${hB.baseUrl}/workbench-bridge/status`)).json()
        if (stB.phase === 'error' && stB.mode === 'crashed') break
        await sleep(100)
      }
      expect(stB?.phase).toBe('error')
      expect(stB?.mode).toBe('crashed')
      expect(stB?.running).toBe(false)
      expect(Number(readFileSync(countFileB, 'utf8'))).toBe(6)
      await sleep(500)
      expect(Number(readFileSync(countFileB, 'utf8'))).toBe(6)
      await hB.dispose()
    },
    30000,
  )
})
