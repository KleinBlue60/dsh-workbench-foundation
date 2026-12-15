import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { afterAll, describe, expect, it } from 'vitest'
import type { AssistantTextEvent, ExecutionPermission, HarnessAdapter, HarnessSessionRef } from '@workbench/shared'
import { createWorkbench, type WorkbenchInstance } from '../src/bootstrap.js'
import { createFakeDshWebServer } from './helpers/dsh-webserver-mock.js'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')

interface ParsedSseEvent {
  event: string
  data: any
}

function createSseReader(res: Response) {
  if (!res.body) throw new Error('SSE response has no body')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const queue: ParsedSseEvent[] = []

  const pumpNext = async (): Promise<ParsedSseEvent | null> => {
    while (queue.length === 0) {
      const { value, done } = await reader.read()
      if (done) return null
      buf += decoder.decode(value, { stream: true })
      const blocks = buf.split(/\r?\n\r?\n/)
      buf = blocks.pop() || ''
      for (const block of blocks) {
        let eventName = 'message'
        const dataLines: string[] = []
        for (const line of block.split(/\r?\n/)) {
          if (!line || line[0] === ':') continue
          if (line.startsWith('event:')) eventName = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
        }
        if (dataLines.length) {
          queue.push({ event: eventName, data: JSON.parse(dataLines.join('\n')) })
        }
      }
    }
    return queue.shift() ?? null
  }

  return {
    async nextEvent(predicate?: (ev: ParsedSseEvent) => boolean, timeoutMs = 4000): Promise<ParsedSseEvent> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const remaining = Math.max(50, deadline - Date.now())
        const next = await Promise.race([
          pumpNext(),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error('Timed out waiting for SSE event')), remaining),
          ),
        ])
        if (!next) throw new Error('SSE stream closed before expected event')
        if (!predicate || predicate(next)) return next
      }
      throw new Error('Timed out waiting for matching SSE event')
    },
    cancel: () => reader.cancel(),
  }
}

