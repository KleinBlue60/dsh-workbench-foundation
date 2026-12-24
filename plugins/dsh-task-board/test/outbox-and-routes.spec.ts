import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessPool,
  HttpMemoryArchiveTransport,
  MemoryOutboxWorker,
  TaskBoardEventBus,
  TaskBoardStore,
  buildTestFingerprintPayload,
  createTaskBoardHttpHandler,
  hashContentSha256,
  redactPayload,
  redactSensitiveText,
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

function httpJson(
  port: number,
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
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
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} })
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

describe('MemoryOutboxWorker redaction, offline non-blocking backoff & HTTP delivery', () => {
  it('redacts secrets and stores test_fingerprint hashes without raw test source', () => {
    const scrubbed = redactSensitiveText(
      'key=sk-1234567890abcdef123456 gh=ghp_1234567890abcdefghij auth="Bearer tok_1234567890abcd"',
    )
    expect(scrubbed).not.toContain('sk-1234567890')
    expect(scrubbed).not.toContain('ghp_1234567890')
    expect(scrubbed).not.toContain('tok_1234567890')

    const obj = redactPayload({ apiKey: 'secret-value', nested: { note: 'password=mySecretPassword1' } })
    expect(obj.apiKey).toBe('[REDACTED]')
    expect((obj.nested as { note: string }).note).not.toContain('mySecretPassword1')

    const fp = buildTestFingerprintPayload({
      taskId: 't1',
      specVersion: 1,
      files: [{ path: 'test\\a.spec.ts', contentHash: hashContentSha256('test code') }],
      baseline: { passed: 3, skipped: 0, failed: 0 },
    })
    expect(fp.privacyDomain).toBe('LOCAL_ONLY')
    expect(JSON.stringify(fp)).not.toContain('test code')
    expect((fp.files as Array<{ path: string }>)[0]?.path).toBe('test/a.spec.ts')
  })

  it('backs off without blocking when memd is offline, then drains once online', async () => {
    let now = 5_000_000
    const receivedBodies: Array<Record<string, unknown>> = []
    const { server: memdServer, port: memdPort } = await startServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, archiveRef: 'mem://raw/1' }))
      })
    })
    cleanupFns.push(() => new Promise((r) => memdServer.close(() => r())))

    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    const proj = store.createProject({ name: 'outbox', rootPath: '/repo/outbox' })
    const task = store.createTask({ projectId: proj.id, title: 'Outbox test' })
    cleanupFns.push(() => store.close())

    let online = false
    const worker = new MemoryOutboxWorker(store, {
      now: () => now,
      baseBackoffMs: 1000,
      maxAttempts: 2,
      transport: {
        async send(item, signal) {
          if (!online) return { ok: false, error: 'memd offline (ECONNREFUSED)' }
          return new HttpMemoryArchiveTransport({ endpoint: `http://127.0.0.1:${memdPort}` }).send(
            item,
            signal,
          )
        },
      },
    })
    cleanupFns.push(() => worker.stop())

    const item = worker.enqueue({
      taskId: task.id,
      specVersion: 1,
      kind: 'test_plan',
      payload: { secret: 'should-redact', plan: 'verify login flow' },
    })
    expect(item.payload.secret).toBe('[REDACTED]')

    // Attempt 1 offline -> stays pending with backoff, NEVER throws
    const r1 = await worker.flushOnce()
    expect(r1).toEqual({ attempted: 1, sent: 0, retried: 1, failed: 0 })
    const after1 = worker.listOutbox('pending')[0]!
    expect(after1.attempts).toBe(1)
    expect(after1.nextRetryAt).toBe(now + 1000)

    // Before backoff elapses -> skipped
    const rSkip = await worker.flushOnce()
    expect(rSkip.attempted).toBe(0)

    // Advance past backoff -> Attempt 2 offline exhausts maxAttempts -> failed
    now += 1500
    const r2 = await worker.flushOnce()
    expect(r2).toEqual({ attempted: 1, sent: 0, retried: 0, failed: 1 })
    expect(worker.listOutbox('failed').length).toBe(1)

    // Requeue & bring memd online -> delivers cleanly
    expect(worker.requeueFailed(item.id)).toBe(1)
    online = true
    const r3 = await worker.flushOnce()
    expect(r3).toEqual({ attempted: 1, sent: 1, retried: 0, failed: 0 })
    const sent = worker.listOutbox('sent')[0]!
    expect(sent.archiveRef).toBe('mem://raw/1')
    expect(receivedBodies.length).toBe(1)
    expect((receivedBodies[0]?.payload as { secret: string }).secret).toBe('[REDACTED]')
  })
})

