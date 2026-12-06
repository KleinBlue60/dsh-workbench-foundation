import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import yaml from 'js-yaml'
import type { ServerToClientFrame } from '@workbench/shared'
import { createWorkbench, type WorkbenchInstance } from '../src/bootstrap.js'

class TestWsClient {
  private ws: WebSocket
  private seq = 0
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  public frames: ServerToClientFrame[] = []
  private frameWaiters: Array<(frame: ServerToClientFrame) => void> = []

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })
    this.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerToClientFrame
      this.frames.push(frame)
      for (const w of this.frameWaiters) w(frame)

      if (frame.type === 'rpc:res') {
        const p = this.pending.get(frame.id)
        if (p) {
          this.pending.delete(frame.id)
          if (frame.ok) p.resolve(frame.data)
          else p.reject(new Error(frame.error?.message || 'RPC error'))
        }
      }
    })
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.once('open', () => resolveOpen())
      this.ws.once('error', rejectOpen)
    })
  }

  async waitForFrame(
    predicate: (f: ServerToClientFrame) => boolean,
    timeoutMs = 5000,
  ): Promise<ServerToClientFrame> {
    const existing = this.frames.find(predicate)
    if (existing) return existing
    return await new Promise((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        this.frameWaiters = this.frameWaiters.filter((x) => x !== onFrame)
        rejectFrame(new Error('Timed out waiting for WS frame'))
      }, timeoutMs)

      const onFrame = (f: ServerToClientFrame) => {
        if (predicate(f)) {
          clearTimeout(timer)
          this.frameWaiters = this.frameWaiters.filter((x) => x !== onFrame)
          resolveFrame(f)
        }
      }
      this.frameWaiters.push(onFrame)
    })
  }

  subscribe(key: string) {
    this.ws.send(JSON.stringify({ type: 'state:sub', key }))
  }

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `test_${++this.seq}`
    return await new Promise<T>((resolveRpc, rejectRpc) => {
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('Thin Micro-Kernel Integration (2.1 Foundation)', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let configPath: string
  let dbPath: string
  let wb: WorkbenchInstance
  let wsClient: TestWsClient

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(workspaceRoot, 'node_modules', '.wb-kernel-test-'))
    configPath = join(tmpDir, 'workbench.yml')
    dbPath = join(tmpDir, 'workbench.db')

    // Self-contained fixture plugin to verify reversible Fiber lifecycle without demo plugins
    const fixtureDir = join(tmpDir, 'fixture-echo')
    mkdirSync(fixtureDir, { recursive: true })
    const clientEntry = join(fixtureDir, 'client.js')
    writeFileSync(clientEntry, 'export default () => {}\n', 'utf8')
    writeFileSync(
      join(fixtureDir, 'package.json'),
      JSON.stringify({ name: 'fixture-echo', type: 'module', main: './index.js' }),
      'utf8',
    )
    writeFileSync(
      join(fixtureDir, 'index.js'),
      `export const name = 'fixture-echo'
export const inject = ['workbench', 'server', 'storage']
export function apply(ctx, config = {}) {
  const ns = ctx.storage.namespace('fixture-echo')
  ctx.workbench.addEntry({ dev: ${JSON.stringify(clientEntry)}, prod: ${JSON.stringify(clientEntry)} })
  ctx.server.route('GET', '/ping', (c) => c.json({ ok: true, plugin: 'fixture-echo', greeting: config.greeting ?? 'hello' }))
  ctx.workbench.rpc('fixture:greet', async ({ user }) => {
    const prev = (await ns.get('visits')) ?? 0
    const visits = prev + 1
    await ns.set('visits', visits)
    return { message: \`\${config.greeting ?? 'hello'} \${user}\`, visits }
  })
}
`,
      'utf8',
    )

    writeFileSync(
      configPath,
      yaml.dump({
        plugins: [
          {
            id: 'fixture-echo',
            package: fixtureDir,
            enabled: true,
            config: { greeting: '初始问候' },
          },
        ],
      }),
      'utf-8',
    )

    wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot,
      configPath,
      dbPath,
      watchServerFiles: false,
    })

    wsClient = new TestWsClient(wb.wsUrl, wb.launchToken)
    await wsClient.open()
  }, 20000)

  afterAll(async () => {
    wsClient?.close()
    await wb?.stop()
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces comp-auth-pairing launch token, rejects query tokens, and blocks cross-site Origin/Sec-Fetch-Site', async () => {
    expect(wb.launchToken.length).toBeGreaterThanOrEqual(64)

    // 1. Public liveness /api/health works locally without token
    const healthRes = await fetch(`${wb.baseUrl}/api/health`)
    expect(healthRes.status).toBe(200)

    // 2. Protected /api/* rejects missing token (401)
    const unauthApi = await fetch(`${wb.baseUrl}/api/plugins/fixture-echo/ping`)
    expect(unauthApi.status).toBe(401)

    // 3. Token in URL query is strictly forbidden (400)
    const queryTokenApi = await fetch(
      `${wb.baseUrl}/api/plugins/fixture-echo/ping?token=${encodeURIComponent(wb.launchToken)}`,
    )
    expect(queryTokenApi.status).toBe(400)

    // 4. Cross-site Origin is rejected even with valid Bearer token (403)
    const evilOriginApi = await fetch(`${wb.baseUrl}/api/plugins/fixture-echo/ping`, {
      headers: {
        Authorization: `Bearer ${wb.launchToken}`,
        Origin: 'https://evil.example',
      },
    })
    expect(evilOriginApi.status).toBe(403)

    // 5. Cross-site Sec-Fetch-Site is rejected (403)
    const crossSiteApi = await fetch(`${wb.baseUrl}/api/plugins/fixture-echo/ping`, {
      headers: {
        Authorization: `Bearer ${wb.launchToken}`,
        'Sec-Fetch-Site': 'cross-site',
      },
    })
    expect(crossSiteApi.status).toBe(403)

    // 6. Unauthorized WS upgrade without token fails handshake
    const unauthWsFailed = await new Promise<boolean>((resolveWs) => {
      const sock = new WebSocket(wb.wsUrl)
      sock.once('open', () => {
        sock.close()
        resolveWs(false)
      })
      sock.once('unexpected-response', (_req, res) => {
        expect(res.statusCode).toBe(401)
        resolveWs(true)
      })
      sock.once('error', () => resolveWs(true))
    })
    expect(unauthWsFailed).toBe(true)

    // 7. Cross-site Origin WS upgrade fails with 403 even with token
    const evilWsFailed = await new Promise<boolean>((resolveWs) => {
      const sock = new WebSocket(wb.wsUrl, {
        headers: {
          Authorization: `Bearer ${wb.launchToken}`,
          Origin: 'https://attacker.example',
        },
      })
      sock.once('open', () => {
        sock.close()
        resolveWs(false)
      })
      sock.once('unexpected-response', (_req, res) => {
        expect(res.statusCode).toBe(403)
        resolveWs(true)
      })
      sock.once('error', () => resolveWs(true))
    })
    expect(evilWsFailed).toBe(true)

    // 8. Query token WS upgrade is rejected with 400
    const queryWsFailed = await new Promise<boolean>((resolveWs) => {
      const sock = new WebSocket(`${wb.wsUrl}?token=${encodeURIComponent(wb.launchToken)}`)
      sock.once('open', () => {
        sock.close()
        resolveWs(false)
      })
      sock.once('unexpected-response', (_req, res) => {
        expect(res.statusCode).toBe(400)
        resolveWs(true)
      })
      sock.once('error', () => resolveWs(true))
    })
    expect(queryWsFailed).toBe(true)
  })

  it('implements comp-sync-log with channel-scoped CAS, idempotencyKey deduplication, and Ephemeral WS separation', async () => {
    const chA = 'chan-alpha'
    const chB = 'chan-beta'

    // Append to chA expecting channelSeq=0
    const r1 = wb.ctx.syncLog.append({
      channelId: chA,
      componentId: 'comp-test',
      type: 'step.started',
      originPlatform: 'windows',
      actorId: 'harness:dsh',
      expectedChannelSeq: 0,
      idempotencyKey: 'approval:req-1',
      payload: { opaque: true, step: 1 },
    })
    expect(r1.ok).toBe(true)
    if (r1.ok) {
      expect(r1.deduplicated).toBe(false)
      expect(r1.envelope.channelSeq).toBe(1)
      expect(r1.envelope.seq).toBeGreaterThanOrEqual(1)
    }

    // Write to independent chB MUST NOT cause CAS conflict on chA
    const rB = wb.ctx.syncLog.append({
      channelId: chB,
      componentId: 'comp-test',
      type: 'step.started',
      originPlatform: 'windows',
      actorId: 'harness:claude',
      expectedChannelSeq: 0,
      payload: { isolated: true },
    })
    expect(rB.ok).toBe(true)

    // Stale expectedChannelSeq=0 on chA -> CONFLICT with currentChannelSeq=1
    const conflict = wb.ctx.syncLog.append({
      channelId: chA,
      componentId: 'comp-test',
      type: 'step.done',
      originPlatform: 'windows',
      actorId: 'harness:dsh',
      expectedChannelSeq: 0,
      payload: { stale: true },
    })
    expect(conflict).toEqual({ ok: false, code: 'CONFLICT', currentChannelSeq: 1 })

    // Duplicate idempotencyKey on chA returns deduplicated=true without advancing channelSeq
    const dup = wb.ctx.syncLog.append({
      channelId: chA,
      componentId: 'comp-test',
      type: 'step.started',
      originPlatform: 'windows',
      actorId: 'harness:dsh',
      idempotencyKey: 'approval:req-1',
      payload: { opaque: true, step: 1 },
    })
    expect(dup.ok).toBe(true)
    if (dup.ok && r1.ok) {
      expect(dup.deduplicated).toBe(true)
      expect(dup.envelope.seq).toBe(r1.envelope.seq)
      expect(dup.envelope.channelSeq).toBe(1)
    }

    // Next CAS append with expectedChannelSeq=1 succeeds
    const r2 = wb.ctx.syncLog.append({
      channelId: chA,
      componentId: 'comp-test',
      type: 'step.completed',
      originPlatform: 'windows',
      actorId: 'harness:dsh',
      expectedChannelSeq: 1,
      payload: { done: true },
    })
    expect(r2.ok).toBe(true)
    if (r2.ok) expect(r2.envelope.channelSeq).toBe(2)

    // Resume after channelSeq=1 returns only channelSeq=2
    const resumed = wb.ctx.syncLog.resume({ channelId: chA, afterChannelSeq: 1 })
    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.channelSeq).toBe(2)

    // Ephemeral WS streaming MUST deliver frame without touching SQLite sync_events
    const globalSeqBefore = wb.ctx.syncLog.getLatestGlobalSeq()
    wsClient.frames.length = 0
    wb.ctx.workbench.publishEphemeral(chA, 'assistant.text-delta', { delta: 'hello ' }, 1)
    const eph = await wsClient.waitForFrame(
      (f) => f.type === 'ephemeral:stream' && f.channelId === chA && f.event === 'assistant.text-delta',
    )
    expect(eph.type).toBe('ephemeral:stream')
    expect(wb.ctx.syncLog.getLatestGlobalSeq()).toBe(globalSeqBefore)
  })

  it('mounts StorageService with isolated SQLite namespaces', async () => {
    const nsA = wb.ctx.storage.namespace('unit-a')
    const nsB = wb.ctx.storage.namespace('unit-b')

    await nsA.set('token', { val: 42 })
    await nsB.set('token', { val: 99 })

    expect(await nsA.get('token')).toEqual({ val: 42 })
    expect(await nsB.get('token')).toEqual({ val: 99 })
    expect(await nsA.has('token')).toBe(true)

    const inspected = wb.ctx.storage.inspect('unit-a')
    expect(inspected).toHaveLength(1)
    expect(inspected[0]?.entries[0]?.key).toBe('token')

    expect(await nsA.delete('token')).toBe(true)
    expect(await nsA.has('token')).toBe(false)
  })

  it('pushes initial entry:sync snapshot and reactive states over authenticated WS', async () => {
    wsClient.subscribe('sys:plugins')
    const pluginsSnap = await wsClient.waitForFrame(
      (f) => f.type === 'state:snapshot' && f.key === 'sys:plugins',
    )
    expect(pluginsSnap.type).toBe('state:snapshot')

    const plugins = await wsClient.rpc('sys:plugins.list')
    expect(plugins.length).toBeGreaterThanOrEqual(1)
    expect(plugins.every((p: any) => p.status === 'active')).toBe(true)
  })

  it('executes reversible HTTP routes, RPCs, config hot-reload, and Fiber unload cleanup', async () => {
    const authHeaders = { Authorization: `Bearer ${wb.launchToken}` }

    // 1. Plugin HTTP route active
    const resActive = await fetch(`${wb.baseUrl}/api/plugins/fixture-echo/ping`, {
      headers: authHeaders,
    })
    expect(resActive.status).toBe(200)
    const pingJson = (await resActive.json()) as { ok: boolean; plugin: string }
    expect(pingJson.ok).toBe(true)
    expect(pingJson.plugin).toBe('fixture-echo')

    // 2. Plugin RPC updates SQLite state
    const greet1 = await wsClient.rpc<{ message: string; visits: number }>('fixture:greet', {
      user: 'Tester',
    })
    expect(greet1.visits).toBe(1)
    expect(greet1.message).toContain('初始问候')

    // 3. Hot-update config via sys:plugins.updateConfig and verify persistence
    await wsClient.rpc('sys:plugins.updateConfig', {
      id: 'fixture-echo',
      config: { greeting: '热重载问候' },
    })

    const persistedYaml = yaml.load(readFileSync(configPath, 'utf-8')) as {
      plugins: Array<{ id: string; config: { greeting: string } }>
    }
    const fixtureYaml = persistedYaml.plugins.find((p) => p.id === 'fixture-echo')
    expect(fixtureYaml?.config.greeting).toBe('热重载问候')

    const greet2 = await wsClient.rpc<{ message: string; visits: number }>('fixture:greet', {
      user: 'Tester',
    })
    expect(greet2.message).toContain('热重载问候')
    expect(greet2.visits).toBe(2)

    // 4. Disable plugin -> reversible cleanup removes HTTP route, RPC, and pushes entry:sync remove
    wsClient.frames.length = 0
    await wsClient.rpc('sys:plugins.toggle', { id: 'fixture-echo', enabled: false })

    const removeFrame = await wsClient.waitForFrame(
      (f) =>
        f.type === 'entry:sync' &&
        f.action === 'remove' &&
        f.entries.some((e) => e.pluginName === 'fixture-echo'),
    )
    expect(removeFrame.type).toBe('entry:sync')

    const resDisabled = await fetch(`${wb.baseUrl}/api/plugins/fixture-echo/ping`, {
      headers: authHeaders,
    })
    expect(resDisabled.status).toBe(404)

    await expect(wsClient.rpc('fixture:greet', { user: 'Tester' })).rejects.toThrow(/not registered/i)

    // 5. Re-enable plugin -> restores HTTP route, RPC, and SQLite visits count
    wsClient.frames.length = 0
    await wsClient.rpc('sys:plugins.toggle', { id: 'fixture-echo', enabled: true })

    const addFrame = await wsClient.waitForFrame(
      (f) =>
        f.type === 'entry:sync' &&
        f.action === 'add' &&
        f.entries.some((e) => e.pluginName === 'fixture-echo'),
    )
    expect(addFrame.type).toBe('entry:sync')

    const resRestored = await fetch(`${wb.baseUrl}/api/plugins/fixture-echo/ping`, {
      headers: authHeaders,
    })
    expect(resRestored.status).toBe(200)
    const greet3 = await wsClient.rpc<{ visits: number }>('fixture:greet', { user: 'Tester' })
    expect(greet3.visits).toBe(3)
  })

  it('isolates broken plugin failures without crashing the kernel', async () => {
    const info = await wb.ctx.pluginManager.mountInlinePlugin('broken-plugin', {
      name: 'broken-plugin',
      apply() {
        throw new Error('Intentional plugin explosion')
      },
    })

    expect(info.status).toBe('failed')
    expect(info.error).toContain('Intentional plugin explosion')

    // Kernel remains responsive
    const ping = await wsClient.rpc<{ pong: boolean }>('sys:ping')
    expect(ping.pong).toBe(true)
  })
})
