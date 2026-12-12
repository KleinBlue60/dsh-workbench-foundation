import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { createWorkbench } from '../src/bootstrap.js'
import { createFakeDshWebServer } from './helpers/dsh-webserver-mock.js'

async function getFreePort(): Promise<number> {
  return await new Promise((res, rej) => {
    const srv = net.createServer()
    srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number }
      srv.close(() => res(addr.port))
    })
  })
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms))
}

describe('Host Security & Reliability Baseline (RT-01..RT-03, RT-10, RT-14..RT-16, RT-31, RT-32)', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')

  it('RT-16 / RT-31 / RT-10 / RT-03: SHA-256 buildTag (including sub-chunks), /vendor no-cache, symlink escape block, CSP frame-ancestors, and keep-alive stop', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'wb-b3-cache-'))
    const entryDir = join(tmpDir, 'entry-bundle')
    mkdirSync(entryDir, { recursive: true })
    const configPath = join(tmpDir, 'workbench.yml')
    const dbPath = join(tmpDir, 'workbench.db')
    const clientFile = join(entryDir, 'fake-client.js')
    const subChunkFile = join(entryDir, 'chunk-a.js')
    const outsideSecret = join(tmpDir, 'secret-outside.txt')
    writeFileSync(clientFile, 'export default () => 1\n', 'utf8')
    writeFileSync(subChunkFile, 'export const v = 1\n', 'utf8')
    writeFileSync(outsideSecret, 'TOP_SECRET_DO_NOT_LEAK\n', 'utf8')
    writeFileSync(configPath, yaml.dump({ plugins: [] }), 'utf8')

    // Attempt to create a symlink inside entryDir pointing outside entryDir (RT-31)
    let symlinkCreated = false
    const escapeLink = join(entryDir, 'escape.js')
    try {
      symlinkSync(outsideSecret, escapeLink, 'file')
      symlinkCreated = true
    } catch {
      // On Windows without Developer Mode, symlinkSync may require elevation; lexical + encoded tests still run
    }

    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot,
      configPath,
      dbPath,
      watchServerFiles: false,
    })

    try {
      await wb.ctx.pluginManager.mountInlinePlugin('cache-test-plugin', {
        name: 'cache-test-plugin',
        inject: ['workbench'],
        apply(ctx) {
          ctx.workbench.addEntry({ dev: clientFile, prod: clientFile })
        },
      })

      const entry1 = wb.ctx.workbench.listEntries().find((e) => e.pluginName === 'cache-test-plugin')
      expect(entry1).toBeTruthy()
      // RT-16: SHA-256 12-hex content buildTag
      expect(entry1!.url).toMatch(/^\/entries\/[^/]+\/fake-client\.js\?v=\d+&b=[a-f0-9]{12}$/)

      const res1 = await fetch(`${wb.baseUrl}${entry1!.url}`)
      expect(res1.status).toBe(200)
      expect(res1.headers.get('cache-control')).toBe('no-cache, must-revalidate')

      // RT-16: Mutating SAME-LENGTH content with SAME mtime MUST still change SHA-256 buildTag
      const prevBuildTag = new URL(`${wb.baseUrl}${entry1!.url}`).searchParams.get('b')
      const fixedTime = new Date(1700000000000)
      utimesSync(clientFile, fixedTime, fixedTime)
      writeFileSync(clientFile, 'export default () => 2\n', 'utf8')
      utimesSync(clientFile, fixedTime, fixedTime)

      await wb.ctx.pluginManager.mountInlinePlugin('cache-test-plugin-v2', {
        name: 'cache-test-plugin-v2',
        inject: ['workbench'],
        apply(ctx) {
          ctx.workbench.addEntry({ dev: clientFile, prod: clientFile })
        },
      })
      const entry2 = wb.ctx.workbench.listEntries().find((e) => e.pluginName === 'cache-test-plugin-v2')
      const buildTag2 = new URL(`${wb.baseUrl}${entry2!.url}`).searchParams.get('b')
      expect(buildTag2).toBeTruthy()
      expect(buildTag2).not.toBe(prevBuildTag)

      // RT-16: Mutating ONLY a dynamic sub-chunk file MUST also change buildTag
      writeFileSync(subChunkFile, 'export const v = 2\n', 'utf8')
      await wb.ctx.pluginManager.mountInlinePlugin('cache-test-plugin-v3', {
        name: 'cache-test-plugin-v3',
        inject: ['workbench'],
        apply(ctx) {
          ctx.workbench.addEntry({ dev: clientFile, prod: clientFile })
        },
      })
      const entry3 = wb.ctx.workbench.listEntries().find((e) => e.pluginName === 'cache-test-plugin-v3')
      const buildTag3 = new URL(`${wb.baseUrl}${entry3!.url}`).searchParams.get('b')
      expect(buildTag3).toBeTruthy()
      expect(buildTag3).not.toBe(buildTag2)

      // RT-31: Raw URL-encoded traversal MUST be blocked with 403 (use http.get to avoid WHATWG URL client normalization)
      const encodedStatus = await new Promise<number>((resStatus, rejStatus) => {
        const req = http.get(
          {
            host: '127.0.0.1',
            port: wb.port,
            path: `/entries/${entry1!.id}/%2e%2e/secret-outside.txt`,
          },
          (resp) => {
            resp.resume()
            resStatus(resp.statusCode || 0)
          },
        )
        req.on('error', rejStatus)
      })
      expect(encodedStatus).toBe(403)

      // RT-31: Symlink pointing outside entryDir MUST be blocked with 403
      if (symlinkCreated) {
        const symlinkRes = await fetch(`${wb.baseUrl}/entries/${entry1!.id}/escape.js`)
        expect(symlinkRes.status).toBe(403)
      }

      // RT-10 + RT-16: Root HTML has CSP frame-ancestors & /vendor/vue.js has no-cache
      const webDistIndex = resolve(workspaceRoot, 'packages/web/dist/index.html')
      if (existsSync(webDistIndex)) {
        const htmlRes = await fetch(`${wb.baseUrl}/`)
        expect(htmlRes.status).toBe(200)
        const csp = htmlRes.headers.get('content-security-policy') || ''
        expect(csp).toContain('frame-ancestors')
        expect(htmlRes.headers.get('set-cookie') || '').toContain('SameSite=Strict')

        const vendorRes = await fetch(`${wb.baseUrl}/vendor/vue.js`)
        expect(vendorRes.status).toBe(200)
        expect(vendorRes.headers.get('cache-control')).toBe('no-cache, must-revalidate')
      }

      // RT-03: Hold an open HTTP keep-alive connection and verify wb.stop() finishes swiftly (< 2s)
      const keepAliveAgent = new http.Agent({ keepAlive: true })
      await new Promise<void>((res, rej) => {
        const req = http.get(`${wb.baseUrl}/api/health`, { agent: keepAliveAgent }, (resp) => {
          resp.resume()
          resp.on('end', () => res())
        })
        req.on('error', rej)
      })
      const stopStart = Date.now()
      await wb.stop()
      expect(Date.now() - stopStart).toBeLessThan(2500)
      keepAliveAgent.destroy()
    } finally {
      await wb.stop().catch(() => {})
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('RT-15: embed-proxy skips 204/304 injection, avoids <header> false match, and rewrites WS Host + X-Workbench-Token', async () => {
    const proxyMod = await import(
      pathToFileURL(resolve(workspaceRoot, 'packages/dsh-bridge/embed-proxy.js')).href
    )

    // 1. <header> MUST NOT be matched as <head>
    const headerOnly = '<header class="top">hello</header><main>body</main>'
    const injectedHeader = proxyMod.injectTheme(headerOnly)
    expect(injectedHeader.startsWith('<script>')).toBe(true)
    expect(injectedHeader).toContain('<header class="top">hello</header>')
    expect(injectedHeader).not.toMatch(/<header[^>]*><script>/)

    // Real <head> IS matched cleanly
    const realHead = '<!doctype html><html><head lang="zh"><title>T</title></head><body></body></html>'
    const injectedReal = proxyMod.injectTheme(realHead)
    expect(injectedReal).toMatch(/<head lang="zh"><script>/)

    // 2. serializeRequest rewrites Host to upstream and attaches X-Workbench-Token
    const serialized = proxyMod.serializeRequest(
      {
        method: 'GET',
        url: '/ws',
        rawHeaders: ['Host', '127.0.0.1:3091', 'Upgrade', 'websocket', 'Connection', 'Upgrade'],
      },
      '127.0.0.1',
      3090,
      'secret-ipc-token-123',
    )
    expect(serialized).toContain('Host: 127.0.0.1:3090\r\n')
    expect(serialized).not.toContain('Host: 127.0.0.1:3091')
    expect(serialized).toContain('X-Workbench-Token: secret-ipc-token-123\r\n')

    // 3. Upstream 204 / 304 responses MUST NOT get theme script injected
    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/no-content') {
        res.writeHead(204, { 'content-type': 'text/html; charset=utf-8' })
        res.end()
        return
      }
      if (req.url === '/not-modified') {
        res.writeHead(304, { 'content-type': 'text/html; charset=utf-8' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><head></head><body>ok</body></html>')
    })
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', () => r()))
    const upstreamPort = (upstreamServer.address() as { port: number }).port
    const proxyPort = await getFreePort()
    const proxyResult = await proxyMod.createEmbedProxy({
      listenHost: '127.0.0.1',
      listenPort: proxyPort,
      upstreamHost: '127.0.0.1',
      upstreamPort,
      themeSync: true,
      getAuthToken: () => 'tok-test',
    })
    expect(proxyResult.ok).toBe(true)

    try {
      const res204 = await fetch(`http://127.0.0.1:${proxyPort}/no-content`)
      expect(res204.status).toBe(204)
      expect(await res204.text()).toBe('')

      const res304 = await fetch(`http://127.0.0.1:${proxyPort}/not-modified`)
      expect(res304.status).toBe(304)
      expect(await res304.text()).toBe('')

      // 4. Upstream WS close MUST tear down client socket promptly
      let seenUpstreamToken = ''
      upstreamServer.on('upgrade', (req, upSock) => {
        seenUpstreamToken = String(req.headers['x-workbench-token'] || '')
        upSock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        setTimeout(() => upSock.destroy(), 50)
      })
      const clientClosed = await new Promise<boolean>((resolveClose) => {
        const wsSock = net.connect(proxyPort, '127.0.0.1', () => {
          wsSock.write(
            `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
          )
        })
        wsSock.resume()
        const timer = setTimeout(() => {
          wsSock.destroy()
          resolveClose(false)
        }, 1500)
        wsSock.on('close', () => {
          clearTimeout(timer)
          resolveClose(true)
        })
        wsSock.on('error', () => {})
      })
      expect(seenUpstreamToken).toBe('tok-test')
      expect(clientClosed).toBe(true)
    } finally {
      proxyResult.server.close()
      await new Promise<void>((r) => upstreamServer.close(() => r()))
    }
  })

  it(
    'RT-01 / RT-02 / RT-03 / RT-14: manages real cli.js via dsh-bridge with CSRF guard, IPC shutdown + grandchild cleanup, 409 on external restart, and fast-fail',
    async () => {
      const cliDist = resolve(workspaceRoot, 'packages/kernel/dist/cli.js')
      expect(existsSync(cliDist)).toBe(true)

      const tmpDir = mkdtempSync(join(tmpdir(), 'wb-b3-bridge-'))
      const configPath = join(tmpDir, 'workbench.yml')
      const dbPath = join(tmpDir, 'workbench.db')
      const heartbeatFile = join(tmpDir, 'grandchild-heartbeat.log')
      const cliShimPath = join(tmpDir, 'cli-shim.mjs')
      const helperPluginDir = join(tmpDir, 'heartbeat-plugin')
      const heartbeatScript = join(tmpDir, 'grandchild.mjs')

      writeFileSync(
        heartbeatScript,
        `import { appendFileSync } from 'node:fs'
const target = process.argv[2]
const beat = () => { try { appendFileSync(target, process.pid + ':' + Date.now() + '\\n') } catch {} }
beat()
setInterval(beat, 150)
`,
        'utf8',
      )

      mkdirSync(helperPluginDir, { recursive: true })
      writeFileSync(
        join(helperPluginDir, 'package.json'),
        JSON.stringify({ name: 'wb-b3-heartbeat-plugin', type: 'module', main: './index.js' }),
        'utf8',
      )
      writeFileSync(
        join(helperPluginDir, 'index.js'),
        `import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
export const name = 'wb-b3-heartbeat-plugin'
export function apply(ctx) {
  const proc = spawn(process.execPath, [${JSON.stringify(heartbeatScript)}, ${JSON.stringify(heartbeatFile)}], { windowsHide: true, stdio: 'ignore' })
  ctx.effect(() => () => {
    try { appendFileSync(${JSON.stringify(heartbeatFile)}, 'DISPOSED:' + proc.pid + '\\n') } catch {}
    try { proc.kill('SIGKILL') } catch {}
  }, 'heartbeat-grandchild.cleanup')
}
`,
        'utf8',
      )

      writeFileSync(
        configPath,
        yaml.dump({
          plugins: [
            {
              id: 'wb-b3-heartbeat',
              package: helperPluginDir,
              enabled: true,
              config: {},
            },
          ],
        }),
        'utf8',
      )

      writeFileSync(
        cliShimPath,
        `process.argv.push('--config', ${JSON.stringify(configPath)}, '--db', ${JSON.stringify(dbPath)})
await import(${JSON.stringify(pathToFileURL(cliDist).href)})
`,
        'utf8',
      )

      const basePort = await getFreePort()
      const embedPort = await getFreePort()
      const bridgeMod = await import(
        pathToFileURL(resolve(workspaceRoot, 'packages/dsh-bridge/index.js')).href
      )

      const makeFakeCtx = async () => {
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
        return { ctx, routes: webSrv.routes, baseUrl: webSrv.baseUrl, origin: webSrv.origin, disposers }
      }

      const mainBridge = await makeFakeCtx()

      try {
        bridgeMod.apply(mainBridge.ctx, {
          host: '127.0.0.1',
          port: basePort,
          embedPort,
          cliPath: cliShimPath,
          autoStart: true,
          embedProxy: true,
          themeSync: true,
          startupTimeoutMs: 15000,
        })

        const statusSpec = mainBridge.routes.get('/workbench-bridge/status')
        const restartSpec = mainBridge.routes.get('/workbench-bridge/restart')
        const slotsSpec = mainBridge.routes.get('/workbench-bridge/slots')
        expect(statusSpec).toBeTruthy()
        expect(restartSpec).toBeTruthy()
        expect(slotsSpec?.kind).toBe('prefix')
        expect(slotsSpec?.path).toBe('/workbench-bridge/slots')

        let st: any = null
        for (let i = 0; i < 60; i += 1) {
          const res = await fetch(`${mainBridge.baseUrl}/workbench-bridge/status`)
          st = await res.json()
          if (st.running && st.phase === 'ready') break
          await sleep(250)
        }
        expect(st?.running).toBe(true)
        expect(st?.mode).toBe('managed')
        expect(st?.frameUrl).toBe(`http://127.0.0.1:${embedPort}/`)
        expect(st?.themeSync).toBe(true)
        // Security check: launch token must NEVER leak in publicStatus
        expect(JSON.stringify(st)).not.toContain('token')
        const pid1 = st.pid
        expect(typeof pid1).toBe('number')

        await sleep(450)
        expect(existsSync(heartbeatFile)).toBe(true)
        const lines1 = readFileSync(heartbeatFile, 'utf8').trim().split(/\r?\n/).filter(Boolean)
        expect(lines1.length).toBeGreaterThanOrEqual(2)
        const gcPid1 = lines1[lines1.length - 1]!.split(':')[0]!

        // Verify embed-proxy HEAD skips HTML script injection & GET preserves system theme in script
        const headRes = await fetch(`http://127.0.0.1:${embedPort}/`, { method: 'HEAD' })
        expect(headRes.status).toBe(200)
        const getHtml = await (await fetch(`http://127.0.0.1:${embedPort}/?theme=system`)).text()
        expect(getHtml).toContain("mode==='system'?'system'")

        // GET /workbench-bridge/restart -> 405 (real Node HTTP req/res contract)
        const badMethodRes = await fetch(`${mainBridge.baseUrl}/workbench-bridge/restart`, {
          method: 'GET',
        })
        expect(badMethodRes.status).toBe(405)
        expect(badMethodRes.headers.get('allow')).toBe('POST')

        // RT-01: POST /workbench-bridge/restart WITHOUT X-Workbench-Bridge: 1 -> 403 CSRF block
        const noCsrfRes = await fetch(`${mainBridge.baseUrl}/workbench-bridge/restart`, {
          method: 'POST',
        })
        expect(noCsrfRes.status).toBe(403)

        // RT-01: POST with cross-site Origin -> 403 CSRF block
        const evilOriginRes = await fetch(`${mainBridge.baseUrl}/workbench-bridge/restart`, {
          method: 'POST',
          headers: {
            'X-Workbench-Bridge': '1',
            Origin: 'https://evil.example',
          },
        })
        expect(evilOriginRes.status).toBe(403)

        // RT-01: Valid POST with X-Workbench-Bridge: 1 + same-origin -> 200 restart
        const restartRes = await fetch(`${mainBridge.baseUrl}/workbench-bridge/restart`, {
          method: 'POST',
          headers: {
            'X-Workbench-Bridge': '1',
            Origin: mainBridge.origin,
            'Sec-Fetch-Site': 'same-origin',
          },
        })
        expect(restartRes.status).toBe(200)
        const restartJson = (await restartRes.json()) as any
        expect(restartJson.restarted).toBe(true)
        expect(restartJson.running).toBe(true)
        expect(restartJson.pid).not.toBe(pid1)
        expect(restartJson.frameUrl).toBe(`http://127.0.0.1:${embedPort}/`)
        expect(restartJson.themeSync).toBe(true)

        const rawRightAfterRestart = readFileSync(heartbeatFile, 'utf8')
        expect(rawRightAfterRestart).toContain(`DISPOSED:${gcPid1}`)
        const countRightAfterRestart = rawRightAfterRestart
          .trim()
          .split(/\r?\n/)
          .filter(Boolean).length
        await sleep(500)
        const linesAfterRestart = readFileSync(heartbeatFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
        const newlyAdded = linesAfterRestart.slice(countRightAfterRestart)
        expect(newlyAdded.length).toBeGreaterThanOrEqual(1)
        expect(newlyAdded.every((l) => l.split(':')[0] !== gcPid1)).toBe(true)

        // RT-14: A second bridge adopting the running workbench as `external` MUST return 409 on restart
        // and use same-origin frameUrl directly (no unauthenticated embed-proxy WS 403 loop).
        const externalBridge = await makeFakeCtx()
        try {
          bridgeMod.apply(externalBridge.ctx, {
            host: '127.0.0.1',
            port: basePort,
            cliPath: cliShimPath,
            autoStart: false,
            embedProxy: true,
          })
          let extSt: any = null
          for (let i = 0; i < 30; i += 1) {
            extSt = await (await fetch(`${externalBridge.baseUrl}/workbench-bridge/status`)).json()
            if (extSt.phase === 'ready') break
            await sleep(100)
          }
          expect(extSt?.mode).toBe('external')
          expect(extSt?.embedPort).toBeNull()
          expect(extSt?.frameUrl).toBe(`http://127.0.0.1:${basePort}/`)
          const extRestartRes = await fetch(`${externalBridge.baseUrl}/workbench-bridge/restart`, {
            method: 'POST',
            headers: { 'X-Workbench-Bridge': '1' },
          })
          expect(extRestartRes.status).toBe(409)
          const extRestartJson = (await extRestartRes.json()) as any
          expect(extRestartJson.restarted).toBe(false)
          expect(extRestartJson.reason).toBe('external-not-managed')
        } finally {
          for (const d of [...externalBridge.disposers].reverse()) await Promise.resolve(d()).catch(() => {})
        }

        // Dispose main bridge -> must await graceful IPC shutdown and terminate the new grandchild too
        for (const dispose of [...mainBridge.disposers].reverse()) {
          await dispose()
        }
        const countAfterDispose = readFileSync(heartbeatFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean).length
        await sleep(500)
        const countLater = readFileSync(heartbeatFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean).length
        expect(countLater).toBe(countAfterDispose)

        // Fast-fail test: CLI script that exits immediately with code 42 must NOT wait 25s
        const crashScript = join(tmpDir, 'crash-cli.mjs')
        writeFileSync(crashScript, 'process.exit(42)\n', 'utf8')
        const crashPort = await getFreePort()
        const crashBridge = await makeFakeCtx()
        try {
          const t0 = Date.now()
          bridgeMod.apply(crashBridge.ctx, {
            host: '127.0.0.1',
            port: crashPort,
            cliPath: crashScript,
            autoStart: true,
            embedProxy: false,
            startupTimeoutMs: 25000,
          })
          let crashStatus: any = null
          for (let i = 0; i < 40; i += 1) {
            crashStatus = await (await fetch(`${crashBridge.baseUrl}/workbench-bridge/status`)).json()
            if (crashStatus.phase === 'error') break
            await sleep(100)
          }
          const elapsed = Date.now() - t0
          expect(crashStatus?.phase).toBe('error')
          expect(crashStatus?.error).toContain('42')
          expect(elapsed).toBeLessThan(6000)
        } finally {
          for (const d of [...crashBridge.disposers].reverse()) await Promise.resolve(d()).catch(() => {})
        }
      } finally {
        for (const d of [...mainBridge.disposers].reverse()) {
          try {
            await d()
          } catch {}
        }
        rmSync(tmpDir, { recursive: true, force: true })
      }
    },
    35000,
  )

  it(
    'preserves /plugins/harness-compare?embed=1&theme=dark&workspaceId=... across direct visit and F5 reload in headless Chromium (via HttpOnly SameSite=Strict session cookie, no URL token)',
    async () => {
      const browserCandidates = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      ]
      const browserExe = browserCandidates.find((p) => existsSync(p))
      const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
      if (!browserExe || !existsSync(webIndexHtml)) return

      const tmpDir = mkdtempSync(join(tmpdir(), 'wb-b3-router-'))
      const configPath = join(tmpDir, 'workbench.yml')
      const dbPath = join(tmpDir, 'workbench.db')
      const userDataDir = join(tmpDir, 'edge-profile')
      writeFileSync(
        configPath,
        yaml.dump({
          plugins: [
            {
              id: 'harness-compare',
              package: '@workbench/plugin-harness-compare',
              enabled: true,
              config: {
                defaultEngine: 'api-harness',
                defaultIsolationMode: 'read-only',
                dshCommand: 'dsh',
                runTimeoutSec: 30,
                maxColumns: 4,
                autoCleanupTempWorktrees: true,
              },
            },
          ],
        }),
        'utf8',
      )

      const wb = await createWorkbench({
        host: '127.0.0.1',
        port: 0,
        mode: 'prod',
        workspaceRoot,
        configPath,
        dbPath,
        watchServerFiles: false,
      })

      const edgeProc = spawn(
        browserExe,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--no-first-run',
          '--no-default-browser-check',
          '--remote-debugging-port=0',
          `--user-data-dir=${userDataDir}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      )

      try {
        const wsEndpoint = await new Promise<string>((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timed out waiting for DevTools WS')), 10000)
          let errText = ''
          edgeProc.stderr?.on('data', (chunk) => {
            errText += String(chunk)
            const m = /DevTools listening on (ws:\/\/[^\r\n]+)/.exec(errText)
            if (m?.[1]) {
              clearTimeout(timer)
              res(m[1])
            }
          })
          edgeProc.on('exit', (c) => {
            clearTimeout(timer)
            rej(new Error(`Browser exited early (${c})`))
          })
        })

        const dbgUrl = new URL(wsEndpoint)
        const targets = (await (await fetch(`http://${dbgUrl.host}/json/list`)).json()) as Array<{
          type: string
          webSocketDebuggerUrl?: string
        }>
        const pageWsUrl = targets.find((t) => t.type === 'page')?.webSocketDebuggerUrl
        expect(pageWsUrl).toBeTruthy()

        const cdp = new WebSocket(pageWsUrl!)
        let cdpSeq = 0
        const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
        cdp.addEventListener('message', (ev) => {
          const msg = JSON.parse(String(ev.data)) as any
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const p = pending.get(msg.id)!
            pending.delete(msg.id)
            if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'))
            else p.res(msg.result)
          }
        })
        await new Promise<void>((res, rej) => {
          cdp.addEventListener('open', () => res(), { once: true })
          cdp.addEventListener('error', () => rej(new Error('CDP WS error')), { once: true })
        })

        const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
          const id = ++cdpSeq
          return new Promise<any>((res, rej) => {
            pending.set(id, { res, rej })
            cdp.send(JSON.stringify({ id, method, params }))
          })
        }
        const evalJs = async <T = any>(expression: string): Promise<T> => {
          const out = await sendCdp('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
          })
          return out?.result?.value as T
        }

        const targetUrl = `${wb.baseUrl}/plugins/harness-compare?embed=1&theme=dark&workspaceId=ws_refresh_test`
        await sendCdp('Page.enable')
        await sendCdp('Page.navigate', { url: targetUrl })

        let mounted = false
        for (let i = 0; i < 60; i += 1) {
          mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-arena-root'))`)
          if (mounted) break
          await sleep(100)
        }
        if (!mounted) {
          const diag = await evalJs<string>(
            `JSON.stringify({ href: location.href, text: document.body?.innerText?.slice(0, 400), html: document.body?.innerHTML?.slice(0, 400) })`,
          )
          throw new Error(`Expected .hc-arena-root to mount; diagnostics=${diag}`)
        }
        expect(mounted).toBe(true)
        const loc1 = await evalJs<{ pathname: string; search: string }>(
          `({ pathname: location.pathname, search: location.search })`,
        )
        expect(loc1.pathname).toBe('/plugins/harness-compare')
        expect(loc1.search).toContain('embed=1')
        expect(loc1.search).toContain('theme=dark')
        expect(loc1.search).toContain('workspaceId=ws_refresh_test')

        // RT-13: Standalone tab with ?embed=1 (NOT in iframe) MUST NOT show kernel restart button
        const hasRestartBtnInTab = await evalJs<boolean>(
          `Boolean(document.querySelector('button[title="重启工作台基座内核"]'))`,
        )
        expect(hasRestartBtnInTab).toBe(false)

        // Real F5 reload (Page.reload) must stay on /plugins/harness-compare with all query params!
        await sendCdp('Page.reload', { ignoreCache: true })
        await sleep(300)
        let remounted = false
        for (let i = 0; i < 60; i += 1) {
          remounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-arena-root'))`)
          if (remounted) break
          await sleep(100)
        }
        expect(remounted).toBe(true)
        const loc2 = await evalJs<{ pathname: string; search: string }>(
          `({ pathname: location.pathname, search: location.search })`,
        )
        expect(loc2.pathname).toBe('/plugins/harness-compare')
        expect(loc2.search).toContain('embed=1')
        expect(loc2.search).toContain('workspaceId=ws_refresh_test')

        // Unknown plugin path shows PluginPendingView not-found message after grace timer without redirecting
        await sendCdp('Page.navigate', { url: `${wb.baseUrl}/plugins/non-existent-plugin-xyz` })
        let notFoundShown = false
        for (let i = 0; i < 40; i += 1) {
          notFoundShown = await evalJs<boolean>(
            `Boolean(document.querySelector('.dsh-plugin-pending')?.textContent?.includes('未找到插件页面'))`,
          )
          if (notFoundShown) break
          await sleep(150)
        }
        expect(notFoundShown).toBe(true)
        const loc3 = await evalJs<string>(`location.pathname`)
        expect(loc3).toBe('/plugins/non-existent-plugin-xyz')

        // Non-plugin unknown route redirects to '/'
        await sendCdp('Page.navigate', { url: `${wb.baseUrl}/some-random-typo-route` })
        let redirectedHome = false
        for (let i = 0; i < 30; i += 1) {
          redirectedHome = (await evalJs<string>(`location.pathname`)) === '/'
          if (redirectedHome) break
          await sleep(100)
        }
        expect(redirectedHome).toBe(true)

        cdp.close()
      } finally {
        try {
          edgeProc.kill('SIGKILL')
        } catch {}
        await wb.stop()
        await sleep(250)
        try {
          rmSync(tmpDir, { recursive: true, force: true })
        } catch {}
      }
    },
    30000,
  )
})
