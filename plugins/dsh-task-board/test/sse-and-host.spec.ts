import http from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import * as pluginModule from '../src/index.js'
import {
  TaskBoardEventBus,
  TaskBoardStore,
  admitControlRequest,
  apply,
  createTaskBoardHttpHandler,
  type DshConnectionLike,
  type DshCordisContext,
} from '../src/index.js'

function startTestServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{
  server: http.Server
  port: number
}> {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, port })
    })
  })
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

function httpJson(
  port: number,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
})

describe('DSH 0.3.x plugin entry, Fail-Closed admission & zero-polling SSE', () => {
  it('does NOT export top-level inject and lazily injects connection + connection.authentication + webServer', () => {
    expect('inject' in pluginModule).toBe(false)
    expect(pluginModule.name).toBe('dsh-task-board')

    const injectedSets: string[][] = []
    let registeredPath = ''
    let routeDisposed = false
    const disposers: Array<() => void> = []

    const fakeCtx: DshCordisContext = {
      inject(deps, cb) {
        injectedSets.push([...deps])
        cb({
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
          webServer: {
            register(opts) {
              registeredPath = opts.path
              return () => {
                routeDisposed = true
              }
            },
          },
          inject: () => {},
          effect(factory) {
            disposers.push(factory())
          },
        })
      },
      effect(factory) {
        disposers.push(factory())
      },
    }

    apply(fakeCtx, { dbPath: ':memory:', apiPrefix: '/api/task-board/' })
    expect(injectedSets).toContainEqual(['connection', 'connection.authentication', 'webServer'])
    expect(registeredPath).toBe('/api/task-board')

    for (const d of disposers) d()
    expect(routeDisposed).toBe(true)
  })

  it('admitControlRequest enforces Fail-Closed on missing admit, throw, false/null, and { rejection } truthy trap', async () => {
    let activeConn: DshConnectionLike | undefined
    const receivedRequests: Array<Record<string, unknown>> = []

    const { server, port } = await startTestServer(async (req, res) => {
      const ok = await admitControlRequest(activeConn, req, res)
      if (ok) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      }
    })
    cleanupFns.push(() => closeServer(server))

    // Missing connection -> 503
    activeConn = undefined
    expect((await httpJson(port, '/probe')).status).toBe(503)

    // Missing admit function -> 503
    activeConn = {}
    expect((await httpJson(port, '/probe')).status).toBe(503)

    // admit throws -> 503
    activeConn = {
      admit: () => {
        throw new Error('boom')
      },
    }
    expect((await httpJson(port, '/probe')).status).toBe(503)

    // admit returns false / null -> 403
    activeConn = { admit: () => false }
    expect((await httpJson(port, '/probe')).status).toBe(403)
    activeConn = { admit: () => null }
    expect((await httpJson(port, '/probe')).status).toBe(403)

    // Truthy object trap: { rejection: 401 } and { rejection: 403 } MUST be denied!
    activeConn = { admit: () => ({ rejection: 401 }) }
    expect((await httpJson(port, '/probe')).status).toBe(401)
    activeConn = { admit: () => ({ rejection: 403 }) }
    expect((await httpJson(port, '/probe')).status).toBe(403)

    // Valid peer admission -> 200 and full request shape passed
    activeConn = {
      admit: (reqObj) => {
        receivedRequests.push(reqObj as unknown as Record<string, unknown>)
        return { peer: { principal: { kind: 'owner' } } }
      },
    }
    const okRes = await httpJson(port, '/probe?x=1')
    expect(okRes.status).toBe(200)
    expect(receivedRequests[0]?.transport).toBe('http')
    expect(receivedRequests[0]?.method).toBe('GET')
    expect(receivedRequests[0]?.url).toBeInstanceOf(URL)
  })

  it('streams SSE backlog + live events with Last-Event-ID replay, no-transform header, and zero-polling waitForEvent', async () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    cleanupFns.push(() => {
      bus.disposeAll()
      store.close()
    })

    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startTestServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(() => closeServer(server))

    // Seed 2 events via HTTP API
    const pRes = await httpJson(port, '/api/task-board/projects', {
      method: 'POST',
      body: { name: 'SSE Demo', rootPath: '/repo/sse' },
    })
    expect(pRes.status).toBe(201)
    expect(pRes.headers['cache-control']).toBe('no-store')
    const projectId = (pRes.json.project as { id: string }).id

    const tRes = await httpJson(port, '/api/task-board/tasks', {
      method: 'POST',
      body: { projectId, title: 'SSE Task' },
    })
    expect(tRes.status).toBe(201)
    const taskId = (tRes.json.task as { id: string }).id

    // Connect SSE with Last-Event-ID: 1 -> should replay event #2 (task.created) and receive live event #3
    const sseReceived: Array<{ id: number; event: string }> = []
    let sseCacheControl = ''
    let sseContentType = ''

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/task-board/events',
          headers: { 'Last-Event-ID': '1' },
        },
        (res) => {
          sseCacheControl = String(res.headers['cache-control'] ?? '')
          sseContentType = String(res.headers['content-type'] ?? '')
          let buf = ''
          let triggeredLive = false

          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8')
            const frames = buf.split('\n\n')
            buf = frames.pop() ?? ''
            for (const frame of frames) {
              if (!frame.trim() || frame.startsWith(':')) continue
              const idMatch = /^id:\s*(\d+)/m.exec(frame)
              const evMatch = /^event:\s*(\S+)/m.exec(frame)
              if (idMatch?.[1] && evMatch?.[1]) {
                sseReceived.push({ id: Number(idMatch[1]), event: evMatch[1] })
              }
            }
            if (!triggeredLive && sseReceived.length >= 1) {
              triggeredLive = true
              store.appendMessage({
                taskId,
                senderKind: 'human',
                senderId: 'owner',
                content: 'live push test',
              })
            }
            if (sseReceived.length >= 2) {
              req.destroy()
              resolve()
            }
          })
        },
      )
      req.on('error', (err) => {
        if (sseReceived.length >= 2) resolve()
        else reject(err)
      })
      req.end()
    })

    expect(sseContentType).toContain('text/event-stream')
    expect(sseCacheControl).toContain('no-transform')
    expect(sseCacheControl).toContain('no-store')
    expect(sseReceived.map((e) => e.event)).toEqual(['task.created', 'task.message_added'])
    expect(sseReceived[1]!.id).toBeGreaterThan(sseReceived[0]!.id)

    // Zero-polling waitForEvent wakes up immediately on next commit
    const cursor = store.getLatestEventId()
    const waitPromise = bus.waitForEvent({ afterEventId: cursor, timeoutMs: 5000 })
    setTimeout(() => {
      store.lockSpec({ taskId, specText: 'locked via wait test', autoQueue: true })
    }, 30)
    const woke = await waitPromise
    expect(woke.timedOut).toBe(false)
    expect(woke.events[0]?.type).toBe('task.spec_locked')

    // Timeout returns clean empty result with latestEventId
    const timedOut = await bus.waitForEvent({ afterEventId: store.getLatestEventId(), timeoutMs: 60 })
    expect(timedOut.timedOut).toBe(true)
    expect(timedOut.events).toEqual([])
  })
})
