import http, { type IncomingMessage, type ServerResponse } from 'node:http'

export interface DshWebRouteSpec {
  kind: 'exact' | 'prefix'
  path: string
  resource?: () => Response | Promise<Response>
  handler?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface FakeDshWebServer {
  baseUrl: string
  origin: string
  routes: Map<string, DshWebRouteSpec>
  register: (spec: DshWebRouteSpec) => () => void
  close: () => Promise<void>
}

/**
 * Faithful Node HTTP implementation of DSH's `webServer.register(...)` contract:
 * - `kind: 'prefix'` paths MUST NOT have a trailing slash (mirrors real DSH router behavior).
 * - `resource` returns a Fetch `Response`.
 * - `handler` receives real Node `(IncomingMessage, ServerResponse)` and MUST write via `res`.
 */
export async function createFakeDshWebServer(): Promise<FakeDshWebServer> {
  const routes = new Map<string, DshWebRouteSpec>()

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`).pathname
    let matched: DshWebRouteSpec | undefined
    for (const spec of routes.values()) {
      if (spec.kind === 'exact' && pathname === spec.path) {
        matched = spec
        break
      }
      if (
        spec.kind === 'prefix' &&
        !spec.path.endsWith('/') &&
        (pathname === spec.path || pathname.startsWith(`${spec.path}/`))
      ) {
        matched = spec
        break
      }
    }

    if (!matched) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
      return
    }

    try {
      if (typeof matched.resource === 'function') {
        const webResp = await matched.resource()
        const body = Buffer.from(await webResp.arrayBuffer())
        const headers: Record<string, string> = {}
        webResp.headers.forEach((v, k) => {
          headers[k] = v
        })
        res.writeHead(webResp.status, headers)
        res.end(body)
        return
      }
      if (typeof matched.handler === 'function') {
        await matched.handler(req, res)
        return
      }
      res.writeHead(500)
      res.end('Route has neither resource nor handler')
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(err instanceof Error ? err.message : String(err))
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const origin = `http://127.0.0.1:${port}`

  return {
    baseUrl: origin,
    origin,
    routes,
    register(spec: DshWebRouteSpec) {
      if (spec.kind === 'prefix' && spec.path.endsWith('/')) {
        throw new Error(`DSH prefix route "${spec.path}" must not end with a trailing slash`)
      }
      routes.set(spec.path, spec)
      return () => {
        if (routes.get(spec.path) === spec) {
          routes.delete(spec.path)
        }
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
        server.closeAllConnections?.()
      }),
  }
}
