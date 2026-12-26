import { createReadStream } from 'node:fs'
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename } from 'node:path'
import {
  buildSafeContentDisposition,
  resolveSafeStaticFile,
} from './preview-deliverables.js'
import type { PreviewManager } from './preview-manager.js'
import { BoardDomainError, type PreviewRegistrationDetail } from './types.js'

const DEFAULT_SANDBOX_CSP = [
  'sandbox allow-scripts allow-forms allow-downloads',
  "default-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob: data:",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join('; ')

const SVG_SANDBOX_CSP = [
  'sandbox',
  "default-src 'none'",
  "img-src 'self' data:",
  "style-src 'unsafe-inline'",
  "script-src 'none'",
  "frame-ancestors 'none'",
].join('; ')

const STRIPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'x-task-board-agent-token',
  'host',
  'origin',
  'referer',
  'connection',
  'upgrade',
  'keep-alive',
  'transfer-encoding',
  'te',
  'accept-encoding',
])

const UPSTREAM_PROXY_TIMEOUT_MS = 15_000

const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'www-authenticate',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'cache-control',
  'cross-origin-resource-policy',
  'access-control-allow-origin',
  'access-control-allow-credentials',
])

export interface SandboxSecurityHeaderOptions {
  contentType?: string
  requestPath?: string
  round?: number
  artifactHash?: string | null
}

/**
 * Unconditional security headers applied to every response from `/preview-sandbox/<capToken>/*`.
 * - Forces `sandbox` CSP WITHOUT `allow-same-origin`, `allow-top-navigation*`, or `allow-popups*`.
 * - Disables scripts unconditionally on SVG responses.
 * - Forces `Cache-Control: no-store, no-transform` to prevent outer gzip middleware corruption
 *   on DSH `0.3.0-rc.1` (`dsh-host-webserver`).
 */
export function buildSandboxSecurityHeaders(
  options: SandboxSecurityHeaderOptions = {},
): Record<string, string> {
  const ct = (options.contentType ?? '').toLowerCase()
  const pathLower = (options.requestPath ?? '').toLowerCase()
  const isSvg = ct.includes('image/svg') || pathLower.endsWith('.svg') || pathLower.endsWith('.svgz')
  const round = options.round ?? 1
  const hashShort = (options.artifactHash ?? 'pending').slice(0, 6)

  return {
    'Content-Security-Policy': isSvg ? SVG_SANDBOX_CSP : DEFAULT_SANDBOX_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store, no-transform',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Task-Board-Preview': `round=${round}; hash=${hashShort}; hmr=disabled`,
  }
}

function assertSinglePathSafe(candidate: string, label: string): void {
  if (candidate.includes('\0')) {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', `Null byte rejected (${label})`, 400)
  }
  if (candidate.includes('\\')) {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', `Backslash rejected (${label})`, 400)
  }
  if (candidate.startsWith('//')) {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', `Protocol-relative path rejected (${label})`, 400)
  }
  const segments = candidate.split('/')
  if (segments.some((seg) => seg === '..')) {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', `Path traversal rejected (${label})`, 400)
  }
}

/**
 * Validates a preview sandbox subpath across raw, 1x decoded, and 2x decoded forms
 * to block double-encoded path traversal (`%252e%252e%252f`), backslashes, and null bytes.
 */
export function sanitizeSandboxSubpath(rawSubpath: string): string {
  const initial = rawSubpath || '/'
  if (!initial.startsWith('/')) {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', 'Preview subpath must start with "/"', 400)
  }
  assertSinglePathSafe(initial, 'raw')

  let once: string
  try {
    once = decodeURIComponent(initial)
  } catch {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', 'Malformed percent encoding (1x)', 400)
  }
  assertSinglePathSafe(once, '1x-decode')

  let twice: string
  try {
    twice = decodeURIComponent(once)
  } catch {
    throw new BoardDomainError('INVALID_PREVIEW_PATH', 'Malformed percent encoding (2x)', 400)
  }
  assertSinglePathSafe(twice, '2x-decode')

  // Collapse duplicate interior slashes after validation
  const normalized = once.replace(/\/{2,}/g, '/')
  return normalized.startsWith('/') ? normalized : `/${normalized}`
}

