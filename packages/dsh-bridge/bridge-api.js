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
  'events',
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
  const raw = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(raw)) return String(raw[0] ?? '')
  return String(raw ?? '')
}

export function resolveRequestUrl(request) {
  const rawUrl = String(request?.url || '/')
  if (/^https?:\/\//i.test(rawUrl)) return new URL(rawUrl)
  const host = readHeader(request?.headers, 'host').trim() || '127.0.0.1'
  const proto = request?.socket?.encrypted ? 'https' : 'http'
  return new URL(rawUrl, `${proto}://${host}`)
}

export function sendNodeJson(res, payload, status = 200, extraHeaders = {}) {
  if (!res || res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
    ...extraHeaders,
  })
  res.end(body)
}

export async function checkConnectionAdmission(conn, req, peer) {
  if (peer && typeof peer === 'object') {
    if (peer.signal?.aborted) {
      return { ok: false, status: 401, error: 'Authentication required' }
    }
    const kind = peer.principal?.kind
    if (kind && kind !== 'owner') {
      return { ok: false, status: 403, error: 'Owner access required' }
    }
    return { ok: true }
  }
  if (!conn || typeof conn.admit !== 'function') return { ok: true }
  try {
    let url = req?.url
    try {
      url = resolveRequestUrl(req).href
    } catch {}
    const admitted = await conn.admit({
      headers: req?.headers ?? {},
      method: req?.method,
      url,
      socket: req?.socket,
      signal: req?.signal,
    })
    if (admitted === false) {
      return { ok: false, status: 403, error: 'Connection admission rejected' }
    }
    if (admitted && typeof admitted === 'object') {
      if (admitted.ok === false) {
        return { ok: false, status: 403, error: 'Connection admission rejected' }
      }
      if (admitted.rejection !== undefined && admitted.rejection !== null) {
        const status = Number(admitted.rejection)
        return {
          ok: false,
          status: status === 401 || status === 403 ? status : 403,
          error: status === 401 ? 'Authentication required' : 'Connection admission rejected',
        }
      }
      const kind = admitted.peer?.principal?.kind
      if (kind && kind !== 'owner') {
        return { ok: false, status: 403, error: 'Owner access required' }
      }
    }
    return { ok: true }
  } catch {
    return { ok: false, status: 403, error: 'Connection admission failed' }
  }
}

function readNodeBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    if (typeof req?.text === 'function') {
      req
        .text()
        .then((text) => {
          if (Buffer.byteLength(text, 'utf8') > maxBytes) {
            const err = /** @type {Error & { status?: number }} */ (
              new Error('Request body exceeds 256KB limit')
            )
            err.status = 413
            reject(err)
            return
          }
          resolve(text)
        })
        .catch(reject)
      return
    }
    const chunks = []
    let total = 0
    let done = false

    const cleanup = () => {
      req.removeListener?.('data', onData)
      req.removeListener?.('end', onEnd)
      req.removeListener?.('error', onError)
      req.removeListener?.('aborted', onAborted)
      req.removeListener?.('close', onClose)
    }

    const fail = (err) => {
      if (done) return
      done = true
      chunks.length = 0
      cleanup()
      reject(err)
    }

    const onData = (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        done = true
        chunks.length = 0
        cleanup()
        // Pause rather than destroy() here: IncomingMessage.destroy() tears down the shared
        // HTTP/1.1 socket before the handler can write the 413 response; handler destroys on finish.
        req.pause?.()
        const err = /** @type {Error & { status?: number }} */ (
          new Error('Request body exceeds 256KB limit')
        )
        err.status = 413
        reject(err)
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }

    const onError = (err) => {
      fail(err)
    }

    const onAborted = () => {
      const err = /** @type {Error & { status?: number }} */ (
        new Error('Request aborted before body completed')
      )
      err.status = 499
      fail(err)
    }

    const onClose = () => {
      if (done || req.complete) return
      onAborted()
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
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
      const reqUrl = resolveRequestUrl(request)
      if (origin.toLowerCase() !== reqUrl.origin.toLowerCase()) {
        return { ok: false, error: `Origin mismatch (${origin} !== ${reqUrl.origin})` }
      }
    } catch {
      return { ok: false, error: 'Invalid request origin' }
    }
  }

  return { ok: true }
}

