import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PreviewManager,
  TaskBoardStore,
  apply,
  buildMinimalEnvWhitelist,
  isLoopbackPortOpen,
  isSameProcess,
  killProcessTree,
  queryProcessStartTimeMs,
  resolveManagedNodeExecutable,
  sanitizeBrowserEnv,
  type DshCordisContext,
  type ProcessControlAdapter,
} from '../src/index.js'

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
})

describe('Process hygiene, Windows process tree cleanup & preview lifecycle', () => {
  it('resolves managed Node executable and enforces minimal env whitelist & browser ELECTRON_RUN_AS_NODE stripping', () => {
    const resolved = resolveManagedNodeExecutable()
    expect(resolved.executable.length).toBeGreaterThan(0)

    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: 'C:\\Windows\\System32',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      MY_SERVICE_TOKEN: 'tok-secret',
      DSH_SECRET_FLAG: '1',
      ELECTRON_RUN_AS_NODE: '1',
    }
    const genericEnv = buildMinimalEnvWhitelist({ targetKind: 'generic', sourceEnv })
    expect(genericEnv.PATH).toBe('C:\\Windows\\System32')
    expect(genericEnv.OPENAI_API_KEY).toBeUndefined()
    expect(genericEnv.ANTHROPIC_API_KEY).toBeUndefined()
    expect(genericEnv.MY_SERVICE_TOKEN).toBeUndefined()
    expect(genericEnv.DSH_SECRET_FLAG).toBeUndefined()
    expect(genericEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()

    const browserEnv = sanitizeBrowserEnv({
      PATH: 'C:\\Windows',
      electron_run_as_node: '1',
      ELECTRON_RUN_AS_NODE: '1',
    })
    expect(browserEnv.electron_run_as_node).toBeUndefined()
    expect(browserEnv.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(browserEnv.PATH).toBe('C:\\Windows')

    // Identity check rejects mismatched start timestamps (recycled PID)
    expect(isSameProcess(1_000_000, 1_001_500)).toBe(true)
    expect(isSameProcess(1_000_000, 1_060_000)).toBe(false)
    expect(isSameProcess(1_000_000, null)).toBe(false)
  })

  it('kills a real parent+child process tree and verifies bound loopback port release', async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'const childCode = `',
      '  const net = require("node:net");',
      '  const srv = net.createServer().listen(0, "127.0.0.1", () => {',
      '    console.log(JSON.stringify({ childPid: process.pid, port: srv.address().port }));',
      '  });',
      '  setInterval(() => {}, 1000);',
      '`;',
      'const c = spawn(process.execPath, ["-e", childCode], { stdio: ["ignore", "pipe", "inherit"] });',
      'c.stdout.on("data", (d) => process.stdout.write(d));',
      'setInterval(() => {}, 1000);',
    ].join('\n')

    const parent = spawn(process.execPath, ['-e', script], {
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    cleanupFns.push(async () => {
      if (parent.pid) await killProcessTree(parent.pid)
    })

    const ready = await new Promise<{ childPid: number; port: number }>((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('Timed out waiting for child server')), 8_000)
      parent.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const line = buf.split(/\r?\n/).find((l) => l.trim().startsWith('{'))
        if (line) {
          clearTimeout(timer)
          resolve(JSON.parse(line) as { childPid: number; port: number })
        }
      })
      parent.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    expect(await isLoopbackPortOpen(ready.port)).toBe(true)
    const startTs = await queryProcessStartTimeMs(parent.pid!)
    expect(typeof startTs).toBe('number')

    const res = await killProcessTree(parent.pid!, {
      verifyPort: ready.port,
      portWaitTimeoutMs: 5_000,
    })
    expect(res.killed).toBe(true)
    expect(res.portReleased).toBe(true)
    expect(await isLoopbackPortOpen(ready.port)).toBe(false)
  })

  it('enforces maxActivePreviews=3 LRU eviction, 30-min idle sleep, and (pid, startedAt) orphan reclaim', async () => {
    let now = 10_000_000
    const killedPids: number[] = []
    const fakeStartTimes = new Map<number, number | null>([
      [5001, 10_000_000], // exact match -> orphan MUST be killed
      [5002, 10_999_000], // recycled PID (start time mismatch) -> MUST NOT be killed
    ])
    const fakeControl: ProcessControlAdapter = {
      async queryStartTimes(pids) {
        const out = new Map<number, number | null>()
        for (const p of pids) out.set(p, fakeStartTimes.get(p) ?? null)
        return out
      },
      async killTree(pid) {
        killedPids.push(pid)
        return { killed: true, alreadyExited: false, portReleased: true }
      },
      async waitForPortReleased() {
        return true
      },
    }

    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => now })
    const proj = store.createProject({ name: 'life', rootPath: '/repo/life' })
    const task = store.createTask({ projectId: proj.id, title: 'Lifecycle' })
    cleanupFns.push(() => store.close())

    const pm = new PreviewManager(store, {
      maxActivePreviews: 3,
      idleTimeoutMs: 30 * 60 * 1000,
      now: () => now,
      processControl: fakeControl,
    })

    const r1 = await pm.registerPreview({ id: 'p1', taskId: task.id, kind: 'web_app', port: 4101 })
    now += 1000
    await pm.registerPreview({ id: 'p2', taskId: task.id, kind: 'web_app', port: 4102 })
    now += 1000
    await pm.registerPreview({ id: 'p3', taskId: task.id, kind: 'web_app', port: 4103 })
    // Touch p1 so p2 becomes LRU
    now += 1000
    pm.resolveActiveByToken(r1.capToken)

    // Registering 4th evicts LRU (p2)
    now += 1000
    const r4 = await pm.registerPreview({ id: 'p4', taskId: task.id, kind: 'web_app', port: 4104 })
    expect(r4.evictedPreviewIds).toEqual(['p2'])
    expect(pm.getPreview('p2')?.status).toBe('sleeping')
    expect(pm.getPreview('p1')?.status).toBe('active')

    // Advance 31 min -> idle sweep hibernates all remaining active previews
    now += 31 * 60 * 1000
    const slept = await pm.sweepIdlePreviews()
    expect(slept.sort()).toEqual(['p1', 'p3', 'p4'])

    // Simulate previous process orphans directly in DB (new PreviewManager instance)
    store.writeControlTx((db) => {
      db.prepare(
        `INSERT INTO preview_registrations (
          id, task_id, kind, cap_token_hash, port, pid, process_started_at, round, status, last_accessed_at, created_at
        ) VALUES ('orphan_match', ?, 'web_app', 'h1', 4201, 5001, 10000000, 1, 'active', ?, ?);`,
      ).run(task.id, now, now)
      db.prepare(
        `INSERT INTO preview_registrations (
          id, task_id, kind, cap_token_hash, port, pid, process_started_at, round, status, last_accessed_at, created_at
        ) VALUES ('orphan_recycled', ?, 'web_app', 'h2', 4202, 5002, 10000000, 1, 'active', ?, ?);`,
      ).run(task.id, now, now)
    })

    const pm2 = new PreviewManager(store, { now: () => now, processControl: fakeControl })
    const report = await pm2.reclaimOrphanPreviews()
    expect(report.scanned).toBe(2)
    expect(report.reclaimedIds).toEqual(['orphan_match'])
    expect(report.skippedRecycledPidIds).toEqual(['orphan_recycled'])
    expect(killedPids).toEqual([5001])
    expect(pm2.getPreview('orphan_match')?.status).toBe('stopped')
    expect(pm2.getPreview('orphan_recycled')?.status).toBe('stopped')
  })

  it('registers and cleanly disposes webserver/request middleware inside Cordis apply()', () => {
    const events: string[] = []
    let sandboxDisposed = false
    const disposers: Array<() => void> = []

    const ctx: DshCordisContext = {
      inject(_deps, cb) {
        cb({
          connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
          webServer: {
            register: () => () => {},
          },
          on(event) {
            events.push(event)
            return () => {
              sandboxDisposed = true
            }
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

    apply(ctx, { dbPath: ':memory:', autoStartWorkers: false })
    expect(events).toEqual(['webserver/request'])
    for (const d of disposers) d()
    expect(sandboxDisposed).toBe(true)
  })
})
