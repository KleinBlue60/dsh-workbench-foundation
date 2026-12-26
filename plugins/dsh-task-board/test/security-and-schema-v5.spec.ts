import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGENT_TOKEN_HEADER,
  BoardDomainError,
  CURRENT_SCHEMA_VERSION,
  HttpMemoryArchiveTransport,
  MemoryOutboxWorker,
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  admitOwnerRequest,
  allowedPathsOverlap,
  apply,
  assertLoopbackUrl,
  bindProjectDirectory,
  createAgentToken,
  createLocalAgentMiddleware,
  createPreviewSandboxMiddleware,
  createTaskBoardHttpHandler,
  createTaskWorktree,
  enqueueMerge,
  probeProjectDirectory,
  readRuntimeInfo,
  redactPayload,
  redactSensitiveText,
  runMechanicalGate,
  runPreflightChecks,
  type DshCordisContext,
  type ProcessControlAdapter,
  type TaskBoardStoreOptions,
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
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: Record<string, unknown> }> {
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
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> = {}
          try {
            json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
          } catch {
            json = {}
          }
          resolveReq({ status: res.statusCode ?? 0, headers: res.headers, text, json })
        })
      },
    )
    req.on('error', rejectReq)
    if (payload) req.write(payload)
    req.end()
  })
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.email', 'test@local.invalid'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true })
  writeFileSync(join(dir, 'README.md'), 'ok\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, windowsHide: true })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true })
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('Schema v5, Safe Migration, PRAGMAs & Query Plans', () => {
  it('rejects non-object TaskBoardStore options, sets WAL+FULL PRAGMAs, and verifies hot-path EXPLAIN QUERY PLAN', () => {
    expect(() => new TaskBoardStore(':memory:' as unknown as TaskBoardStoreOptions)).toThrow(TypeError)
    expect(() => new TaskBoardStore(null as unknown as TaskBoardStoreOptions)).toThrow(TypeError)
    expect(() => new TaskBoardStore([] as unknown as TaskBoardStoreOptions)).toThrow(TypeError)

    const dir = makeTempDir('tb-v5-fresh-')
    const dbPath = join(dir, 'board.sqlite')
    const store = new TaskBoardStore({ dbPath })
    cleanupFns.push(() => store.close())

    expect(CURRENT_SCHEMA_VERSION).toBe(5)
    expect(store.schemaVersion).toBe(5)
    expect(store.journalMode).toBe('wal')
    expect(store.lastMigrationBackupPath).toBeNull() // fresh DB skips backup

    store.readControl((db) => {
      const syncMode = Number((db.prepare('PRAGMA synchronous;').get() as Record<string, unknown>).synchronous)
      expect(syncMode).toBe(2) // FULL = 2
      const mmap = Number((db.prepare('PRAGMA mmap_size;').get() as Record<string, unknown>).mmap_size)
      if (process.platform === 'win32') expect(mmap).toBe(0)

      // All 6 STRICT v5 tables exist
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table';").all() as Array<{ name: string }>
      ).map((r) => r.name)
      for (const tbl of [
        'task_attachments',
        'approvals',
        'estop_latches',
        'task_substep_deps',
        'merge_queue',
        'delivery_signoffs',
      ]) {
        expect(tables).toContain(tbl)
      }

      // Hot-path queries use v5 indexes with ZERO USE TEMP B-TREE
      const planOf = (sql: string, ...args: (string | number)[]) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ')

      const queries: Array<[string, ...(string | number)[]]> = [
        ["SELECT * FROM harness_nodes WHERE conn_state IN ('active_online', 'standby_wakeable') AND last_heartbeat_at < ?;", 1000],
        ["SELECT * FROM tasks WHERE project_id = ? AND stage = ? ORDER BY updated_at DESC, id ASC;", 'p1', 'developing'],
        ["SELECT * FROM memory_outbox WHERE status = 'pending' AND next_retry_at <= ? ORDER BY next_retry_at ASC, id ASC LIMIT 20;", 1000],
        ["SELECT * FROM preview_registrations WHERE cap_token_hash = ? LIMIT 1;", 'abc'],
        ["SELECT * FROM board_events WHERE created_at < ? ORDER BY created_at ASC, event_id ASC LIMIT 100;", 1000],
        ["SELECT * FROM merge_queue WHERE repo_key = ? AND state = 'queued' ORDER BY priority DESC, id ASC LIMIT 1;", '/repo'],
        ["SELECT * FROM delivery_signoffs WHERE task_id = ? AND spec_version = ? ORDER BY signed_at DESC;", 't1', 1],
      ]
      for (const [sql, ...args] of queries) {
        const plan = planOf(sql, ...args)
        expect(plan).toMatch(/USING (?:COVERING )?INDEX/i)
        expect(plan).not.toMatch(/USE TEMP B-TREE/i)
      }
    })
  })

  it('upgrades a v4 DB with pre-created v5 objects idempotently, creates VACUUM INTO backup, and blocks v6 downgrade', () => {
    const dir = makeTempDir('tb-v5-upgrade-')
    const dbPath = join(dir, 'board.sqlite')

    // Bootstrap v5 then roll schema_migrations back to v4 while keeping v5 tables & NULL outbox next_retry_at
    const seed = new TaskBoardStore({ dbPath })
    const p = seed.createProject({ name: 'PreV5', rootPath: '/repo/prev5' })
    const t = seed.createTask({ projectId: p.id, title: 'Legacy outbox row' })
    seed.writeControlTx((db) => {
      db.prepare('DELETE FROM schema_migrations WHERE version = 5;').run()
      db.prepare(
        `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
         VALUES (?, 1, 'milestone', '{}', 'pending', 0, NULL, 1000);`,
      ).run(t.id)
    })
    seed.close()

    const upgraded = new TaskBoardStore({ dbPath })
    expect(upgraded.schemaVersion).toBe(5)
    expect(upgraded.lastMigrationBackupPath).toBeTruthy()
    expect(existsSync(upgraded.lastMigrationBackupPath!)).toBe(true)
    const backups = readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.bak'))
    expect(backups.length).toBeGreaterThanOrEqual(1)
    expect(backups.length).toBeLessThanOrEqual(5)

    // NULL next_retry_at was normalized to 0 during v5 migration
    const outboxRows = upgraded.listPendingOutbox()
    expect(outboxRows.length).toBe(1)
    expect(outboxRows[0]!.nextRetryAt).toBe(0)
    upgraded.close()

    // Simulate future v6 schema -> downgrade guard throws SCHEMA_VERSION_UNSUPPORTED
    const raw = new DatabaseSync(dbPath)
    raw.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (6, ?);').run(Date.now())
    raw.close()

    let errCode = ''
    try {
      new TaskBoardStore({ dbPath })
    } catch (err) {
      if (err instanceof BoardDomainError) errCode = err.code
    }
    expect(errCode).toBe('SCHEMA_VERSION_UNSUPPORTED')
  })
})