/**
 * Strips auth/session headers before forwarding to an upstream preview server and forces
 * `Accept-Encoding: identity` to prevent double-compression corruption.
 */
export function buildForwardRequestHeaders(
  incoming: IncomingHttpHeaders,
  upstreamPort: number,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [rawKey, val] of Object.entries(incoming)) {
    if (val === undefined) continue
    const key = rawKey.toLowerCase()
    if (STRIPPED_REQUEST_HEADERS.has(key) || key.startsWith('x-forwarded-')) continue
    out[key] = val
  }
  out.host = `127.0.0.1:${upstreamPort}`
  out['accept-encoding'] = 'identity'
  return out
}

/**
 * Strips `Set-Cookie`, compression, length, and conflicting security headers from upstream
 * responses, then applies unconditional sandbox security headers.
 */
export function filterUpstreamResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  secOpts: SandboxSecurityHeaderOptions,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [rawKey, val] of Object.entries(upstreamHeaders)) {
    if (val === undefined) continue
    const key = rawKey.toLowerCase()
    if (STRIPPED_RESPONSE_HEADERS.has(key)) continue
    out[key] = val
  }
  const contentTypeVal = upstreamHeaders['content-type']
  const contentType = Array.isArray(contentTypeVal) ? contentTypeVal[0] : contentTypeVal
  const security = buildSandboxSecurityHeaders({
    ...secOpts,
    contentType: contentType ?? secOpts.contentType,
  })
  return { ...out, ...security }
}

/**
 * Validates and rewrites upstream 3xx `Location` headers to stay inside the sandbox prefix.
 * Returns `null` for external hosts, non-`http:` schemes, protocol-relative URLs, or traversal.
 */
export function rewriteUpstreamRedirectLocation(
  rawLocation: string,
  upstreamPort: number,
  sandboxBasePath: string,
): string | null {
  const trimmed = rawLocation.trim()
  if (!trimmed || trimmed.startsWith('//') || /[\r\n\0]/.test(trimmed)) {
    return null
  }

  let parsed: URL
  try {
    if (trimmed.startsWith('/')) {
      parsed = new URL(trimmed, `http://127.0.0.1:${upstreamPort}`)
    } else {
      parsed = new URL(trimmed)
      if (parsed.protocol !== 'http:') return null
      const host = parsed.hostname.toLowerCase()
      if (host !== '127.0.0.1' && host !== 'localhost') return null
      const port = parsed.port ? Number(parsed.port) : 80
      if (port !== upstreamPort) return null
    }
  } catch {
    return null
  }

  try {
    const safePath = sanitizeSandboxSubpath(parsed.pathname)
    return `${sandboxBasePath}${safePath}${parsed.search}`
  } catch {
    return null
  }
}

function sendSandboxedJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  secOpts: SandboxSecurityHeaderOptions = {},
): void {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...buildSandboxSecurityHeaders({ ...secOpts, contentType: 'application/json' }),
  }
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}

