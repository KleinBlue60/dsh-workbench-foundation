/**
 * Same-machine embed proxy for the workbench standalone view container.
 *
 * Sits one port above the kernel, forwards HTTP and WebSocket upgrades to the
 * upstream kernel with rewritten `Host` header + IPC-delivered `X-Workbench-Token`,
 * and injects a small same-origin theme sync bridge into HTML documents.
 */

import http from 'node:http'
import net from 'node:net'

const THEME_SCRIPT = `<script>(function(){try{
var q=/[?&]theme=(dark|light|system)/.exec(location.search);
function resolve(mode){if(mode==='system'){return matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}return mode==='light'?'light':'dark'}
function apply(mode){
  var dark=resolve(mode)==='dark';
  try{localStorage.setItem('dsh-workbench-theme',mode==='system'?'system':(dark?'dark':'light'))}catch(e){}
  document.documentElement.style.colorScheme=dark?'dark':'light';
  var b=document.body;
  if(b){if(dark){b.setAttribute('data-ds-dark-theme','')}else{b.removeAttribute('data-ds-dark-theme')}}
  window.__DSH_BRIDGE_DARK__=dark;
}
function allowedOrigin(origin){
  if(!origin)return false;
  if(origin===location.origin)return true;
  try{
    if(document.referrer){
      var refOrigin=new URL(document.referrer).origin;
      if(refOrigin&&refOrigin!=='null'&&origin===refOrigin)return true;
    }
    var u=new URL(origin);
    if((u.protocol==='http:'||u.protocol==='https:')&&(u.hostname==='127.0.0.1'||u.hostname==='localhost'||u.hostname==='[::1]'))return true;
    if(u.protocol==='app:'||u.protocol==='dsh:')return true;
  }catch(e){}
  return false;
}
window.__dshBridgeTheme=apply;
if(q){apply(q[1])}
addEventListener('message',function(event){
  if(window.self!==window.top&&event.source!==window.parent)return;
  if(!allowedOrigin(event.origin))return;
  var data=event&&event.data;
  if(!data||typeof data!=='object')return;
  if(data.type==='dsh-workbench:theme'){apply(data.mode||(data.dark?'dark':'light'))}
});
addEventListener('DOMContentLoaded',function(){
  if(document.documentElement.style.colorScheme==='dark'&&document.body){document.body.setAttribute('data-ds-dark-theme','')}
});
}catch(e){}})();</script>`

const INJECTION_MARK = 'window.__dshBridgeTheme'

export function createEmbedProxy({
  listenHost,
  listenPort,
  upstreamHost,
  upstreamPort,
  themeSync,
  getAuthToken,
}) {
  const sockets = new Set()

  const server = http.createServer((req, res) => {
    const authToken = typeof getAuthToken === 'function' ? getAuthToken() : ''
    let upstream
    try {
      upstream = http.request(
        {
          host: upstreamHost,
          port: upstreamPort,
          method: req.method,
          path: req.url,
          headers: forwardHeaders(req.headers, upstreamHost, upstreamPort, authToken),
        },
        (upstreamRes) => {
          const statusCode = upstreamRes.statusCode || 200
          const contentType = String(upstreamRes.headers['content-type'] || '')
          // RT-15: Skip injection for HEAD, 1xx, 204 No Content, and 304 Not Modified
          const hasResponseBody =
            req.method !== 'HEAD' &&
            statusCode >= 200 &&
            statusCode !== 204 &&
            statusCode !== 304

          if (themeSync && hasResponseBody && contentType.includes('text/html')) {
            collect(upstreamRes, (err, body) => {
              if (err) {
                if (!res.headersSent && !res.destroyed) {
                  respondBadGateway(res, err)
                } else if (!res.destroyed) {
                  res.destroy()
                }
                return
              }
              if (res.headersSent || res.destroyed) return
              const html = injectTheme(body)
              const headers = { ...upstreamRes.headers }
              delete headers['content-encoding']
              delete headers['transfer-encoding']
              headers['content-length'] = String(Buffer.byteLength(html))
              headers['cache-control'] = 'no-store'
              res.writeHead(statusCode, headers)
              res.end(html)
            })
            return
          }
          upstreamRes.on('error', () => {
            if (!res.destroyed) res.destroy()
          })
          res.writeHead(statusCode, upstreamRes.headers)
          upstreamRes.pipe(res)
        },
      )
    } catch (error) {
      respondBadGateway(res, error)
      return
    }
    upstream.on('error', (error) => respondBadGateway(res, error))
    req.on('error', () => upstream.destroy())
    res.on('error', () => upstream.destroy())
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy()
    })
    req.pipe(upstream)
  })
  // Prevent Node's default 5-minute requestTimeout from dropping long-lived proxied streams
  server.requestTimeout = 0

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  // WebSocket `/ws` (and any other upgrade) is tunnelled at the byte level,
  // with `Host` rewritten to the upstream address (RT-15) and IPC auth token injected.
  server.on('upgrade', (req, socket, head) => {
    const authToken = typeof getAuthToken === 'function' ? getAuthToken() : ''
    if (socket instanceof net.Socket) {
      socket.setTimeout(0)
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 30000)
    }
    const upstream = net.connect(upstreamPort, upstreamHost, () => {
      if (socket.destroyed || upstream.destroyed) {
        if (!socket.destroyed) socket.destroy()
        if (!upstream.destroyed) upstream.destroy()
        return
      }
      try {
        upstream.setTimeout(0)
        upstream.setNoDelay(true)
        upstream.setKeepAlive(true, 30000)
        upstream.write(serializeRequest(req, upstreamHost, upstreamPort, authToken))
        if (head && head.length) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      } catch {
        if (!socket.destroyed) socket.destroy()
        if (!upstream.destroyed) upstream.destroy()
      }
    })
    sockets.add(upstream)
    upstream.on('close', () => {
      sockets.delete(upstream)
      if (!socket.destroyed) socket.destroy()
    })
    upstream.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })
    socket.on('error', () => {
      if (!upstream.destroyed) upstream.destroy()
    })
    socket.on('close', () => {
      if (!upstream.destroyed) upstream.destroy()
    })
  })

  return new Promise((resolve) => {
    const onError = (error) => {
      resolve({ ok: false, error: String(error?.message || error) })
    }
    server.once('error', onError)
    server.listen(listenPort, listenHost, () => {
      server.removeListener('error', onError)
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : listenPort
      resolve({
        ok: true,
        port,
        server: {
          close() {
            for (const socket of sockets) {
              try {
                socket.destroy()
              } catch {}
            }
            sockets.clear()
            try {
              server.close()
            } catch {}
          },
        },
      })
    })
  })
}

