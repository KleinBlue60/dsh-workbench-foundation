/**
 * Host-side authenticated proxy for DSH Native React Slots (`/workbench-bridge/slots/*`).
 *
 * Keeps the IPC-delivered 256-bit `launchToken` strictly inside the DSH Host process,
 * attaches `X-Workbench-Token` server-side when forwarding allowlisted slot requests to
 * `packages/kernel`, and enforces same-origin + `X-Workbench-Bridge: 1` CSRF checks.
 */

import http from 'node:http'

const BRIDGE_CSRF_HEADER = 'x-workbench-bridge'
const MAX_BODY_BYTES = 256 * 1024

export const ALLOWED_SLOT_SUBPATHS = new Set([
  'state',
  'permission/grant',
  'flow/draft',
  'flow/run',
  'session/followup',
  'approval/decide',
  'merge/decide',
  'settings/harnesses',
  'settings/scan',
])

function readHeader(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) || '')
  return String(headers[name] ?? headers[name.toLowerCase()] ?? '')
}

export function verifyBridgeCsrf(request, options = {}) {
  const requireCustomHeader = options.requireCustomHeader !== false
  if (requireCustomHeader && readHeader(request?.headers, BRIDGE_CSRF_HEADER).trim() !== '1') {
    return { ok: false, error: 'Missing required X-Workbench-Bridge header' }
  }

  const secFetchSite = readHeader(request?.headers, 'sec-fetch-site').trim().toLowerCase()
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return { ok: false, error: `Cross-site bridge request blocked (Sec-Fetch-Site: ${secFetchSite})` }
  }

  const origin = readHeader(request?.headers, 'origin').trim()
  if (origin) {
    try {
      const reqUrl = new URL(request.url)
      if (origin.toLowerCase() !== reqUrl.origin.toLowerCase()) {
        return { ok: false, error: `Origin mismatch (${origin} !== ${reqUrl.origin})` }
      }
    } catch {
      return { ok: false, error: 'Invalid request origin' }
    }
  }

  return { ok: true }
}

function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function forwardToKernel({ host, port, token, method, path, bodyText, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    const payloadBuf = bodyText ? Buffer.from(bodyText, 'utf8') : null
    const headers = {
      accept: 'application/json',
      'x-workbench-token': token,
    }
    if (payloadBuf) {
      headers['content-type'] = 'application/json; charset=utf-8'
      headers['content-length'] = String(payloadBuf.length)
    }

    const req = http.request(
      {
        host,
        port,
        method,
        path,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            ok: true,
            status: res.statusCode || 200,
            body: Buffer.concat(chunks).toString('utf8'),
            contentType: String(res.headers['content-type'] || 'application/json; charset=utf-8'),
          })
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error('Kernel slots request timed out'))
    })
    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 503,
        error: String(err?.message || err || 'Kernel unreachable'),
      })
    })
    if (payloadBuf) req.write(payloadBuf)
    req.end()
  })
}

export function createBridgeSlotsHandler({ slotsPrefix, getTarget, getConnection, state }) {
  const normPrefix = slotsPrefix.endsWith('/') ? slotsPrefix : `${slotsPrefix}/`

  return async (request) => {
    const method = String(request?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST') {
      return jsonResp({ ok: false, error: 'Method Not Allowed' }, 405)
    }

    // Optional DSH remote-access admission guard (Pitfall #1: never call conn.rpc.handle directly)
    try {
      const conn = typeof getConnection === 'function' ? getConnection() : null
      if (conn && typeof conn.admit === 'function') {
        const admitted = await conn.admit(request)
        if (admitted === false || (admitted && typeof admitted === 'object' && admitted.ok === false)) {
          return jsonResp({ ok: false, error: 'Connection admission rejected' }, 403)
        }
      }
    } catch {
      return jsonResp({ ok: false, error: 'Connection admission failed' }, 403)
    }

    const csrf = verifyBridgeCsrf(request, { requireCustomHeader: method !== 'GET' || true })
    if (!csrf.ok) {
      return jsonResp({ ok: false, error: csrf.error }, 403)
    }

    let pathname = ''
    try {
      pathname = new URL(request.url).pathname
    } catch {
      return jsonResp({ ok: false, error: 'Invalid request URL' }, 400)
    }

    if (!pathname.startsWith(normPrefix)) {
      return jsonResp({ ok: false, error: 'Invalid slots route prefix' }, 404)
    }
    const subpath = pathname.slice(normPrefix.length).replace(/^\/+|\/+$/g, '')
    if (!ALLOWED_SLOT_SUBPATHS.has(subpath)) {
      return jsonResp({ ok: false, error: `Unknown slots route "${subpath}"` }, 404)
    }
    if (method === 'GET' && subpath !== 'state') {
      return jsonResp({ ok: false, error: 'Method Not Allowed' }, 405)
    }
    if (method === 'POST' && subpath === 'state') {
      return jsonResp({ ok: false, error: 'Method Not Allowed' }, 405)
    }

    const target = typeof getTarget === 'function' ? getTarget() : null
    if (!target || !target.token || !target.host || !target.port) {
      return jsonResp(
        {
          ok: false,
          offline: true,
          mode: state?.mode || 'stopped',
          error: 'Workbench kernel bridge token is unavailable',
        },
        503,
      )
    }

    let bodyText = ''
    if (method === 'POST') {
      try {
        bodyText = typeof request.text === 'function' ? await request.text() : ''
      } catch {
        return jsonResp({ ok: false, error: 'Failed to read request body' }, 400)
      }
      if (Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_BYTES) {
        return jsonResp({ ok: false, error: 'Request body exceeds 256KB limit' }, 413)
      }
    }

    const upstream = await forwardToKernel({
      host: target.host,
      port: target.port,
      token: target.token,
      method,
      path: `/api/slots/${subpath}`,
      bodyText,
    })

    if (!upstream.ok) {
      return jsonResp({ ok: false, offline: true, error: upstream.error }, upstream.status || 503)
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.contentType,
        'cache-control': 'no-store',
      },
    })
  }
}
