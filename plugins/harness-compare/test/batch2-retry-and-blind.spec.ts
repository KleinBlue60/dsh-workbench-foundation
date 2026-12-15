import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import { createDefaultExperimentConfig } from '../src/server/types.js'
import {
  createBatch2MockServer,
  type Batch2MockServer,
} from './_helpers/batch2-mock-server.js'
import { TestWsClient } from './_helpers/test-harness.js'

describe('Batch 2 Regressions — Retry Deduplication, Memory Cache & Blind Mode Masking', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let projectDir: string
  let configPath: string
  let dbPath: string
  let wb: WorkbenchInstance
  let ws: TestWsClient
  let mock: Batch2MockServer

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b2-retry-blind-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'target.txt'), 'ORIGINAL_SOURCE_CONTENT\n', 'utf8')
    dbPath = join(tmpDir, 'workbench.db')

    mock = await createBatch2MockServer()

    configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(
      configPath,
      yaml.dump({
        plugins: [
          {
            id: 'collab-legacy',
            package: '@workbench/plugin-collab-legacy',
            enabled: true,
            config: {
              acpAdapters: [],
              lanMemory: { endpointUrl: mock.memEndpoint, timeoutMs: 3000 },
            },
          },
          {
            id: 'harness-compare',
            package: '@workbench/plugin-harness-compare',
            enabled: true,
            config: {
              defaultEngine: 'api-harness',
              defaultIsolationMode: 'read-only',
              dshCommand: 'dsh',
              runTimeoutSec: 30,
              maxColumns: 3, // Configure maxColumns=3 to verify frontend honors bootstrap config!
              autoCleanupTempWorktrees: true,
            },
          },
        ],
      }),
      'utf8',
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

    ws = new TestWsClient(wb.wsUrl, wb.launchToken, 'b2')
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await mock?.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('deduplicates retries across history/leaderboard/draft/export, caches memory health, handles deleted workspaces & reuseEmpty, and masks blindMode end-to-end', async () => {
    const prov = await ws.rpc('hc:providers.save', {
      name: 'Batch2 Mock Provider',
      protocol: 'openai-completions',
      baseUrl: mock.baseUrl,
      authMode: 'none',
      models: [
        { id: 'retry-flaky-model', name: 'Retry Flaky' },
        { id: 'steady-model', name: 'Steady Model' },
        { id: 'slow-abort-model', name: 'Slow Abort' },
      ],
    })

    // 1. Health probe TTL cache: bootstrap + multi-column run + /health within 10s should share cached probe
    const callsBeforeBoot = mock.state.memHealthCalls
    const boot = await ws.rpc('hc:bootstrap')
    expect(boot.config.maxColumns).toBe(3)
    expect(boot.status.memoryOnline).toBe(true)
    const healthHttp = await (
      await fetch(`${wb.baseUrl}/api/plugins/harness-compare/health`, {
        headers: { Authorization: `Bearer ${wb.launchToken}` },
      })
    ).json()
    expect(healthHttp.memoryOnline).toBe(true)
    // Either startup or bootstrap warmed the 10s TTL cache; subsequent bootstrap + /health + multi-column run must fire <= 1 probe!
    expect(mock.state.memHealthCalls - callsBeforeBoot).toBeLessThanOrEqual(1)
    const cachedBaselineCalls = mock.state.memHealthCalls

    // 2. Retry deduplication + multi-turn history + judged winRate + aborted exclusion from avgDurationMs
    const sess = await ws.rpc('hc:sessions.create', {
      title: '重试去重与排行榜回归',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      columns: [
        { id: 'col_a', label: 'Col A', providerId: prov.id, modelId: 'retry-flaky-model' },
        { id: 'col_b', label: 'Col B', providerId: prov.id, modelId: 'steady-model' },
      ],
    })

    const t1Res = await ws.rpc('hc:run.send', {
      sessionId: sess.id,
      prompt: 'Turn 1 initial prompt',
    })
    // Verify turn:created event was broadcast over WS
    await ws.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'turn:created' &&
        (f.payload as any)?.turn?.id === t1Res.turn.id,
    )
    const run1FailedId = t1Res.runs.find((r: any) => r.columnId === 'col_a').id
    const run1ColBId = t1Res.runs.find((r: any) => r.columnId === 'col_b').id

    await ws.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === run1FailedId,
    )
    await ws.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === run1ColBId,
    )

    // Retry col_a on Turn 1 -> succeeds with CLEAN_RETRY_ANSWER_T1
    const retriedT1 = await ws.rpc('hc:run.retryColumn', {
      sessionId: sess.id,
      runId: run1FailedId,
    })
    await ws.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === retriedT1.id,
    )

    // Save verdict on Turn 1 (col_a wins, rating 5)
    await ws.rpc('hc:verdict.save', {
      sessionId: sess.id,
      turnId: t1Res.turn.id,
      winnerColumnId: 'col_a',
      ratings: { col_a: 5, col_b: 3 },
      notes: 'Retried col_a succeeded',
    })

    // Send Turn 2 (left unjudged!) -> verify col_a history uses CLEAN_RETRY_ANSWER_T1 (latest run)
    const beforeT2Idx = mock.state.recordedChatBodies.length
    const t2Res = await ws.rpc('hc:run.send', {
      sessionId: sess.id,
      prompt: 'TURN2_FOLLOWUP question',
    })
    for (const r of t2Res.runs) {
      await ws.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'run:completed' &&
          (f.payload as any)?.run?.id === r.id,
      )
    }
    const t2FlakyBody = mock.state.recordedChatBodies
      .slice(beforeT2Idx)
      .find((b) => b.model === 'retry-flaky-model')
    expect(t2FlakyBody).toBeTruthy()
    expect(JSON.stringify(t2FlakyBody.messages)).toContain('CLEAN_RETRY_ANSWER_T1')

    // Also run & abort a slow turn on another session to verify aborted runs don't distort avgDurationMs
    const abortSess = await ws.rpc('hc:sessions.create', {
      title: '中止耗时排除验证',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      columns: [{ id: 'col_s', label: 'Slow', providerId: prov.id, modelId: 'retry-flaky-model' }],
    })
    // Temporarily switch col_s to slow-abort-model, abort it, and check leaderboard
    await ws.rpc('hc:sessions.update', {
      id: abortSess.id,
      patch: {
        columns: [{ id: 'col_s', label: 'Slow', providerId: prov.id, modelId: 'slow-abort-model' }],
      },
    })
    const abortTurn = await ws.rpc('hc:run.send', {
      sessionId: abortSess.id,
      prompt: 'Will abort immediately',
    })
    await new Promise((r) => setTimeout(r, 80))
    await ws.rpc('hc:run.abort', { sessionId: abortSess.id })
    await ws.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:aborted' &&
        (f.payload as any)?.run?.id === abortTurn.runs[0].id,
    )

    // Verify Leaderboard:
    // - retry-flaky-model had 3 raw runs across 2 turns, deduplicated to 2 runs!
    // - winCount = 1 (NOT double-counted as 2!), judgedCount = 1, winRate = 100% (1/1 judged, NOT 1/2 = 50%!)
    // - slow-abort-model was aborted -> avgDurationMs = 0 (excluded from finished duration!)
    const lb = await ws.rpc('hc:stats.leaderboard', { engine: 'api-harness' })
    const flakyLb = lb.find((r: any) => r.modelId === 'retry-flaky-model')!
    expect(flakyLb.runsCount).toBe(2)
    expect(flakyLb.completedCount).toBe(2)
    expect(flakyLb.failedRunCount).toBe(0)
    expect(flakyLb.winCount).toBe(1)
    expect(flakyLb.judgedCount).toBe(1)
    expect(flakyLb.winRate).toBe(100)
    expect(flakyLb.avgRating).toBe(5)
    expect(typeof flakyLb.avgToolCalls).toBe('number')

    const abortedLb = lb.find((r: any) => r.modelId === 'slow-abort-model')!
    expect(abortedLb.avgDurationMs).toBe(0)

    // Health probe cache still held across all status updates above!
    expect(mock.state.memHealthCalls).toBe(cachedBaselineCalls)

    // Verify Turn 1 draft & exports only include deduplicated latest runs (2 runs on Turn 1, not 3)
    const draftT1 = await ws.rpc('hc:memory.draft', {
      sessionId: sess.id,
      turnId: t1Res.turn.id,
    })
    const tableRows = draftT1.content
      .split('\n')
      .filter((l: string) => l.startsWith('| Col '))
    expect(tableRows).toHaveLength(2)
    expect(draftT1.content).not.toContain('Temporary upstream 503')

    const expMdRes = await fetch(
      `${wb.baseUrl}/api/plugins/harness-compare/export/${sess.id}?format=md`,
      { headers: { Authorization: `Bearer ${wb.launchToken}` } },
    )
    const expMd = await expMdRes.text()
    expect(expMd).toContain('CLEAN_RETRY_ANSWER_T1')
    expect(expMd).not.toContain('Temporary upstream 503')

    const expJsonRes = await fetch(
      `${wb.baseUrl}/api/plugins/harness-compare/export/${sess.id}?format=json`,
      { headers: { Authorization: `Bearer ${wb.launchToken}` } },
    )
    expect(expJsonRes.headers.get('content-disposition')).toContain('attachment;')
    const expJson = await expJsonRes.json()
    expect(expJson.runs).toHaveLength(4) // 2 turns × 2 columns (superseded failed run excluded!)

    // 3. Turnless commitSummaryToMemory guard + Deleted Collab workspaceId + Single-column memory preload + reuseEmpty
    const wsKeep = await ws.rpc('collab:workspace.create', { name: 'Keep WS', cwd: projectDir })
    const wsDel = await ws.rpc('collab:workspace.create', { name: 'To Delete WS', cwd: projectDir })

    const reused1 = await ws.rpc('hc:sessions.create', {
      workspaceId: wsDel.id,
      cwd: projectDir,
      reuseEmpty: true,
    })
    const reused2 = await ws.rpc('hc:sessions.create', {
      workspaceId: wsDel.id,
      cwd: projectDir,
      reuseEmpty: true,
    })
    expect(reused2.id).toBe(reused1.id)

    // Turnless session MUST NOT write to remote MemoryBridgeProvider
    const beforeCommits = mock.state.memCommitCalls
    const emptyCommitRes = await ws.rpc('hc:memory.commitSummary', {
      sessionId: reused1.id,
      title: 'Should not write remote',
      content: 'No turns yet',
    })
    expect(emptyCommitRes.draftOnly).toBe(true)
    expect(mock.state.memCommitCalls).toBe(beforeCommits)

    // Delete wsDel from Collab Workbench!
    await ws.rpc('collab:workspace.delete', { id: wsDel.id })

    // hc:memory.search with deleted workspaceId must NOT throw
    const searchAfterDel = await ws.rpc('hc:memory.search', {
      query: 'Anchor',
      workspaceId: wsDel.id,
    })
    expect(Array.isArray(searchAfterDel.items)).toBe(true)

    // Configure global memoryEnabled=false, lockUniformParams=false, col_b.memoryEnabledOverride=true
    const memExp = createDefaultExperimentConfig()
    memExp.fairness.lockUniformParams = false
    memExp.tools.enabled = false
    await ws.rpc('hc:sessions.update', {
      id: reused1.id,
      patch: {
        defaultEngine: 'api-harness',
        memoryEnabled: false,
        experiment: memExp,
        columns: [
          {
            id: 'col_no_mem',
            label: 'No Mem',
            providerId: prov.id,
            modelId: 'steady-model',
            memoryEnabledOverride: false,
          },
          {
            id: 'col_yes_mem',
            label: 'Yes Mem',
            providerId: prov.id,
            modelId: 'steady-model',
            memoryEnabledOverride: true,
          },
        ],
      },
    })

    const beforeMemTurnBodies = mock.state.recordedChatBodies.length
    const memTurn = await ws.rpc('hc:run.send', {
      sessionId: reused1.id,
      prompt: 'Anchor',
    })
    for (const r of memTurn.runs) {
      await ws.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'run:completed' &&
          (f.payload as any)?.run?.id === r.id,
      )
    }
    const memBodies = mock.state.recordedChatBodies.slice(beforeMemTurnBodies)
    expect(memBodies).toHaveLength(2)
    const withMemCount = memBodies.filter((b) =>
      JSON.stringify(b.messages).includes('Architecture Anchor'),
    ).length
    expect(withMemCount).toBe(1) // Injected ONLY into col_yes_mem, NOT col_no_mem!

    // Commit summary on session whose workspaceId (wsDel) was deleted -> falls back to wsKeep & publishes!
    const commitAfterDel = await ws.rpc('hc:memory.commitSummary', {
      sessionId: reused1.id,
      turnId: memTurn.turn.id,
    })
    expect(commitAfterDel.memoryCommitStatus).toBe('published')
    expect(commitAfterDel.memoryReviewUrl).toContain(wsKeep.id)

    // Now that reused1 has a turn, reuseEmpty creates a fresh empty session!
    const reused3 = await ws.rpc('hc:sessions.create', {
      workspaceId: wsKeep.id,
      cwd: projectDir,
      reuseEmpty: true,
    })
    expect(reused3.id).not.toBe(reused1.id)

    // 4. Blind Mode end-to-end masking across hc:diff.text, hc:memory.draft, MD export, and JSON export
    const blindProv = await ws.rpc('hc:providers.save', {
      name: 'Secret Vendor Brand',
      protocol: 'openai-completions',
      baseUrl: mock.baseUrl,
      authMode: 'none',
      models: [
        { id: 'secret-brand-alpha-9', name: 'Secret Alpha 9' },
        { id: 'secret-brand-beta-9', name: 'Secret Beta 9' },
      ],
    })
    const blindSess = await ws.rpc('hc:sessions.create', {
      title: '全链路盲测防泄密验证',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      blindMode: true,
      columns: [
        {
          id: 'c_sec_a',
          label: 'Alpha Leaky Label',
          providerId: blindProv.id,
          modelId: 'secret-brand-alpha-9',
        },
        {
          id: 'c_sec_b',
          label: 'Beta Leaky Label',
          providerId: blindProv.id,
          modelId: 'secret-brand-beta-9',
        },
      ],
    })
    const blindTurn = await ws.rpc('hc:run.send', {
      sessionId: blindSess.id,
      prompt: 'Blind evaluation task',
    })
    for (const r of blindTurn.runs) {
      await ws.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'run:completed' &&
          (f.payload as any)?.run?.id === r.id,
      )
    }
    await ws.rpc('hc:verdict.save', {
      sessionId: blindSess.id,
      turnId: blindTurn.turn.id,
      winnerColumnId: 'c_sec_b',
      ratings: { c_sec_a: 3, c_sec_b: 5 },
      notes: 'Candidate B was clearer',
    })

    const assertNoSecretLeak = (text: string) => {
      expect(text).not.toContain('secret-brand-alpha-9')
      expect(text).not.toContain('secret-brand-beta-9')
      expect(text).not.toContain(blindProv.id)
      expect(text).not.toContain('Alpha Leaky Label')
      expect(text).not.toContain('Beta Leaky Label')
    }

    const blindDiff = await ws.rpc('hc:diff.text', {
      leftRunId: blindTurn.runs[0].id,
      rightRunId: blindTurn.runs[1].id,
    })
    expect(blindDiff.leftLabel).toBe('候选 A')
    expect(blindDiff.rightLabel).toBe('候选 B')
    assertNoSecretLeak(`${blindDiff.leftLabel} ${blindDiff.rightLabel}`)

    const blindDraft = await ws.rpc('hc:memory.draft', {
      sessionId: blindSess.id,
      turnId: blindTurn.turn.id,
    })
    expect(blindDraft.title).toContain('候选 B')
    expect(blindDraft.content).toContain('候选 A')
    expect(blindDraft.content).toContain('候选 B')
    assertNoSecretLeak(`${blindDraft.title}\n${blindDraft.content}`)

    const blindMd = await (
      await fetch(`${wb.baseUrl}/api/plugins/harness-compare/export/${blindSess.id}?format=md`, {
        headers: { Authorization: `Bearer ${wb.launchToken}` },
      })
    ).text()
    expect(blindMd).toContain('候选 A')
    expect(blindMd).toContain('候选 B')
    // Note: model reply body itself says "Reply from ...", check headers/metadata lines don't leak provider/label
    const blindMdMetaLines = blindMd
      .split('\n')
      .filter((l) => l.startsWith('### ') || l.startsWith('- Winner:'))
      .join('\n')
    assertNoSecretLeak(blindMdMetaLines)

    const blindJsonRaw = await (
      await fetch(`${wb.baseUrl}/api/plugins/harness-compare/export/${blindSess.id}?format=json`, {
        headers: { Authorization: `Bearer ${wb.launchToken}` },
      })
    ).json()
    assertNoSecretLeak(JSON.stringify(blindJsonRaw.session.columns))
    assertNoSecretLeak(
      JSON.stringify(
        blindJsonRaw.runs.map((r: any) => ({
          columnLabel: r.columnLabel,
          providerId: r.providerId,
          modelId: r.modelId,
          reasoningEffort: r.reasoningEffort,
          isolatedCwd: r.isolatedCwd,
          externalSessionId: r.externalSessionId,
        })),
      ),
    )

    // 5. Multi-tab session:updated broadcast + deleting middle/multiple columns in blindMode never collides on '候选 ?'
    const wsTab2 = new TestWsClient(wb.wsUrl, wb.launchToken, 'b2_tab2')
    await wsTab2.open()
    try {
      const blind3Sess = await ws.rpc('hc:sessions.create', {
        title: '三栏删中栏盲测对齐验证',
        cwd: projectDir,
        defaultEngine: 'api-harness',
        blindMode: true,
        columns: [
          { id: 'c3_a', label: 'Secret A', providerId: blindProv.id, modelId: 'secret-brand-alpha-9' },
          { id: 'c3_b', label: 'Secret B', providerId: blindProv.id, modelId: 'secret-brand-beta-9' },
          { id: 'c3_c', label: 'Secret C', providerId: blindProv.id, modelId: 'secret-brand-alpha-9', reasoningEffort: 'high' },
        ],
      })
      const t3_1 = await ws.rpc('hc:run.send', {
        sessionId: blind3Sess.id,
        prompt: 'Three column Turn 1',
      })
      for (const r of t3_1.runs) {
        await ws.waitForFrame(
          (f) =>
            f.type === 'event:push' &&
            f.event === 'hc:event' &&
            (f.payload as any)?.type === 'run:completed' &&
            (f.payload as any)?.run?.id === r.id,
        )
      }
      // Delete BOTH c3_b and c3_c via hc:sessions.update on Tab 1 -> Tab 2 MUST receive session:updated!
      wsTab2.frames = []
      await ws.rpc('hc:sessions.update', {
        id: blind3Sess.id,
        patch: {
          columns: [blind3Sess.columns[0]],
        },
      })
      const tab2SyncFrame = await wsTab2.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'session:updated' &&
          (f.payload as any)?.session?.id === blind3Sess.id,
      )
      expect((tab2SyncFrame as any).payload.session.columns).toHaveLength(1)

      // Diff between the TWO deleted columns (c3_b vs c3_c) MUST get distinct labels ('候选 B (已移除)' vs '候选 C (已移除)'), never '候选 ?'!
      const delDiff = await ws.rpc('hc:diff.text', {
        leftRunId: t3_1.runs[1].id,
        rightRunId: t3_1.runs[2].id,
      })
      expect(delDiff.leftLabel).toBe('候选 B (已移除)')
      expect(delDiff.rightLabel).toBe('候选 C (已移除)')
      assertNoSecretLeak(`${delDiff.leftLabel} ${delDiff.rightLabel}`)
    } finally {
      wsTab2.close()
    }
  })
})