function serveStaticFileResponse(
  res: ServerResponse,
  rootDir: string,
  safeSubpath: string,
  preview: PreviewRegistrationDetail,
  options: { download?: boolean } = {},
): void {
  const resolved = resolveSafeStaticFile(rootDir, safeSubpath)
  if (!resolved) {
    sendSandboxedJson(
      res,
      404,
      { ok: false, code: 'NOT_FOUND', error: 'Preview asset not found' },
      { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
    )
    return
  }

  const headers: Record<string, string> = {
    'Content-Type': resolved.contentType,
    ...buildSandboxSecurityHeaders({
      contentType: resolved.contentType,
      requestPath: resolved.filePath,
      round: preview.round,
      artifactHash: preview.artifactHash,
    }),
  }
  if (preview.kind === 'doc_media') {
    headers['Content-Disposition'] = buildSafeContentDisposition(
      basename(resolved.filePath),
      options.download === true,
    )
  }

  res.writeHead(200, headers)
  const stream = createReadStream(resolved.filePath)
  stream.on('error', () => {
    if (!res.headersSent) {
      sendSandboxedJson(res, 500, { ok: false, error: 'Failed reading preview asset' })
    } else {
      res.destroy()
    }
  })
  stream.pipe(res)
}

function sanitizePublicErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : fallback
  // Strip any Windows drive paths (`C:\...`) or POSIX absolute paths (`/home/...`)
  if (/[A-Za-z]:\\/.test(raw) || /(?:^|[\s"'])\/(?:Users|home|etc|var|tmp|opt|usr|root)\//.test(raw)) {
    return fallback
  }
  return raw
}

function proxyToLoopbackUpstream(
  req: IncomingMessage,
  res: ServerResponse,
  preview: PreviewRegistrationDetail,
  safeSubpath: string,
  search: string,
  sandboxBasePath: string,
): Promise<void> {
  const port = preview.port
  if (!port || port <= 0) {
    sendSandboxedJson(
      res,
      502,
      { ok: false, code: 'PREVIEW_UNAVAILABLE', error: 'Preview upstream port unavailable' },
      { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
    )
    return Promise.resolve()
  }

  return new Promise<void>((resolve) => {
    let settled = false
    const ac = new AbortController()
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.off('close', onClientClose)
      resolve()
    }

    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: req.method ?? 'GET',
        path: `${safeSubpath}${search}`,
        headers: buildForwardRequestHeaders(req.headers, port),
        signal: ac.signal,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502
        const locHeader = upstreamRes.headers.location
        if (status >= 300 && status < 400 && typeof locHeader === 'string') {
          const rewritten = rewriteUpstreamRedirectLocation(locHeader, port, sandboxBasePath)
          if (!rewritten) {
            upstreamRes.resume()
            sendSandboxedJson(
              res,
              502,
              { ok: false, code: 'INVALID_PREVIEW_PATH', error: 'Unsafe upstream redirect blocked' },
              { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
            )
            finish()
            return
          }
          const outHeaders = filterUpstreamResponseHeaders(upstreamRes.headers, {
            round: preview.round,
            artifactHash: preview.artifactHash,
            requestPath: safeSubpath,
          })
          outHeaders.location = rewritten
          res.writeHead(status, outHeaders)
          upstreamRes.pipe(res)
          upstreamRes.once('end', finish)
          upstreamRes.once('error', finish)
          return
        }

        const outHeaders = filterUpstreamResponseHeaders(upstreamRes.headers, {
          round: preview.round,
          artifactHash: preview.artifactHash,
          requestPath: safeSubpath,
        })
        res.writeHead(status, outHeaders)
        upstreamRes.pipe(res)
        upstreamRes.once('end', finish)
        upstreamRes.once('error', finish)
      },
    )

    const timer = setTimeout(() => {
      if (!settled) {
        ac.abort()
        upstreamReq.destroy()
        if (!res.headersSent) {
          sendSandboxedJson(
            res,
            504,
            { ok: false, code: 'PREVIEW_UNAVAILABLE', error: 'Preview upstream timed out' },
            { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
          )
        }
        finish()
      }
    }, UPSTREAM_PROXY_TIMEOUT_MS)
    timer.unref?.()

    const onClientClose = () => {
      if (!res.writableEnded) {
        ac.abort()
        upstreamReq.destroy()
        finish()
      }
    }
    req.once('close', onClientClose)

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        sendSandboxedJson(
          res,
          502,
          { ok: false, code: 'PREVIEW_UNAVAILABLE', error: 'Preview upstream unreachable' },
          { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
        )
      }
      finish()
    })

    if (req.method === 'GET' || req.method === 'HEAD') {
      upstreamReq.end()
    } else {
      req.pipe(upstreamReq)
    }
  })
}

export type WebServerRequestMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => Promise<void> | void,
) => Promise<void>

/**
 * DSH `0.3.x` `webserver/request` waterfall middleware.
 *
 * Mounts `<apiPrefix>/preview-sandbox/<capToken>/*` strictly BEFORE DSH's `Origin: null`
 * 403 gate so sandboxed previews work seamlessly over both desktop `*.localhost` and
 * mobile `workbench/tcp-tunnel/v1`, while every non-sandbox route delegates to `next()`.
 */
