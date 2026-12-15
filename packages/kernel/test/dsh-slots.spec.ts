import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { afterAll, describe, expect, it } from 'vitest'
import type { AssistantTextEvent, ExecutionPermission, HarnessAdapter, HarnessSessionRef } from '@workbench/shared'
import { createWorkbench, type WorkbenchInstance } from '../src/bootstrap.js'
import { STAGE1_COMPONENT_MANIFESTS, validateComponentGraph } from '../src/components/manifests.js'
import { collectFilesRecursive } from './helpers/dsh-relay-fixtures.js'
import { createFakeDshWebServer } from './helpers/dsh-webserver-mock.js'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')

interface FakeVNode {
  type: unknown
  props: Record<string, any>
  children: unknown[]
}

function createStubAdapter(harnessId: string): HarnessAdapter {
  let seq = 0
  const textListeners = new Set<(ev: AssistantTextEvent) => void>()
  const stateListeners = new Set<(ev: { sessionId: string; state: HarnessSessionRef['runState'] }) => void>()
  const sessions = new Map<string, HarnessSessionRef>()

  return {
    harnessId,
    async listSessions() {
      return [...sessions.values()]
    },
    async createSession(input) {
      const sid = `${harnessId}_sess_${++seq}`
      const ref: HarnessSessionRef = {
        harnessId,
        sessionId: sid,
        title: input.title,
        workspacePath: input.cwd ?? input.workspaceId,
        effectivePermission: input.permission,
        runState: 'idle',
        updatedAt: Date.now(),
      }
      sessions.set(sid, ref)
      return ref
    },
    async setSessionPermission(sessionId, permission: ExecutionPermission) {
      const rec = sessions.get(sessionId)
      if (rec) rec.effectivePermission = permission
    },
    async enqueuePrompt(input) {
      const turnId = input.turnId || `${harnessId}_turn_${++seq}`
      const fullText = `[${harnessId}] reply to: ${input.text.slice(0, 60)}`
      setTimeout(() => {
        for (const fn of textListeners) {
          fn({ sessionId: input.sessionId, turnId, requestId: input.requestId, seq: 1, delta: fullText, completed: false })
          fn({ sessionId: input.sessionId, turnId, requestId: input.requestId, seq: 2, completed: true, fullText })
        }
      }, 10)
      return { accepted: true, turnId }
    },
    async cancelSession() {},
    async disposeSession(sessionId) {
      sessions.delete(sessionId)
    },
    onAssistantText(handler) {
      textListeners.add(handler)
      return () => textListeners.delete(handler)
    },
    onStateChange(handler) {
      stateListeners.add(handler)
      return () => stateListeners.delete(handler)
    },
    onApprovalRequest() {
      return () => {}
    },
  }
}

function createMiniReact() {
  const effects: Array<() => void> = []
  let stateCursor = 0
  let stateSlots: any[] = []
  const React = {
    createElement(type: unknown, props: Record<string, any> | null, ...children: unknown[]): FakeVNode {
      return { type, props: props || {}, children: children.flat() }
    },
    useState(init: any) {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
      const set = (next: any) => {
        stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
      }
      return [stateSlots[idx], set]
    },
    useEffect(fn: () => void | (() => void)) {
      effects.push(() => {
        const clean = fn()
        if (typeof clean === 'function') clean()
      })
    },
    useMemo: (fn: () => any) => fn(),
    useCallback: (fn: any) => fn,
    useRef: (init: any) => ({ current: init }),
    __resetRender() {
      stateCursor = 0
      stateSlots = []
    },
    __flushEffects() {
      while (effects.length) effects.shift()?.()
    },
  }
  return React
}

function renderTree(node: unknown): any {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return node
  }
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node === 'object' && 'type' in (node as any)) {
    const vn = node as FakeVNode
    if (typeof vn.type === 'function') {
      return renderTree((vn.type as (p: any) => unknown)({ ...vn.props, children: vn.children }))
    }
    return { type: vn.type, props: vn.props, children: vn.children.map(renderTree) }
  }
  return node
}

function collectTags(tree: any, out: string[] = []): string[] {
  if (!tree) return out
  if (Array.isArray(tree)) {
    for (const item of tree) collectTags(item, out)
  } else if (typeof tree === 'object') {
    if (typeof tree.type === 'string') out.push(tree.type)
    if (Array.isArray(tree.children)) collectTags(tree.children, out)
  }
  return out
}

