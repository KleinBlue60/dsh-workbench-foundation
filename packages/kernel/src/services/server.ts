import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, normalize, relative, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { getRequestListener } from '@hono/node-server'
import { Context, Service } from 'cordis'
import { Hono, type Context as HonoContext } from 'hono'
import { WebSocketServer, type WebSocket } from 'ws'
import type { ViteDevServer } from 'vite'
import './auth-pairing.js'

declare module 'cordis' {
  interface Context {
    server: ServerService
  }
}

export interface ServerConfig {
  host: string
  port: number
  mode: 'dev' | 'prod'
  workspaceRoot: string
  webRoot: string
  webDistDir: string
}

export type DynamicRouteHandler = (c: HonoContext) => Response | Promise<Response>

interface RegisteredRoute {
  id: number
  pluginName: string
  method: string
  pattern: string
  handler: DynamicRouteHandler
}

export type WsConnectionHandler = (socket: WebSocket, req: IncomingMessage) => void

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
}

function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const normPattern = pattern.startsWith('/') ? pattern : `/${pattern}`
  const pParts = normPattern.split('/').filter(Boolean)
  const aParts = pathname.split('/').filter(Boolean)

  const params: Record<string, string> = {}
  for (let i = 0; i < pParts.length; i++) {
    const seg = pParts[i]!
    if (seg === '*') {
      params['*'] = aParts.slice(i).join('/')
      return params
    }
    const actual = aParts[i]
    if (actual === undefined) return null
    if (seg.startsWith(':')) {
      try {
        params[seg.slice(1)] = decodeURIComponent(actual)
      } catch {
        return null
      }
    } else if (seg !== actual) {
      return null
    }
  }
  return aParts.length === pParts.length ? params : null
}

function decodeRelPath(rawRelPath: string): string | null {
  if (rawRelPath.includes('\0')) return null
  const segments = rawRelPath.split('/')
  const decoded: string[] = []
  for (const seg of segments) {
    if (!seg) continue
    let val: string
    try {
      val = decodeURIComponent(seg)
    } catch {
      return null
    }
    if (val.includes('\0') || val.includes('/') || val.includes('\\') || val === '..') {
      return null
    }
    decoded.push(val)
  }
  return decoded.join('/')
}

/**
 * RT-31: Safe path join with URL-decoded segment validation and realpathSync
 * symlink escape check.
 */
function safeResolveStaticPath(
  rootDir: string,
  rawRelPath: string,
): { status: 'ok'; filePath: string } | { status: 'forbidden' } | { status: 'not_found' } {
  const decodedRel = decodeRelPath(rawRelPath)
  if (decodedRel === null) return { status: 'forbidden' }

  const cleanRel = normalize(decodedRel).replace(/^([/\\])+/, '')
  const absRoot = resolve(rootDir)
  const lexicalTarget = resolve(absRoot, cleanRel)
  if (lexicalTarget !== absRoot && !lexicalTarget.startsWith(absRoot + sep)) {
    return { status: 'forbidden' }
  }
  if (!existsSync(lexicalTarget)) {
    return { status: 'not_found' }
  }

  try {
    const realRoot = realpathSync(absRoot)
    const realTarget = realpathSync(lexicalTarget)
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
      return { status: 'forbidden' }
    }
    const stat = statSync(realTarget)
    if (!stat.isFile()) return { status: 'not_found' }
    return { status: 'ok', filePath: realTarget }
  } catch {
    return { status: 'forbidden' }
  }
}

function serveStaticFile(
  filePath: string,
  options?: { cacheControl?: string; extraHeaders?: Record<string, string> },
): Response | null {
  if (!existsSync(filePath)) return null
  const stat = statSync(filePath)
  if (!stat.isFile()) return null
  const ext = extname(filePath).toLowerCase()
  const mime = MIME_TYPES[ext] ?? 'application/octet-stream'
  const content = readFileSync(filePath)
  const headers: Record<string, string> = {
    'Content-Type': mime,
    'Cache-Control': options?.cacheControl ?? (ext === '.html' ? 'no-cache' : 'public, max-age=300'),
    ...(options?.extraHeaders ?? {}),
  }
  return new Response(content, {
    status: 200,
    headers,
  })
}

export class ServerService extends Service {
  static inject = ['authPairing']

