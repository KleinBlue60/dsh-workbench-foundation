import { execFileSync } from 'node:child_process'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'
import { CompareDatabase } from '../src/server/db.js'
import { CompareEngine } from '../src/server/engine.js'
import { WorkspaceIsolationManager } from '../src/server/isolation.js'
import { createDefaultExperimentConfig } from '../src/server/types.js'

class C2IsoWsClient {
  private ws: WebSocket
  private seq = 0
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private listeners: Array<(f: ServerToClientFrame) => void> = []

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.addEventListener('message', (ev) => {
      const frame = JSON.parse(String(ev.data)) as ServerToClientFrame
      if (frame.type === 'rpc:res') {
        const p = this.pending.get(frame.id)
        if (p) {
          this.pending.delete(frame.id)
          if (frame.ok) p.resolve(frame.data)
          else p.reject(new Error(frame.error?.message || 'RPC error'))
        }
      }
      for (const fn of [...this.listeners]) fn(frame)
    })
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true })
      this.ws.addEventListener('error', () => rej(new Error('WS error')), { once: true })
    })
  }

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `c2iso_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  waitForFrame(pred: (f: ServerToClientFrame) => boolean, timeoutMs = 8000): Promise<ServerToClientFrame> {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.listeners = this.listeners.filter((x) => x !== onFrame)
        rej(new Error('Timed out waiting for WS frame'))
      }, timeoutMs)
      const onFrame = (f: ServerToClientFrame) => {
        if (pred(f)) {
          clearTimeout(timer)
          this.listeners = this.listeners.filter((x) => x !== onFrame)
          res(f)
        }
      }
      this.listeners.push(onFrame)
    })
  }

  close() {
    this.ws.close()
  }
}

describe('Phase C C2 Isolation & Engine — RT-18, RT-22, RT-35 & RT-36', () => {
  const workspaceRoot = resolve(__dirname, '../../..')
  let tmpDir: string
  let projDir: string
  let mockSrv: HttpServer
  let mockBaseUrl: string
  const recordedChatBodies: any[] = []

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-c2-iso-'))
    projDir = join(tmpDir, 'proj')
    mkdirSync(projDir, { recursive: true })
    writeFileSync(join(projDir, 'sample.txt'), 'C2_ISO_SAMPLE\n', 'utf8')

    mockSrv = createHttpServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {}
        if (req.url === '/v1/chat/completions') {
          recordedChatBodies.push(body)
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: `CHAT_OK temp=${body.temperature ?? 'none'}` } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((r) => {
      mockSrv.listen(0, '127.0.0.1', () => {
        const addr = mockSrv.address() as { port: number }
        mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`
        r()
      })
    })
  })

  afterAll(async () => {
    await new Promise<void>((r) => mockSrv?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('RT-22: tracks SHA-256 baseline for >2MB files in temp-copy & git-worktree without false deletion or silent revert', async () => {
    const mgr = new WorkspaceIsolationManager()
    const bigBufA = Buffer.alloc(2 * 1024 * 1024 + 64 * 1024, 0x41)
    const bigBufB = Buffer.alloc(2 * 1024 * 1024 + 64 * 1024, 0x42)

    const nonGitDir = join(tmpDir, 'rt22-nongit')
    mkdirSync(nonGitDir, { recursive: true })
    writeFileSync(join(nonGitDir, 'small.txt'), 'hello\n', 'utf8')
    writeFileSync(join(nonGitDir, 'big-asset.bin'), bigBufA)

    const copyHandle = await mgr.prepare('s_rt22', 'c_copy', nonGitDir, 'isolated-worktree')
    expect(copyHandle.kind).toBe('temp-copy')
    expect(copyHandle.skippedLargeFiles?.has('big-asset.bin')).toBe(true)

    expect(await mgr.computeFileDiff(copyHandle)).toEqual([])
    await mgr.applyToSource(copyHandle)
    expect(existsSync(join(nonGitDir, 'big-asset.bin'))).toBe(true)

    writeFileSync(join(copyHandle.effectiveCwd, 'big-asset.bin'), bigBufB)
    const modCopyDiff = await mgr.computeFileDiff(copyHandle)
    expect(modCopyDiff).toHaveLength(1)
    expect(modCopyDiff[0]).toMatchObject({ path: 'big-asset.bin', status: 'modified', largeFileWarning: true })
    const appliedCopy = await mgr.applyToSource(copyHandle)
    expect(appliedCopy.appliedFiles).toContain('big-asset.bin')
    expect(readFileSync(join(nonGitDir, 'big-asset.bin'))[0]).toBe(0x42)

    const gitDir = join(tmpDir, 'rt22-git')
    mkdirSync(gitDir, { recursive: true })
    writeFileSync(join(gitDir, 'tracked-big.bin'), bigBufA)
    execFileSync('git', ['init'], { cwd: gitDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitDir })
    execFileSync('git', ['add', '.'], { cwd: gitDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDir, stdio: 'ignore' })

    const bigBufDirty = Buffer.alloc(2 * 1024 * 1024 + 64 * 1024, 0x43)
    writeFileSync(join(gitDir, 'tracked-big.bin'), bigBufDirty)
    writeFileSync(join(gitDir, 'untracked-big.bin'), bigBufDirty)

    const wtHandle = await mgr.prepare('s_rt22', 'c_git', gitDir, 'isolated-worktree')
    expect(wtHandle.kind).toBe('git-worktree')
    expect(wtHandle.skippedLargeFiles?.has('tracked-big.bin')).toBe(true)
    expect(wtHandle.skippedLargeFiles?.has('untracked-big.bin')).toBe(true)

    expect(await mgr.computeFileDiff(wtHandle)).toEqual([])
    const noopApply = await mgr.applyToSource(wtHandle)
    expect(noopApply.appliedFiles).toEqual([])
    expect(readFileSync(join(gitDir, 'tracked-big.bin'))[0]).toBe(0x43)
    expect(existsSync(join(gitDir, 'untracked-big.bin'))).toBe(true)

    writeFileSync(join(wtHandle.effectiveCwd, 'tracked-big.bin'), bigBufB)
    const wtDiff = await mgr.computeFileDiff(wtHandle)
    expect(wtDiff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'tracked-big.bin', status: 'modified', largeFileWarning: true }),
      ]),
    )
    const wtApplied = await mgr.applyToSource(wtHandle)
    expect(wtApplied.appliedFiles).toContain('tracked-big.bin')
    expect(readFileSync(join(gitDir, 'tracked-big.bin'))[0]).toBe(0x42)

    await mgr.cleanupAll()
  })

  it('RT-35, RT-36 & RT-18: enforces attachment limits, preserves turn.experiment snapshot on retry, excludes temp sessions from countPersistedSessions, and awaits dispose', async () => {
    const rawDb = new DatabaseSync(':memory:')
    try {
      const db = new CompareDatabase(rawDb)
      const iso = new WorkspaceIsolationManager()
      const fakeCtx: any = { workbench: { broadcast: () => {} } }
      const engine = new CompareEngine(
        fakeCtx,
        db,
        iso,
        {
          defaultEngine: 'api-harness',
          defaultIsolationMode: 'read-only',
          dshCommand: 'dsh',
          runTimeoutSec: 15,
          maxColumns: 4,
          autoCleanupTempWorktrees: true,
        },
        () => {},
      )

      const prov = db.saveProvider({
        name: 'Snap Prov',
        protocol: 'openai-completions',
        baseUrl: mockBaseUrl,
        authMode: 'none',
        models: [{ id: 'snap-m', name: 'Snap M' }],
      })

      const tempSess = db.createSession({
        cwd: projDir,
        defaultEngine: 'api-harness',
        isolationMode: 'read-only',
        memoryEnabled: false,
        temporary: true,
        columns: [{ id: 'c1', label: 'A', providerId: prov.id, modelId: 'snap-m' }],
      })
      expect(db.countPersistedSessions()).toBe(0)
      db.persistTemporarySession(tempSess.id)
      expect(db.countPersistedSessions()).toBe(1)

      const tooMany = Array.from({ length: 11 }, (_, i) => ({
        id: `a_${i}`,
        kind: 'memory' as const,
        name: `m_${i}`,
        textContent: 'ok',
      }))
      await expect(
        engine.sendTurn({ sessionId: tempSess.id, prompt: 'hi', attachments: tooMany }),
      ).rejects.toThrow('10')

      const over5MbB64 = Buffer.alloc(5 * 1024 * 1024 + 1024, 0x78).toString('base64')
      await expect(
        engine.sendTurn({
          sessionId: tempSess.id,
          prompt: 'hi',
          attachments: [
            {
              id: 'big_img',
              kind: 'image',
              name: 'big.png',
              mimeType: 'image/png',
              dataUrl: `data:image/png;base64,${over5MbB64}`,
            },
          ],
        }),
      ).rejects.toThrow('5MB')

      await expect(
        engine.sendTurn({
          sessionId: tempSess.id,
          prompt: 'hi',
          attachments: [
            {
              id: 'big_txt',
              kind: 'file',
              name: 'big.txt',
              textContent: 'x'.repeat(5 * 1024 * 1024 + 100),
            },
          ],
        }),
      ).rejects.toThrow('5MB')

      const under5MbB64 = Buffer.alloc(4.8 * 1024 * 1024, 0x79).toString('base64')
      recordedChatBodies.length = 0
      const expT1 = createDefaultExperimentConfig()
      expT1.fairness.sharedTemperature = 0.1
      expT1.fairness.sharedSystemPrompt = 'TURN1_SNAPSHOT_PROMPT'
      db.updateSession(tempSess.id, { experiment: expT1 })

      const t1 = await engine.sendTurn({
        sessionId: tempSess.id,
        prompt: 'Turn 1 with snapshot',
        attachments: [
          {
            id: 'ok_img',
            kind: 'image',
            name: 'ok.png',
            mimeType: 'image/png',
            dataUrl: `data:image/png;base64,${under5MbB64}`,
          },
        ],
      })
      expect(t1.turn.experiment?.fairness.sharedTemperature).toBe(0.1)
      for (let i = 0; i < 40 && engine.isSessionRunning(tempSess.id); i += 1) {
        await new Promise((r) => setTimeout(r, 40))
      }

      const expT2 = createDefaultExperimentConfig()
      expT2.fairness.sharedTemperature = 0.9
      expT2.fairness.sharedSystemPrompt = 'MUTATED_SESSION_PROMPT_SHOULD_NOT_APPLY'
      db.updateSession(tempSess.id, { experiment: expT2 })

      recordedChatBodies.length = 0
      await engine.retryColumnRun({ sessionId: tempSess.id, runId: t1.runs[0]!.id })
      for (let i = 0; i < 40 && engine.isSessionRunning(tempSess.id); i += 1) {
        await new Promise((r) => setTimeout(r, 40))
      }
      expect(recordedChatBodies).toHaveLength(1)
      expect(recordedChatBodies[0].temperature).toBe(0.1)
      expect(JSON.stringify(recordedChatBodies[0].messages)).toContain('TURN1_SNAPSHOT_PROMPT')
      expect(JSON.stringify(recordedChatBodies[0].messages)).not.toContain(
        'MUTATED_SESSION_PROMPT_SHOULD_NOT_APPLY',
      )

      await engine.dispose()
    } finally {
      rawDb.close()
    }

    const wbTmp = join(tmpDir, 'rt18-wb')
    const wbProj = join(wbTmp, 'proj')
    mkdirSync(wbProj, { recursive: true })
    writeFileSync(join(wbProj, 'f.txt'), 'hi\n', 'utf8')
    const cfgPath = join(wbTmp, 'workbench.yml')
    writeFileSync(
      cfgPath,
      yaml.dump({
        plugins: [
          {
            id: 'harness-compare',
            package: '@workbench/plugin-harness-compare',
            enabled: true,
            config: {
              defaultEngine: 'api-harness',
              defaultIsolationMode: 'isolated-worktree',
              dshCommand: 'dsh',
              runTimeoutSec: 20,
              maxColumns: 4,
              autoCleanupTempWorktrees: true,
            },
          },
        ],
      }),
      'utf8',
    )
    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot,
      configPath: cfgPath,
      dbPath: join(wbTmp, 'wb.db'),
      watchServerFiles: false,
    })
    const ws = new C2IsoWsClient(wb.wsUrl, wb.launchToken)
    try {
      await ws.open()
      const prov = await ws.rpc('hc:providers.save', {
        name: 'RT18 Prov',
        protocol: 'openai-completions',
        baseUrl: mockBaseUrl,
        authMode: 'none',
        models: [{ id: 'm-rt18', name: 'M18' }],
      })
      const sess = await ws.rpc('hc:sessions.create', {
        cwd: wbProj,
        defaultEngine: 'api-harness',
        isolationMode: 'isolated-worktree',
        columns: [{ id: 'c_18', label: 'A', providerId: prov.id, modelId: 'm-rt18' }],
      })
      const turn = await ws.rpc('hc:run.send', { sessionId: sess.id, prompt: 'Create isolated dir' })
      await ws.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'run:completed' &&
          (f.payload as any)?.run?.id === turn.runs[0].id,
      )
      const detail = await ws.rpc('hc:sessions.get', { id: sess.id })
      const isoCwd = detail.runs[0].isolatedCwd as string
      expect(isoCwd).toBeTruthy()
      expect(existsSync(isoCwd)).toBe(true)

      await ws.rpc('sys:plugins.toggle', { id: 'harness-compare', enabled: false })
      expect(existsSync(isoCwd)).toBe(false)
    } finally {
      ws.close()
      await wb.stop()
    }
  })
})