describe('SEC-01 & SEC-04: Fail-Closed Owner Auth, Agent Allowlist & LAN Loopback Isolation', () => {
  it('rejects ?token=, non-owner/empty peers, reuses 3rd peer arg without double admit(), and allows 0.3.x peer.id', async () => {
    let admitCalls = 0
    let activePeerArg: unknown = undefined
    let admitResult: unknown = { peer: { principal: { kind: 'owner' } } }

    const { server, port } = await startServer(async (req, res) => {
      const ok = await admitOwnerRequest(
        {
          admit: () => {
            admitCalls += 1
            return admitResult
          },
        },
        req,
        res,
        activePeerArg,
      )
      if (ok) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      }
    })
    cleanupFns.push(() => new Promise((r) => server.close(() => r())))

    // ?token= ALWAYS rejected with 400 TOKEN_IN_QUERY_FORBIDDEN
    const qTok = await httpReq(port, '/api/task-board/health?token=secret123')
    expect(qTok.status).toBe(400)
    expect(qTok.json.code).toBe('TOKEN_IN_QUERY_FORBIDDEN')

    // Reject null, {}, { foo: 1 }, share-viewer, guest
    for (const badPeer of [null, {}, { foo: 1 }, { principal: { kind: 'share-viewer' } }, { principal: { kind: 'guest' } }]) {
      activePeerArg = badPeer
      const r = await httpReq(port, '/api/task-board/health')
      expect(r.status).toBe(403)
      expect(r.json.code).toBe('FORBIDDEN_NON_OWNER')
    }
    expect(admitCalls).toBe(0) // Reused 3rd arg, zero admit() calls!

    // Valid owner peer via 3rd arg -> 200 and zero admit() calls
    activePeerArg = { principal: { kind: 'owner' } }
    expect((await httpReq(port, '/api/task-board/health')).status).toBe(200)
    expect(admitCalls).toBe(0)

    // DSH 0.3.x compat peer without `principal` property but non-empty `id` -> 200
    activePeerArg = { id: 'owner-session-03x' }
    expect((await httpReq(port, '/api/task-board/health')).status).toBe(200)

    // When 3rd arg is undefined, calls connection.admit() once
    activePeerArg = undefined
    admitResult = { peer: { principal: { kind: 'owner' } } }
    expect((await httpReq(port, '/api/task-board/health')).status).toBe(200)
    expect(admitCalls).toBe(1)
  })

  it('dual-enforces agentToken MCP allowlist, safeDecodeParam 400, enum validation, and LAN 127.0.0.1 loopback server', async () => {
    const dshHome = makeTempDir('tb-sec-lan-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    const token = createAgentToken()
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      connection: { admit: () => ({ rejection: 401 }) },
      apiPrefix: '/api/task-board',
      agentToken: token,
      allowAgentToken: true,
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

    const proj = store.createProject({ name: 'Sec', rootPath: dshHome, isGitRepo: false })
    const task = store.createTask({ projectId: proj.id, title: 'Sec task' })

    // Allowlisted MCP routes succeed with agentToken
    expect(
      (await httpReq(port, '/api/task-board/health', { headers: { [AGENT_TOKEN_HEADER]: token } })).status,
    ).toBe(200)

    // Blocked escalation routes return 403 via BOTH middleware AND direct handler
    for (const [method, path] of [
      ['POST', '/api/task-board/previews'],
      ['POST', `/api/task-board/tasks/${task.id}/finalize`],
      ['POST', '/api/task-board/projects/bind'],
      ['DELETE', `/api/task-board/projects/${proj.id}`],
      ['POST', `/api/task-board/tasks/${task.id}/signoff`],
    ] as const) {
      const r = await httpReq(port, path, {
        method,
        headers: { [AGENT_TOKEN_HEADER]: token },
        body: {},
      })
      expect(r.status).toBe(403)
    }

    // Malformed URL encoding returns 400 INVALID_INPUT (never 500)
    const badUri = await httpReq(port, '/api/task-board/tasks/%E0%A4%A', {
      headers: { [AGENT_TOKEN_HEADER]: token },
    })
    expect(badUri.status).toBe(400)
    expect(badUri.json.code).toBe('INVALID_INPUT')

    // Invalid senderKind / node.kind enums return 400 INVALID_INPUT
    const badMsg = await httpReq(port, `/api/task-board/tasks/${task.id}/messages`, {
      method: 'POST',
      headers: { [AGENT_TOKEN_HEADER]: token },
      body: { senderKind: 'evil_bot', senderId: 'x', content: 'hi' },
    })
    expect(badMsg.status).toBe(400)
    const badNode = await httpReq(port, '/api/task-board/nodes', {
      method: 'POST',
      headers: { [AGENT_TOKEN_HEADER]: token },
      body: { id: 'n1', displayName: 'N1', kind: 'superuser', connState: 'active_online' },
    })
    expect(badNode.status).toBe(400)

    // Loopback URL guard rejects LAN / external URLs
    expect(() => assertLoopbackUrl('http://192.168.1.50:3080/api/task-board')).toThrow(/loopback/i)
    expect(() => assertLoopbackUrl('http://evil.example/api')).toThrow(/loopback/i)
    expect(assertLoopbackUrl('http://127.0.0.1:3080/api').hostname).toBe('127.0.0.1')

    // Non-loopback webServer.host boots dedicated 127.0.0.1:0 local-agent server & registers auth: 'required'
    const lanDshHome = makeTempDir('tb-lan-plugin-')
    const disposers: Array<() => void> = []
    let registeredAuth: string | undefined
    let lanReqMiddleware: ((req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => Promise<void>) | undefined
    const fakeCtx: DshCordisContext = {
      inject(deps, cb) {
        if (!deps.includes('webServer')) return
        cb({
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
          webServer: {
            host: '192.168.1.42',
            port: 3080,
            register(opts) {
              registeredAuth = opts.auth
              return () => {}
            },
          },
          on(ev, fn) {
            if (ev === 'webserver/request') lanReqMiddleware = fn as typeof lanReqMiddleware
            return () => {}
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
    apply(fakeCtx, { dbPath: ':memory:', dshHome: lanDshHome, autoStartWorkers: false, enableAutoOrchestrator: false })
    cleanupFns.push(() => {
      for (const d of disposers.reverse()) d()
    })

    expect(registeredAuth).toBe('required')
    // Wait briefly for dedicated 127.0.0.1:0 server to bind and write runtime.json
    let rt = readRuntimeInfo(lanDshHome)
    for (let i = 0; i < 40 && !rt; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
      rt = readRuntimeInfo(lanDshHome)
    }
    expect(rt).not.toBeNull()
    expect(rt!.host).toBe('127.0.0.1')
    expect(rt!.port).not.toBe(3080)

    // Dedicated loopback server accepts valid agentToken with valid Host, rejects forged Host
    const okLoop = await httpReq(rt!.port, '/api/task-board/health', {
      headers: { [AGENT_TOKEN_HEADER]: rt!.agentToken },
    })
    expect(okLoop.status).toBe(200)
    const badHost = await httpReq(rt!.port, '/api/task-board/health', {
      headers: { [AGENT_TOKEN_HEADER]: rt!.agentToken, Host: 'evil.rebind:3080' },
    })
    expect(badHost.status).toBe(403)
    expect(lanReqMiddleware).toBeDefined()
  })
})

describe('SEC-02 & SEC-03: Preview Sandbox, Project Workspace Sandbox, Git Refs & Outbox Redaction', () => {
  it('blocks preview path escapes, cli_or_api RCE, agent-token proxy leaks, and verifies PID identity before kill', async () => {
    const dshHome = makeTempDir('tb-psec-home-')
    const projDir = makeTempDir('tb-psec-proj-')
    const outsideDir = makeTempDir('tb-psec-out-')
    writeFileSync(join(outsideDir, 'secret.txt'), 'SECRET', 'utf8')

    const killedPids: number[] = []
    const fakeCtrl: ProcessControlAdapter = {
      async queryStartTimes(pids) {
        const m = new Map<number, number | null>()
        for (const p of pids) m.set(p, p === 9001 ? 1000 : 999_999)
        return m
      },
      async killTree(pid) {
        killedPids.push(pid)
        return { killed: true, alreadyExited: false, portReleased: true }
      },
      async waitForPortReleased() {
        return true
      },
    }

    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const proj = store.createProject({ name: 'PSec', rootPath: projDir, isGitRepo: false })
    const task = store.createTask({ projectId: proj.id, title: 'PSec task' })
    const pm = new PreviewManager(store, { dshHome, processControl: fakeCtrl })
    cleanupFns.push(async () => {
      await pm.stop()
      store.close()
    })

    // staticDir / docRoot outside project/worktree rejected with 403
    await expect(
      pm.registerPreview({ taskId: task.id, kind: 'web_app', staticDir: outsideDir }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'INVALID_PREVIEW_PATH' })

    // Privileged port rejected
    await expect(
      pm.registerPreview({ taskId: task.id, kind: 'web_app', port: 80 }),
    ).rejects.toMatchObject({ httpStatus: 400, code: 'INVALID_INPUT' })

    // cli_or_api shell executable, eval flag, and outside cwd all rejected with 403 PREVIEW_COMMAND_FORBIDDEN
    await expect(
      pm.registerPreview({
        taskId: task.id,
        kind: 'cli_or_api',
        metadata: { executable: 'cmd.exe', baseArgs: ['/c', 'whoami'], cwd: projDir },
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'PREVIEW_COMMAND_FORBIDDEN' })

    await expect(
      pm.registerPreview({
        taskId: task.id,
        kind: 'cli_or_api',
        metadata: { executable: process.execPath, baseArgs: ['-e', 'process.exit(0)'], cwd: projDir },
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'PREVIEW_COMMAND_FORBIDDEN' })

    await expect(
      pm.registerPreview({
        taskId: task.id,
        kind: 'cli_or_api',
        metadata: { executable: process.execPath, baseArgs: ['index.mjs'], cwd: outsideDir },
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'PREVIEW_COMMAND_FORBIDDEN' })

    // P0-4 regression: unlisted Node flags taking a value (--title x -e / --title x /outside/evil.js),
    // `--` before script, nonexistent script, and symlinked script MUST all be rejected!
    const outsideEvilScript = join(outsideDir, 'evil.js')
    writeFileSync(outsideEvilScript, 'process.exit(0)\n', 'utf8')
    const validScript = join(projDir, 'valid-runner.mjs')
    writeFileSync(validScript, 'console.log("ok")\n', 'utf8')

    for (const badArgs of [
      ['--title', 'x', '-e', 'process.exit(0)'],
      ['--title', 'x', outsideEvilScript],
      ['--title', 'x', '/outside/evil.js'],
      ['--', validScript],
      ['missing-script.mjs'],
    ]) {
      await expect(
        pm.registerPreview({
          taskId: task.id,
          kind: 'cli_or_api',
          metadata: { executable: process.execPath, baseArgs: badArgs, cwd: projDir },
        }),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'PREVIEW_COMMAND_FORBIDDEN' })
    }

    const symScript = join(projDir, 'sym-evil.mjs')
    let createdFileSym = false
    try {
      symlinkSync(outsideEvilScript, symScript, 'file')
      createdFileSym = true
    } catch {
      createdFileSym = false
    }
    if (createdFileSym) {
      await expect(
        pm.registerPreview({
          taskId: task.id,
          kind: 'cli_or_api',
          metadata: { executable: process.execPath, baseArgs: [symScript], cwd: projDir },
        }),
      ).rejects.toMatchObject({ httpStatus: 403, code: 'PREVIEW_COMMAND_FORBIDDEN' })
    }

    // Allowlisted zero-arg Node flag + existing regular script inside project root succeeds
    const validReg = await pm.registerPreview({
      taskId: task.id,
      kind: 'cli_or_api',
      metadata: {
        executable: process.execPath,
        baseArgs: ['--no-warnings', 'valid-runner.mjs'],
        cwd: projDir,
      },
    })
    expect(validReg.preview.status).toBe('active')
    await pm.stopPreview(validReg.preview.id)

    // sleepPreview / stopPreview verify isSameProcess before killing PID
    const recRecycled = await pm.registerPreview({
      taskId: task.id,
      kind: 'web_app',
      pid: 9002,
      processStartedAt: 1000,
    })
    await pm.stopPreview(recRecycled.preview.id)
    expect(killedPids).toEqual([]) // Recycled PID 9002 was NOT killed!

    const recMatch = await pm.registerPreview({
      taskId: task.id,
      kind: 'web_app',
      pid: 9001,
      processStartedAt: 1000,
    })
    await pm.sleepPreview(recMatch.preview.id)
    expect(killedPids).toEqual([9001])

    // Proxy strips x-task-board-agent-token
    let seenHeaders: http.IncomingHttpHeaders = {}
    const { server: upSrv, port: upPort } = await startServer((req, res) => {
      seenHeaders = req.headers
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    })
    cleanupFns.push(() => new Promise((r) => upSrv.close(() => r())))

    const upReg = await pm.registerPreview({ taskId: task.id, kind: 'web_app', port: upPort })
    const mw = createPreviewSandboxMiddleware({ previewManager: pm, apiPrefix: '/api/task-board' })
    const { server: proxySrv, port: proxyPort } = await startServer((req, res) => {
      void mw(req, res, () => {
        res.writeHead(404)
        res.end()
      })
    })
    cleanupFns.push(() => new Promise((r) => proxySrv.close(() => r())))

    const pRes = await httpReq(proxyPort, `/api/task-board/preview-sandbox/${upReg.capToken}/`, {
      headers: { [AGENT_TOKEN_HEADER]: 'top-secret-agent-token' },
    })
    expect(pRes.status).toBe(200)
    expect(seenHeaders[AGENT_TOKEN_HEADER]).toBeUndefined()
  })

  it('sandboxes /projects/probe & bind, rejects leading-dash Git refs, fixes glob overlap, and hardens outbox', () => {
    const allowedRoot = makeTempDir('tb-ws-allowed-')
    const goodProject = join(allowedRoot, 'proj-ok')
    mkdirSync(goodProject, { recursive: true })
    const outsideProject = makeTempDir('tb-ws-outside-')

    // Sensitive dirs denied unconditionally
    expect(() => probeProjectDirectory(join(homedir(), '.ssh'))).toThrow(/restricted|forbidden/i)
    expect(() => probeProjectDirectory(homedir())).toThrow(/forbidden/i)

    // allowedWorkspaceRoots enforced
    expect(probeProjectDirectory(goodProject, { allowedWorkspaceRoots: [allowedRoot] }).exists).toBe(true)
    expect(() =>
      probeProjectDirectory(outsideProject, { allowedWorkspaceRoots: [allowedRoot] }),
    ).toThrow(/allowedWorkspaceRoots/i)

    // Leading `-` Git refs rejected with 400 GIT_INVALID_REF
    const repoDir = makeTempDir('tb-gitref-')
    const dshHome = makeTempDir('tb-gitref-home-')
    initGitRepo(repoDir)
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    cleanupFns.push(() => store.close())
    const { project } = bindProjectDirectory(store, { name: 'RefRepo', rootPath: repoDir })
    const task = store.createTask({ projectId: project.id, title: 'Ref test' })

    expect(() =>
      createTaskWorktree({ projectRoot: repoDir, projectId: project.id, taskId: task.id, baseRef: '--upload-pack=evil', dshHome }),
    ).toThrow(/Invalid Git ref/i)
    expect(() =>
      runMechanicalGate({ worktreePath: repoDir, baseRef: '-evil-ref' }),
    ).toThrow(/Invalid Git ref/i)
    expect(() =>
      runPreflightChecks(store, { taskId: task.id, mode: 'local_merge', branchName: '--evil' }),
    ).toThrow(/Invalid Git ref/i)
    expect(() =>
      enqueueMerge(store, { repoRoot: repoDir, taskId: task.id, branchName: '-bad', baseBranch: 'main' }),
    ).toThrow(/Invalid Git ref/i)

    // Glob overlap precision fix: disjoint extensions in same dir do NOT overlap
    expect(allowedPathsOverlap(['src/*.ts'], ['src/*.md'])).toBe(false)
    expect(allowedPathsOverlap(['src/**/*.ts'], ['src/**/*.css'])).toBe(false)
    expect(allowedPathsOverlap(['src/*.ts'], ['src/app.ts'])).toBe(true)
    expect(allowedPathsOverlap(['src/a'], ['src/a/sub.ts'])).toBe(true)

    // Outbox redaction + SSRF guard
    const text = redactSensitiveText(
      'aws=AKIAIOSFODNN7EXAMPLE jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U dsn=postgres://admin:superpass@db.internal:5432/prod cookie: session_id=secretcookie123',
    )
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(text).not.toContain('dozjgNryP4J3')
    expect(text).not.toContain('superpass')
    expect(text).not.toContain('secretcookie123')
    const redObj = redactPayload({ agentToken: 'tok1', capToken: 'cap1', cookie: 'c=1', privateKey: 'pk' })
    expect(redObj).toEqual({ agentToken: '[REDACTED]', capToken: '[REDACTED]', cookie: '[REDACTED]', privateKey: '[REDACTED]' })

    expect(() => new HttpMemoryArchiveTransport({ endpoint: 'http://169.254.169.254' })).toThrow(/loopback/i)
    expect(() => new HttpMemoryArchiveTransport({ endpoint: 'file:///etc/passwd' })).toThrow(/http:|https:/i)

    // Sent outbox pruning
    let now = 10_000_000
    const s2 = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    cleanupFns.push(() => s2.close())
    const p2 = s2.createProject({ name: 'Prune', rootPath: '/repo/prune' })
    const t2 = s2.createTask({ projectId: p2.id, title: 'Prune outbox' })
    const w = new MemoryOutboxWorker(s2, { now: () => now, transport: { async send() { return { ok: true } } } })
    cleanupFns.push(() => w.stop())
    w.enqueue({ taskId: t2.id, specVersion: 1, kind: 'milestone', payload: { ok: true } })
    s2.writeControlTx((db) => {
      db.prepare("UPDATE memory_outbox SET status = 'sent', sent_at = ?;").run(now - 10_000)
    })
    expect(w.pruneSentOutbox(5_000, 100)).toBe(1)
    expect(w.listOutbox('sent').length).toBe(0)
  })
})