function collectText(tree: any, out: string[] = []): string[] {
  if (tree == null || typeof tree === 'boolean') return out
  if (typeof tree === 'string' || typeof tree === 'number') {
    out.push(String(tree))
  } else if (Array.isArray(tree)) {
    for (const item of tree) collectText(item, out)
  } else if (typeof tree === 'object' && Array.isArray(tree.children)) {
    collectText(tree.children, out)
  }
  return out
}

describe('M4 Slice 4: DSH Native React Slots, Host Bridge Slots Proxy & comp-compare', () => {
  const tempDirs: string[] = []
  const workbenches: WorkbenchInstance[] = []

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

  it('enforces maxFileLines <= 800, 8 archRules, C9 decoupling, Stage 1C manifests, and DSH native slot constraints', () => {
    const filesToCheck = [
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge')),
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/kernel/src')),
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/shared/src')),
      resolve(WORKSPACE_ROOT, 'packages/kernel/test/dsh-slots.spec.ts'),
    ]
    for (const file of filesToCheck) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).length
      expect(lines, `${file} exceeds 800 lines (${lines})`).toBeLessThanOrEqual(800)
    }

    for (const file of collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge')).filter((f) =>
      /\.(js|mjs|ts)$/.test(f),
    )) {
      const src = readFileSync(file, 'utf8')
      expect(src).not.toMatch(/from\s+['"](@workbench\/(kernel|web|client-sdk|plugin-)|hono|vue|vue-router|node:sqlite)['"]/)
    }

    for (const file of [
      'packages/kernel/src/components/slot-gateway.ts',
      'packages/kernel/src/components/slot-gateway-types.ts',
      'packages/kernel/src/components/slot-gateway-routes.ts',
    ]) {
      const src = readFileSync(resolve(WORKSPACE_ROOT, file), 'utf8')
      expect(src).not.toMatch(/@workbench\/(dsh-bridge|web|client-sdk|plugin-)/)
      expect(src).not.toMatch(/permissionPresets|sessionController|dsh\.worktrees|dsh-bridge/)
    }

    const ordered = validateComponentGraph(STAGE1_COMPONENT_MANIFESTS)
    for (const id of ['comp-slot-gateway', 'comp-step-chain', 'comp-session-drawer', 'comp-compare']) {
      expect(ordered.some((m) => m.id === id), `Missing manifest ${id}`).toBe(true)
    }

    const clientSrc = readFileSync(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/client.js'), 'utf8')
    expect(clientSrc).toContain("require('react')")
    expect(clientSrc).toContain("['uiSession', 'uiSession.sessionStatus']")
    expect(clientSrc).toContain('--dsw-alias-bg-base')
    expect(clientSrc).not.toMatch(/SenseVoice|conversation\.input\.activity|getUserMedia/i)
  })

  it('powers /api/slots/* (permission grant anti-escalation, settings scan/update, flow clamping, ephemeral stream, comp-compare) and enforces bridge-api.js CSRF & token isolation', async () => {
    const tmpDir = mkTmp('wb-m4-slots-')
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

    // Register stub adapters for deterministic flow + followup verification
    wb.ctx.sessionRouter.registerAdapter(createStubAdapter('dsh'))
    wb.ctx.sessionRouter.registerAdapter(createStubAdapter('claude'))

    // 1. Unauthenticated /api/slots/state must be rejected (401)
    const unauth = await fetch(`${wb.baseUrl}/api/slots/state`)
    expect(unauth.status).toBe(401)

    // 2. Host-side bridge-api.js proxy security checks over real Node HTTP (req, res)
    const { createBridgeSlotsHandler } = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/bridge-api.js')).href
    )

    let activeTarget: { host: string; port: number; token: string } | null = null
    let admitResult: any = { peer: { principal: { kind: 'owner' } } }
    const fakeDshWeb = await createFakeDshWebServer()
    fakeDshWeb.register({
      kind: 'prefix',
      path: '/workbench-bridge/slots',
      handler: createBridgeSlotsHandler({
        slotsPrefix: '/workbench-bridge/slots',
        getTarget: () => activeTarget,
        getConnection: () => ({ admit: async () => admitResult }),
        state: { mode: 'managed' },
      }),
    })

    try {
      // Missing CSRF header -> 403
      const noCsrf = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`)
      expect(noCsrf.status).toBe(403)

      // Cross-site Sec-Fetch-Site -> 403
      const crossSite = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1', 'Sec-Fetch-Site': 'cross-site' },
      })
      expect(crossSite.status).toBe(403)

      // Real DSH connection.admit rejection shapes -> 401 / 403
      admitResult = { rejection: 401 }
      const unauthAdmit = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(unauthAdmit.status).toBe(401)

      admitResult = { peer: { principal: { kind: 'guest' } } }
      const nonOwnerAdmit = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(nonOwnerAdmit.status).toBe(403)

      admitResult = false
      const denied = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(denied.status).toBe(403)

      // rejection: null must NOT coerce to Number(null) === 0 -> false 403
      admitResult = { peer: { principal: { kind: 'owner' } }, rejection: null }
      const nullRejOffline = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(nullRejOffline.status).toBe(503)

      admitResult = { ok: true, rejection: null }
      const nullRejOkTrue = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(nullRejOkTrue.status).toBe(503)
      admitResult = { peer: { principal: { kind: 'owner' } } }

      // Disallowed route subpath -> 404
      const badPath = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/secret-route`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(badPath.status).toBe(404)

      // Offline target -> fail-open 503 JSON
      const offlineResp = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/state`, {
        headers: { 'X-Workbench-Bridge': '1' },
      })
      expect(offlineResp.status).toBe(503)
      const offlineJson = await offlineResp.json()
      expect(offlineJson.offline).toBe(true)

      // Wire real IPC launch target into host proxy (never sent to client!)
      activeTarget = { host: wb.host, port: wb.port, token: wb.launchToken }

      const callBridge = async (method: 'GET' | 'POST', subpath: string, body?: unknown) => {
        const resp = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/${subpath}`, {
          method,
          headers: {
            'X-Workbench-Bridge': '1',
            Origin: fakeDshWeb.origin,
            'Sec-Fetch-Site': 'same-origin',
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        const text = await resp.text()
        // Security invariant: 256-bit launchToken must NEVER appear in any bridge response
        expect(text).not.toContain(wb.launchToken)
        return { status: resp.status, json: JSON.parse(text) }
      }

      // 3. Initial state + scan + harness settings (3 items only)
      const st0 = await callBridge('GET', 'state')
      expect(st0.status).toBe(200)
      expect(st0.json.compare.componentId).toBe('comp-compare')
      expect(st0.json.compare.available).toBe(false)
      expect(st0.json.harnesses.map((h: any) => h.harnessId)).toEqual(['dsh', 'claude', 'codex'])

      const upd = await callBridge('POST', 'settings/harnesses', {
        harnessId: 'claude',
        enabled: true,
        defaultPermission: 'ask',
        avatarColor: '#C15F3C',
      })
      expect(upd.status).toBe(200)
      expect(upd.json.harness.defaultPermission).toBe('ask')
      expect(upd.json.harness.avatarColor).toBe('#C15F3C')

      const badColor = await callBridge('POST', 'settings/harnesses', {
        harnessId: 'claude',
        avatarColor: 'not-a-hex',
      })
      expect(badColor.status).toBe(400)

      // 4. Anti-silent-escalation on permission grant
      const silentEscalation = await callBridge('POST', 'permission/grant', {
        sessionId: 'sess-demo-1',
        harnessId: 'claude',
        level: 'auto',
        grantedByHuman: false,
      })
      expect(silentEscalation.status).toBe(403)

      const humanGrant = await callBridge('POST', 'permission/grant', {
        sessionId: 'sess-demo-1',
        harnessId: 'claude',
        level: 'auto',
        grantedByHuman: true,
      })
      expect(humanGrant.status).toBe(200)
      expect(humanGrant.json.effectivePermission).toBe('auto')

      // 5. Flow draft -> clamped step detection -> execution -> ephemeral preview (zero SQLite text-delta) -> followup
      const workDir = mkTmp('wb-m4-work-')
      const draft = await callBridge('POST', 'flow/draft', {
        name: 'DSH出方案→Claude编码',
        sourceCwd: workDir,
        dshSessionId: 'dsh-main-1',
        dshTurn: 1,
        steps: [
          {
            stepId: 'plan',
            title: '只读出方案',
            harnessId: 'dsh',
            instruction: '给出实现方案',
            permission: 'readonly',
            isolation: 'readonly-session',
          },
          {
            stepId: 'code',
            title: '隔离编码',
            harnessId: 'claude',
            instruction: '按方案修改代码',
            permission: 'auto', // > globalDefault 'ask' -> must clamp!
            isolation: 'temp-sandbox',
            handoffFromStepIds: ['plan'],
          },
        ],
      })
      expect(draft.status).toBe(200)
      expect(draft.json.flow.steps[1].clamped).toBe(true)
      expect(draft.json.flow.steps[1].effectivePermission).toBe('ask')

      const ran = await callBridge('POST', 'flow/run', {
        flowId: draft.json.flow.flowId,
        wait: true,
      })
      expect(ran.status).toBe(200)
      expect(ran.json.flow.status).toBe('completed')
      expect(ran.json.flow.steps[1].outputPreview).toContain('[claude] reply to:')

      // Verify ephemeral text-delta was cached in-memory for comp-session-drawer, NEVER written to SQLite sync_events
      const stAfter = await callBridge('GET', 'state')
      const claudeSess = stAfter.json.sessions.find((s: any) => s.harnessId === 'claude')
      expect(claudeSess).toBeDefined()
      expect(claudeSess.streamText).toContain('[claude] reply to:')
      const persistedEvents = wb.ctx.syncLog.resume({ channelId: claudeSess.channelId, afterChannelSeq: 0, limit: 100 })
      expect(persistedEvents.some((e) => e.type.includes('text-delta'))).toBe(false)

      // Isolated follow-up from comp-session-drawer
      const follow = await callBridge('POST', 'session/followup', {
        sessionId: claudeSess.managedSessionId,
        text: '补充边界单测',
        wait: true,
      })
      expect(follow.status).toBe(200)
      expect(follow.json.outputText).toContain('补充边界单测')

      // 6. Verify comp-compare descriptor dynamically turns available when real harness-compare plugin is enabled
      const loadedCompare = await wb.ctx.pluginManager.addPlugin(
        '@workbench/plugin-harness-compare',
        { defaultEngine: 'api-harness', defaultIsolationMode: 'read-only' },
        true,
      )
      expect(loadedCompare.status).toBe('active')
      const stWithCompare = await callBridge('GET', 'state')
      expect(stWithCompare.status).toBe(200)
      expect(stWithCompare.json.compare.componentId).toBe('comp-compare')
      expect(stWithCompare.json.compare.available).toBe(true)
      expect(stWithCompare.json.compare.path).toBe('/plugins/harness-compare')
      expect(stWithCompare.json.compare.embedPath).toBe('/plugins/harness-compare?embed=1')

      // 7. readNodeBody > 256KB returns 413 and client abort resolves cleanly without hanging
      const oversized = await fetch(`${fakeDshWeb.baseUrl}/workbench-bridge/slots/settings/harnesses`, {
        method: 'POST',
        headers: { 'X-Workbench-Bridge': '1', Origin: fakeDshWeb.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(270 * 1024) }),
      })
      expect(oversized.status).toBe(413)

      const abortHandler = createBridgeSlotsHandler({
        slotsPrefix: '/workbench-bridge/slots',
        getTarget: () => activeTarget,
        getConnection: null,
        state: { mode: 'managed' },
      })
      const mockReq: any = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/workbench-bridge/slots/settings/harnesses',
        headers: { 'x-workbench-bridge': '1', host: '127.0.0.1' },
        complete: false,
      })
      let abortStatus = 0
      const mockRes: any = {
        writableEnded: false,
        destroyed: false,
        writeHead(status: number) { abortStatus = status },
        end() { this.writableEnded = true },
      }
      const abortPromise = abortHandler(mockReq, mockRes)
      await Promise.resolve()
      mockReq.emit('data', Buffer.from('{"partial":'))
      mockReq.emit('aborted')
      await abortPromise
      expect(abortStatus).toBe(499)
      expect(mockReq.listenerCount('data')).toBe(0)
      expect(mockReq.listenerCount('close')).toBe(0)
    } finally {
      await fakeDshWeb.close()
    }
  })

  it('loads packages/dsh-bridge/client.js under DSH __ModuleLoader__, injects [uiSession, uiSession.sessionStatus], and renders all 4 native React Slots cleanly', async () => {
    const clientSrc = readFileSync(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/client.js'), 'utf8')
    const React = createMiniReact()
    let loadedModule: { id: string; factory: (req: (id: string) => any) => any } | null = null

    let activeSseRequests = 0
    let statePollRequests = 0
    let closeMockStream: (() => void) | null = null
    const mockSnapshotJson = JSON.stringify({
      ok: true,
      hostBridgeConnected: true,
      sessions: [
        {
          managedSessionId: 'ms_claude_1',
          harnessId: 'claude',
          adapterSessionId: 'cl_1',
          channelId: 'session:ms_claude_1',
          isolation: 'git-worktree',
          effectiveCwd: '/repo/.worktrees/ms_claude_1',
          branchName: 'wb/ms_claude_1',
          effectivePermission: 'ask',
          runState: 'idle',
          createdAt: Date.now(),
          streamText: '3 passed (120ms)',
          streamPreview: '3 passed (120ms)',
          hasHumanGrant: false,
        },
      ],
      flows: [
        {
          flowId: 'flow_1',
          name: '多步接力',
          status: 'completed',
          dshSessionId: 'dsh-s1',
          dshTurn: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          steps: [
            {
              stepId: 's1',
              index: 1,
              title: '出方案',
              harnessId: 'dsh',
              instruction: 'plan',
              requestedPermission: 'readonly',
              effectivePermission: 'readonly',
              clamped: false,
              isolation: 'readonly-session',
              handoffFromStepIds: [],
              requiresMergeReview: false,
              status: 'completed',
              sessionId: 'ms_dsh_1',
              outputPreview: '方案完成',
              outputText: '方案完成',
              durationMs: 1200,
            },
            {
              stepId: 's2',
              index: 2,
              title: 'Worktree编码',
              harnessId: 'claude',
              instruction: 'code',
              requestedPermission: 'auto',
              effectivePermission: 'ask',
              clamped: true,
              isolation: 'git-worktree',
              handoffFromStepIds: ['s1'],
              requiresMergeReview: true,
              status: 'completed',
              sessionId: 'ms_claude_1',
              branchName: 'wb/ms_claude_1',
              mergeReviewId: 'mr_1',
              outputPreview: '已通过单测',
              outputText: '已通过单测',
              durationMs: 1400,
            },
          ],
        },
      ],
      approvals: [],
      mergeReviews: [
        {
          reviewId: 'mr_1',
          managedSessionId: 'ms_claude_1',
          sandboxId: 'sb_1',
          harnessId: 'claude',
          channelId: 'session:ms_claude_1',
          sourceCwd: '/repo',
          effectiveCwd: '/repo/.worktrees/ms_claude_1',
          changes: [{ path: 'a.ts', status: 'modified', additions: 2, deletions: 0, patch: '', truncated: false }],
          status: 'pending',
          createdAt: Date.now(),
        },
      ],
      harnesses: [
        { harnessId: 'dsh', displayName: 'DeepSeek Harness', enabled: true, defaultPermission: 'ask', avatarColor: '#2B5B84', detected: true, available: true, detail: '可用' },
        { harnessId: 'claude', displayName: 'Claude Code', enabled: true, defaultPermission: 'ask', avatarColor: '#C15F3C', detected: true, available: true, detail: '已安装' },
        { harnessId: 'codex', displayName: 'Codex CLI', enabled: false, defaultPermission: 'readonly', avatarColor: '#5A5D66', detected: false, available: false, detail: '未检测到' },
      ],
      compare: { componentId: 'comp-compare', available: true, pluginId: 'harness-compare', path: '/plugins/harness-compare', embedPath: '/plugins/harness-compare?embed=1', status: 'active' },
    })

    const mockFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workbench-bridge/slots/events')) {
        activeSseRequests += 1
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode(`event: state\ndata: ${mockSnapshotJson}\n\n`))
            const onAbort = () => {
              try { controller.close() } catch {}
            }
            closeMockStream = onAbort
            init?.signal?.addEventListener('abort', onAbort, { once: true })
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }
      if (url.endsWith('/workbench-bridge/slots/state')) {
        statePollRequests += 1
        return new Response(mockSnapshotJson, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }

    const sandbox: any = {
      window: {
        __ModuleLoader__: { load(mod: any) { loadedModule = mod } },
        addEventListener() {},
        removeEventListener() {},
      },
      fetch: mockFetch,
      AbortController, TextDecoder, setTimeout, clearTimeout, URL, Map, Set, Promise,
    }
    vm.runInNewContext(clientSrc, sandbox)
    expect(loadedModule?.id).toBe('@workbench/dsh-bridge')

    const plugin = loadedModule!.factory((id: string) => {
      if (id === 'react') return React
      throw new Error(`Unexpected require(${id})`)
    })
    expect(plugin.inject).toEqual(['slots', 'theme', 'locale'])

    const registeredSlots = new Map<string, { desc: any; render: (props: any) => any }>()
    const injectedServiceSets: string[][] = []
    const disposers: Array<() => void> = []
    const selectedPanels: string[] = []
    const openedPanels: string[] = []
    const openedRightTabs: any[] = []
    const registeredRightTabTypes: any[] = []
    let layoutInjectCb: ((scoped: any) => any) | null = null
    const dicts: Record<string, any> = {}

    const statusMap = new Map([['dsh-s1', { pendingInteraction: 'approval' }]])
    const sessionStatusStore = {
      getSnapshot: () => statusMap,
      subscribe: () => () => {},
    }

    const fakeCtx: any = {
      locale: {
        register: (ns: string, d: any) => {
          dicts[ns] = d
          return () => {}
        },
        bind: (ns: string) => (k: string) => dicts[ns]?.zh?.[k] || k,
      },
      theme: { getTheme: () => ({ active: { colorScheme: 'dark' } }) },
      on: () => () => {},
      effect(fn: () => any) {
        const res = fn()
        if (typeof res === 'function') disposers.push(res)
      },
      inject(deps: string[], cb: (scoped: any) => any) {
        injectedServiceSets.push(deps)
        if (deps.length === 1 && deps[0] === 'layout') layoutInjectCb = cb
        const scoped: any = {
          uiSession: { sessionStatus: sessionStatusStore },
          'uiSession.sessionStatus': sessionStatusStore,
          sidebarRight: { openTab: (...args: any[]) => openedRightTabs.push(args) },
          sidebarRightTabs: { register: (def: any) => { registeredRightTabTypes.push(def); return () => {} } },
          layout: { selectPanel: (id: string) => selectedPanels.push(id), openPanel: (id: string) => openedPanels.push(id) },
        }
        const off = cb(scoped)
        if (typeof off === 'function') disposers.push(off)
      },
      slots: {
        inject(name: string, fn: () => any) {
          const off = fn()
          if (typeof off === 'function') disposers.push(off)
        },
        register(desc: any, render: any) {
          registeredSlots.set(desc.name, { desc, render })
          return () => registeredSlots.delete(desc.name)
        },
      },
    }

    try {
      plugin.apply(fakeCtx)
      await new Promise((r) => setTimeout(r, 25))
      expect(activeSseRequests).toBe(1)
      expect(statePollRequests).toBe(0)

      // Verify explicit ['uiSession', 'uiSession.sessionStatus'] injection + all 4 native slots + panel slots
      expect(injectedServiceSets).toContainEqual(['uiSession', 'uiSession.sessionStatus'])
      expect(registeredRightTabTypes.some((t) => t.id === 'workbench.step-chain' && t.kind === 'workbench.step-chain')).toBe(true)
      for (const slotName of [
        'sidebar.panellist',
        'main',
        'conversation.input.dock',
        'conversation.chat.turnTail',
        'sidebar.right.pane.tab',
        'sidebar.right.pane.tab.title',
        'shell.overlay',
        'settings.section',
      ]) {
        expect(registeredSlots.has(slotName), `Slot ${slotName} not registered`).toBe(true)
      }

      // 1. Render conversation.input.dock (no iframe, no second chat input)
      const dockEntry = registeredSlots.get('conversation.input.dock')!
      React.__resetRender()
      const dockTree = renderTree(dockEntry.render(dockEntry.desc.inject('dsh-s1')))
      expect(collectTags(dockTree)).not.toContain('iframe')
      expect(collectTags(dockTree)).not.toContain('textarea')
      expect(collectText(dockTree).join(' ')).toContain('接力:')
      expect(collectText(dockTree).join(' ')).toContain('收紧为只读')

      // Zero-intrusion invariant: empty single-turn chat must hide dock even when bridge is offline
      const idleStore = {
        getSnapshot: () => ({
          offline: true,
          hostSessionStatuses: new Map(),
          data: { flows: [], sessions: [], approvals: [], mergeReviews: [], harnesses: [] },
        }),
        subscribe: () => () => {},
      }
      React.__resetRender()
      const idleDockTree = renderTree(
        dockEntry.render({ ...dockEntry.desc.inject('idle-s1'), slotsStore: idleStore }),
      )
      expect(idleDockTree).toBeNull()

      // 2. Render conversation.chat.turnTail: single-turn returns null, multi-step renders bubble + relay + clamped
      const tailEntry = registeredSlots.get('conversation.chat.turnTail')!
      React.__resetRender()
      const singleTurnTree = renderTree(tailEntry.render({ ...tailEntry.desc.inject('other-session'), turn: 99 }))
      expect(singleTurnTree).toBeNull()

      React.__resetRender()
      const multiStepTree = renderTree(tailEntry.render({ ...tailEntry.desc.inject('dsh-s1'), turn: 1 }))
      expect(collectTags(multiStepTree)).not.toContain('iframe')
      const tailText = collectText(multiStepTree).join(' ')
      expect(tailText).toContain('↪ 接力自 第1步')
      expect(tailText).toContain('已钳制')
      expect(tailText).toContain('待合并审阅')

      // 3. Render sidebar.right.pane.tab (comp-step-chain) & trigger comp-compare open
      const rightEntry = registeredSlots.get('sidebar.right.pane.tab')!
      const rightInjected = rightEntry.desc.inject()
      React.__resetRender()
      const stepChainTree = renderTree(rightEntry.render(rightInjected))
      expect(collectTags(stepChainTree)).not.toContain('iframe')
      expect(collectText(stepChainTree).join(' ')).toContain('打开对比台 ↗')
      rightInjected.slotsStore.openCompareView()
      expect(selectedPanels).toEqual(['workbench'])
      expect(openedPanels).toEqual([])
      layoutInjectCb?.({ layout: { openPanel: (id: string) => openedPanels.push(id) } })
      rightInjected.slotsStore.openCompareView()
      expect(openedPanels).toEqual(['workbench'])
      expect(rightInjected.slotsStore.getSnapshot().targetRoutePath).toBe('/plugins/harness-compare')

      // 4. Open comp-session-drawer in shell.overlay and verify isolated stream + merge buttons
      const overlayEntry = registeredSlots.get('shell.overlay')!
      const overlayInjected = overlayEntry.desc.inject()
      overlayInjected.slotsStore.openSessionDrawer('ms_claude_1')
      React.__resetRender()
      const drawerTree = renderTree(overlayEntry.render(overlayInjected))
      const drawerText = collectText(drawerTree).join(' ')
      expect(drawerText).toContain('wb/ms_claude_1')
      expect(drawerText).toContain('3 passed (120ms)')
      expect(drawerText).toContain('确认合并')
      overlayInjected.slotsStore.closeSessionDrawer()

      // 5. Render settings.section (3 per-harness controls only, no theme toggle)
      const settingsEntry = registeredSlots.get('settings.section')!
      React.__resetRender()
      const settingsTree = renderTree(settingsEntry.render(settingsEntry.desc.inject()))
      const settingsText = collectText(settingsTree).join(' ')
      expect(settingsText).toContain('DeepSeek Harness (dsh)')
      expect(settingsText).toContain('Claude Code (claude)')
      expect(settingsText).toContain('Codex CLI (codex)')
      expect(settingsText).toContain('自动扫描本机执行端')
      expect(settingsText).not.toMatch(/深色模式|浅色模式|主题切换/)
    } finally {
      for (const off of [...disposers].reverse()) off()
      closeMockStream?.()
    }
    expect(registeredSlots.size).toBe(0)
  })
})