function forwardToKernel({ host, port, token, method, path, bodyText, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }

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
          finish({
            ok: true,
            status: res.statusCode || 200,
            body: Buffer.concat(chunks).toString('utf8'),
            contentType: String(res.headers['content-type'] || 'application/json; charset=utf-8'),
          })
        })
        res.on('error', (err) => {
          finish({
            ok: false,
            status: 502,
            error: String(err?.message || err || 'Upstream kernel response error'),
          })
        })
        res.on('close', () => {
          if (!res.complete) {
            finish({
              ok: false,
              status: 502,
              error: 'Upstream kernel closed response prematurely',
            })
          }
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error('Kernel slots request timed out'))
    })
    req.on('error', (err) => {
      finish({
        ok: false,
        status: 503,
        error: String(err?.message || err || 'Kernel unreachable'),
      })
    })
    if (payloadBuf) req.write(payloadBuf)
    req.end()
  })
}

/**
 * Streams `/api/slots/events` SSE frames from kernel to DSH webServer response,
 * tearing down the upstream request immediately when the client disconnects.
 *
 * @param {{
 *   host: string,
 *   port: number,
 *   token: string,
 *   path: string,
 *   req: import('node:http').IncomingMessage,
 *   res: import('node:http').ServerResponse,
 * }} opts
 * @returns {Promise<void>}
 */
function streamEventsFromKernel({ host, port, token, path, req, res }) {
  return new Promise((resolve) => {
    if (req.destroyed || res.destroyed || res.writableEnded) {
      resolve()
      return
    }
    let settled = false
    /** @type {import('node:http').IncomingMessage | null} */
    let upstreamRes = null
    /** @type {import('node:http').ClientRequest | null} */
    let upstreamReq = null
    /** @type {(() => void) | null} */
    let onDrain = null

    req.socket?.setTimeout?.(0)
    res.setTimeout?.(0)

    const cleanup = () => {
      req.removeListener?.('aborted', onClientAbort)
      req.removeListener?.('error', onClientAbort)
      res.removeListener?.('close', onResponseClose)
      res.removeListener?.('error', onClientAbort)
      if (onDrain) {
        res.removeListener?.('drain', onDrain)
        onDrain = null
      }
    }

    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const abortUpstream = () => {
      try {
        upstreamRes?.destroy()
      } catch {}
      try {
        upstreamReq?.destroy()
      } catch {}
      finish()
    }

    const onClientAbort = () => abortUpstream()
    const onResponseClose = () => {
      if (!res.writableEnded) abortUpstream()
      else finish()
    }

    req.on?.('aborted', onClientAbort)
    req.on?.('error', onClientAbort)
    res.on?.('close', onResponseClose)
    res.on?.('error', onClientAbort)

    upstreamReq = http.request(
      {
        host,
        port,
        method: 'GET',
        path,
        headers: {
          accept: 'text/event-stream',
          'x-workbench-token': token,
        },
      },
      (uRes) => {
        upstreamRes = uRes
        const status = uRes.statusCode || 200
        if (status >= 400) {
          const errChunks = []
          uRes.on('data', (chunk) => errChunks.push(Buffer.from(chunk)))
          uRes.on('end', () => {
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
              const body = Buffer.concat(errChunks).toString('utf8')
              res.writeHead(status, {
                'content-type': String(uRes.headers['content-type'] || 'application/json; charset=utf-8'),
                'cache-control': 'no-store',
                'content-length': String(Buffer.byteLength(body, 'utf8')),
              })
              res.end(body)
            }
            finish()
          })
          uRes.on('error', () => {
            if (!res.headersSent) {
              sendNodeJson(res, { ok: false, offline: true, error: 'Upstream kernel SSE error' }, 502)
            }
            finish()
          })
          return
        }

        if (settled || res.destroyed || res.writableEnded) {
          abortUpstream()
          return
        }

        res.writeHead(status, {
          'content-type': String(uRes.headers['content-type'] || 'text/event-stream; charset=utf-8'),
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.flushHeaders?.()

        uRes.on('data', (chunk) => {
          if (settled || res.destroyed || res.writableEnded) {
            abortUpstream()
            return
          }
          if (res.write(chunk) === false && !onDrain) {
            uRes.pause?.()
            onDrain = () => {
              onDrain = null
              uRes.resume?.()
            }
            res.once?.('drain', onDrain)
          }
        })
        uRes.on('end', () => {
          if (!res.writableEnded && !res.destroyed) res.end()
          finish()
        })
        uRes.on('close', () => {
          if (!res.writableEnded && !res.destroyed) res.end()
          finish()
        })
        uRes.on('error', () => {
          if (!res.writableEnded && !res.destroyed) res.end()
          finish()
        })
      },
    )

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        sendNodeJson(
          res,
          { ok: false, offline: true, error: String(err?.message || err || 'Kernel unreachable') },
          503,
        )
      } else if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
      finish()
    })
    upstreamReq.end()
  })
}

