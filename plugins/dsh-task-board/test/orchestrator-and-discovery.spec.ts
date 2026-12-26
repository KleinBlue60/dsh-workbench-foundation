import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DshModelDiscovery,
  DshSessionOrchestrator,
  HarnessPool,
  MemoryOutboxWorker,
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  apply,
  createPreviewSandboxMiddleware,
  createTaskBoardHttpHandler,
  getTaskWorktree,
  removeTaskWorktree,
  runGit,
  type DshCordisContext,
  type DshSessionControllerLike,
} from '../src/index.js'

const cleanupFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(): string {
  const repo = makeTempDir('tb-orch-repo-')
  expect(runGit(repo, ['init', '-b', 'main']).ok).toBe(true)
  expect(runGit(repo, ['config', 'user.email', 'test@local.invalid']).ok).toBe(true)
  expect(runGit(repo, ['config', 'user.name', 'Test User']).ok).toBe(true)
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b\n', 'utf8')
  expect(runGit(repo, ['add', '.']).ok).toBe(true)
  expect(runGit(repo, ['commit', '-m', 'init']).ok).toBe(true)
  return repo
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitForCondition timed out')
    }
    await new Promise((r) => setTimeout(r, 25))
  }
}

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
    })
  })
}

function httpReq(
  port: number,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('DshModelDiscovery', () => {
  it('discovers real DSH providers/models, preserves user maxConcurrency & skips failing providers', async () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    cleanupFns.push(() => store.close())

    store.upsertNode({
      id: 'dsh:default',
      displayName: 'Old Default',
      kind: 'dsh_local',
      connState: 'offline_pending',
      maxConcurrency: 5,
    })

    const discovery = new DshModelDiscovery({
      store,
      llm: {
        listProviders: async () => [
          { provider: 'magpie', displayName: 'Magpie' },
          { provider: 'broken', displayName: 'Broken' },
        ],
        listModels: async (provider) => {
          if (provider === 'broken') throw new Error('adapter down')
          return [
            { provider: 'magpie', id: 'auto/glm-5.4', name: 'GLM-5.4' },
            { provider: 'magpie', id: 'qoder/lite', name: 'Qoder Lite' },
          ]
        },
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'magpie', model: 'auto/glm-5.4' }),
      },
    })

    const nodes = await discovery.syncModels()
    expect(nodes.length).toBe(2)
    const def = store.listNodes().find((n) => n.id === 'dsh:default')!
    expect(def.connState).toBe('active_online')
    expect(def.maxConcurrency).toBe(5)
    expect(discovery.getModelBinding('dsh:default')).toEqual({
      provider: 'magpie',
      model: 'auto/glm-5.4',
    })
    const reviewer = discovery.getDistinctReviewerNodeId('dsh:default')
    expect(reviewer).toBe('dsh:magpie:qoder-lite')

    // Heartbeat keep-alive refreshes lastHeartbeatAt without losing state
    const futureTs = Date.now() + 60_000
    expect(discovery.touchHeartbeats(futureTs)).toBe(2)
    expect(store.getNode('dsh:default')?.lastHeartbeatAt).toBe(futureTs)
  })

  it('handles real DSH { id, name } providers and trailing re-sync when adapters arrive mid-flight', async () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    cleanupFns.push(() => store.close())

    let callNum = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const discovery = new DshModelDiscovery({
      store,
      llm: {
        listProviders: async () => {
          callNum += 1
          if (callNum === 1) {
            await firstGate
            return []
          }
          return [
            { id: 'deepseek-official', name: 'DeepSeek API' },
            { id: 'magpie', name: 'Magpie' },
          ]
        },
        listModels: async (provider) => {
          if (provider === 'deepseek-official') return []
          return [
            { provider: 'magpie', id: 'auto/glm-5.4', name: 'GLM-5.4' },
            { provider: 'magpie', id: 'qoder-cn/lite', name: 'Qoder Lite' },
          ]
        },
      },
      getAgentDefaultModel: () => ({
        currentSelection: () => ({ provider: 'magpie', model: 'auto/glm-5.4' }),
      }),
    })

    const p1 = discovery.syncModels()
    const p2 = discovery.syncModels()
    releaseFirst()
    const nodes = await Promise.all([p1, p2]).then((r) => r[1])

    expect(callNum).toBe(2)
    expect(nodes.length).toBe(2)
    expect(discovery.getModelBinding('dsh:default')).toEqual({
      provider: 'magpie',
      model: 'auto/glm-5.4',
    })
    expect(store.listNodes().some((n) => n.id === 'dsh:magpie:qoder-cn-lite')).toBe(true)
  })

  it('attaches discovery and orchestrator under a strict Cordis 4.2 context proxy', async () => {
    const dshHome = makeTempDir('tb-strict-ctx-')
    const disposers: Array<() => void> = []
    let adaptersUpdatedHandler: (() => void) | null = null
    let providedService: unknown = null

    const llmSvc = {
      listProviders: () => [{ id: 'magpie', name: 'Magpie' }],
      listModels: async () => [{ provider: 'magpie', id: 'auto/glm-5.4', name: 'GLM-5.4' }],
    }
    const admSvc = {
      currentSelection: () => ({ provider: 'magpie', model: 'auto/glm-5.4' }),
    }
    const scSvc: DshSessionControllerLike = {
      async create() { return { sessionId: 's1' } },
      async prompt() { return { accepted: true } },
      async wait() { return { reason: 'idle', state: { cursor: 0 } } },
    }
    const services: Record<string, unknown> = {
      llm: llmSvc,
      agentDefaultModel: admSvc,
      sessionController: scSvc,
    }

    const makeStrictCtx = (allowed: Set<string>): DshCordisContext => {
      const base = {
        logger: () => ({ info() {}, warn() {}, error() {} }),
        get: (key: string) => services[key],
        provide: (_name: string, val: unknown) => { providedService = val },
        inject: (deps: string[], cb: (subCtx: DshCordisContext) => void) => {
          if (deps.every((d) => d in services)) {
            cb(makeStrictCtx(new Set(deps)))
          }
        },
        on: (ev: string, fn: (...args: unknown[]) => unknown) => {
          if (ev === 'llm/adapters-updated') adaptersUpdatedHandler = () => { fn() }
          return () => {}
        },
        effect: (factory: () => () => void) => {
          disposers.push(factory())
        },
      }
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && !(prop in target)) {
            if (allowed.has(prop)) return services[prop]
            throw new Error(`cannot get property "${prop}" without inject`)
          }
          return Reflect.get(target, prop, receiver)
        },
      }) as unknown as DshCordisContext
    }

    apply(makeStrictCtx(new Set()), {
      dbPath: ':memory:',
      dshHome,
      autoStartWorkers: false,
      enableAutoOrchestrator: true,
    })

    cleanupFns.push(() => {
      while (disposers.length > 0) disposers.pop()!()
    })

    const svc = providedService as {
      store: TaskBoardStore
      getOrchestrator: () => { getStatus: () => { attached: boolean } } | null
    }
    expect(svc.getOrchestrator()?.getStatus().attached).toBe(true)
    await waitForCondition(() => svc.store.listNodes().length === 1)
    expect(svc.store.listNodes()[0]?.id).toBe('dsh:default')
    expect(adaptersUpdatedHandler).not.toBeNull()
  })
})