export function createPreviewSandboxMiddleware(deps: {
  previewManager: PreviewManager
  apiPrefix?: string
}): WebServerRequestMiddleware {
  const rawPrefix = (deps.apiPrefix ?? '/api/task-board').trim()
  const cleanPrefix = rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix
  const sandboxPrefix = `${cleanPrefix}/preview-sandbox/`

  return async (req: IncomingMessage, res: ServerResponse, next: () => Promise<void> | void): Promise<void> => {
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
    const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx) : ''

    if (!rawPathname.startsWith(sandboxPrefix)) {
      await next()
      return
    }

    const remainder = rawPathname.slice(sandboxPrefix.length)
    const slashIdx = remainder.indexOf('/')
    const capToken = slashIdx >= 0 ? remainder.slice(0, slashIdx) : remainder
    const rawSubpath = slashIdx >= 0 ? remainder.slice(slashIdx) : '/'

    // Block WebSocket upgrade attempts (HMR WS disabled in Phase 1)
    if (req.headers.upgrade) {
      sendSandboxedJson(res, 426, {
        ok: false,
        code: 'PREVIEW_UNAVAILABLE',
        error: 'WebSocket upgrades (HMR) are disabled in sandboxed preview',
      })
      return
    }

    if (!capToken || capToken.length < 16) {
      sendSandboxedJson(res, 404, {
        ok: false,
        code: 'PREVIEW_UNAVAILABLE',
        error: 'Invalid or missing preview capability token',
      })
      return
    }

    const preview = deps.previewManager.resolveActiveByToken(capToken)
    if (!preview) {
      const inactive = deps.previewManager.findByTokenAnyStatus(capToken)
      sendSandboxedJson(res, inactive ? 410 : 404, {
        ok: false,
        code: 'PREVIEW_UNAVAILABLE',
        error: inactive
          ? `Preview "${inactive.id}" is ${inactive.status}`
          : 'Preview capability token not found',
      })
      return
    }

    let safeSubpath: string
    try {
      safeSubpath = sanitizeSandboxSubpath(rawSubpath)
    } catch (err) {
      const status = err instanceof BoardDomainError ? err.httpStatus : 400
      const msg = err instanceof Error ? err.message : 'Invalid preview path'
      sendSandboxedJson(
        res,
        status,
        { ok: false, code: 'INVALID_PREVIEW_PATH', error: msg },
        { round: preview.round, artifactHash: preview.artifactHash },
      )
      return
    }

    const sandboxBasePath = `${sandboxPrefix}${capToken}`
    const parsedSearch = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch)

    try {
      if (preview.kind === 'doc_media') {
        if (!preview.docRoot) {
          sendSandboxedJson(
            res,
            404,
            { ok: false, code: 'PREVIEW_UNAVAILABLE', error: 'doc_media root not configured' },
            { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
          )
          return
        }
        serveStaticFileResponse(res, preview.docRoot, safeSubpath, preview, {
          download: parsedSearch.get('download') === '1',
        })
        return
      }

      if (preview.kind === 'cli_or_api') {
        sendSandboxedJson(
          res,
          200,
          {
            ok: true,
            previewId: preview.id,
            taskId: preview.taskId,
            kind: preview.kind,
            round: preview.round,
            artifactHashShort: (preview.artifactHash ?? 'pending').slice(0, 6),
            hmrEnabled: false,
            runnerSchema: preview.runnerSchema,
          },
          { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
        )
        return
      }

      if (preview.kind === 'web_app' && preview.staticDir && !preview.port) {
        serveStaticFileResponse(res, preview.staticDir, safeSubpath, preview)
        return
      }

      await proxyToLoopbackUpstream(req, res, preview, safeSubpath, rawSearch, sandboxBasePath)
    } catch (err) {
      if (!res.headersSent) {
        const status = err instanceof BoardDomainError ? err.httpStatus : 500
        const code = err instanceof BoardDomainError ? err.code : 'PREVIEW_UNAVAILABLE'
        sendSandboxedJson(
          res,
          status,
          { ok: false, code, error: sanitizePublicErrorMessage(err, 'Preview error') },
          { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath },
        )
      }
    }
  }
}