  readonly app: Hono
  readonly config: ServerConfig
  private httpServer?: HttpServer
  private wss?: WebSocketServer
  private hostBridgeWss?: WebSocketServer
  private vite?: ViteDevServer
  private routes = new Map<number, RegisteredRoute>()
  private entryDirs = new Map<string, string>()
  private wsHandlers = new Set<WsConnectionHandler>()
  private hostBridgeHandlers = new Set<WsConnectionHandler>()
  private routeSeq = 0
  private _actualPort: number
  private spaRegistered = false

  constructor(ctx: Context, config: ServerConfig) {
    super(ctx, 'server')
    this.config = config
    this._actualPort = config.port
    this.app = new Hono()
    this.setupCoreRoutes()

    ctx.effect(() => () => this.stop(), 'server.stop()')
  }

  get actualPort(): number {
    return this._actualPort
  }

  get baseUrl(): string {
    return `http://${this.config.host}:${this._actualPort}`
  }

  private setupCoreRoutes() {
    // Enforce comp-auth-pairing on all API & MCP endpoints
    this.app.use('/api/*', async (c, next) => {
      const url = new URL(c.req.url)
      const isHealth = url.pathname === '/api/health' && c.req.method.toUpperCase() === 'GET'
      const check = this.ctx.authPairing.verifyRequest({
        url,
        headers: c.req.raw.headers,
        serverPort: this._actualPort,
        requireToken: !isHealth,
      })
      if (!check.ok) {
        return c.json(
          { ok: false, error: { code: check.code, message: check.message } },
          check.status ?? 401,
        )
      }
      await next()
    })

    this.app.use('/mcp', async (c, next) => {
      const check = this.ctx.authPairing.verifyRequest({
        url: new URL(c.req.url),
        headers: c.req.raw.headers,
        serverPort: this._actualPort,
        requireToken: true,
      })
      if (!check.ok) {
        return c.json(
          { ok: false, error: { code: check.code, message: check.message } },
          check.status ?? 401,
        )
      }
      await next()
    })

    this.app.use('/mcp/*', async (c, next) => {
      const check = this.ctx.authPairing.verifyRequest({
        url: new URL(c.req.url),
        headers: c.req.raw.headers,
        serverPort: this._actualPort,
        requireToken: true,
      })
      if (!check.ok) {
        return c.json(
          { ok: false, error: { code: check.code, message: check.message } },
          check.status ?? 401,
        )
      }
      await next()
    })

    this.app.get('/api/health', (c) => {
      return c.json({
        ok: true,
        mode: this.config.mode,
        port: this._actualPort,
        ts: Date.now(),
      })
    })

    // Dynamic reversible plugin routes
    this.app.all('/api/plugins/*', async (c) => {
      const reqMethod = c.req.method.toUpperCase()
      const pathname = new URL(c.req.url).pathname

      for (const route of this.routes.values()) {
        if (route.method !== 'ALL' && route.method !== reqMethod) continue
        const params = matchPath(route.pattern, pathname)
        if (!params) continue
        return await route.handler(c)
      }
      return c.json({ ok: false, error: 'Plugin route not found', path: pathname }, 404)
    })

    // Production static plugin client bundles under /entries/:entryId/*
    // RT-31: Decode segments + realpathSync symlink containment check
    this.app.get('/entries/:entryId/*', (c) => {
      const entryId = c.req.param('entryId')
      const dir = this.entryDirs.get(entryId)
      if (!dir) {
        return c.json({ ok: false, error: `Entry "${entryId}" not found` }, 404)
      }
      const urlPath = new URL(c.req.url).pathname
      const prefix = `/entries/${entryId}/`
      const rel = urlPath.startsWith(prefix) ? urlPath.slice(prefix.length) : 'index.js'
      const resolved = safeResolveStaticPath(dir, rel || 'index.js')
      if (resolved.status === 'forbidden') return c.text('Forbidden', 403)
      if (resolved.status === 'not_found') return c.text('Not Found', 404)
      const res = serveStaticFile(resolved.filePath, {
        cacheControl: 'no-cache, must-revalidate',
      })
      if (!res) return c.text('Not Found', 404)
      return res
    })
  }

