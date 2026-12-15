import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { renderSafeMarkdown } from '../src/client/utils/markdown.js'
import { CompareDatabase } from '../src/server/db.js'
import { discoverDshEnvironment } from '../src/server/dsh-discovery.js'
import { WorkspaceIsolationManager } from '../src/server/isolation.js'
import {
  classifyToolFailure,
  validateStructuredOutput,
} from '../src/server/telemetry.js'
import { STRUCTURED_OUTPUT_PRESETS } from '../src/server/types.js'

describe('Batch 2 Regressions — Validator, Classifier, Markdown, & Stale Provider Pruning', () => {
  it('prefers the last valid fenced JSON block and strips fenced code blocks + enforces non-empty bodies in markdown-template', () => {
    const schemaCfg = {
      enabled: true,
      mode: 'json-schema' as const,
      presetId: 'generic-analysis',
      jsonSchema: STRUCTURED_OUTPUT_PRESETS[0]!.jsonSchema,
      markdownTemplate: '',
      validateOutput: true,
    }

    // Step 1 outputs a draft fenced JSON block (invalid for schema), Step 2 outputs valid fenced JSON, followed by non-JSON fence
    const multiFenceOutput = [
      '让我先给一个草稿示例：',
      '```json',
      '{"draft_example": true}',
      '```',
      '工具核实完成，最终合规结论如下：',
      '```json',
      JSON.stringify({
        summary: 'Final verified conclusion',
        steps: ['Check logs', 'Apply patch'],
        confidence: 0.96,
      }),
      '```',
      '```bash',
      'pnpm test',
      '```',
    ].join('\n')

    const resMulti = validateStructuredOutput(multiFenceOutput, schemaCfg)
    expect(resMulti.checked).toBe(true)
    expect(resMulti.valid).toBe(true)
    expect(resMulti.parsedPreview).toContain('Final verified conclusion')

    // Markdown template: headings inside fenced code blocks MUST NOT count as template sections
    const mdCfg = {
      enabled: true,
      mode: 'markdown-template' as const,
      presetId: 'custom',
      jsonSchema: '{}',
      markdownTemplate: '## 核心结论\n## 执行步骤',
      validateOutput: true,
    }

    const fakeInCodeBlock = [
      '下面是模板示例：',
      '```markdown',
      '## 核心结论',
      '代码块里的假内容',
      '## 执行步骤',
      '1. 代码块里的假步骤',
      '```',
    ].join('\n')
    const resFakeCode = validateStructuredOutput(fakeInCodeBlock, mdCfg)
    expect(resFakeCode.valid).toBe(false)
    expect(resFakeCode.errors.some((e) => e.includes('缺少必需分段标题'))).toBe(true)

    // Prefix false-positive ("## 核心结论扩展" must NOT match "## 核心结论")
    const prefixFalseMatch = '## 核心结论扩展\n内容A\n## 执行步骤\n内容B'
    const resPrefix = validateStructuredOutput(prefixFalseMatch, mdCfg)
    expect(resPrefix.valid).toBe(false)
    expect(resPrefix.errors.some((e) => e.includes('缺少必需分段标题: "## 核心结论"'))).toBe(true)

    // Empty section body must fail validation
    const emptySectionOutput = '## 核心结论\n\n## 执行步骤\n1. 先跑测试'
    const resEmptySec = validateStructuredOutput(emptySectionOutput, mdCfg)
    expect(resEmptySec.valid).toBe(false)
    expect(resEmptySec.errors.some((e) => e.includes('分段内容为空: "## 核心结论"'))).toBe(true)

    // Earlier ```json draft MUST NOT beat a LATER valid bare ``` or ~~~json fenced JSON block!
    const untaggedLaterFence = [
      '草稿 JSON：',
      '```json',
      '{"summary":"stale draft","steps":["old"],"confidence":0.1}',
      '```',
      '修正后的最终无语言标签代码块：',
      '```',
      JSON.stringify({
        summary: 'Latest untagged fence wins',
        steps: ['Verify reverse order'],
        confidence: 0.99,
      }),
      '```',
    ].join('\n')
    const resUntaggedLater = validateStructuredOutput(untaggedLaterFence, schemaCfg)
    expect(resUntaggedLater.valid).toBe(true)
    expect(resUntaggedLater.parsedPreview).toContain('Latest untagged fence wins')

    // Nested 4-backtick showcase containing inner 3-backtick snippet + heading MUST NOT close outer fence early!
    const nested4TickMd = [
      '````markdown',
      '```ts',
      'const x = 1',
      '```',
      '## 核心结论',
      '假结论',
      '## 执行步骤',
      '假步骤',
      '````',
    ].join('\n')
    expect(validateStructuredOutput(nested4TickMd, mdCfg).valid).toBe(false)

    // Section containing ONLY an empty subheading with zero body text must fail as empty section!
    const emptySubheadingOnly = '## 核心结论\n### 空子标题但无正文\n## 执行步骤\n1. 真实步骤正文'
    const resEmptySub = validateStructuredOutput(emptySubheadingOnly, mdCfg)
    expect(resEmptySub.valid).toBe(false)
    expect(resEmptySub.errors.some((e) => e.includes('分段内容为空: "## 核心结论"'))).toBe(true)

    // Section whose body is a fenced code block OR nested H3 subheading must pass!
    const validCodeAndSub = [
      '## 核心结论：',
      '```ts',
      'export const fixed = true',
      '```',
      '## 执行步骤',
      '### 第一步',
      '验证所有单元测试通过。',
    ].join('\n')
    const resValidMd = validateStructuredOutput(validCodeAndSub, mdCfg)
    expect(resValidMd.valid).toBe(true)
  })

  it('prevents false-positives in classifyToolFailure when normal tool output contains provider.ts, :401:, schema.ts, or abortController', () => {
    expect(
      classifyToolFailure({
        ok: false,
        exitCode: 1,
        errorText: 'FAIL src/server/provider.ts:401:12 — AssertionError: expected abortController to exist',
      }),
    ).toBe('exec_error')

    expect(
      classifyToolFailure({
        ok: false,
        exitCode: 1,
        errorText: 'Command exited with code 1',
        resultText: 'src/credentials.ts:429: const timeoutTimer = 500;\nsrc/schema.ts:403:2: error TS2322',
      }),
    ).toBe('exec_error')

    // Real provider / auth / timeout / schema / abort errors still classify accurately
    expect(
      classifyToolFailure({
        ok: false,
        errorText: 'OpenAI HTTP 401: Incorrect API key provided',
      }),
    ).toBe('provider_error')
    expect(
      classifyToolFailure({
        ok: false,
        errorText: 'Anthropic status 429: Too Many Requests',
      }),
    ).toBe('provider_error')
    expect(
      classifyToolFailure({
        ok: false,
        exitCode: 124,
        errorText: 'Process killed',
      }),
    ).toBe('timeout')
    expect(
      classifyToolFailure({
        ok: false,
        errorText: 'Aborted by user',
      }),
    ).toBe('aborted')
  })

  it('protects * and _ inside inline code spans, surrounding _italic_/__bold__, table pipes, and URLs in renderSafeMarkdown', () => {
    const md = [
      'Pointers `int *a` and `int *b` multiply as `x * y * z` with `__init__`.',
      'Also ``code with ` and **stars** and _underscores_`` plus snake_case_ident and **real bold**.',
      'Surrounding _italic with `ptr *a` inside_ and __bold with `foo_bar` inside__ work!',
      'Link [API_Docs](https://example.com/v1/a_b_c*d) works.',
      '',
      '| Field | Union Type | Expr |',
      '| --- | --- | --- |',
      "| status | `'ok' | 'err'` | `a * b | c * d` |",
    ].join('\n')

    const html = renderSafeMarkdown(md)
    expect(html).toContain('<code class="hc-inline-code">int *a</code>')
    expect(html).toContain('<code class="hc-inline-code">int *b</code>')
    expect(html).toContain('<code class="hc-inline-code">x * y * z</code>')
    expect(html).toContain('<code class="hc-inline-code">__init__</code>')
    expect(html).toContain('<code class="hc-inline-code">code with ` and **stars** and _underscores_</code>')
    expect(html).toContain('<em>italic with <code class="hc-inline-code">ptr *a</code> inside</em>')
    expect(html).toContain('<strong>bold with <code class="hc-inline-code">foo_bar</code> inside</strong>')
    expect(html).toContain('snake_case_ident')
    expect(html).not.toContain('snake<em>case</em>ident')
    expect(html).toContain('<strong>real bold</strong>')
    expect(html).toContain('href="https://example.com/v1/a_b_c*d"')
    expect(html).toContain('<td><code class="hc-inline-code">&#39;ok&#39; | &#39;err&#39;</code></td>')
    expect(html).toContain('<td><code class="hc-inline-code">a * b | c * d</code></td>')
  })

  it('excludes aborted tool calls from avgToolCalls, deduplicates same-model columns per judged turn, and syncs uncommitted dirty Git worktree changes', async () => {
    const rawDb = new DatabaseSync(':memory:')
    const gitRepo = mkdtempSync(join(tmpdir(), 'hc-b2-dirty-git-'))
    const iso = new WorkspaceIsolationManager()
    try {
      const db = new CompareDatabase(rawDb)
      const prov = db.saveProvider({
        name: 'LB Precision',
        protocol: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        authMode: 'none',
        models: [
          { id: 'model-alpha', name: 'Alpha' },
          { id: 'model-beta', name: 'Beta' },
        ],
      })

      // Session 1: 2 columns of model-alpha + 1 column of model-beta -> col_a2 (model-alpha) wins!
      const s1 = db.createSession({
        cwd: gitRepo,
        defaultEngine: 'api-harness',
        isolationMode: 'read-only',
        memoryEnabled: false,
        columns: [
          { id: 'col_a1', label: 'Alpha Prompt 1', providerId: prov.id, modelId: 'model-alpha' },
          { id: 'col_a2', label: 'Alpha Prompt 2', providerId: prov.id, modelId: 'model-alpha' },
          { id: 'col_b1', label: 'Beta', providerId: prov.id, modelId: 'model-beta' },
        ],
      })
      const t1 = db.createTurn({ sessionId: s1.id, prompt: 'Same-model A/B + competitor' })
      for (const col of s1.columns) {
        const r = db.createRun({
          turnId: t1.id,
          sessionId: s1.id,
          column: col,
          engine: 'api-harness',
        })
        r.status = 'completed'
        r.finishedAt = r.startedAt + 200
        r.metrics.durationMs = 200
        r.metrics.stepsCount = 3
        r.metrics.toolCallsTotal = 2
        db.saveRun(r)
      }
      db.saveVerdict({
        sessionId: s1.id,
        turnId: t1.id,
        winnerColumnId: 'col_a2',
        ratings: { col_a1: 4, col_a2: 5, col_b1: 3 },
        notes: 'Alpha col_a2 won',
      })

      // Turn 2: model-alpha is aborted after making 6 tool calls!
      const t2 = db.createTurn({ sessionId: s1.id, prompt: 'Aborted mid-tools', targetColumnId: 'col_a1' })
      const abortedRun = db.createRun({
        turnId: t2.id,
        sessionId: s1.id,
        column: s1.columns[0]!,
        engine: 'api-harness',
      })
      abortedRun.status = 'aborted'
      abortedRun.finishedAt = abortedRun.startedAt + 5000
      abortedRun.metrics.durationMs = 5000
      abortedRun.metrics.stepsCount = 8
      abortedRun.metrics.toolCallsTotal = 6
      db.saveRun(abortedRun)

      const lb = db.queryLeaderboard({ engine: 'api-harness' })
      const alphaRow = lb.find((r) => r.modelId === 'model-alpha')!
      // Completed runs for model-alpha = 2 (each with 2 tool calls -> avgToolCalls MUST be 2, NOT (4+6)/2 = 5!)
      expect(alphaRow.avgToolCalls).toBe(2)
      expect(alphaRow.totalToolCalls).toBe(10)
      // Judged turn count for model-alpha on Turn 1 MUST be 1 (winCount=1, winRate=100%), NOT 2 (50%)!
      expect(alphaRow.judgedCount).toBe(1)
      expect(alphaRow.winCount).toBe(1)
      expect(alphaRow.winRate).toBe(100)

      // Dirty Git worktree + stale .git/worktrees recovery check
      execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo, stdio: 'ignore' })
      writeFileSync(join(gitRepo, 'tracked.txt'), 'HEAD_V1\n', 'utf8')
      writeFileSync(join(gitRepo, 'to_delete.txt'), 'DELETE_ME_IN_DIRTY_WT\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, stdio: 'ignore' })

      // Make uncommitted dirty edits in gitRepo BEFORE prepare()!
      writeFileSync(join(gitRepo, 'tracked.txt'), 'DIRTY_WIP_V2\n', 'utf8')
      writeFileSync(join(gitRepo, 'untracked_wip.txt'), 'UNTRACKED_USER_WIP\n', 'utf8')
      rmSync(join(gitRepo, 'to_delete.txt'))

      const h1 = await iso.prepare('ses_dirty', 'col_1', gitRepo, 'isolated-worktree')
      expect(h1.kind).toBe('git-worktree')
      // Worktree MUST contain the user's uncommitted dirty changes!
      expect(readFileSync(join(h1.effectiveCwd, 'tracked.txt'), 'utf8')).toBe('DIRTY_WIP_V2\n')
      expect(readFileSync(join(h1.effectiveCwd, 'untracked_wip.txt'), 'utf8')).toBe('UNTRACKED_USER_WIP\n')
      expect(existsSync(join(h1.effectiveCwd, 'to_delete.txt'))).toBe(false)

      // Before model makes any changes, diff relative to dirty baseline MUST be empty!
      const preDiff = await iso.computeFileDiff(h1)
      expect(preDiff).toHaveLength(0)

      // Simulate crash: wipe h1.effectiveCwd from disk WITHOUT git worktree remove, then prepare a fresh manager!
      rmSync(h1.effectiveCwd, { recursive: true, force: true })
      const isoAfterCrash = new WorkspaceIsolationManager()
      const hRecovered = await isoAfterCrash.prepare('ses_dirty', 'col_1', gitRepo, 'isolated-worktree')
      expect(hRecovered.kind).toBe('git-worktree')

      // Model modifies tracked.txt further and adds model_added.txt inside worktree
      writeFileSync(join(hRecovered.effectiveCwd, 'tracked.txt'), 'MODEL_V3_FIX\n', 'utf8')
      writeFileSync(join(hRecovered.effectiveCwd, 'model_added.txt'), 'NEW_FROM_MODEL\n', 'utf8')

      const postDiff = await isoAfterCrash.computeFileDiff(hRecovered)
      expect(postDiff.map((d) => d.path).sort()).toEqual(['model_added.txt', 'tracked.txt'])
      // Untouched untracked_wip.txt and to_delete.txt MUST NOT appear in model diff!
      expect(postDiff.some((d) => d.path === 'untracked_wip.txt')).toBe(false)

      const applied = await isoAfterCrash.applyToSource(hRecovered)
      expect(applied.appliedFiles.sort()).toEqual(['model_added.txt', 'tracked.txt'])
      expect(readFileSync(join(gitRepo, 'tracked.txt'), 'utf8')).toBe('MODEL_V3_FIX\n')
      expect(readFileSync(join(gitRepo, 'model_added.txt'), 'utf8')).toBe('NEW_FROM_MODEL\n')
      expect(readFileSync(join(gitRepo, 'untracked_wip.txt'), 'utf8')).toBe('UNTRACKED_USER_WIP\n')

      await isoAfterCrash.cleanupAll()
    } finally {
      await iso.cleanupAll()
      rawDb.close()
      rmSync(gitRepo, { recursive: true, force: true })
    }
  })

  it('prunes stale dsh:* builtin providers while preserving custom providers, and persists exact effectiveReasoningEffort on ColumnRun', () => {
    const rawDb = new DatabaseSync(':memory:')
    try {
      const db = new CompareDatabase(rawDb)
      const fakeDshHome = mkdtempSync(join(tmpdir(), 'hc-b2-prune-'))
      try {
        writeFileSync(
          join(fakeDshHome, 'cordis.patch.yml'),
          yaml.dump([
            {
              id: 'llm-pi-ai',
              config: {
                providers: {
                  stale_gw: {
                    displayName: 'Stale Gateway',
                    api: 'openai-completions',
                    baseURL: 'https://stale.example.com/v1',
                    models: [{ id: 'stale-m1', name: 'Stale M1' }],
                  },
                },
              },
            },
          ]),
          'utf8',
        )

        const disc1 = discoverDshEnvironment('dsh', fakeDshHome)
        for (const bp of disc1.builtinProviders) db.upsertBuiltinProvider(bp)
        db.pruneStaleBuiltinProviders(disc1.builtinProviders.map((p) => p.id))

        const customProv = db.saveProvider({
          name: 'User Custom Provider',
          protocol: 'openai-completions',
          baseUrl: 'https://custom.example.com/v1',
          authMode: 'none',
          models: [{ id: 'custom-m1', name: 'Custom M1' }],
        })

        expect(db.listProviders().some((p) => p.id === 'dsh:stale_gw')).toBe(true)
        expect(db.listProviders().some((p) => p.id === customProv.id)).toBe(true)

        // User removes stale_gw from cordis.patch.yml
        writeFileSync(join(fakeDshHome, 'cordis.patch.yml'), yaml.dump([]), 'utf8')
        const disc2 = discoverDshEnvironment('dsh', fakeDshHome)
        for (const bp of disc2.builtinProviders) db.upsertBuiltinProvider(bp)
        const removed = db.pruneStaleBuiltinProviders(disc2.builtinProviders.map((p) => p.id))

        expect(removed).toBe(1)
        expect(db.listProviders().some((p) => p.id === 'dsh:stale_gw')).toBe(false)
        expect(db.listProviders().some((p) => p.id === 'deepseek-official')).toBe(true)
        expect(db.listProviders().some((p) => p.id === customProv.id)).toBe(true)

        // Verify fairness lock with empty sharedReasoningEffort does NOT leak column.reasoningEffort onto ColumnRun
        const session = db.createSession({
          cwd: process.cwd(),
          defaultEngine: 'api-harness',
          isolationMode: 'read-only',
          memoryEnabled: false,
          columns: [
            {
              id: 'col_a',
              label: 'Model A',
              providerId: customProv.id,
              modelId: 'custom-m1',
              reasoningEffort: 'high',
            },
          ],
        })
        const turn = db.createTurn({ sessionId: session.id, prompt: 'test' })
        const runLockedDefault = db.createRun({
          turnId: turn.id,
          sessionId: session.id,
          column: session.columns[0]!,
          engine: 'api-harness',
          effectiveReasoningEffort: undefined,
        })
        expect(runLockedDefault.reasoningEffort).toBeUndefined()
        expect(db.getRun(runLockedDefault.id)?.reasoningEffort).toBeUndefined()
      } finally {
        rmSync(fakeDshHome, { recursive: true, force: true })
      }
    } finally {
      rawDb.close()
    }
  })
})