describe('AH-05: SlotGateway + bridge-api.js + client.js SSE push', () => {
  const workbenches: WorkbenchInstance[] = []
  const tempDirs: string[] = []

  const mkTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterAll(async () => {
    for (const wb of workbenches) {
      await wb.stop().catch(() => {})
    }
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it('streams initial snapshot and live flow/ephemeral/syncLog updates over bridge-api.js SSE and cleans up on abort', async () => {
    const tmpDir = mkTmp('wb-ah05-sse-')
    const configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(configPath, 'plugins: []\n', 'utf8')

    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      configPath,
      dbPath: join(tmpDir, 'wb.db'),
    })
    workbenches.push(wb)

    const stubListeners = new Set<(ev: AssistantTextEvent) => void>()
    const stubAdapter: HarnessAdapter = {
      harnessId: 'claude',
      listSessions: async () => [],
      createSession: async (input) => ({
        harnessId: 'claude',
        sessionId: 'cl_sse_1',
        title: input.title,
        workspacePath: input.cwd ?? input.workspaceId,
        effectivePermission: input.permission,
        runState: 'idle',
        updatedAt: Date.now(),
      }),
      setSessionPermission: async () => {},
      enqueuePrompt: async () => ({ accepted: true, turnId: 't_sse_1' }),
      cancelSession: async () => {},
      disposeSession: async () => {},
      onAssistantText: (fn) => {
        stubListeners.add(fn)
        return () => stubListeners.delete(fn)
      },
      onStateChange: () => () => {},
      onApprovalRequest: () => () => {},
    }
    wb.ctx.sessionRouter.registerAdapter(stubAdapter)
    const managed = await wb.ctx.sessionRouter.createManagedSession({
      harnessId: 'claude',
      title: 'SSE Ephemeral',
      isolation: 'readonly-session',
      cwd: tmpDir,
    })

    // 1. Direct /api/slots/events requires kernel auth token
    const unauth = await fetch(`${wb.baseUrl}/api/slots/events`)
    expect(unauth.status).toBe(401)

    const { createBridgeSlotsHandler } = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/bridge-api.js')).href
    )

    let activeTarget: { host: string; port: number; token: string } | null = null
    const fakeDshWeb = await createFakeDshWebServer()
    fakeDshWeb.register({
      kind: 'prefix',
      path: '/workbench-bridge/slots',
      handler: createBridgeSlotsHandler({
        slotsPrefix: '/workbench-bridge/slots',
        getTarget: () => activeTarget,
        getConnection: () => ({ admit: async () => ({ peer: { principal: { kind: 'owner' } } }) }),
        state: { mode: 'managed' },
      }),
    })

    const ac = new AbortController()
    try {
      // 2. CSRF / Method / Offline checks on /workbench-bridge/slots/events
      const noCsrf = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/events`)
      expect(noCsrf.status).toBe(403)

      const badMethod = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/events`, {
        method: 'POST',
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(badMethod.status).toBe(405)

      const offlineRes = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/events`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(offlineRes.status).toBe(503)
      expect((await offlineRes.json()).offline).toBe(true)

      // 3. Connect authenticated SSE stream via bridge-api.js
      activeTarget = { host: wb.host, port: wb.port, token: wb.launchToken }
      const sseRes = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/events`, {
        headers: {
          accept: 'text/event-stream',
          'X-Workbench-Bridge': '1',
          Origin: fakeDshWeb.origin,
          'Sec-Fetch-Site': 'same-origin',
        },
        signal: ac.signal,
      })
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')

      const sse = createSseReader(sseRes)
      const first = await sse.nextEvent((ev) => ev.event === 'state')
      expect(first.data.ok).toBe(true)
      expect(first.data.flows).toEqual([])
      expect(JSON.stringify(first.data)).not.toContain(wb.launchToken)

      // 4. Draft a flow via bridge POST -> SSE immediately pushes updated flow snapshot (zero polling)
      const draftRes = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/flow/draft`, {
        method: 'POST',
        headers: {
          'X-Workbench-Bridge': '1',
          Origin: fakeDshWeb.origin,
          'Sec-Fetch-Site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          name: 'SSE实时推流测试',
          steps: [
            {
              stepId: 's1',
              title: '只读分析',
              harnessId: 'dsh',
              instruction: 'analyze',
              permission: 'readonly',
              isolation: 'readonly-session',
            },
          ],
        }),
      })
      expect(draftRes.status).toBe(200)

      const flowEv = await sse.nextEvent(
        (ev) => ev.event === 'state' && ev.data.flows?.some((f: any) => f.name === 'SSE实时推流测试'),
      )
      expect(flowEv.data.flows[0].steps).toHaveLength(1)

      // 5. Ephemeral assistant.text-delta -> triggers throttled SSE state push with streamText
      for (const fn of stubListeners) {
        fn({ sessionId: 'cl_sse_1', turnId: 't_sse_1', seq: 1, delta: 'SSE流式增量', completed: false })
      }
      const streamEv = await sse.nextEvent(
        (ev) =>
          ev.event === 'state' &&
          ev.data.sessions?.some((s: any) => s.managedSessionId === managed.managedSessionId && s.streamText === 'SSE流式增量'),
      )
      expect(streamEv.data.sessions[0].streamPreview).toContain('SSE流式增量')

      // 6. syncLog approval.requested -> triggers immediate SSE state push
      const pendingTicket = wb.ctx.syncLog.append({
        channelId: 'session:sse-test',
        componentId: 'comp-approval-gate',
        type: 'approval.requested',
        originPlatform: 'desktop',
        actorId: 'harness:claude',
        idempotencyKey: 'sse-approval-test-1',
        payload: {
          requestId: 'req_sse_1',
          harnessId: 'claude',
          sessionId: 'cl_sse_1',
          toolName: 'Bash',
          summary: 'rm -rf /tmp/test',
          isOutOfBounds: true,
        },
      })
      expect(pendingTicket.deduplicated).toBe(false)
      const approvalEv = await sse.nextEvent(
        (ev) => ev.event === 'state' && ev.data.approvals?.some((a: any) => a.requestId === 'req_sse_1'),
      )
      expect(approvalEv.data.approvals[0].toolName).toBe('Bash')

      // 7. Abort client stream -> cleanly unregisters upstream SSE listener & allows swift server stop()
      ac.abort()
      await sse.cancel().catch(() => {})
      await new Promise((r) => setTimeout(r, 80))

      const stopStarted = Date.now()
      await wb.stop()
      workbenches.pop()
      expect(Date.now() - stopStarted).toBeLessThan(3000)
    } finally {
      ac.abort()
      await fakeDshWeb.close()
    }
  })

  it('consumes live SSE updates and reconnects after stream drop in packages/dsh-bridge/client.js without HTTP polling', async () => {
    const clientSrc = readFileSync(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/client.js'), 'utf8')
    let loadedModule: { id: string; factory: (req: (id: string) => any) => any } | null = null

    const encoder = new TextEncoder()
    let sseConnectCount = 0
    let stateGetCount = 0
    let activeController: ReadableStreamDefaultController<Uint8Array> | null = null

    const basePayload = {
      ok: true,
      hostBridgeConnected: true,
      sessions: [],
      flows: [],
      approvals: [],
      mergeReviews: [],
      harnesses: [{ harnessId: 'dsh', displayName: 'DeepSeek Harness', enabled: true, defaultPermission: 'ask', detected: true, available: true, detail: '可用' }],
      compare: { componentId: 'comp-compare', available: false, path: '/plugins/harness-compare', embedPath: '/plugins/harness-compare?embed=1', status: 'unavailable' },
    }

    const mockFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workbench-bridge/slots/events')) {
        expect((init?.headers as Record<string, string>)?.['X-Workbench-Bridge']).toBe('1')
        sseConnectCount += 1
        if (sseConnectCount === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeController = controller
              controller.enqueue(encoder.encode(`event: state\ndata: ${JSON.stringify(basePayload)}\n\n`))
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch {}
              }, { once: true })
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            activeController = controller
            controller.enqueue(
              encoder.encode(
                `event: state\ndata: ${JSON.stringify({
                  ...basePayload,
                  flows: [{ flowId: 'flow_sse_2', name: '重连推送流', status: 'running', steps: [] }],
                })}\n\n`,
              ),
            )
            init?.signal?.addEventListener('abort', () => {
              try { controller.close() } catch {}
            }, { once: true })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.endsWith('/workbench-bridge/slots/state')) {
        stateGetCount += 1
      }
      return new Response(JSON.stringify(basePayload), { status: 200 })
    }

    const sandbox: any = {
      window: { __ModuleLoader__: { load(mod: any) { loadedModule = mod } }, addEventListener() {}, removeEventListener() {} },
      fetch: mockFetch,
      AbortController,
      TextDecoder,
      setTimeout,
      clearTimeout,
      URL,
      Map,
      Set,
      Promise,
    }
    vm.runInNewContext(clientSrc, sandbox)

    const React = {
      createElement: () => ({}),
      useState: (init: any) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useMemo: (f: () => any) => f(),
      useCallback: (f: any) => f,
      useRef: (v: any) => ({ current: v }),
    }
    const plugin = loadedModule!.factory(() => React)
    const disposers: Array<() => void> = []
    let capturedStore: any = null

    plugin.apply({
      locale: { register: () => () => {}, bind: () => (k: string) => k },
      theme: { getTheme: () => ({ active: { colorScheme: 'light' } }) },
      on: () => () => {},
      effect: (fn: () => any) => {
        const res = fn()
        if (typeof res === 'function') disposers.push(res)
      },
      slots: {
        inject: (_name: string, fn: () => any) => {
          const off = fn()
          if (typeof off === 'function') disposers.push(off)
        },
        register: (desc: any) => {
          if (desc.name === 'conversation.input.dock') {
            capturedStore = desc.inject('s1').slotsStore
          }
          return () => {}
        },
      },
    })

    try {
      await new Promise((r) => setTimeout(r, 30))
      expect(sseConnectCount).toBe(1)
      expect(stateGetCount).toBe(0)
      expect(capturedStore.getSnapshot().offline).toBe(false)
      expect(capturedStore.getSnapshot().data.flows).toEqual([])

      // Server pushes an incremental state event -> client updates immediately with zero HTTP GET /state
      activeController!.enqueue(
        encoder.encode(
          `event: state\ndata: ${JSON.stringify({
            ...basePayload,
            flows: [{ flowId: 'flow_sse_1', name: '实时事件推送', status: 'running', steps: [] }],
          })}\n\n`,
        ),
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(capturedStore.getSnapshot().data.flows[0].flowId).toBe('flow_sse_1')
      expect(stateGetCount).toBe(0)

      // Stream drops -> client transitions offline and reconnects automatically via backoff (~500ms)
      activeController!.close()
      await new Promise((r) => setTimeout(r, 30))
      expect(capturedStore.getSnapshot().offline).toBe(true)

      await new Promise((r) => setTimeout(r, 650))
      expect(sseConnectCount).toBe(2)
      expect(capturedStore.getSnapshot().offline).toBe(false)
      expect(capturedStore.getSnapshot().data.flows[0].flowId).toBe('flow_sse_2')
      expect(stateGetCount).toBe(0)
    } finally {
      for (const off of [...disposers].reverse()) off()
    }
  })

  it('validates DSH 0.3.0-rc.1 PeerScope admission and normalized fallback in bridge-api.js', async () => {
    const { checkConnectionAdmission, createBridgeSlotsHandler } = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/bridge-api.js')).href
    )

    const relativeReq = {
      method: 'GET',
      url: '/workbench-bridge/slots/state',
      headers: { host: '127.0.0.1:4321', 'x-workbench-bridge': '1' },
    }

    // (a) Admitted owner peer succeeds without calling conn.admit (even if conn.admit throws)
    let admitCalls = 0
    const throwingConn = {
      admit: async () => {
        admitCalls += 1
        throw new TypeError('Invalid URL')
      },
    }
    const ownerRes = await checkConnectionAdmission(throwingConn, relativeReq, {
      principal: { kind: 'owner' },
    })
    expect(ownerRes).toEqual({ ok: true })
    expect(admitCalls).toBe(0)

    const invokeSlots = async (peer: unknown, conn: unknown) => {
      let statusCode = 0
      let bodyText = ''
      const res: any = {
        writableEnded: false,
        destroyed: false,
        writeHead(status: number) {
          statusCode = status
        },
        end(chunk?: string) {
          bodyText = String(chunk ?? '')
          this.writableEnded = true
        },
      }
      const handler = createBridgeSlotsHandler({
        slotsPrefix: '/workbench-bridge/slots',
        getTarget: () => null,
        getConnection: () => conn,
        state: { mode: 'managed' },
      })
      await handler(relativeReq as any, res, peer)
      return { status: statusCode, json: JSON.parse(bodyText) }
    }

    const handlerOwner = await invokeSlots({ principal: { kind: 'owner' } }, throwingConn)
    expect(handlerOwner.status).toBe(503)
    expect(handlerOwner.json.offline).toBe(true)
    expect(admitCalls).toBe(0)

    // (b) Non-owner peer returns 403 Owner access required
    const guestRes = await checkConnectionAdmission(throwingConn, relativeReq, {
      principal: { kind: 'guest' },
    })
    expect(guestRes).toEqual({ ok: false, status: 403, error: 'Owner access required' })
    const handlerGuest = await invokeSlots({ principal: { kind: 'guest' } }, throwingConn)
    expect(handlerGuest).toEqual({ status: 403, json: { ok: false, error: 'Owner access required' } })

    // (c) Aborted peer returns 401 Authentication required
    const ac = new AbortController()
    ac.abort()
    const abortedRes = await checkConnectionAdmission(throwingConn, relativeReq, {
      signal: ac.signal,
      principal: { kind: 'owner' },
    })
    expect(abortedRes).toEqual({ ok: false, status: 401, error: 'Authentication required' })
    const handlerAborted = await invokeSlots(
      { signal: ac.signal, principal: { kind: 'owner' } },
      throwingConn,
    )
    expect(handlerAborted).toEqual({ status: 401, json: { ok: false, error: 'Authentication required' } })

    // (d) Missing peer falls back to conn.admit with a normalized absolute url
    let capturedTrustReq: any = null
    const capturingConn = {
      admit: async (trustReq: any) => {
        capturedTrustReq = trustReq
        return { peer: { principal: { kind: 'owner' } } }
      },
    }
    const fallbackRes = await checkConnectionAdmission(capturingConn, relativeReq)
    expect(fallbackRes).toEqual({ ok: true })
    expect(capturedTrustReq).toEqual({
      headers: relativeReq.headers,
      method: 'GET',
      url: 'http://127.0.0.1:4321/workbench-bridge/slots/state',
      socket: undefined,
      signal: undefined,
    })
  })

  it('normalizes dbPath, forwards --db to spawned kernel CLI, and bounds state.logs to cfg.logLines', async () => {
    const { normalize } = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/index.js')).href
    )
    const { createController } = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/kernel-controller.js')).href
    )

    expect(normalize({}).dbPath).toBe('')
    expect(normalize({ dbPath: '   ' }).dbPath).toBe('')
    expect(normalize({ dbPath: 123 as any }).dbPath).toBe('')
    expect(normalize({ dbPath: '  /tmp/workbench-soak.db  ' }).dbPath).toBe('/tmp/workbench-soak.db')

    const tmpDir = mkTmp('wb-bridge-soak-')
    const argvOut = join(tmpDir, 'argv.json')
    const shimPath = join(tmpDir, 'shim-cli.mjs')
    const dbFile = join(tmpDir, 'soak.db')

    writeFileSync(
      shimPath,
      `
import { writeFileSync } from 'node:fs'
import http from 'node:http'
const args = process.argv.slice(2)
writeFileSync(${JSON.stringify(argvOut)}, JSON.stringify(args), 'utf8')
for (let i = 0; i < 25; i += 1) console.log('soak-line-' + i)
const portIdx = args.indexOf('--port')
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3090
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, mode: 'prod', port }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<html><title>DSH Workbench</title></html>')
})
srv.listen(port, '127.0.0.1')
const stop = () => { srv.closeIdleConnections?.(); srv.close(() => process.exit(0)) }
process.on('message', (m) => { if (m && m.type === 'workbench:shutdown') stop() })
process.on('SIGTERM', stop)
`,
      'utf8',
    )

    const getFreePort = () =>
      new Promise<number>((res, rej) => {
        const s = http.createServer()
        s.listen(0, '127.0.0.1', () => {
          const addr = s.address()
          const p = typeof addr === 'object' && addr ? addr.port : 0
          s.close((err) => (err ? rej(err) : res(p)))
        })
        s.on('error', rej)
      })

    const noopLog = { info() {}, warn() {}, error() {} }
    const makeState = (port: number) => ({
      phase: 'idle',
      mode: 'stopped',
      running: false,
      error: '',
      port,
      frameUrl: '',
      themeSync: false,
      embedPort: null,
      cliPath: shimPath,
      pid: null,
      startedAt: null,
      logs: [] as string[],
    })

    const port1 = await getFreePort()
    const state1 = makeState(port1)
    const cfg1 = normalize({
      host: '127.0.0.1',
      port: port1,
      cliPath: shimPath,
      dbPath: `  ${dbFile}  `,
      embedProxy: false,
      logLines: 10,
      startupTimeoutMs: 5000,
    })
    const ctrl1 = createController({ cfg: cfg1, state: state1, log: noopLog, workspaceRoot: tmpDir })
    try {
      const start1 = await ctrl1.start()
      expect(start1.ok).toBe(true)
      const argv1 = JSON.parse(readFileSync(argvOut, 'utf8')) as string[]
      const dbIdx = argv1.indexOf('--db')
      expect(dbIdx).toBeGreaterThanOrEqual(0)
      expect(argv1[dbIdx + 1]).toBe(dbFile)

      for (let i = 0; i < 40; i += 1) {
        if (state1.logs.some((l) => l.includes('soak-line-24'))) break
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(state1.logs.length).toBe(10)
      expect(state1.logs.some((l) => l.includes('soak-line-0'))).toBe(false)
      expect(state1.logs.some((l) => l.includes('soak-line-24'))).toBe(true)
    } finally {
      await ctrl1.dispose()
    }
    expect(state1.logs.length).toBe(10)
    expect(state1.logs.at(-1)).toContain('[bridge] base exited')

    const port2 = await getFreePort()
    const state2 = makeState(port2)
    const cfg2 = normalize({
      host: '127.0.0.1',
      port: port2,
      cliPath: shimPath,
      dbPath: '   ',
      embedProxy: false,
      logLines: 10,
      startupTimeoutMs: 5000,
    })
    const ctrl2 = createController({ cfg: cfg2, state: state2, log: noopLog, workspaceRoot: tmpDir })
    try {
      const start2 = await ctrl2.start()
      expect(start2.ok).toBe(true)
      const argv2 = JSON.parse(readFileSync(argvOut, 'utf8')) as string[]
      expect(argv2).not.toContain('--db')
    } finally {
      await ctrl2.dispose()
    }
  })
})
