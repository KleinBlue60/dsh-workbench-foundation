import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PreviewManager,
  TaskBoardStore,
  buildSandboxSecurityHeaders,
  createPreviewSandboxMiddleware,
  executeCliRunner,
  prepareShadowDshHome,
  resolvePreviewAccessUrl,
  rewriteUpstreamRedirectLocation,
  sanitizeSandboxSubpath,
  validateAndBuildCliArgv,
} from '../src/index.js'

const cleanupFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
    })
  })
}

function httpGetRaw(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function assertUnconditionalSandboxHeaders(headers: http.IncomingHttpHeaders, expectSvg = false): void {
  const csp = String(headers['content-security-policy'] ?? '')
  expect(csp).toContain('sandbox')
  expect(csp).not.toContain('allow-same-origin')
  expect(csp).not.toContain('allow-top-navigation')
  expect(csp).not.toContain('allow-popups')
  if (expectSvg) {
    expect(csp).not.toContain('allow-scripts')
    expect(csp).toContain("script-src 'none'")
  }
  expect(headers['x-content-type-options']).toBe('nosniff')
  expect(headers['referrer-policy']).toBe('no-referrer')
  expect(headers['cache-control']).toBe('no-store, no-transform')
  expect(headers['x-frame-options']).toBe('DENY')
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('webserver/request sandbox proxy & security headers', () => {
  it('blocks raw, 1x, and 2x encoded traversal, backslashes, null bytes, and external redirects', () => {
    expect(sanitizeSandboxSubpath('/assets/app.js')).toBe('/assets/app.js')
    expect(() => sanitizeSandboxSubpath('/../secret')).toThrow(/traversal/i)
    expect(() => sanitizeSandboxSubpath('/%2e%2e/secret')).toThrow(/traversal/i)
    expect(() => sanitizeSandboxSubpath('/%252e%252e%252fsecret')).toThrow(/traversal/i)
    expect(() => sanitizeSandboxSubpath('/a%5cb')).toThrow(/backslash/i)
    expect(() => sanitizeSandboxSubpath('/a%00b')).toThrow(/null/i)
    expect(() => sanitizeSandboxSubpath('//evil.com/x')).toThrow(/protocol-relative/i)

    const base = '/api/task-board/preview-sandbox/tok12345678901234'
    expect(rewriteUpstreamRedirectLocation('/dashboard?tab=1', 4321, base)).toBe(
      `${base}/dashboard?tab=1`,
    )
    expect(rewriteUpstreamRedirectLocation('http://127.0.0.1:4321/ok', 4321, base)).toBe(
      `${base}/ok`,
    )
    expect(rewriteUpstreamRedirectLocation('https://evil.com/phish', 4321, base)).toBeNull()
    expect(rewriteUpstreamRedirectLocation('javascript:alert(1)', 4321, base)).toBeNull()
    expect(rewriteUpstreamRedirectLocation('//evil.com/x', 4321, base)).toBeNull()
    expect(rewriteUpstreamRedirectLocation('http://127.0.0.1:9999/other', 4321, base)).toBeNull()

    const svgHeaders = buildSandboxSecurityHeaders({ contentType: 'image/svg+xml' })
    expect(svgHeaders['Content-Security-Policy']).toContain("script-src 'none'")
    expect(svgHeaders['Content-Security-Policy']).not.toContain('allow-scripts')
  })

  it('allows Origin: null, delegates non-sandbox routes, strips Cookie/Authorization/Set-Cookie, forces identity encoding, and blocks WS upgrades', async () => {
    let seenUpstreamHeaders: http.IncomingHttpHeaders = {}
    const { server: upstream, port: upstreamPort } = await startServer((req, res) => {
      seenUpstreamHeaders = req.headers
      if (req.url === '/redirect-good') {
        res.writeHead(302, { Location: '/after?x=1', 'Set-Cookie': 'leak=1; HttpOnly' })
        res.end('redirect')
        return
      }
      if (req.url === '/redirect-evil') {
        res.writeHead(302, { Location: 'https://evil.example/steal' })
        res.end('evil')
        return
      }
      if (req.url === '/icon.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Set-Cookie': 'svg=1' })
        res.end('<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'upstream_session=secret; Path=/',
        'Content-Encoding': 'identity',
      })
      res.end('<h1>hello sandbox</h1>')
    })
    cleanupFns.push(() => new Promise((r) => upstream.close(() => r())))

    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const proj = store.createProject({ name: 'p', rootPath: '/repo/p' })
    const task = store.createTask({ projectId: proj.id, title: 'Preview task' })
    const pm = new PreviewManager(store, { apiPrefix: '/api/task-board' })
    cleanupFns.push(async () => {
      await pm.stop()
      store.close()
    })

    const { capToken } = await pm.registerPreview({
      taskId: task.id,
      kind: 'web_app',
      port: upstreamPort,
      round: 2,
      artifactHash: 'abcdef123456',
    })

    const mw = createPreviewSandboxMiddleware({ previewManager: pm, apiPrefix: '/api/task-board' })
    let nextCalled = 0
    const { server: hostServer, port: hostPort } = await startServer((req, res) => {
      void mw(req, res, () => {
        nextCalled += 1
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'host gate' }))
      })
    })
    cleanupFns.push(() => new Promise((r) => hostServer.close(() => r())))

    // Non-sandbox path delegates to next()
    const controlRes = await httpGetRaw(hostPort, '/api/task-board/health')
    expect(controlRes.status).toBe(403)
    expect(nextCalled).toBe(1)

    // Sandbox request with Origin: null succeeds (never blocked by host 403 gate)
    const okRes = await httpGetRaw(hostPort, `/api/task-board/preview-sandbox/${capToken}/`, {
      Origin: 'null',
      Cookie: 'dsh_owner=supersecret',
      Authorization: 'Bearer topsecret',
      'Accept-Encoding': 'gzip, deflate, br',
    })
    expect(okRes.status).toBe(200)
    expect(okRes.body).toContain('hello sandbox')
    assertUnconditionalSandboxHeaders(okRes.headers)
    expect(okRes.headers['set-cookie']).toBeUndefined()
    expect(okRes.headers['content-encoding']).toBeUndefined()
    expect(okRes.headers['x-task-board-preview']).toBe('round=2; hash=abcdef; hmr=disabled')
    // Upstream request stripped auth & forced identity encoding
    expect(seenUpstreamHeaders.cookie).toBeUndefined()
    expect(seenUpstreamHeaders.authorization).toBeUndefined()
    expect(seenUpstreamHeaders['accept-encoding']).toBe('identity')

    // SVG disables scripts unconditionally
    const svgRes = await httpGetRaw(hostPort, `/api/task-board/preview-sandbox/${capToken}/icon.svg`)
    expect(svgRes.status).toBe(200)
    assertUnconditionalSandboxHeaders(svgRes.headers, true)
    expect(svgRes.headers['set-cookie']).toBeUndefined()

    // Safe 302 rewritten inside sandbox
    const redirOk = await httpGetRaw(hostPort, `/api/task-board/preview-sandbox/${capToken}/redirect-good`)
    expect(redirOk.status).toBe(302)
    expect(redirOk.headers.location).toBe(`/api/task-board/preview-sandbox/${capToken}/after?x=1`)
    expect(redirOk.headers['set-cookie']).toBeUndefined()
    assertUnconditionalSandboxHeaders(redirOk.headers)

    // Unsafe external 302 blocked with 502
    const redirEvil = await httpGetRaw(hostPort, `/api/task-board/preview-sandbox/${capToken}/redirect-evil`)
    expect(redirEvil.status).toBe(502)
    assertUnconditionalSandboxHeaders(redirEvil.headers)

    // Double-encoded path traversal blocked with 400
    const travRes = await httpGetRaw(
      hostPort,
      `/api/task-board/preview-sandbox/${capToken}/%252e%252e%252fetc/passwd`,
    )
    expect(travRes.status).toBe(400)
    assertUnconditionalSandboxHeaders(travRes.headers)

    // WebSocket Upgrade header rejected with 426
    const wsRes = await httpGetRaw(hostPort, `/api/task-board/preview-sandbox/${capToken}/hmr`, {
      Upgrade: 'websocket',
    })
    expect(wsRes.status).toBe(426)
    assertUnconditionalSandboxHeaders(wsRes.headers)
  })
})