  private htmlSecurityHeaders(c: HonoContext): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Security-Policy': this.ctx.authPairing.buildCspFrameAncestorsHeader(),
    }
    // Issue HttpOnly SameSite=Strict session cookie on safe document GET requests
    // so local standalone views authenticate /ws without putting launch tokens in URL queries.
    const secFetchSite = c.req.header('sec-fetch-site')?.toLowerCase()
    if (secFetchSite !== 'cross-site') {
      headers['Set-Cookie'] = this.ctx.authPairing.buildSessionCookieHeader()
    }
    return headers
  }

  private registerSpaFallback() {
    if (this.spaRegistered || this.config.mode !== 'prod') return
    this.spaRegistered = true
    this.app.get('*', async (c, next) => {
      const url = new URL(c.req.url)
      const pathname = url.pathname
      if (
        pathname.startsWith('/api/') ||
        pathname.startsWith('/entries/') ||
        pathname === '/mcp' ||
        pathname.startsWith('/mcp/')
      ) {
        return await next()
      }

      if (this.ctx.authPairing.hasForbiddenQueryToken(url)) {
        return c.text('Authentication token is forbidden in URL query strings.', 400)
      }

      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
      const resolved = safeResolveStaticPath(this.config.webDistDir, relPath)
      if (resolved.status === 'forbidden') {
        return c.text('Forbidden', 403)
      }
      if (resolved.status === 'ok') {
        const ext = extname(resolved.filePath).toLowerCase()
        // RT-16: /vendor/*.js has stable importmap filenames -> must never be cached stale
        const isVendorAsset = pathname.startsWith('/vendor/')
        const cacheControl =
          isVendorAsset || ext === '.html' ? 'no-cache, must-revalidate' : undefined
        const extraHeaders = ext === '.html' ? this.htmlSecurityHeaders(c) : undefined
        const staticRes = serveStaticFile(resolved.filePath, { cacheControl, extraHeaders })
        if (staticRes) return staticRes
      }

      const indexResolved = safeResolveStaticPath(this.config.webDistDir, 'index.html')
      if (indexResolved.status === 'ok') {
        const indexRes = serveStaticFile(indexResolved.filePath, {
          cacheControl: 'no-cache, must-revalidate',
          extraHeaders: this.htmlSecurityHeaders(c),
        })
        if (indexRes) return indexRes
      }
      return c.text('Web UI not built. Run `pnpm build` first.', 503)
    })
  }

  /**
   * Register a dynamic HTTP route bound to the calling plugin's Fiber lifecycle.
   * Accepts full path (`/api/plugins/...`) or relative plugin sub-path.
   */
  route(method: string, pattern: string, handler: DynamicRouteHandler): () => void {
    const callerFiber = this.ctx.fiber
    const pluginName = callerFiber.name || 'root'
    const normalizedMethod = method.toUpperCase()
    const fullPattern = pattern.startsWith('/api/plugins/')
      ? pattern
      : `/api/plugins/${pluginName.replace(/^@/, '').replace(/\//g, '-')}${pattern.startsWith('/') ? pattern : `/${pattern}`}`

    return this.ctx.effect(() => {
      const id = ++this.routeSeq
      this.routes.set(id, {
        id,
        pluginName,
        method: normalizedMethod,
        pattern: fullPattern,
        handler,
      })
      return () => {
        this.routes.delete(id)
      }
    }, `server.route(${normalizedMethod} ${fullPattern})`)
  }

  getRoutesByPlugin(pluginName: string): string[] {
    const out: string[] = []
    for (const r of this.routes.values()) {
      if (r.pluginName === pluginName) {
        out.push(`${r.method} ${r.pattern}`)
      }
    }
    return out
  }

  mountEntryDir(entryId: string, dirPath: string): () => void {
    return this.ctx.effect(() => {
      this.entryDirs.set(entryId, dirPath)
      return () => {
        this.entryDirs.delete(entryId)
      }
    }, `server.mountEntryDir(${entryId})`)
  }

  onWsConnection(handler: WsConnectionHandler): () => void {
    return this.ctx.effect(() => {
      this.wsHandlers.add(handler)
      return () => {
        this.wsHandlers.delete(handler)
      }
    }, 'server.onWsConnection()')
  }

  onHostBridgeConnection(handler: WsConnectionHandler): () => void {
    return this.ctx.effect(() => {
      this.hostBridgeHandlers.add(handler)
      return () => {
        this.hostBridgeHandlers.delete(handler)
      }
    }, 'server.onHostBridgeConnection()')
  }

  private createAuthenticatedWss(handlers: Set<WsConnectionHandler>): WebSocketServer {
    const wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => {
        if (protocols.has('workbench.v1')) return 'workbench.v1'
        for (const p of protocols) {
          if (!p.startsWith('wb-token.')) return p
        }
        return [...protocols][0] ?? false
      },
    })
    wss.on('connection', (socket, req) => {
      for (const handler of handlers) {
        handler(socket, req)
      }
    })
    return wss
  }

  private handleAuthenticatedUpgrade(
    wss: WebSocketServer | undefined,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const auth = this.ctx.authPairing.verifyNodeIncomingMessage(req, this._actualPort)
    if (!auth.ok) {
      const status = auth.status ?? 401
      const reason = status === 400 ? 'Bad Request' : status === 403 ? 'Forbidden' : 'Unauthorized'
      socket.write(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${auth.message || reason}`,
      )
      socket.destroy()
      return
    }
    wss?.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  }

  private async closeWss(wss: WebSocketServer | undefined): Promise<void> {
    if (!wss) return
    for (const client of wss.clients) {
      try {
        client.close()
      } catch {
        // ignore
      }
    }
    await new Promise<void>((r) => wss.close(() => r()))
  }

  async start(): Promise<void> {
    if (this.httpServer) return

    this.registerSpaFallback()
    const honoListener = getRequestListener(this.app.fetch)

    this.httpServer = createHttpServer((req, res) => {
      const reqUrl = req.url || '/'
      // RT-31: Reject raw path traversal / encoded separator attempts on /entries/ before WHATWG URL normalization
      if (reqUrl.startsWith('/entries/')) {
        const rawPath = reqUrl.split('?')[0] || ''
        if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)|%2f|%5c|\\/i.test(rawPath)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('Forbidden')
          return
        }
      }
      const isMcp = reqUrl === '/mcp' || reqUrl.startsWith('/mcp?') || reqUrl.startsWith('/mcp/')
      if (
        reqUrl.startsWith('/api/') ||
        reqUrl.startsWith('/entries/') ||
        isMcp ||
        !this.vite
      ) {
        void honoListener(req, res)
        return
      }
      // RT-10 + local session cookie on Vite dev HTML responses
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase()
      const accept = String(req.headers.accept || '')
      if (req.method === 'GET' && accept.includes('text/html')) {
        res.setHeader('Content-Security-Policy', this.ctx.authPairing.buildCspFrameAncestorsHeader())
        if (secFetchSite !== 'cross-site') {
          res.setHeader('Set-Cookie', this.ctx.authPairing.buildSessionCookieHeader())
        }
      }
      this.vite.middlewares(req, res, () => {
        void honoListener(req, res)
      })
    })
    // Allow long-lived SSE streams (e.g. /api/slots/events) beyond Node's 5-minute default timeout;
    // stop() still drains sockets via closeIdleConnections()/closeAllConnections().
    this.httpServer.requestTimeout = 0

    this.wss = this.createAuthenticatedWss(this.wsHandlers)
    this.hostBridgeWss = this.createAuthenticatedWss(this.hostBridgeHandlers)

    this.httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      try {
        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
        if (url.pathname === '/ws') {
          this.handleAuthenticatedUpgrade(this.wss, req, socket, head)
        } else if (url.pathname === '/host-bridge') {
          this.handleAuthenticatedUpgrade(this.hostBridgeWss, req, socket, head)
        }
        // Other upgrade requests (e.g. Vite HMR) are handled by Vite's own upgrade listener
      } catch {
        socket.destroy()
      }
    })

    if (this.config.mode === 'dev') {
      const { createServer: createViteServer } = await import('vite')
      const relFromRoot = relative(this.config.workspaceRoot, this.config.webRoot)
      this.vite = await createViteServer({
        root: this.config.webRoot,
        appType: 'spa',
        server: {
          middlewareMode: true,
          hmr: { server: this.httpServer },
          fs: {
            allow: [
              this.config.workspaceRoot,
              ...(relFromRoot.startsWith('..') ? [this.config.webRoot] : []),
            ],
          },
        },
      })
    }

    await new Promise<void>((resolveStart, rejectStart) => {
      const srv = this.httpServer!
      srv.once('error', rejectStart)
      srv.listen(this.config.port, this.config.host, () => {
        srv.off('error', rejectStart)
        const addr = srv.address()
        if (addr && typeof addr === 'object') {
          this._actualPort = addr.port
        }
        resolveStart()
      })
    })
  }

  async stop(): Promise<void> {
    await this.closeWss(this.wss)
    this.wss = undefined
    await this.closeWss(this.hostBridgeWss)
    this.hostBridgeWss = undefined
    if (this.vite) {
      await this.vite.close()
      this.vite = undefined
    }
    if (this.httpServer) {
      const srv = this.httpServer
      this.httpServer = undefined
      await new Promise<void>((r) => {
        srv.close(() => r())
        // RT-03: Drain HTTP keep-alive connections so graceful shutdown never stalls
        srv.closeIdleConnections?.()
        srv.closeAllConnections?.()
      })
    }
  }
}
