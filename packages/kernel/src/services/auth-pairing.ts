import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    authPairing: AuthPairingService
  }
}

export interface AuthPairingConfig {
  /** Optional explicit 256-bit launch token; generated randomly if omitted. */
  launchToken?: string
  /** Additional allowed browser origins (e.g. embed-proxy origin). */
  allowedOrigins?: string[]
  /** Allowed CSP frame-ancestors list for local embedding. */
  frameAncestors?: string[]
}

export interface AuthCheckResult {
  ok: boolean
  status?: 400 | 401 | 403
  code?: 'TOKEN_IN_QUERY_FORBIDDEN' | 'ORIGIN_FORBIDDEN' | 'CROSS_SITE_FORBIDDEN' | 'UNAUTHORIZED'
  message?: string
  matchedSubprotocol?: string
}

const FORBIDDEN_QUERY_KEYS = ['token', 'access_token', 'auth', 'authToken', 'launchToken', 'wb_token']
const AUTH_COOKIE_NAME = 'wb_auth'
const WS_TOKEN_SUBPROTOCOL_PREFIX = 'wb-token.'

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!cookieHeader) return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) out[key] = val
  }
  return out
}

function getHeader(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined
  }
  const direct = headers[name.toLowerCase()] ?? headers[name]
  if (Array.isArray(direct)) return direct[0]
  return direct
}

export class AuthPairingService extends Service {
  private readonly token: string
  private readonly tokenBuf: Buffer
  private readonly allowedOrigins: Set<string>
  private readonly frameAncestors: string[]

  constructor(ctx: Context, config: AuthPairingConfig = {}) {
    super(ctx, 'authPairing')
    const raw =
      config.launchToken?.trim() ||
      process.env.WORKBENCH_LAUNCH_TOKEN?.trim() ||
      randomBytes(32).toString('hex')
    this.token = raw
    this.tokenBuf = Buffer.from(raw, 'utf8')
    this.allowedOrigins = new Set((config.allowedOrigins ?? []).map((o) => o.toLowerCase()))
    this.frameAncestors = config.frameAncestors ?? [
      "'self'",
      'http://127.0.0.1:*',
      'http://localhost:*',
      'http://[::1]:*',
      'app:',
      'dsh:',
    ]
  }

  /** One-time 256-bit launch token (passed over IPC to host bridge, NEVER in URL queries). */
  get launchToken(): string {
    return this.token
  }

  get cookieName(): string {
    return AUTH_COOKIE_NAME
  }

  addAllowedOrigin(origin: string): void {
    if (origin) this.allowedOrigins.add(origin.toLowerCase())
  }

  buildSessionCookieHeader(): string {
    return `${AUTH_COOKIE_NAME}=${this.token}; HttpOnly; SameSite=Strict; Path=/`
  }

  buildCspFrameAncestorsHeader(): string {
    return `frame-ancestors ${this.frameAncestors.join(' ')}`
  }

  isTokenValid(candidate: string | undefined): boolean {
    if (!candidate) return false
    const candBuf = Buffer.from(candidate, 'utf8')
    if (candBuf.length !== this.tokenBuf.length) return false
    try {
      return timingSafeEqual(candBuf, this.tokenBuf)
    } catch {
      return false
    }
  }

  hasForbiddenQueryToken(url: URL): boolean {
    for (const key of FORBIDDEN_QUERY_KEYS) {
      if (url.searchParams.has(key)) return true
    }
    return false
  }