describe('4 delivery formats & access URLs', () => {
  it('computes --public-url HTTPS and desktop s-<shortId>.localhost URLs with no HMR', () => {
    const info = resolvePreviewAccessUrl({
      previewId: 'prev_Ab12Cd34',
      capToken: 'tok_abc',
      apiPrefix: '/api/task-board',
      kind: 'web_app',
      round: 3,
      artifactHash: '9988776655',
      deviceTestTarget: 'both',
      publicUrl: 'https://preview.example.com/base',
      localPort: 3100,
      requestHost: '127.0.0.1:3100',
    })
    expect(info.url).toBe('https://preview.example.com/api/task-board/preview-sandbox/tok_abc/')
    expect(info.desktopSubdomainUrl).toBe(
      'http://s-ab12cd34.localhost:3100/api/task-board/preview-sandbox/tok_abc/',
    )
    expect(info.openTarget).toBe('_blank')
    expect(info.hmrEnabled).toBe(false)
    expect(info.banner).toBe('v3 · 998877 · 无热更新')

    // Non-loopback requestHost without publicUrl returns relative sandbox URL (never 127.0.0.1)
    const lanInfo = resolvePreviewAccessUrl({
      previewId: 'prev_Lan12345',
      capToken: 'tok_lan',
      apiPrefix: '/api/task-board',
      kind: 'web_app',
      round: 1,
      artifactHash: '112233',
      deviceTestTarget: 'mobile_only',
      localPort: 3080,
      requestHost: '100.64.0.9:3080',
    })
    expect(lanInfo.url).toBe('/api/task-board/preview-sandbox/tok_lan/')
    expect(lanInfo.desktopSubdomainUrl).toBeNull()
  })

  it('serves static web_app & doc_media (blocking symlink escape), prepares isolated shadow DSH_HOME, and runs cli_or_api safely', async () => {
    const dshHome = makeTempDir('tb-dsh-home-')
    const staticRoot = makeTempDir('tb-static-')
    const outsideDir = makeTempDir('tb-outside-')
    writeFileSync(join(staticRoot, 'index.html'), '<h1>static ok</h1>', 'utf8')
    writeFileSync(join(staticRoot, 'report.md'), '# Report\nhello', 'utf8')
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')

    // Create symlink/junction inside staticRoot pointing outside
    const escapeLink = join(staticRoot, 'escape')
    let symlinkCreated = false
    try {
      symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const proj = store.createProject({ name: 'deliv', rootPath: staticRoot })
    const task = store.createTask({ projectId: proj.id, title: 'Deliverables' })
    const pm = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })
    cleanupFns.push(async () => {
      await pm.stop()
      store.close()
    })

    const staticReg = await pm.registerPreview({ taskId: task.id, kind: 'web_app', staticDir: staticRoot })
    const docReg = await pm.registerPreview({ taskId: task.id, kind: 'doc_media', docRoot: staticRoot })

    const mw = createPreviewSandboxMiddleware({ previewManager: pm, apiPrefix: '/api/task-board' })
    const { server, port } = await startServer((req, res) => {
      void mw(req, res, () => {
        res.writeHead(404)
        res.end()
      })
    })
    cleanupFns.push(() => new Promise((r) => server.close(() => r())))

    const stRes = await httpGetRaw(port, `/api/task-board/preview-sandbox/${staticReg.capToken}/`)
    expect(stRes.status).toBe(200)
    expect(stRes.body).toContain('static ok')
    assertUnconditionalSandboxHeaders(stRes.headers)

    if (symlinkCreated) {
      const escRes = await httpGetRaw(
        port,
        `/api/task-board/preview-sandbox/${staticReg.capToken}/escape/secret.txt`,
      )
      expect(escRes.status).toBe(403)
      expect(escRes.body).not.toContain('TOP_SECRET')
    }

    const dlRes = await httpGetRaw(
      port,
      `/api/task-board/preview-sandbox/${docReg.capToken}/report.md?download=1`,
    )
    expect(dlRes.status).toBe(200)
    expect(dlRes.headers['content-disposition']).toContain('attachment;')
    assertUnconditionalSandboxHeaders(dlRes.headers)

    // dsh_plugin shadow DSH_HOME strips live model keys by default
    const shadow = prepareShadowDshHome('prev_shadow1', {
      dshHome,
      sourceEnv: {
        PATH: process.env.PATH ?? '',
        OPENAI_API_KEY: 'sk-should-not-leak',
        ANTHROPIC_API_KEY: 'sk-ant-should-not-leak',
        ELECTRON_RUN_AS_NODE: '1',
      },
    })
    expect(shadow.env.DSH_HOME).toBe(shadow.shadowDshHome)
    expect(shadow.env.OPENAI_API_KEY).toBeUndefined()
    expect(shadow.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(shadow.env.ELECTRON_RUN_AS_NODE).toBeUndefined()

    // cli_or_api schema validation + zero-arg + anti-shell-injection + redaction + truncation
    const zeroArg = validateAndBuildCliArgv({ title: 'Ping', fields: [] }, {})
    expect(zeroArg).toEqual([])
    expect(() =>
      validateAndBuildCliArgv(
        { title: 'Run', fields: [{ name: 'count', label: 'Count', type: 'number', min: 1, max: 5 }] },
        { count: 99 },
      ),
    ).toThrow(/<= 5/)

    const cliRes = await executeCliRunner({
      executable: process.execPath,
      baseArgs: [
        '-e',
        'console.log(JSON.stringify({args: process.argv.slice(1), secret: "sk-1234567890abcdef123456", pad: "x".repeat(3000)}))',
        '--',
      ],
      schema: {
        title: 'Echo',
        fields: [{ name: 'msg', label: 'Message', type: 'string', required: true }],
      },
      input: { msg: 'hello; echo INJECTED && whoami' },
      cwd: staticRoot,
      maxOutputBytes: 1024,
      envOptions: { sourceEnv: { PATH: process.env.PATH ?? '', DEEPSEEK_API_KEY: 'sk-leak' } },
    })
    expect(cliRes.ok).toBe(true)
    expect(cliRes.argv).toEqual(['--msg', 'hello; echo INJECTED && whoami'])
    expect(cliRes.truncated).toBe(true)
    expect(cliRes.stdout).toContain('[REDACTED_API_KEY]')
    expect(cliRes.stdout).not.toContain('sk-1234567890')

    // Timeout enforcement kills child
    const timeoutRes = await executeCliRunner({
      executable: process.execPath,
      baseArgs: ['-e', 'setTimeout(() => {}, 10000)'],
      schema: { title: 'Slow', fields: [] },
      cwd: staticRoot,
      timeoutMs: 600,
    })
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.timedOut).toBe(true)
    mkdirSync(join(dshHome, 'ok'), { recursive: true })
  })
})
