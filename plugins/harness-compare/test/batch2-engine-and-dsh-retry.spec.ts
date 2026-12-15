import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commandExists } from '@workbench/kernel'
import { CompareDatabase } from '../src/server/db.js'
import { CompareEngine } from '../src/server/engine.js'
import { WorkspaceIsolationManager } from '../src/server/isolation.js'
import { DshHeadlessRunner, isUnadoptableDshSessionError } from '../src/server/runners/dsh-headless.js'
import { createDefaultExperimentConfig } from '../src/server/types.js'
import {
  createBatch2MockServer,
  type Batch2MockServer,
} from './_helpers/batch2-mock-server.js'

describe('Batch 2 Regressions — Engine Isolation Failure & Real DSH Turn >= 2 Retry', () => {
  let tmpDir: string
  let projectDir: string
  let mock: Batch2MockServer

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b2-engine-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'target.txt'), 'ORIGINAL_SOURCE_CONTENT\n', 'utf8')
    mock = await createBatch2MockServer()
  })

  afterAll(async () => {
    await mock?.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('isolates per-column isolation.prepare failures off the RPC critical path so sibling columns never hang in running', async () => {
    const rawDb = new DatabaseSync(':memory:')
    try {
      const db = new CompareDatabase(rawDb)
      const iso = new WorkspaceIsolationManager()
      const origPrepare = iso.prepare.bind(iso)
      iso.prepare = async (sessionId, columnId, sourceCwd, mode) => {
        if (columnId === 'col_fail_iso') {
          await new Promise((r) => setTimeout(r, 30))
          throw new Error('Simulated disk permission error preparing worktree')
        }
        return await origPrepare(sessionId, columnId, sourceCwd, mode)
      }

      const events: any[] = []
      const fakeCtx: any = {
        workbench: {
          broadcast: (_ev: string, payload: any) => events.push(payload),
        },
        collab: {
          checkMemoryHealth: async () => ({ online: false, detail: 'offline' }),
          getWorkspace: () => undefined,
          listWorkspaces: () => [],
          searchMemory: async () => ({ items: [], source: 'none' }),
          readMemoryDetail: async () => null,
        },
      }

      const engine = new CompareEngine(
        fakeCtx,
        db,
        iso,
        {
          defaultEngine: 'api-harness',
          defaultIsolationMode: 'isolated-worktree',
          dshCommand: 'dsh',
          runTimeoutSec: 20,
          maxColumns: 4,
          autoCleanupTempWorktrees: true,
        },
        () => {},
      )

      const prov = db.saveProvider({
        name: 'Local Iso Test',
        protocol: 'openai-completions',
        baseUrl: mock.baseUrl,
        authMode: 'none',
        models: [{ id: 'steady-model', name: 'Steady' }],
      })

      const sess = db.createSession({
        cwd: projectDir,
        defaultEngine: 'api-harness',
        isolationMode: 'isolated-worktree',
        memoryEnabled: false,
        columns: [
          { id: 'col_ok_iso', label: 'Good Col', providerId: prov.id, modelId: 'steady-model' },
          { id: 'col_fail_iso', label: 'Bad Col', providerId: prov.id, modelId: 'steady-model' },
        ],
      })

      const sendRes = await engine.sendTurn({
        sessionId: sess.id,
        prompt: 'Test isolated prepare failure isolation',
      })
      expect(sendRes.runs).toHaveLength(2)
      expect(events.some((e) => e.type === 'turn:created')).toBe(true)

      // Wait for both columns to settle
      for (let i = 0; i < 60; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(engine.isSessionRunning(sess.id)).toBe(false)

      const finalRuns = db.listRunsBySession(sess.id)
      const okRun = finalRuns.find((r) => r.columnId === 'col_ok_iso')!
      const badRun = finalRuns.find((r) => r.columnId === 'col_fail_iso')!
      expect(okRun.status).toBe('completed')
      expect(okRun.outputText).toContain('Reply from steady-model')
      expect(badRun.status).toBe('failed')
      expect(badRun.errorText).toContain('Simulated disk permission error')

      await engine.dispose()
    } finally {
      rawDb.close()
    }
  })

  it('resets externalSessionId on Turn >= 2 retryColumnRun with real DSH CLI so prompts are never duplicated in DSH session history', async () => {
    if (!commandExists('dsh')) return

    const dshTempHome = mkdtempSync(join(tmpdir(), 'hc-b2-dsh-retry-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshTempHome
    const rawDb = new DatabaseSync(':memory:')

    try {
      const db = new CompareDatabase(rawDb)
      const iso = new WorkspaceIsolationManager()
      const fakeCtx: any = {
        workbench: { broadcast: () => {} },
        collab: {
          checkMemoryHealth: async () => ({ online: false, detail: 'offline' }),
          getWorkspace: () => undefined,
          listWorkspaces: () => [],
          searchMemory: async () => ({ items: [], source: 'none' }),
          readMemoryDetail: async () => null,
        },
      }
      const engine = new CompareEngine(
        fakeCtx,
        db,
        iso,
        {
          defaultEngine: 'dsh-headless',
          defaultIsolationMode: 'read-only',
          dshCommand: 'dsh',
          runTimeoutSec: 40,
          maxColumns: 4,
          autoCleanupTempWorktrees: true,
        },
        () => {},
      )

      const prov = db.saveProvider({
        name: 'DSH Retry Mock',
        protocol: 'openai-completions',
        baseUrl: mock.baseUrl,
        authMode: 'none',
        models: [{ id: 'dsh-t2-retry-model', name: 'dsh-t2-retry-model' }],
      })

      const pureExp = createDefaultExperimentConfig()
      pureExp.tools.enabled = false
      const sess = db.createSession({
        cwd: projectDir,
        defaultEngine: 'dsh-headless',
        isolationMode: 'read-only',
        memoryEnabled: false,
        experiment: pureExp,
        columns: [
          {
            id: 'col_dsh_r',
            label: 'DSH Col',
            providerId: prov.id,
            modelId: 'dsh-t2-retry-model',
          },
        ],
      })

      // Turn 1: succeeds and stores externalSessionId (ses_1)
      const t1 = await engine.sendTurn({
        sessionId: sess.id,
        prompt: 'DSH_TURN1_UNIQUE_MARKER',
      })
      for (let i = 0; i < 120; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      const sesAfterT1 = db.getSession(sess.id)!
      const extSes1 = sesAfterT1.columns[0]!.externalSessionId
      expect(extSes1).toBeTruthy()

      // Turn 2 (attempt 1): fails with HTTP 400 AFTER DSH already recorded DSH_TURN2_PROMPT into extSes1!
      mock.state.failDshTurn2Run = true
      const t2 = await engine.sendTurn({
        sessionId: sess.id,
        prompt: 'DSH_TURN2_PROMPT',
      })
      for (let i = 0; i < 120; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      const t2FailedRun = db.getRun(t2.runs[0]!.id)!
      expect(t2FailedRun.status).toBe('failed')

      // Retry Turn 2!
      mock.state.failDshTurn2Run = false
      const beforeRetryBodies = mock.state.recordedChatBodies.length
      const retriedRun = await engine.retryColumnRun({
        sessionId: sess.id,
        runId: t2FailedRun.id,
      })
      for (let i = 0; i < 120; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 100))
      }

      const finalRetried = db.getRun(retriedRun.id)!
      expect(finalRetried.status).toBe('completed')
      expect(finalRetried.outputText).toContain('DSH_TURN2_RETRY_SUCCESS')
      expect(finalRetried.externalSessionId).toBeTruthy()
      expect(finalRetried.externalSessionId).not.toBe(extSes1)

      // Inspect the upstream LLM body sent during Turn 2 retry:
      // Must include Turn 1 context (DSH_TURN1_UNIQUE_MARKER + DSH_TURN1_CLEAN_ANSWER)
      // AND must contain DSH_TURN2_PROMPT ONLY ONCE (not duplicated!)
      const retryBody = mock.state.recordedChatBodies
        .slice(beforeRetryBodies)
        .find((b) => b.model === 'dsh-t2-retry-model')!
      const retryMessagesStr = JSON.stringify(retryBody.messages)
      expect(retryMessagesStr).toContain('DSH_TURN1_UNIQUE_MARKER')
      expect(retryMessagesStr).toContain('DSH_TURN1_CLEAN_ANSWER')
      const occurrencesOfTurn2Prompt = retryMessagesStr.split('DSH_TURN2_PROMPT').length - 1
      expect(occurrencesOfTurn2Prompt).toBe(1)

      // Now retry NON-LATEST Turn 1 while Turn 2 already exists -> column externalSessionId MUST remain undefined
      // so Turn 3 does NOT resume a Turn-1-only DSH session and lose Turn 2!
      await engine.retryColumnRun({
        sessionId: sess.id,
        runId: t1.runs[0]!.id,
      })
      for (let i = 0; i < 120; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(db.getSession(sess.id)!.columns[0]!.externalSessionId).toBeUndefined()

      const beforeTurn3Bodies = mock.state.recordedChatBodies.length
      await engine.sendTurn({
        sessionId: sess.id,
        prompt: 'DSH_TURN3_FINAL_CHECK',
      })
      for (let i = 0; i < 120; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      const turn3Body = mock.state.recordedChatBodies
        .slice(beforeTurn3Bodies)
        .find((b) => b.model === 'dsh-t2-retry-model')!
      const turn3MsgStr = JSON.stringify(turn3Body.messages)
      expect(turn3MsgStr).toContain('DSH_TURN1_CLEAN_ANSWER')
      expect(turn3MsgStr).toContain('DSH_TURN2_RETRY_SUCCESS')
      expect(turn3MsgStr).toContain('DSH_TURN3_FINAL_CHECK')

      await engine.dispose()
    } finally {
      rawDb.close()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      rmSync(dshTempHome, { recursive: true, force: true })
    }
  }, 90000)

  it('retries without --session-id when DSH 0.3.0-rc.1 assertAdoptable rejects preset-locked or subagent sessions', async () => {
    expect(
      isUnadoptableDshSessionError(
        'session "ses_preset" runs under agent preset "research", which the one-shot runner does not compose',
      ),
    ).toBe(true)
    expect(
      isUnadoptableDshSessionError(
        'session "ses_sub" is a subagent session and cannot be driven directly',
      ),
    ).toBe(true)
    expect(isUnadoptableDshSessionError('HTTP 500 Internal Server Error')).toBe(false)
    expect(isUnadoptableDshSessionError(undefined)).toBe(false)

    const mockCliDir = join(tmpDir, 'mock-adopt-retry')
    mkdirSync(mockCliDir, { recursive: true })
    const mockCliJs = join(mockCliDir, 'mock-dsh-adopt.mjs')
    const invocationLog = join(mockCliDir, 'invocations.json')
    writeFileSync(
      mockCliJs,
      `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const sessIdx = args.indexOf('--session-id');
const reqSess = sessIdx >= 0 ? args[sessIdx + 1] : null;
let stdinText = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdinText += chunk;
const logPath = ${JSON.stringify(invocationLog)};
const prev = existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : [];
prev.push({ reqSess, hasHistory: stdinText.includes('[Conversation History]') });
writeFileSync(logPath, JSON.stringify(prev));
if (reqSess === 'ses_preset_locked') {
  process.stderr.write('session "ses_preset_locked" runs under agent preset "research", which the one-shot runner does not compose\\n');
  process.exit(1);
}
if (reqSess === 'ses_subagent_locked') {
  process.stderr.write('session "ses_subagent_locked" is a subagent session and cannot be driven directly\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ session_id: 'fresh_ses_after_retry' }) + '\\n');
process.stdout.write(JSON.stringify({ __hc: 'step_message', turn: 1, step: 1, thinking: '', text: 'ADOPT_RETRY_OK' }) + '\\n');
`,
      'utf8',
    )
    const mockCmdPath =
      process.platform === 'win32'
        ? join(mockCliDir, 'mock-dsh-adopt.cmd')
        : join(mockCliDir, 'mock-dsh-adopt.sh')
    if (process.platform === 'win32') {
      writeFileSync(mockCmdPath, `@echo off\r\n"${process.execPath}" "${mockCliJs}" %*\r\n`, 'utf8')
    } else {
      writeFileSync(mockCmdPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockCliJs}" "$@"\n`, 'utf8')
      chmodSync(mockCmdPath, 0o755)
    }

    const runner = new DshHeadlessRunner()
    const baseInput = {
      runId: 'r_adopt',
      sessionId: 's_adopt',
      turnId: 't_adopt',
      columnId: 'col_adopt',
      prompt: 'Follow-up question',
      attachments: [],
      memoryEnabled: false,
      history: [
        { role: 'user' as const, content: 'Prior Q' },
        { role: 'assistant' as const, content: 'Prior A' },
      ],
      cwd: projectDir,
      isolationMode: 'read-only' as const,
      experiment: createDefaultExperimentConfig(),
      provider: {
        id: 'mock_adopt_prov',
        name: 'Mock Adopt',
        protocol: 'openai-completions' as const,
        baseUrl: mock.baseUrl,
        authMode: 'none' as const,
        models: [{ id: 'mock-m', name: 'Mock M' }],
        isBuiltin: false,
        updatedAt: 0,
      },
      modelId: 'mock-m',
      dshCommand: mockCmdPath,
      timeoutMs: 15000,
      signal: new AbortController().signal,
    }
    const noopHooks = {
      onThinkingDelta: () => {},
      onTextDelta: () => {},
      onToolStart: () => {},
      onToolEnd: () => {},
      onUsage: () => {},
      onExternalSessionId: () => {},
    }

    for (const badSessId of ['ses_preset_locked', 'ses_subagent_locked']) {
      writeFileSync(invocationLog, '[]', 'utf8')
      const res = await runner.run({ ...baseInput, externalSessionId: badSessId }, noopHooks)
      expect(res.ok).toBe(true)
      expect(res.outputText).toBe('ADOPT_RETRY_OK')
      expect(res.externalSessionId).toBe('fresh_ses_after_retry')
      const calls = JSON.parse(readFileSync(invocationLog, 'utf8')) as Array<{
        reqSess: string | null
        hasHistory: boolean
      }>
      expect(calls).toEqual([
        { reqSess: badSessId, hasHistory: false },
        { reqSess: null, hasHistory: true },
      ])
    }
  })
})
