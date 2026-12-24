import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGENT_TOKEN_HEADER,
  DshSessionOrchestrator,
  HarnessPool,
  MemoryOutboxWorker,
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  createAgentToken,
  createLocalAgentMiddleware,
  createTaskBoardHttpHandler,
  readRuntimeInfo,
  removeRuntimeInfoIfOwned,
  resolveRuntimeInfoPath,
  writeRuntimeInfo,
  type DshSessionControllerLike,
} from '../src/index.js'

const pluginRoot = resolve(import.meta.dirname, '..')
const mcpScript = join(pluginRoot, 'lib', 'antigravity-mcp.js')
const hookScript = join(pluginRoot, 'lib', 'antigravity-hook.js')

const cleanupFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolveSrv) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveSrv({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
    })
  })
}

function httpReq(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          ...options.headers,
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolveReq({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', rejectReq)
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitForCondition(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitForCondition timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Antigravity Native MCP Bridge: runtime.json & Fail-Closed local token auth', () => {
  it('writes, reads, and owner-guardedly removes runtime.json', () => {
    const dshHome = makeTempDir('tb-rt-')
    const token = createAgentToken()
    const path = writeRuntimeInfo({
      version: 1,
      pid: process.pid,
      host: '127.0.0.1',
      port: 3080,
      apiPrefix: '/api/task-board',
      agentToken: token,
      dshHome,
      startedAt: Date.now(),
    })
    expect(path).toBe(resolveRuntimeInfoPath(dshHome))
    expect(readRuntimeInfo(dshHome)?.agentToken).toBe(token)

    // Wrong owner must NOT delete file
    removeRuntimeInfoIfOwned(path, process.pid + 1, token)
    expect(existsSync(path)).toBe(true)
    removeRuntimeInfoIfOwned(path, process.pid, 'wrong-token-value-123456')
    expect(existsSync(path)).toBe(true)

    // Exact owner deletes cleanly
    removeRuntimeInfoIfOwned(path, process.pid, token)
    expect(existsSync(path)).toBe(false)
  })

  it('enforces strict Fail-Closed token verification and blocks browser Origin headers', async () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const bus = new TaskBoardEventBus(store)
    const token = createAgentToken()
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      connection: { admit: () => ({ rejection: 401 }) },
      apiPrefix: '/api/task-board',
      agentToken: token,
    })
    const localMw = createLocalAgentMiddleware({
      apiPrefix: '/api/task-board',
      expectedToken: token,
      handler,
    })
    const { server, port } = await startServer((req, res) => {
      void localMw(req, res, () => handler(req, res))
    })
    cleanupFns.push(async () => {
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    // Missing token falls through to DSH cookie auth -> 401
    expect((await httpReq(port, '/api/task-board/health')).status).toBe(401)
    // Wrong token -> 403
    expect(
      (await httpReq(port, '/api/task-board/health', { headers: { [AGENT_TOKEN_HEADER]: 'bad-token' } })).status,
    ).toBe(403)
    // Valid token WITH browser Origin header -> 403 (anti-CSRF/CORS)
    expect(
      (
        await httpReq(port, '/api/task-board/health', {
          headers: { [AGENT_TOKEN_HEADER]: token, Origin: 'http://evil.example' },
        })
      ).status,
    ).toBe(403)
    // Valid token on loopback without Origin -> 200
    expect(
      (await httpReq(port, '/api/task-board/health', { headers: { [AGENT_TOKEN_HEADER]: token } })).status,
    ).toBe(200)
  })

  it('prevents DshSessionOrchestrator from hijacking tasks assigned to external_agent', async () => {
    const dshHome = makeTempDir('tb-ext-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    const harnessPool = new HarnessPool(store)
    const previewManager = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })
    let createCalls = 0
    const mockSc: DshSessionControllerLike = {
      async create() {
        createCalls += 1
        return { sessionId: `s_${createCalls}` }
      },
      async prompt() { return { accepted: true } },
      async wait() { return { reason: 'idle', state: { cursor: 0 } } },
    }
    const orch = new DshSessionOrchestrator({
      store,
      bus,
      harnessPool,
      previewManager,
      sessionController: mockSc,
      dshHome,
    })
    orch.start()
    cleanupFns.push(async () => {
      orch.stop()
      harnessPool.stop()
      await previewManager.stop()
      bus.disposeAll()
      store.close()
    })

    store.upsertNode({
      id: 'antigravity',
      displayName: 'Antigravity (反重力)',
      kind: 'external_agent',
      connState: 'active_online',
      declaredCapabilities: ['code_edit', 'image_gen'],
      verifiedCapabilities: ['code_edit', 'image_gen'],
    })
    const proj = store.createProject({ name: 'Demo', rootPath: dshHome, isGitRepo: false })
    store.createTask({ projectId: proj.id, title: 'External UI task', assignedNodeId: 'antigravity' })

    await new Promise((r) => setTimeout(r, 150))
    expect(createCalls).toBe(0)
  })

  it('spawns real antigravity-mcp.js: registers node with image_gen, serves MCP tools, downgrades cleanly on EOF', async () => {
    const dshHome = makeTempDir('tb-mcp-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    const harnessPool = new HarnessPool(store)
    const outboxWorker = new MemoryOutboxWorker(store, {
      transport: { async send() { return { ok: true, archiveRef: 'memd://raw/mock' } } },
    })
    const token = createAgentToken()
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      connection: { admit: () => ({ rejection: 401 }) },
      apiPrefix: '/api/task-board',
      agentToken: token,
    })
    const localMw = createLocalAgentMiddleware({
      apiPrefix: '/api/task-board',
      expectedToken: token,
      handler,
    })
    const { server, port } = await startServer((req, res) => {
      void localMw(req, res, () => handler(req, res))
    })
    writeRuntimeInfo({
      version: 1,
      pid: process.pid,
      host: '127.0.0.1',
      port,
      apiPrefix: '/api/task-board',
      agentToken: token,
      dshHome,
      startedAt: Date.now(),
    })

    const proj = store.createProject({ name: 'McpProj', rootPath: dshHome, isGitRepo: false })
    const task = store.createTask({ projectId: proj.id, title: 'Review visual polish', assignedNodeId: 'antigravity' })

    const mcpProc = spawn(process.execPath, [mcpScript], {
      env: { ...process.env, DSH_HOME: dshHome },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    cleanupFns.push(async () => {
      if (!mcpProc.killed) mcpProc.kill()
      harnessPool.stop()
      outboxWorker.stop()
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    const lines: Array<Record<string, unknown>> = []
    let buf = ''
    mcpProc.stdout.setEncoding('utf8')
    mcpProc.stdout.on('data', (chunk: string) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
        idx = buf.indexOf('\n')
      }
    })

    const rpc = (id: number, method: string, params: unknown = {}) => {
      mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    }

    // 1. Wait for auto-registration of antigravity node with image_gen capability
    await waitForCondition(() => store.getNode('antigravity')?.connState === 'active_online')
    const agyNode = store.getNode('antigravity')!
    expect(agyNode.kind).toBe('external_agent')
    expect(agyNode.verifiedCapabilities).toContain('image_gen')

    // 2. Verify MCP initialize + tools/list + tools/call
    rpc(1, 'initialize', { protocolVersion: '2025-03-26' })
    rpc(2, 'tools/list')
    rpc(3, 'tools/call', { name: 'task_board_status', arguments: {} })
    rpc(4, 'tools/call', {
      name: 'task_board_reply',
      arguments: { taskId: task.id, content: '反重力已接单并开始检查。', senderSessionId: 'agy_test_1' },
    })

    await waitForCondition(() => lines.some((l) => l.id === 4))
    const listRes = lines.find((l) => l.id === 2) as {
      result: {
        tools: Array<{
          name: string
          inputSchema?: { properties?: Record<string, { enum?: string[] }> }
        }>
      }
    }
    expect(listRes.result.tools.map((t) => t.name)).toContain('task_board_wait_events')
    const claimSchema = listRes.result.tools.find((t) => t.name === 'task_board_claim_task')?.inputSchema
    expect(claimSchema?.properties?.role?.enum).toEqual(['research', 'implement', 'review'])
    const completeSchema = listRes.result.tools.find((t) => t.name === 'task_board_complete_run')?.inputSchema
    expect(completeSchema?.properties?.outcome?.enum).toEqual(['accepted', 'failed'])
    expect(store.listMessages(task.id).some((m) => m.senderId === 'antigravity')).toBe(true)

    // 2b. Verify MCP rejects invalid role/outcome before mutating state and accepts canonical values
    const enumTask = store.createTask({ projectId: proj.id, title: 'MCP enum validation', assignedNodeId: 'antigravity' })
    store.lockSpec({ taskId: enumTask.id, specText: 'v1 spec', autoQueue: true })

    const parseToolText = (id: number): Record<string, unknown> => {
      const msg = lines.find((l) => l.id === id) as { result: { content: Array<{ text: string }> } }
      return JSON.parse(msg.result.content[0]!.text) as Record<string, unknown>
    }

    rpc(5, 'tools/call', {
      name: 'task_board_claim_task',
      arguments: { taskId: enumTask.id, expectedSpecVersion: 1, role: 'test', sessionId: 'agy_enum_bad' },
    })
    await waitForCondition(() => lines.some((l) => l.id === 5))
    expect(parseToolText(5)).toMatchObject({ ok: false, code: 'INVALID_INPUT' })
    expect(store.getTask(enumTask.id)?.stage).toBe('queued')
    expect(store.getTask(enumTask.id)?.claimedByNodeId).toBeNull()

    rpc(6, 'tools/call', {
      name: 'task_board_claim_task',
      arguments: { taskId: enumTask.id, expectedSpecVersion: 1, role: 'implement', sessionId: 'agy_enum_ok' },
    })
    await waitForCondition(() => lines.some((l) => l.id === 6))
    const claimOk = parseToolText(6) as { ok: boolean; run: { id: string; role: string } }
    expect(claimOk.ok).toBe(true)
    expect(claimOk.run.role).toBe('implement')

    rpc(7, 'tools/call', {
      name: 'task_board_complete_run',
      arguments: { taskId: enumTask.id, runId: claimOk.run.id, submittedSpecVersion: 1, outcome: 'rejected' },
    })
    rpc(8, 'tools/call', {
      name: 'task_board_complete_run',
      arguments: { taskId: enumTask.id, runId: claimOk.run.id, submittedSpecVersion: 1, outcome: 'succeeded' },
    })
    await waitForCondition(() => lines.some((l) => l.id === 8))
    expect(parseToolText(7)).toMatchObject({ ok: false, code: 'INVALID_INPUT' })
    expect(parseToolText(8)).toMatchObject({ ok: false, code: 'INVALID_INPUT' })
    expect(store.listRuns(enumTask.id).find((r) => r.id === claimOk.run.id)?.status).toBe('running')

    rpc(9, 'tools/call', {
      name: 'task_board_complete_run',
      arguments: { taskId: enumTask.id, runId: claimOk.run.id, submittedSpecVersion: 1, outcome: 'accepted' },
    })
    await waitForCondition(() => lines.some((l) => l.id === 9))
    expect((parseToolText(9) as { accepted: boolean; run: { status: string } }).run.status).toBe('accepted')
    expect(store.listRuns(enumTask.id).find((r) => r.id === claimOk.run.id)?.status).toBe('accepted')

    // 3. Test hook script surfaces active task on SessionStart / PreInvocation(0)
    const hookOut = await new Promise<string>((resolveOut) => {
      const hp = spawn(process.execPath, [hookScript], {
        env: { ...process.env, DSH_HOME: dshHome },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      hp.stdout.setEncoding('utf8')
      hp.stdout.on('data', (c: string) => { out += c })
      hp.once('close', () => resolveOut(out))
      hp.stdin.end(JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0 }))
    })
    const hookJson = JSON.parse(hookOut) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> }
    expect(hookJson.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(task.id)

    // 4. Closing MCP stdin cleanly downgrades antigravity to offline_pending
    mcpProc.stdin.end()
    await waitForCondition(() => store.getNode('antigravity')?.connState === 'offline_pending')

    // 5. Hook script fails open with `{}` when runtime.json is absent
    const emptyHome = makeTempDir('tb-empty-')
    const offlineHookOut = await new Promise<string>((resolveOut) => {
      const hp = spawn(process.execPath, [hookScript], {
        env: { ...process.env, DSH_HOME: emptyHome },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      hp.stdout.setEncoding('utf8')
      hp.stdout.on('data', (c: string) => { out += c })
      hp.once('close', () => resolveOut(out))
      hp.stdin.end(JSON.stringify({ hookEventName: 'SessionStart' }))
    })
    expect(JSON.parse(offlineHookOut)).toEqual({})
  })
})