  private isExactAllowedOrigin(origin: string, serverPort: number): boolean {
    const lower = origin.toLowerCase()
    if (this.allowedOrigins.has(lower)) return true
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      if (!isLoopbackHost(parsed.hostname)) return false
      const originPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
      return originPort === serverPort
    } catch {
      return false
    }
  }

  private isLoopbackOrigin(origin: string): boolean {
    try {
      const parsed = new URL(origin)
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        isLoopbackHost(parsed.hostname)
      )
    } catch {
      return false
    }
  }

  private extractHeaderToken(
    headers: Headers | Record<string, string | string[] | undefined>,
  ): { token?: string; fromExplicitHeader: boolean; matchedSubprotocol?: string } {
    const authHeader = getHeader(headers, 'authorization')
    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      const bearer = authHeader.replace(/^Bearer\s+/i, '').trim()
      if (bearer) return { token: bearer, fromExplicitHeader: true }
    }

    const xToken = getHeader(headers, 'x-workbench-token')?.trim()
    if (xToken) return { token: xToken, fromExplicitHeader: true }

    const wsProtoHeader = getHeader(headers, 'sec-websocket-protocol')
    if (wsProtoHeader) {
      const protos = wsProtoHeader
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
      for (const proto of protos) {
        if (proto.startsWith(WS_TOKEN_SUBPROTOCOL_PREFIX)) {
          const candidate = proto.slice(WS_TOKEN_SUBPROTOCOL_PREFIX.length)
          if (candidate) {
            return {
              token: candidate,
              fromExplicitHeader: true,
              matchedSubprotocol: protos.find((p) => !p.startsWith(WS_TOKEN_SUBPROTOCOL_PREFIX)) ?? proto,
            }
          }
        }
      }
    }

    const cookies = parseCookies(getHeader(headers, 'cookie'))
    if (cookies[AUTH_COOKIE_NAME]) {
      return { token: cookies[AUTH_COOKIE_NAME], fromExplicitHeader: false }
    }

    return { fromExplicitHeader: false }
  }

  verifyRequest(input: {
    url: URL
    headers: Headers | Record<string, string | string[] | undefined>
    serverPort: number
    requireToken?: boolean
  }): AuthCheckResult {
    if (this.hasForbiddenQueryToken(input.url)) {
      return {
        ok: false,
        status: 400,
        code: 'TOKEN_IN_QUERY_FORBIDDEN',
        message: 'Authentication tokens are forbidden in URL query strings; use Authorization or X-Workbench-Token header.',
      }
    }

    const secFetchSite = getHeader(input.headers, 'sec-fetch-site')?.toLowerCase()
    const origin = getHeader(input.headers, 'origin')
    const extracted = this.extractHeaderToken(input.headers)
    const tokenValid = this.isTokenValid(extracted.token)

    if (secFetchSite === 'cross-site') {
      return {
        ok: false,
        status: 403,
        code: 'CROSS_SITE_FORBIDDEN',
        message: 'Cross-site requests to local workbench kernel are forbidden.',
      }
    }

    if (origin) {
      const exactAllowed = this.isExactAllowedOrigin(origin, input.serverPort)
      // Allow loopback origin on a different local port (e.g. embed-proxy) ONLY when accompanied
      // by an explicit valid header token injected by the trusted local bridge proxy.
      const proxiedLoopback =
        this.isLoopbackOrigin(origin) && extracted.fromExplicitHeader && tokenValid

      if (!exactAllowed && !proxiedLoopback) {
        return {
          ok: false,
          status: 403,
          code: 'ORIGIN_FORBIDDEN',
          message: `Origin "${origin}" is not allowed to access the workbench kernel.`,
        }
      }
    }

    if (input.requireToken !== false) {
      if (!tokenValid) {
        return {
          ok: false,
          status: 401,
          code: 'UNAUTHORIZED',
          message: 'Missing or invalid workbench launch token.',
        }
      }
      // Cookie auth is only valid for same-origin/none navigation, never cross-origin
      if (!extracted.fromExplicitHeader && secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return {
          ok: false,
          status: 403,
          code: 'CROSS_SITE_FORBIDDEN',
          message: 'Cookie authentication requires same-origin context.',
        }
      }
    }

    return { ok: true, matchedSubprotocol: extracted.matchedSubprotocol }
  }

  verifyNodeIncomingMessage(req: IncomingMessage, serverPort: number): AuthCheckResult {
    const url = new URL(req.url || '/', `http://${req.headers.host || `127.0.0.1:${serverPort}`}`)
    return this.verifyRequest({
      url,
      headers: req.headers,
      serverPort,
      requireToken: true,
    })
  }
}