describe('Slice 2 HTTP control-plane routes integration', () => {
  it('exposes pool, project bind, non-Git guard, offline stop-line, gate, and auto final_archive', async () => {
    const nonGitDir = makeTempDir('tb-http-nongit-')
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const outboxWorker = new MemoryOutboxWorker(store, {
      transport: { async send() { return { ok: false, error: 'offline in test' } } },
    })
    cleanupFns.push(() => {
      outboxWorker.stop()
      harnessPool.stop()
      bus.disposeAll()
      store.close()
    })

    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(() => new Promise((r) => server.close(() => r())))

    await httpJson(port, '/api/task-board/nodes', {
      method: 'POST',
      body: {
        id: 'n-off',
        displayName: '离线节点',
        kind: 'external_agent',
        connState: 'offline_pending',
        verifiedCapabilities: ['code_edit'],
        maxConcurrency: 2,
      },
    })
    await httpJson(port, '/api/task-board/nodes', {
      method: 'POST',
      body: {
        id: 'n-on',
        displayName: '在线节点',
        kind: 'dsh_local',
        connState: 'active_online',
        verifiedCapabilities: ['code_edit'],
        maxConcurrency: 2,
      },
    })

    const sumRes = await httpJson(port, '/api/task-board/pool/summary?requiredCapabilities=code_edit,image')
    expect(sumRes.status).toBe(200)
    expect((sumRes.json.summary as { readyCount: number; missingCapabilities: string[] }).readyCount).toBe(1)
    expect((sumRes.json.summary as { missingCapabilities: string[] }).missingCapabilities).toEqual(['image'])

    const bindRes = await httpJson(port, '/api/task-board/projects/bind', {
      method: 'POST',
      body: { name: 'NonGit', rootPath: nonGitDir },
    })
    expect(bindRes.status).toBe(201)
    const projectId = (bindRes.json.project as { id: string }).id

    const taskRes = await httpJson(port, '/api/task-board/tasks', {
      method: 'POST',
      body: { projectId, title: 'Route integration' },
    })
    const taskId = (taskRes.json.task as { id: string }).id

    // Non-Git parallel write_code rejected with 409
    const subRes = await httpJson(port, `/api/task-board/tasks/${taskId}/substeps`, {
      method: 'POST',
      body: { title: 'parallel', mode: 'parallel', kind: 'write_code', allowedPaths: ['a.ts'] },
    })
    expect(subRes.status).toBe(409)
    expect(subRes.json.code).toBe('PARALLEL_WRITE_FORBIDDEN_NON_GIT')

    await httpJson(port, `/api/task-board/tasks/${taskId}/lock-spec`, {
      method: 'POST',
      body: { specText: 'v1 spec', autoQueue: true },
    })

    // Offline dispatch stops task offline (409, NO silent fallback)
    const dispFail = await httpJson(port, `/api/task-board/tasks/${taskId}/dispatch`, {
      method: 'POST',
      body: { nodeId: 'n-off', expectedSpecVersion: 1 },
    })
    expect(dispFail.status).toBe(409)
    expect(dispFail.json.code).toBe('TASK_STOPPED_OFFLINE')

    // Reassign to online node & dispatch succeeds
    const reassign = await httpJson(port, `/api/task-board/tasks/${taskId}/reassign`, {
      method: 'POST',
      body: { newNodeId: 'n-on' },
    })
    expect(reassign.status).toBe(200)
    const dispOk = await httpJson(port, `/api/task-board/tasks/${taskId}/dispatch`, {
      method: 'POST',
      body: { nodeId: 'n-on', expectedSpecVersion: 1 },
    })
    expect(dispOk.status).toBe(200)

    // Gate evaluate detects anti-cheat skip
    const gateRes = await httpJson(port, `/api/task-board/tasks/${taskId}/gate/evaluate`, {
      method: 'POST',
      body: {
        changedPaths: ['src/ok.ts'],
        baseline: { passed: 2, skipped: 0, failed: 0 },
        currentTests: { passed: 1, skipped: 1, failed: 0 },
        rawFailureLog: 'Error: baseline drop',
      },
    })
    expect(gateRes.status).toBe(200)
    expect((gateRes.json.gate as { passed: boolean }).passed).toBe(false)

    // Cancel task enqueues redacted final_archive even when outbox worker is offline
    const cancelRes = await httpJson(port, `/api/task-board/tasks/${taskId}/cancel`, {
      method: 'POST',
      body: { reason: 'done test' },
    })
    expect(cancelRes.status).toBe(200)

    const outboxRes = await httpJson(port, '/api/task-board/outbox')
    const kinds = (outboxRes.json.items as Array<{ kind: string }>).map((i) => i.kind)
    expect(kinds).toContain('locked_spec')
    expect(kinds).toContain('final_archive')
  })

  it('validates canonical role and outcome enums on run registration and completion routes', async () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const outboxWorker = new MemoryOutboxWorker(store, {
      transport: { async send() { return { ok: false, error: 'offline in test' } } },
    })
    cleanupFns.push(() => {
      outboxWorker.stop()
      harnessPool.stop()
      bus.disposeAll()
      store.close()
    })

    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(() => new Promise((r) => server.close(() => r())))

    const proj = store.createProject({ name: 'EnumCheck', rootPath: '/repo/enum-check' })
    const task = store.createTask({ projectId: proj.id, title: 'Validate run enums' })
    store.lockSpec({ taskId: task.id, specText: 'v1 spec', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'n-enum', expectedSpecVersion: 1 })

    // Invalid role 'test' rejected with 400 INVALID_INPUT
    const badRole = await httpJson(port, `/api/task-board/tasks/${task.id}/runs`, {
      method: 'POST',
      body: { role: 'test', nodeId: 'n-enum', sessionId: 'sess-bad' },
    })
    expect(badRole.status).toBe(400)
    expect(badRole.json.code).toBe('INVALID_INPUT')

    // Valid roles research/implement/review and omitted role default to 'implement'
    const defaultRun = await httpJson(port, `/api/task-board/tasks/${task.id}/runs`, {
      method: 'POST',
      body: { nodeId: 'n-enum', sessionId: 'sess-default' },
    })
    expect(defaultRun.status).toBe(201)
    const defaultRunId = (defaultRun.json.run as { id: string; role: string }).id
    expect((defaultRun.json.run as { role: string }).role).toBe('implement')

    const researchRun = await httpJson(port, `/api/task-board/tasks/${task.id}/runs`, {
      method: 'POST',
      body: { role: 'research', nodeId: 'n-enum', sessionId: 'sess-research' },
    })
    expect(researchRun.status).toBe(201)
    const researchRunId = (researchRun.json.run as { id: string }).id

    const reviewRun = await httpJson(port, `/api/task-board/tasks/${task.id}/runs`, {
      method: 'POST',
      body: { role: 'review', nodeId: 'n-enum', sessionId: 'sess-review' },
    })
    expect(reviewRun.status).toBe(201)
    const reviewRunId = (reviewRun.json.run as { id: string }).id

    // Invalid outcomes 'succeeded' and 'rejected' rejected with 400 without mutating status
    for (const badOutcome of ['succeeded', 'rejected']) {
      const badComplete = await httpJson(
        port,
        `/api/task-board/tasks/${task.id}/runs/${defaultRunId}/complete`,
        {
          method: 'POST',
          body: { submittedSpecVersion: 1, outcome: badOutcome },
        },
      )
      expect(badComplete.status).toBe(400)
      expect(badComplete.json.code).toBe('INVALID_INPUT')
    }
    expect(store.listRuns(task.id).find((r) => r.id === defaultRunId)?.status).toBe('running')

    // Omitted outcome defaults to 'accepted'
    const defaultComplete = await httpJson(
      port,
      `/api/task-board/tasks/${task.id}/runs/${defaultRunId}/complete`,
      {
        method: 'POST',
        body: { submittedSpecVersion: 1 },
      },
    )
    expect(defaultComplete.status).toBe(200)
    expect((defaultComplete.json.run as { status: string }).status).toBe('accepted')

    // Explicit 'accepted' and 'failed' succeed
    const acceptedComplete = await httpJson(
      port,
      `/api/task-board/tasks/${task.id}/runs/${researchRunId}/complete`,
      {
        method: 'POST',
        body: { submittedSpecVersion: 1, outcome: 'accepted' },
      },
    )
    expect(acceptedComplete.status).toBe(200)
    expect((acceptedComplete.json.run as { status: string }).status).toBe('accepted')

    const failedComplete = await httpJson(
      port,
      `/api/task-board/tasks/${task.id}/runs/${reviewRunId}/complete`,
      {
        method: 'POST',
        body: { submittedSpecVersion: 1, outcome: 'failed' },
      },
    )
    expect(failedComplete.status).toBe(200)
    expect((failedComplete.json.run as { status: string }).status).toBe('failed')

    // Cross-task IDOR on run completion returns 404; non-numeric submittedSpecVersion returns 400
    const otherTask = store.createTask({ projectId: proj.id, title: 'Other task' })
    const idor = await httpJson(
      port,
      `/api/task-board/tasks/${otherTask.id}/runs/${defaultRunId}/complete`,
      {
        method: 'POST',
        body: { submittedSpecVersion: 1, outcome: 'accepted' },
      },
    )
    expect(idor.status).toBe(404)
    expect(idor.json.code).toBe('NOT_FOUND')

    const nullSpec = await httpJson(
      port,
      `/api/task-board/tasks/${task.id}/runs/${defaultRunId}/complete`,
      {
        method: 'POST',
        body: { submittedSpecVersion: null, outcome: 'accepted' },
      },
    )
    expect(nullSpec.status).toBe(400)
    expect(nullSpec.json.code).toBe('INVALID_INPUT')
  })
})
