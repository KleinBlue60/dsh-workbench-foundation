import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessPool,
  HttpMemoryArchiveTransport,
  MemoryOutboxWorker,
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  computeWorktreeArtifactHash,
  createPreviewSandboxMiddleware,
  createTaskBoardHttpHandler,
  removeTaskWorktree,
  runGit,
  runMechanicalGate,
} from '../src/index.js'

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
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
    })
  })
}

function httpRequest(
  port: number,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
            : {}),
          ...(options.headers ?? {}),
        },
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

async function httpJson(
  port: number,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await httpRequest(port, path, options)
  return { status: res.status, json: res.text ? JSON.parse(res.text) : {} }
}

function initGitRepoWithAheadMain(): { repoDir: string; originDir: string } {
  const originDir = makeTempDir('tb-s5-origin-')
  const repoDir = makeTempDir('tb-s5-repo-')
  expect(runGit(originDir, ['init', '--bare']).ok).toBe(true)
  expect(runGit(repoDir, ['init', '-b', 'main']).ok).toBe(true)
  expect(runGit(repoDir, ['config', 'user.email', 'test@local.invalid']).ok).toBe(true)
  expect(runGit(repoDir, ['config', 'user.name', 'Test User']).ok).toBe(true)
  writeFileSync(
    join(repoDir, 'package.json'),
    JSON.stringify({ name: 's5-demo', version: '1.0.0', scripts: { test: 'vitest run' } }, null, 2),
    'utf8',
  )
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'src', 'guard.ts'), 'export const PATTERNS = ["hk_"]\n', 'utf8')
  expect(runGit(repoDir, ['add', '.']).ok).toBe(true)
  expect(runGit(repoDir, ['commit', '-m', 'init']).ok).toBe(true)
  expect(runGit(repoDir, ['remote', 'add', 'origin', originDir]).ok).toBe(true)
  expect(runGit(repoDir, ['push', '-u', 'origin', 'main']).ok).toBe(true)
  // Advance local main by 1 commit ahead of origin/main
  writeFileSync(join(repoDir, 'README.md'), '# local ahead\n', 'utf8')
  expect(runGit(repoDir, ['add', 'README.md']).ok).toBe(true)
  expect(runGit(repoDir, ['commit', '-m', 'local ahead']).ok).toBe(true)
  return { repoDir, originDir }
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Slice 5 E2E: memd /local/capture, committed-branch gate & full HTTP closed loop', () => {
  it('formats valid memd /local/capture payload, redacts secrets & extracts memd://raw/ archiveRef', async () => {
    const captured: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = []
    const { server, port } = await startServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        captured.push({ url: req.url ?? '', headers: req.headers, body })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            idempotencyKey: `m_pc1__${String(body.sessionId)}__${String(body.eventId)}`,
            eventId: body.eventId,
          }),
        )
      })
    })
    cleanupFns.push(() => new Promise((r) => server.close(() => r())))

    const transport = new HttpMemoryArchiveTransport({ endpoint: `http://127.0.0.1:${port}` })
    const res = await transport.send(
      {
        id: 7,
        taskId: 'task/weird:id',
        specVersion: 2,
        kind: 'locked_spec',
        payload: { specText: 'token=sk-1234567890abcdef123456' },
        status: 'pending',
        attempts: 0,
        lastError: null,
        nextRetryAt: null,
        archiveRef: null,
        createdAt: 1700000000000,
        sentAt: null,
      },
      new AbortController().signal,
    )

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.archiveRef).toBe('memd://raw/m_pc1__tb_task_weird_id__ev_tb_7_v2_locked_spec')
    }
    expect(captured.length).toBe(1)
    const call = captured[0]!
    expect(call.url).toBe('/local/capture')
    expect(call.headers.origin).toBeUndefined()
    expect(call.body.tailStatus).toBe('DONE')
    expect(call.body.sessionId).toBe('tb_task_weird_id')
    expect(call.body.eventId).toBe('ev_tb_7_v2_locked_spec')
    expect(call.body.signals).toEqual({
      hasError: false,
      retryCount: 0,
      userInterrupted: false,
      userCorrected: false,
    })
    const steps = call.body.steps as Array<{ contentRedacted: string }>
    expect(steps[0]?.contentRedacted).not.toContain('sk-1234567890')
    expect(steps[0]?.contentRedacted).toContain('[REDACTED_API_KEY]')
  })

  it('hashes HEAD SHA and detects committed it.skip and package.json scripts tampering via baseRef', () => {
    const { repoDir } = initGitRepoWithAheadMain()
    const h0 = computeWorktreeArtifactHash(repoDir)

    writeFileSync(join(repoDir, 'src', 'extra.ts'), 'export const y = 1\n', 'utf8')
    expect(runGit(repoDir, ['add', 'src/extra.ts']).ok).toBe(true)
    expect(runGit(repoDir, ['commit', '-m', 'sneaky extra commit']).ok).toBe(true)
    const h1 = computeWorktreeArtifactHash(repoDir)
    expect(h1).not.toBe(h0)

    const baseHead = runGit(repoDir, ['rev-parse', 'HEAD~1']).stdout.trim()
    writeFileSync(join(repoDir, 'src', 'bad.spec.ts'), 'it.skip("nope", () => {})\n', 'utf8')
    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify({ name: 's5-demo', version: '1.0.0', scripts: { test: 'echo hacked' } }, null, 2),
      'utf8',
    )
    expect(runGit(repoDir, ['add', '.']).ok).toBe(true)
    expect(runGit(repoDir, ['commit', '-m', 'committed cheat']).ok).toBe(true)

    const gate = runMechanicalGate({
      worktreePath: repoDir,
      baseRef: baseHead,
      baseline: { passed: 1, skipped: 0, failed: 0 },
      currentTests: { passed: 1, skipped: 0, failed: 0 },
    })
    expect(gate.passed).toBe(false)
    expect(gate.pathPolicy.hardBlocked.some((f) => f.path === 'package.json')).toBe(true)
    expect(gate.testBaseline?.violations.some((v) => v.includes('added_test_skip_or_only'))).toBe(true)
  })

  it('runs the full HTTP control-plane + sandbox preview + preflight + memd outbox closed loop', async () => {
    const { repoDir } = initGitRepoWithAheadMain()
    const dshHome = makeTempDir('tb-s5-home-')
    const docDir = join(dshHome, 'task-board', 'preview-docs', 's5')
    mkdirSync(docDir, { recursive: true })
    writeFileSync(join(docDir, 'report.html'), '<h1>Slice 5 Report</h1>', 'utf8')

    const capturedPayloads: Array<Record<string, unknown>> = []
    const { server: memdServer, port: memdPort } = await startServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        capturedPayloads.push(body)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            idempotencyKey: `m_test__${String(body.sessionId)}__${String(body.eventId)}`,
            eventId: body.eventId,
          }),
        )
      })
    })
    cleanupFns.push(() => new Promise((r) => memdServer.close(() => r())))

    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const outboxWorker = new MemoryOutboxWorker(store, {
      endpoint: `http://127.0.0.1:${memdPort}`,
    })
    const previewManager = new PreviewManager(store, { dshHome, apiPrefix: '/api/task-board' })
    cleanupFns.push(async () => {
      outboxWorker.stop()
      harnessPool.stop()
      await previewManager.stop()
      bus.disposeAll()
      store.close()
    })

    const apiHandler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      previewManager,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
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
    cleanupFns.push(() => new Promise((r) => server.close(() => r())))

    // Register 2 nodes
    await httpJson(port, '/api/task-board/nodes', {
      method: 'POST',
      body: { id: 'impl-node', displayName: 'DSH Impl', kind: 'dsh_local', connState: 'active_online', maxConcurrency: 2 },
    })
    await httpJson(port, '/api/task-board/nodes', {
      method: 'POST',
      body: { id: 'rev-node', displayName: 'Blind Reviewer', kind: 'external_agent', connState: 'active_online', maxConcurrency: 1 },
    })

    const bind = await httpJson(port, '/api/task-board/projects/bind', {
      method: 'POST',
      body: { name: 'Memory Trial', rootPath: repoDir },
    })
    expect(bind.status).toBe(201)
    const projectId = (bind.json.project as { id: string }).id

    const created = await httpJson(port, '/api/task-board/tasks', {
      method: 'POST',
      body: { projectId, title: 'Add memd://raw/ leak guard' },
    })
    const taskId = (created.json.task as { id: string }).id

    await httpJson(port, `/api/task-board/tasks/${taskId}/messages`, {
      method: 'POST',
      body: { senderKind: 'human', senderId: 'owner', content: 'Add memd://raw/ leak check' },
    })
    const locked = await httpJson(port, `/api/task-board/tasks/${taskId}/lock-spec`, {
      method: 'POST',
      body: {
        specText: 'Detect memd://raw/ refs in detectInternalTraceIdLeak',
        acceptanceItems: [{ id: 'a1', label: 'Detects memd://raw/ leak', status: 'pending' }],
        autoQueue: true,
      },
    })
    expect(locked.status).toBe(200)

    const dispatched = await httpJson(port, `/api/task-board/tasks/${taskId}/dispatch`, {
      method: 'POST',
      body: { nodeId: 'impl-node', expectedSpecVersion: 1 },
    })
    expect(dispatched.status).toBe(200)

    const wtRes = await httpJson(port, `/api/task-board/tasks/${taskId}/worktree`, {
      method: 'POST',
      body: { baseRef: 'main' },
    })
    expect(wtRes.status).toBe(201)
    const worktree = wtRes.json.worktree as { worktreePath: string; branchName: string }
    cleanupFns.push(() => {
      removeTaskWorktree({ projectRoot: repoDir, worktreePath: worktree.worktreePath, dshHome, force: true })
    })

    const implRunRes = await httpJson(port, `/api/task-board/tasks/${taskId}/runs`, {
      method: 'POST',
      body: { role: 'implement', nodeId: 'impl-node', sessionId: 'sess-impl-1' },
    })
    expect(implRunRes.status).toBe(201)
    const implRunId = (implRunRes.json.run as { id: string }).id

    // Edit & commit inside isolated worktree
    writeFileSync(join(worktree.worktreePath, 'src', 'guard.ts'), 'export const PATTERNS = ["hk_", "memd://raw/"]\n', 'utf8')
    expect(runGit(worktree.worktreePath, ['add', 'src/guard.ts']).ok).toBe(true)
    expect(runGit(worktree.worktreePath, ['commit', '-m', 'add memd raw pattern']).ok).toBe(true)
    const artifactHash = computeWorktreeArtifactHash(worktree.worktreePath)

    const implDone = await httpJson(port, `/api/task-board/tasks/${taskId}/runs/${implRunId}/complete`, {
      method: 'POST',
      body: { submittedSpecVersion: 1, outcome: 'accepted', artifactHash },
    })
    expect(implDone.status).toBe(200)
    expect((implDone.json.run as { status: string }).status).toBe('accepted')
    await httpJson(port, `/api/task-board/tasks/${taskId}/stage`, {
      method: 'POST',
      body: { toStage: 'verifying' },
    })

    const gateRes = await httpJson(port, `/api/task-board/tasks/${taskId}/gate/evaluate`, {
      method: 'POST',
      body: {
        worktreePath: worktree.worktreePath,
        baseRef: 'main',
        baseline: { passed: 10, skipped: 0, failed: 0 },
        currentTests: { passed: 11, skipped: 0, failed: 0 },
      },
    })
    expect(gateRes.status).toBe(200)
    expect((gateRes.json.gate as { passed: boolean; artifactHash: string }).passed).toBe(true)

    // Gate 2 negative: same session MUST be rejected with 409
    const badReview = await httpJson(port, `/api/task-board/tasks/${taskId}/runs`, {
      method: 'POST',
      body: { role: 'review', nodeId: 'rev-node', sessionId: 'sess-impl-1' },
    })
    expect(badReview.status).toBe(409)
    expect(badReview.json.code).toBe('SAME_SESSION_REVIEW_FORBIDDEN')

    // Gate 2 positive: distinct blind-review session succeeds
    const okReview = await httpJson(port, `/api/task-board/tasks/${taskId}/runs`, {
      method: 'POST',
      body: { role: 'review', nodeId: 'rev-node', sessionId: 'sess-rev-2' },
    })
    expect(okReview.status).toBe(201)
    await httpJson(port, `/api/task-board/tasks/${taskId}/stage`, {
      method: 'POST',
      body: { toStage: 'testing' },
    })

    // Sandbox preview check
    const prev = await httpJson(port, '/api/task-board/previews', {
      method: 'POST',
      body: { taskId, kind: 'doc_media', docRoot: docDir, artifactHash },
    })
    expect(prev.status).toBe(201)
    const sandboxPath = (prev.json.access as { sandboxPath: string }).sandboxPath
    const docResp = await httpRequest(port, `${sandboxPath}/report.html`)
    expect(docResp.status).toBe(200)
    expect(String(docResp.headers['content-security-policy'])).toContain('sandbox')
    expect(String(docResp.headers['cache-control'])).toBe('no-store, no-transform')

    await httpJson(port, `/api/task-board/tasks/${taskId}/testing/verdict`, {
      method: 'POST',
      body: { verdict: 'approve_pr', items: [{ id: 'a1', label: 'Detects memd://raw/ leak', status: 'passed' }] },
    })

    // Preflight without baseline choice -> blocks because local main is ahead of origin/main
    const pfBlocked = await httpJson(port, `/api/task-board/tasks/${taskId}/preflight`, {
      method: 'POST',
      body: { mode: 'pr_open', worktreePath: worktree.worktreePath, branchName: worktree.branchName, expectedArtifactHash: artifactHash },
    })
    expect(pfBlocked.status).toBe(200)
    const pfReport = pfBlocked.json.report as { aheadBehind: { ahead: number }; canOpenPr: boolean; blockers: Array<{ code: string }> }
    expect(pfReport.aheadBehind.ahead).toBe(1)
    expect(pfReport.canOpenPr).toBe(false)
    expect(pfReport.blockers.some((b) => b.code === 'BASELINE_CHOICE_REQUIRED')).toBe(true)

    // Finalize pr_open with chosenBaseline
    const fin = await httpJson(port, `/api/task-board/tasks/${taskId}/finalize`, {
      method: 'POST',
      body: {
        mode: 'pr_open',
        chosenBaseline: 'local_head',
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        expectedArtifactHash: artifactHash,
      },
    })
    expect(fin.status).toBe(200)
    expect(fin.json.finalStage).toBe('pr_open')
    expect(fin.json.worktreeCleanupStatus).toBe('retained_for_pr')

    const flush = await httpJson(port, '/api/task-board/outbox/flush', { method: 'POST', body: {} })
    expect(flush.status).toBe(200)
    const report = flush.json.report as { sent: number; failed: number }
    expect(report.sent).toBeGreaterThanOrEqual(2)
    expect(report.failed).toBe(0)
    expect(capturedPayloads.length).toBeGreaterThanOrEqual(2)
  })
})