describe('DshSessionOrchestrator & Preview Access / Auto-Resolving Finalize', () => {
  it('automates explore -> implement (worktree) -> Gate 1 -> distinct blind review -> doc preview -> auto-merge', async () => {
    const repoDir = initTempGitRepo()
    const dshHome = makeTempDir('tb-orch-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const outboxWorker = new MemoryOutboxWorker(store, {
      transport: { async send() { return { ok: true, archiveRef: 'memd://raw/mock' } } },
    })
    const previewManager = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })

    const sessionMeta = new Map<string, { cwd: string; title: string }>()
    const cancelledSessions: string[] = []
    let seq = 0

    const mockSc: DshSessionControllerLike = {
      async create(req) {
        seq += 1
        const sid = `dsh_sess_${seq}`
        sessionMeta.set(sid, { cwd: req.cwd ?? repoDir, title: '' })
        return { sessionId: sid }
      },
      async rename(req) {
        const m = sessionMeta.get(req.sessionId)
        if (m) m.title = req.title
      },
      async selectModel() {},
      async prompt(req) {
        const meta = sessionMeta.get(req.sessionId)!
        const promptText = req.content[0]?.text ?? ''
        // Perform a real edit inside the isolated worktree during the implement turn
        if (promptText.includes('正式开发阶段')) {
          writeFileSync(
            join(meta.cwd, 'src', 'math.ts'),
            'export const add = (a: number, b: number) => a + b\nexport const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))\n',
            'utf8',
          )
        }
        return { accepted: true }
      },
      async wait(req, signal) {
        const title = sessionMeta.get(req.sessionId)?.title ?? ''
        if (title.startsWith('[开发]') && title.includes('Slow task')) {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve()
              return
            }
            const timer = setTimeout(resolve, 4_000)
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                resolve()
              },
              { once: true },
            )
          })
          return { reason: 'cancelled', state: { cursor: 1, running: false } }
        }
        const text = title.startsWith('[摸底]')
          ? '现状：src/math.ts 只有 add。方案 1（推荐）：新增 clamp 并补单测。'
          : title.startsWith('[开发]')
            ? '已在隔离 worktree 中为 src/math.ts 新增 clamp 函数。'
            : 'VERDICT: PASS\n1. 代码最小清晰；2. 建议实测 clamp(5, 0, 3) === 3。'
        return {
          reason: 'idle',
          state: { cursor: 1, running: false },
          output: {
            records: [
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  data: { message: { content: [{ type: 'text', text }] } },
                },
              },
            ],
          },
        }
      },
      async cancel(req) {
        cancelledSessions.push(req.sessionId)
      },
    }

    const discovery = new DshModelDiscovery({
      store,
      llm: {
        listProviders: async () => [{ provider: 'local' }],
        listModels: async () => [
          { provider: 'local', id: 'm1', name: 'Model 1' },
          { provider: 'local', id: 'm2', name: 'Model 2' },
        ],
      },
    })
    await discovery.syncModels()

    const orchestrator = new DshSessionOrchestrator({
      store,
      bus,
      harnessPool,
      previewManager,
      sessionController: mockSc,
      modelDiscovery: discovery,
      dshHome,
    })
    orchestrator.start()

    const apiHandler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      previewManager,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
      getOrchestrator: () => orchestrator,
    })
    const sandboxMw = createPreviewSandboxMiddleware({
      previewManager,
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void sandboxMw(req, res, () => {
        void apiHandler(req, res)
      })
    })

    cleanupFns.push(async () => {
      orchestrator.stop()
      outboxWorker.stop()
      harnessPool.stop()
      await previewManager.stop()
      bus.disposeAll()
      await new Promise((r) => server.close(() => r()))
      store.close()
    })

    const proj = store.createProject({ name: 'MathDemo', rootPath: repoDir, isGitRepo: true, defaultBranch: 'main' })
    const task = store.createTask({ projectId: proj.id, title: 'Add clamp helper' })

    // Phase A: automatic explore session & reply
    await waitForCondition(() => store.listMessages(task.id).some((m) => m.senderKind === 'ai'))
    const exploreMsg = store.listMessages(task.id).find((m) => m.senderKind === 'ai')!
    expect(exploreMsg.content).toContain('方案 1')
    expect(exploreMsg.senderSessionId).toBeTruthy()

    // Phase B & C: lock spec -> auto worktree -> implement -> Gate 1 -> distinct review -> doc preview -> testing
    store.lockSpec({ taskId: task.id, specText: 'Add clamp(v, min, max) to src/math.ts', autoQueue: true })
    await waitForCondition(() => store.getTask(task.id)?.stage === 'testing', 8000)

    const runs = store.listRuns(task.id)
    const implRun = runs.find((r) => r.role === 'implement')!
    const revRun = runs.find((r) => r.role === 'review')!
    expect(implRun.sessionId).not.toBe(revRun.sessionId)
    expect(implRun.nodeId).not.toBe(revRun.nodeId)

    // Main repo MUST remain untouched while in testing!
    expect(readFileSync(join(repoDir, 'src', 'math.ts'), 'utf8')).not.toContain('clamp')
    const savedWt = getTaskWorktree(store, task.id)!
    expect(savedWt).toBeTruthy()
    expect(existsSync(savedWt.worktreePath)).toBe(true)

    // Verify preview access endpoint issues real capToken URL that passes sandbox middleware
    const previews = previewManager.listPreviews(task.id)
    expect(previews.length).toBe(1)
    const accessRes = await httpReq(port, `/api/task-board/previews/${previews[0]!.id}/access`, {
      method: 'POST',
      body: {},
    })
    expect(accessRes.status).toBe(200)
    const accessJson = JSON.parse(accessRes.text) as { access: { sandboxPath: string } }
    expect(accessJson.access.sandboxPath).toContain('/report.html')

    const reportRes = await httpReq(port, accessJson.access.sandboxPath)
    expect(reportRes.status).toBe(200)
    expect(reportRes.text).toContain('Add clamp helper')
    expect(String(reportRes.headers['content-security-policy'])).toContain('sandbox')

    // Auto-resolving preflight & finalize WITHOUT UI passing worktreePath/branchName/expectedArtifactHash!
    const pfRes = await httpReq(port, `/api/task-board/tasks/${task.id}/preflight`, {
      method: 'POST',
      body: { mode: 'local_merge' },
    })
    expect(pfRes.status).toBe(200)
    const pfJson = JSON.parse(pfRes.text) as { report: { canLocalAutoMerge: boolean; artifactHygiene: { hashMatched: boolean } } }
    expect(pfJson.report.canLocalAutoMerge).toBe(true)
    expect(pfJson.report.artifactHygiene.hashMatched).toBe(true)

    const finRes = await httpReq(port, `/api/task-board/tasks/${task.id}/finalize`, {
      method: 'POST',
      body: { mode: 'local_merge' },
    })
    expect(finRes.status).toBe(200)
    expect(readFileSync(join(repoDir, 'src', 'math.ts'), 'utf8')).toContain('export const clamp')
    expect(getTaskWorktree(store, task.id)).toBeNull()

    // Ensure clean cancellation on spec bump during active turn
    const t2 = store.createTask({ projectId: proj.id, title: 'Slow task' })
    await waitForCondition(() => store.listMessages(t2.id).some((m) => m.senderKind === 'ai'))
    store.lockSpec({ taskId: t2.id, specText: 'v1', autoQueue: true })
    await waitForCondition(
      () =>
        orchestrator
          .getStatus()
          .activeTurns.some((turn) => turn.taskId === t2.id && turn.role === 'implement' && turn.sessionId.length > 0),
      8000,
    )
    store.bumpSpecVersion({ taskId: t2.id, reason: 'mid-flight requirement change', returnToConfirm: true })
    await waitForCondition(
      () => cancelledSessions.length >= 1 && orchestrator.getStatus().activeTurnCount === 0,
      8000,
    )
    expect(cancelledSessions.length).toBeGreaterThanOrEqual(1)
    expect(store.getTask(t2.id)?.stage).toBe('confirm')
    const wt2 = getTaskWorktree(store, t2.id)
    if (wt2 && existsSync(wt2.worktreePath)) {
      removeTaskWorktree({ projectRoot: repoDir, worktreePath: wt2.worktreePath, dshHome, force: true })
    }
  })

  it('revives offline dsh_local nodes, skips external_agent reviewers, fails on timeout, and fails closed on empty review', async () => {
    const repoDir = initTempGitRepo()
    const dshHome = makeTempDir('tb-fc-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const previewManager = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })
    cleanupFns.push(async () => {
      harnessPool.stop()
      await previewManager.stop()
      bus.disposeAll()
      store.close()
    })

    // Add external_agent node online first to verify reviewer filter ignores it
    store.upsertNode({
      id: 'antigravity',
      displayName: 'AGY',
      kind: 'external_agent',
      connState: 'active_online',
    })
    const discovery = new DshModelDiscovery({
      store,
      llm: {
        listProviders: async () => [{ provider: 'local' }],
        listModels: async () => [{ provider: 'local', id: 'm1', name: 'Model 1' }],
      },
    })
    await discovery.syncModels()
    expect(discovery.getDistinctReviewerNodeId('dsh:default')).toBe('dsh:default')

    // Simulate sleep/sweep flipping dsh_local to offline_pending, then revive via touchHeartbeats()
    store.upsertNode({ id: 'dsh:default', displayName: 'Default', kind: 'dsh_local', connState: 'offline_pending' })
    expect(store.getNode('dsh:default')?.connState).toBe('offline_pending')
    expect(discovery.touchHeartbeats(Date.now() + 5_000)).toBe(1)
    expect(store.getNode('dsh:default')?.connState).toBe('active_online')

    // Timeout during implement turn MUST fail run and stay in developing (never advance to verifying)
    let mode: 'timeout' | 'empty_review' = 'timeout'
    let n = 0
    const mockSc: DshSessionControllerLike = {
      async create() { n += 1; return { sessionId: `fc_${n}` } },
      async prompt() { return { accepted: true } },
      async wait() {
        if (mode === 'timeout') {
          return { reason: 'timeout', state: { cursor: 0, running: true } }
        }
        return { reason: 'idle', state: { cursor: 1, running: false }, output: { records: [] } }
      },
    }
    const orch = new DshSessionOrchestrator({
      store, bus, harnessPool, previewManager, sessionController: mockSc, modelDiscovery: discovery, dshHome,
    })
    orch.start()
    cleanupFns.push(() => orch.stop())

    const proj = store.createProject({ name: 'FC', rootPath: repoDir, isGitRepo: true, defaultBranch: 'main' })
    const tTimeout = store.createTask({ projectId: proj.id, title: 'Timeout task' })
    await waitForCondition(() => store.listRuns(tTimeout.id).some((r) => r.role === 'research' && r.status === 'failed'))
    store.lockSpec({ taskId: tTimeout.id, specText: 'spec v1', autoQueue: true })
    await waitForCondition(() => store.listRuns(tTimeout.id).some((r) => r.role === 'implement' && r.status === 'failed'))
    expect(store.getTask(tTimeout.id)?.stage).toBe('developing')

    // Empty blind-review output MUST fail closed (REWORK -> failed run, not PASS -> testing)
    mode = 'empty_review'
    const tRev = store.createTask({ projectId: proj.id, title: 'Empty review task' })
    store.lockSpec({ taskId: tRev.id, specText: 'spec v1', autoQueue: true })
    await waitForCondition(() => store.listRuns(tRev.id).some((r) => r.role === 'review' && r.status === 'failed'), 8000)
    expect(store.getTask(tRev.id)?.stage).not.toBe('testing')
    const revMsg = store.listMessages(tRev.id).find((m) => m.content.includes('Fail-Closed'))
    expect(revMsg).toBeTruthy()
  })

  it('handles DSH 0.4.0 sync SessionController.cancel (return & throw) and reuses existing workspace via findByMainDirectory', async () => {
    const repoDir = initTempGitRepo()
    const dshHome = makeTempDir('tb-040-home-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const previewManager = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })
    cleanupFns.push(async () => {
      harnessPool.stop()
      await previewManager.stop()
      bus.disposeAll()
      store.close()
    })

    const createdWith: Array<{ cwd?: string; workspaceId?: string }> = []
    let wsCreateCalled = false
    let wsFindCalled = 0
    const cancelledCalls: string[] = []
    let throwOnCancel = false
    let sessionSeq = 0
    let resolveWait: (() => void) | null = null

    const mockSc: DshSessionControllerLike = {
      async create(req) {
        createdWith.push({ cwd: req.cwd, workspaceId: req.workspaceId })
        sessionSeq += 1
        return { sessionId: `s040_${sessionSeq}` }
      },
      async prompt() {
        return { accepted: true }
      },
      async wait() {
        await new Promise<void>((res) => {
          resolveWait = res
        })
        return { reason: 'idle', state: { cursor: 1, running: false }, output: { records: [] } }
      },
      cancel({ sessionId }) {
        cancelledCalls.push(sessionId)
        if (throwOnCancel) throw new Error('session/not-found')
        return { accepted: true }
      },
    }

    const orch = new DshSessionOrchestrator({
      store,
      bus,
      harnessPool,
      previewManager,
      sessionController: mockSc,
      workspaceRegistry: {
        async findByMainDirectory() {
          wsFindCalled += 1
          return [{ id: 'ws_existing' }]
        },
        async create() {
          wsCreateCalled = true
          return { id: 'ws_new' }
        },
      },
      dshHome,
    })
    orch.start()
    cleanupFns.push(() => {
      resolveWait?.()
      orch.stop()
    })

    store.upsertNode({ id: 'dsh:default', displayName: 'Default', kind: 'dsh_local', connState: 'active_online' })
    const proj = store.createProject({ name: 'ReuseProj', rootPath: repoDir, isGitRepo: true, defaultBranch: 'main' })
    const task = store.createTask({ projectId: proj.id, title: 'Sync cancel test' })

    await waitForCondition(() => orch.getStatus().activeTurns.some((t) => t.taskId === task.id && t.sessionId === 's040_1'))
    expect(wsFindCalled).toBe(1)
    expect(wsCreateCalled).toBe(false)
    expect(createdWith[0]).toEqual({ cwd: undefined, workspaceId: 'ws_existing' })

    // 1. Sync return `{ accepted: true }` must not throw `.catch is not a function`
    orch.stop()
    await waitForCondition(() => cancelledCalls.includes('s040_1'))
    expect(cancelledCalls).toContain('s040_1')
    resolveWait?.()

    // 2. Sync throw `Error('session/not-found')` must be swallowed cleanly
    throwOnCancel = true
    resolveWait = null
    const orch2 = new DshSessionOrchestrator({
      store,
      bus,
      harnessPool,
      previewManager,
      sessionController: mockSc,
      dshHome,
    })
    orch2.start()
    cleanupFns.push(() => {
      resolveWait?.()
      orch2.stop()
    })
    const task2 = store.createTask({ projectId: proj.id, title: 'Sync throw test' })
    await waitForCondition(() => orch2.getStatus().activeTurns.some((t) => t.taskId === task2.id && t.sessionId === 's040_2'))
    expect(() => orch2.stop()).not.toThrow()
    await waitForCondition(() => cancelledCalls.includes('s040_2'))
    resolveWait?.()
  })
})