/**
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string} upstreamHost
 * @param {number} upstreamPort
 * @param {string} authToken
 * @returns {import('node:http').OutgoingHttpHeaders}
 */
function forwardHeaders(headers, upstreamHost, upstreamPort, authToken) {
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const next = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower === 'host' || lower === 'accept-encoding' || lower === 'connection') continue
    next[key] = value
  }
  next.host = `${upstreamHost}:${upstreamPort}`
  next['accept-encoding'] = 'identity'
  next.connection = 'close'
  if (authToken && !next['x-workbench-token'] && !next.authorization) {
    next['x-workbench-token'] = authToken
  }
  return next
}

export function serializeRequest(req, upstreamHost, upstreamPort, authToken) {
  const lines = [`${req.method} ${req.url} HTTP/1.1`]
  const raw = req.rawHeaders || []
  let hasAuth = false
  for (let index = 0; index < raw.length; index += 2) {
    const headerName = String(raw[index] || '')
    const lower = headerName.toLowerCase()
    if (lower === 'host') continue
    if (lower === 'x-workbench-token' || lower === 'authorization') hasAuth = true
    lines.push(`${headerName}: ${raw[index + 1]}`)
  }
  // RT-15: Rewrite Host header to upstream address
  lines.push(`Host: ${upstreamHost}:${upstreamPort}`)
  if (authToken && !hasAuth) {
    lines.push(`X-Workbench-Token: ${authToken}`)
  }
  return `${lines.join('\r\n')}\r\n\r\n`
}

function collect(stream, done) {
  const chunks = []
  let settled = false
  const finish = (err, body) => {
    if (settled) return
    settled = true
    done(err, body)
  }
  stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  stream.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
  stream.on('error', (err) => finish(err || new Error('upstream response error'), ''))
  stream.on('close', () => {
    if (!stream.complete) {
      finish(new Error('upstream response closed prematurely'), '')
    }
  })
}

export function injectTheme(html) {
  if (html.includes(INJECTION_MARK)) return html
  // RT-15: Match `<head>` or `<head ...>`, NEVER `<header>`
  const head = /<head(?=[\s>])[^>]*>/i.exec(html)
  if (head) {
    const at = head.index + head[0].length
    return `${html.slice(0, at)}${THEME_SCRIPT}${html.slice(at)}`
  }
  return `${THEME_SCRIPT}${html}`
}

function respondBadGateway(res, error) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) {
    try {
      res.end()
    } catch {}
    return
  }
  const message = String(error?.message || error || 'upstream unavailable')
  res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(`workbench embed proxy: ${message}`)
}