export function createBridgeSlotsHandler({ slotsPrefix, getTarget, getConnection, state }) {
  const normBase = String(slotsPrefix || '/workbench-bridge/slots').replace(/\/+$/, '') || '/workbench-bridge/slots'

  /**
   * Real DSH `webServer.register` route handler using Node HTTP `(req, res, peer)`.
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {any} [peer]
   */
  return async function bridgeSlotsHandler(req, res, peer) {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'POST') {
      sendNodeJson(res, { ok: false, error: 'Method Not Allowed' }, 405, { allow: 'GET, POST' })
      return
    }

    // Optional DSH remote-access admission guard (Pitfall #1: never call conn.rpc.handle directly)
    const conn = typeof getConnection === 'function' ? getConnection() : null
    const admit = await checkConnectionAdmission(conn, req, peer)
    if (!admit.ok) {
      sendNodeJson(res, { ok: false, error: admit.error }, admit.status || 403)
      return
    }

    const csrf = verifyBridgeCsrf(req, { requireCustomHeader: true })
    if (!csrf.ok) {
      sendNodeJson(res, { ok: false, error: csrf.error }, 403)
      return
    }

    let pathname = ''
    try {
      pathname = resolveRequestUrl(req).pathname
    } catch {
      sendNodeJson(res, { ok: false, error: 'Invalid request URL' }, 400)
      return
    }

    if (pathname !== normBase && !pathname.startsWith(`${normBase}/`)) {
      sendNodeJson(res, { ok: false, error: 'Invalid slots route prefix' }, 404)
      return
    }
    const subpath = pathname.slice(normBase.length).replace(/^\/+|\/+$/g, '')
    if (!ALLOWED_SLOT_SUBPATHS.has(subpath)) {
      sendNodeJson(res, { ok: false, error: `Unknown slots route "${subpath}"` }, 404)
      return
    }
    const isGetOnly = subpath === 'state' || subpath === 'events'
    if (method === 'GET' && !isGetOnly) {
      sendNodeJson(res, { ok: false, error: 'Method Not Allowed' }, 405, { allow: 'POST' })
      return
    }
    if (method === 'POST' && isGetOnly) {
      sendNodeJson(res, { ok: false, error: 'Method Not Allowed' }, 405, { allow: 'GET' })
      return
    }

    const target = typeof getTarget === 'function' ? getTarget() : null
    if (!target || !target.token || !target.host || !target.port) {
      sendNodeJson(
        res,
        {
          ok: false,
          offline: true,
          mode: state?.mode || 'stopped',
          error: 'Workbench kernel bridge token is unavailable',
        },
        503,
      )
      return
    }

    if (subpath === 'events') {
      await streamEventsFromKernel({
        host: target.host,
        port: target.port,
        token: target.token,
        path: '/api/slots/events',
        req,
        res,
      })
      return
    }

    let bodyText = ''
    if (method === 'POST') {
      try {
        bodyText = await readNodeBody(req, MAX_BODY_BYTES)
      } catch (err) {
        const status = err?.status === 413 ? 413 : err?.status === 499 ? 499 : 400
        if (status === 413) {
          sendNodeJson(
            res,
            { ok: false, error: String(err?.message || 'Failed to read request body') },
            413,
            { connection: 'close' },
          )
          // Drain unread chunks without buffering (listeners already removed by cleanup())
          // so Node sends a clean FIN rather than a Windows TCP RST while client reads 413.
          const forceCloseTimer = setTimeout(() => {
            try {
              if (!req.destroyed) req.destroy?.()
            } catch {}
          }, 1000)
          forceCloseTimer.unref?.()
          const clearForceClose = () => clearTimeout(forceCloseTimer)
          req.on?.('error', clearForceClose)
          req.once?.('close', clearForceClose)
          req.resume?.()
          return
        }
        sendNodeJson(res, { ok: false, error: String(err?.message || 'Failed to read request body') }, status)
        return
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
      sendNodeJson(res, { ok: false, offline: true, error: upstream.error }, upstream.status || 503)
      return
    }

    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(upstream.status, {
        'content-type': upstream.contentType,
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(upstream.body, 'utf8')),
      })
      res.end(upstream.body)
    }
  }
}
