import { createServer as createHttpServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import { CompareDatabase } from '../src/server/db.js'
import { createDefaultExperimentConfig } from '../src/server/types.js'
import { findBrowserExe, launchHeadlessCdp, TestWsClient } from './_helpers/test-harness.js'

describe('Batch 1 Regressions — Privacy, Orphan Recovery, Concurrency Mutex & Live Vue DOM', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let projectDir: string
  let dbPath: string
  let configPath: string
  let wb: WorkbenchInstance
  let ws: TestWsClient
  let mockServer: ReturnType<typeof createHttpServer>
  let mockBaseUrl: string

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b1-kernel-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'sample.txt'), 'Sample line 1\n', 'utf8')

    // Pre-seed SQLite with an orphan status='running' row BEFORE workbench boots to verify startup recovery!
    dbPath = join(tmpDir, 'workbench.db')
    const rawSeedDb = new DatabaseSync(dbPath)
    const seedCompareDb = new CompareDatabase(rawSeedDb)
    const orphanSess = seedCompareDb.createSession({
      title: '崩溃前遗留会话',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      isolationMode: 'read-only',
      memoryEnabled: false,
      columns: [{ id: 'col_orphan', label: 'Orphan', providerId: 'deepseek-official', modelId: 'deepseek-flash' }],
    })
    const orphanTurn = seedCompareDb.createTurn({
      sessionId: orphanSess.id,
      prompt: 'Orphan task',
    })
    const orphanRun = seedCompareDb.createRun({
      turnId: orphanTurn.id,
      sessionId: orphanSess.id,
      column: orphanSess.columns[0]!,
      engine: 'api-harness',
    })
    seedCompareDb.upsertStep(orphanSess.id, {
      id: 'hcs_orphan_step_1',
      runId: orphanRun.id,
      seq: 1,
      kind: 'tool_call',
      toolName: 'read_file',
      callId: 'tc_orphan_1',
      argsJson: '{"path":"sample.txt"}',
      ok: true,
      failureCategory: 'none',
      durationMs: 0,
      createdAt: Date.now(),
    })
    expect(orphanRun.status).toBe('running')
    rawSeedDb.close()

    mockServer = createHttpServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as any
          const model = String(body.model || '')

          if (model === 'slow-lock-model' || model === 'slow-temp-model') {
            const tag = model === 'slow-temp-model' ? 'UNIQUE_INCOGNITO_ONLY_MARKER' : 'LOCK_TEST_MARKER'
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `Thought ${tag}...` } }] })}\n\n`)
            const t = setTimeout(() => {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `Answer ${tag}` } }] })}\n\n`)
              res.write('data: [DONE]\n\n')
              res.end()
            }, 600)
            res.on('close', () => clearTimeout(t))
            return
          }

          if (model === 'reject-temp-model' && 'temperature' in body) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: { message: "Unsupported parameter: 'temperature' is not supported with this model." },
              }),
            )
            return
          }

          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((r) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const port = (mockServer.address() as { port: number }).port
        mockBaseUrl = `http://127.0.0.1:${port}/v1`
        r()
      })
    })

    configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(
      configPath,
      yaml.dump({
        plugins: [
          {
            id: 'harness-compare',
            package: '@workbench/plugin-harness-compare',
            enabled: true,
            config: {
              defaultEngine: 'api-harness',
              defaultIsolationMode: 'read-only',
              dshCommand: 'dsh',
              runTimeoutSec: 30,
              maxColumns: 4,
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
    ws = new TestWsClient(wb.wsUrl, wb.launchToken, 'b1')
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await new Promise<void>((r) => mockServer?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('recovers orphan running runs on startup, prevents temporary session SQLite leakage on delete, locks concurrent session runs, and clears secrets on authMode change', async () => {
    // 1) Verify orphan `running` run AND unfinished tool step were automatically recovered on startup
    const boot = await ws.rpc('hc:bootstrap')
    const recoveredSess = boot.sessions.find((s: any) => s.title === '崩溃前遗留会话')
    expect(recoveredSess).toBeTruthy()
    const recoveredDetail = await ws.rpc('hc:sessions.get', { id: recoveredSess.id })
    expect(recoveredDetail.runs[0].status).toBe('failed')
    expect(recoveredDetail.runs[0].errorText).toContain('中断')
    const orphanSteps = recoveredDetail.stepsByRun[recoveredDetail.runs[0].id]
    expect(orphanSteps[0].ok).toBe(false)
    expect(orphanSteps[0].failureCategory).toBe('aborted')

    // 2) Provider validation & automatic secret clearing when switching authMode away from local-secret
    await expect(
      ws.rpc('hc:providers.save', {
        name: 'Empty Models Invalid',
        protocol: 'openai-completions',
        baseUrl: mockBaseUrl,
        authMode: 'none',
        models: [],
      }),
    ).rejects.toThrow(/至少配置 1 个模型/)

    await expect(
      ws.rpc('hc:providers.save', {
        name: 'Empty Secret Invalid',
        protocol: 'openai-completions',
        baseUrl: mockBaseUrl,
        authMode: 'local-secret',
        localSecret: '',
        models: [{ id: 'm1', name: 'm1' }],
      }),
    ).rejects.toThrow(/必须填写 API Key/)

    const prov = await ws.rpc('hc:providers.save', {
      name: 'Slow Mock',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'local-secret',
      localSecret: 'sk-to-be-wiped-12345',
      models: [{ id: 'slow-temp-model', name: 'Slow' }],
    })
    expect(prov.hasStoredSecret).toBe(true)

    const switchedProv = await ws.rpc('hc:providers.save', {
      id: prov.id,
      name: 'Slow Mock',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [
        { id: 'slow-lock-model', name: 'Slow Lock' },
        { id: 'slow-temp-model', name: 'Slow Temp' },
      ],
    })
    expect(switchedProv.hasStoredSecret).toBe(false)

    // Verify SQLite raw column local_secret is NULL
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = verifyDb
        .prepare('SELECT local_secret FROM hc_providers WHERE id = ?')
        .get(prov.id) as { local_secret: string | null }
      expect(row.local_secret).toBeNull()
    } finally {
      verifyDb.close()
    }

    // 3) Concurrency mutex: second hc:run.send on an active session MUST reject immediately
    const lockSess = await ws.rpc('hc:sessions.create', {
      title: '并发锁测试',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      columns: [{ id: 'c1', label: 'A', providerId: prov.id, modelId: 'slow-lock-model' }],
    })
    await ws.rpc('hc:run.send', { sessionId: lockSess.id, prompt: 'First turn' })
    await expect(
      ws.rpc('hc:run.send', { sessionId: lockSess.id, prompt: 'Concurrent duplicate turn' }),
    ).rejects.toThrow(/正在运行的评测任务/)
    await ws.rpc('hc:run.abort', { sessionId: lockSess.id })
    await new Promise((r) => setTimeout(r, 150))

    // 4) PRIVACY REGRESSION: Deleting an in-flight temporary ("无痕对比") session MUST leak 0 rows into SQLite!
    const tempSess = await ws.rpc('hc:sessions.create', {
      title: '无痕隐私防泄漏测试',
      cwd: projectDir,
      temporary: true,
      defaultEngine: 'api-harness',
      columns: [{ id: 'c_incog', label: 'Incog', providerId: prov.id, modelId: 'slow-temp-model' }],
    })
    const tempSend = await ws.rpc('hc:run.send', {
      sessionId: tempSess.id,
      prompt: 'Top secret prompt',
    })
    const tempRunId = tempSend.runs[0].id
    await new Promise((r) => setTimeout(r, 80))

    // Delete temporary session WHILE run is in-flight!
    await ws.rpc('hc:sessions.delete', { id: tempSess.id })
    // Also verify late saveVerdict on deleted temporary session never leaks to SQLite hc_verdicts
    await ws.rpc('hc:verdict.save', {
      sessionId: tempSess.id,
      turnId: tempSend.turn.id,
      winnerColumnId: 'c_incog',
      ratings: { c_incog: 5 },
      notes: 'LEAKED_VERDICT_MARKER',
    })
    // Wait for async abort & post-run cleanup in executeSingleRun to settle
    await new Promise((r) => setTimeout(r, 300))

    const privacyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const leakedSess = privacyDb
        .prepare('SELECT COUNT(*) AS c FROM hc_sessions WHERE id = ?')
        .get(tempSess.id) as { c: number }
      const leakedTurns = privacyDb
        .prepare('SELECT COUNT(*) AS c FROM hc_turns WHERE session_id = ?')
        .get(tempSess.id) as { c: number }
      const leakedRuns = privacyDb
        .prepare('SELECT COUNT(*) AS c FROM hc_runs WHERE session_id = ? OR id = ?')
        .get(tempSess.id, tempRunId) as { c: number }
      const leakedSteps = privacyDb
        .prepare('SELECT COUNT(*) AS c FROM hc_steps WHERE run_id = ?')
        .get(tempRunId) as { c: number }
      const leakedVerdicts = privacyDb
        .prepare('SELECT COUNT(*) AS c FROM hc_verdicts WHERE session_id = ?')
        .get(tempSess.id) as { c: number }
      const leakedContent = privacyDb
        .prepare("SELECT COUNT(*) AS c FROM hc_steps WHERE result_text LIKE '%UNIQUE_INCOGNITO_ONLY_MARKER%'")
        .get() as { c: number }

      expect(leakedSess.c).toBe(0)
      expect(leakedTurns.c).toBe(0)
      expect(leakedRuns.c).toBe(0)
      expect(leakedSteps.c).toBe(0)
      expect(leakedVerdicts.c).toBe(0)
      expect(leakedContent.c).toBe(0)
    } finally {
      privacyDb.close()
    }

    // Verify changing cwd or isolationMode clears stale column externalSessionId
    const extSess = await ws.rpc('hc:sessions.create', {
      title: '切换目录清外部会话ID',
      cwd: projectDir,
      defaultEngine: 'dsh-headless',
      isolationMode: 'read-only',
      columns: [
        {
          id: 'c_ext',
          label: 'Ext',
          providerId: 'deepseek-official',
          modelId: 'deepseek-flash',
          externalSessionId: 'session-old-123',
        },
      ],
    })
    const isoSwitched = await ws.rpc('hc:sessions.update', {
      id: extSess.id,
      patch: { isolationMode: 'isolated-worktree' },
    })
    expect(isoSwitched.columns[0].externalSessionId).toBeUndefined()

    // 5) Fairness effectiveReasoningEffort persistence + OpenAI reasoning-model 400 temperature fallback
    const tempFallbackProv = await ws.rpc('hc:providers.save', {
      name: 'Temp Fallback Prov',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [{ id: 'reject-temp-model', name: 'Reject Temp' }],
    })
    const fairExp = createDefaultExperimentConfig()
    fairExp.fairness.lockUniformParams = true
    fairExp.fairness.sharedReasoningEffort = 'high'
    fairExp.fairness.sharedTemperature = 0.2
    const fairSess = await ws.rpc('hc:sessions.create', {
      title: '公平有效参数落库与温度降级',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      experiment: fairExp,
      columns: [
        {
          id: 'c_fair',
          label: 'Fair',
          providerId: tempFallbackProv.id,
          modelId: 'reject-temp-model',
          reasoningEffort: 'low', // overridden by sharedReasoningEffort='high'
        },
      ],
    })
    const fairSend = await ws.rpc('hc:run.send', {
      sessionId: fairSess.id,
      prompt: 'Test temperature 400 fallback',
    })
    expect(fairSend.runs[0].reasoningEffort).toBe('high')
    await new Promise((r) => setTimeout(r, 200))
    const fairDetail = await ws.rpc('hc:sessions.get', { id: fairSess.id })
    expect(fairDetail.runs[0].status).toBe('completed')
    expect(fairDetail.runs[0].outputText).toContain('OK')
  })

  it('verifies live Vue DOM in headless Chromium: IME Enter guard, Provider modal validation & honest disclosure, reasoning options, and style cleanup', async () => {
    const browserExe = findBrowserExe()
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    const cdpSession = await launchHeadlessCdp({
      browserExe,
      profilePrefix: 'hc-b1-edge-',
    })
    expect(cdpSession.pageWsUrl).toBeTruthy()
    const { sendCdp, evalJs } = cdpSession

    try {
      // Ensure plugin is enabled and navigate to /ops (where standalone sidebar renders plugin buttons)
      await ws.rpc('sys:plugins.toggle', { id: 'harness-compare', enabled: true })
      await sendCdp('Page.enable')
      await sendCdp('Page.navigate', { url: `${wb.baseUrl}/ops` })

      // Wait for plugin nav button/link & navigate to /plugins/harness-compare
      for (let i = 0; i < 40; i += 1) {
        const clicked = await evalJs<boolean>(`(() => {
          const candidates = [...document.querySelectorAll('button, a')];
          const hit = candidates.find(el => el.getAttribute('href')?.includes('/plugins/harness-compare') || el.textContent?.includes('模型对比台'));
          if (hit) { hit.click(); return true; }
          return false;
        })()`)
        if (clicked) break
        await new Promise((r) => setTimeout(r, 150))
      }

      // Wait for .hc-composer-input to mount
      let mounted = false
      for (let i = 0; i < 40; i += 1) {
        mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-composer-input'))`)
        if (mounted) break
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(mounted).toBe(true)

      // 1) Style tag deduplicated to exactly 1
      const styleCount = await evalJs<number>(
        `document.querySelectorAll('style[data-plugin-style="harness-compare"]').length`,
      )
      expect(styleCount).toBe(1)

      // 2) Chinese IME Enter guard: Enter while composing MUST NOT clear/submit textarea!
      const afterImeEnter = await evalJs<string>(`(() => {
        const ta = document.querySelector('.hc-composer-input');
        ta.value = '中文输入法选词不误发';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
        ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        return ta.value;
      })()`)
      expect(afterImeEnter).toBe('中文输入法选词不误发')

      // 3) ProviderManagerModal: honest plaintext SQLite disclosure + empty form validation + local-secret empty key validation
      const modalChecks = await evalJs<{
        emptyNameErr: string
        emptyKeyErr: string
        hasPlaintextHint: boolean
      }>(`(async () => {
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const provBtn = document.querySelector('[data-testid="hc-btn-providers"]');
        provBtn?.click();
        await new Promise(r => setTimeout(r, 100));
        const saveBtn = [...document.querySelectorAll('.hc-modal button')].find(b => b.textContent?.includes('保存并注册渠道'));
        // Name is empty initially after clicking + 新增渠道
        const newBtn = [...document.querySelectorAll('.hc-modal button')].find(b => b.textContent?.includes('+ 新增渠道'));
        newBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        saveBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const emptyNameErr = document.querySelector('.hc-form-error')?.textContent?.trim() || '';

        // Fill name, switch authMode to local-secret with empty API key, click save
        const nameInput = document.querySelector('.hc-prov-form input.dsh-input');
        nameInput.value = 'Browser Test Prov';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        const selects = [...document.querySelectorAll('.hc-prov-form select')];
        const authSelect = selects[1];
        authSelect.value = 'local-secret';
        authSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
        const hasPlaintextHint = (document.querySelector('.hc-sec-hint')?.textContent || '').includes('未加密明文');
        saveBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const emptyKeyErr = document.querySelector('.hc-form-error')?.textContent?.trim() || '';
        return { emptyNameErr, emptyKeyErr, hasPlaintextHint };
      })()`)
      expect(modalChecks.emptyNameErr).toContain('请填写渠道名称')
      expect(modalChecks.hasPlaintextHint).toBe(true)
      expect(modalChecks.emptyKeyErr).toContain('API Key')

      // 4) Disabling plugin cleans up <style data-plugin-style="harness-compare">
      await ws.rpc('sys:plugins.toggle', { id: 'harness-compare', enabled: false })
      await new Promise((r) => setTimeout(r, 250))
      const styleAfterDisable = await evalJs<number>(
        `document.querySelectorAll('style[data-plugin-style="harness-compare"]').length`,
      )
      expect(styleAfterDisable).toBe(0)
      await ws.rpc('sys:plugins.toggle', { id: 'harness-compare', enabled: true })
    } finally {
      await cdpSession.close()
    }
  }, 45000)
})
