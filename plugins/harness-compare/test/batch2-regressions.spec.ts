import { execFileSync, spawn as spawnChild } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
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
import { commandExists, createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'
import { renderSafeMarkdown } from '../src/client/utils/markdown.js'
import { CompareDatabase } from '../src/server/db.js'
import { discoverDshEnvironment } from '../src/server/dsh-discovery.js'
import { CompareEngine } from '../src/server/engine.js'
import { WorkspaceIsolationManager } from '../src/server/isolation.js'
import {
  buildMemoryCommitDraft,
  classifyToolFailure,
  dedupeLatestRuns,
  validateStructuredOutput,
} from '../src/server/telemetry.js'
import {
  createDefaultExperimentConfig,
  STRUCTURED_OUTPUT_PRESETS,
} from '../src/server/types.js'

class Batch2WsClient {
  private ws: WebSocket
  private seq = 0
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  public frames: ServerToClientFrame[] = []
  private waiters: Array<(f: ServerToClientFrame) => void> = []

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.addEventListener('message', (evt) => {
      const frame = JSON.parse(String(evt.data)) as ServerToClientFrame
      this.frames.push(frame)
      for (const w of this.waiters) w(frame)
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
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true })
      this.ws.addEventListener('error', () => rej(new Error('WS error')), { once: true })
    })
  }

  async waitForFrame(
    predicate: (f: ServerToClientFrame) => boolean,
    timeoutMs = 12000,
  ): Promise<ServerToClientFrame> {
    const existing = this.frames.find(predicate)
    if (existing) return existing
    return await new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== onFrame)
        rej(new Error('Timed out waiting for WS frame'))
      }, timeoutMs)
      const onFrame = (f: ServerToClientFrame) => {
        if (predicate(f)) {
          clearTimeout(timer)
          this.waiters = this.waiters.filter((x) => x !== onFrame)
          res(f)
        }
      }
      this.waiters.push(onFrame)
    })
  }

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `b2_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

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

describe('Batch 2 Regressions — Retry Deduplication, Blind Masking, WS Lifecycle, Real DSH Turn>=2 Retry & Live Browser E2E', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let projectDir: string
  let configPath: string
  let dbPath: string
  let wb: WorkbenchInstance
  let ws: Batch2WsClient
  let mockServer: ReturnType<typeof createHttpServer>
  let mockBaseUrl = ''
  let mockMemEndpoint = ''

  const recordedChatBodies: any[] = []
  let flakyTurn1Calls = 0
  let failDshTurn2Run = false
  let memHealthCalls = 0
  let memCommitCalls = 0
  let memSearchCalls = 0

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b2-suite-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'target.txt'), 'ORIGINAL_SOURCE_CONTENT\n', 'utf8')
    dbPath = join(tmpDir, 'workbench.db')

    mockServer = createHttpServer((req, res) => {
      if (req.url === '/mcp-mem' && req.method === 'POST') {
        let raw = ''
        req.on('data', (c) => {
          raw += c
        })
        req.on('end', () => {
          const rpcReq = JSON.parse(raw || '{}')
          const toolName = rpcReq?.params?.name
          const toolArgs = rpcReq?.params?.arguments || {}
          res.writeHead(200, { 'Content-Type': 'application/json' })

          if (toolName === 'memory_list_anchors') {
            memHealthCalls += 1
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcReq.id,
                result: { structuredContent: { anchors: ['core'] } },
              }),
            )
            return
          }
          if (toolName === 'memory_scan_summaries') {
            memSearchCalls += 1
            const items =
              toolArgs.scope === 'topics'
                ? [
                    {
                      id: 'mem_hit_1',
                      title: 'Architecture Anchor',
                      summary: 'Check single-column memory preload verified note',
                      tags: ['verified'],
                    },
                  ]
                : []
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcReq.id,
                result: { structuredContent: { items } },
              }),
            )
            return
          }
          if (toolName === 'memory_propose_learning') {
            memCommitCalls += 1
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcReq.id,
                result: {
                  structuredContent: {
                    proposalId: `prop_${memCommitCalls}`,
                    status: 'published',
                    reviewUrl: `http://nas.local/review/${memCommitCalls}?ws=${toolArgs.workspaceId}`,
                  },
                },
              }),
            )
            return
          }
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpcReq.id, result: {} }))
        })
        return
      }

      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [
              { id: 'retry-flaky-model' },
              { id: 'steady-model' },
              { id: 'slow-abort-model' },
              { id: 'iso-writer-model' },
              { id: 'md-code-model' },
              { id: 'long-scroll-model' },
              { id: 'short-scroll-model' },
              { id: 'dsh-t2-retry-model' },
            ],
          }),
        )
        return
      }

      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        let raw = ''
        req.on('data', (c) => {
          raw += c
        })
        req.on('end', () => {
          const body = JSON.parse(raw || '{}')
          recordedChatBodies.push(body)
          const model = String(body.model || '')

          if (model === 'retry-flaky-model') {
            const msgsJson = JSON.stringify(body.messages || [])
            // First attempt on Turn 1 fails with 503; retry on Turn 1 and Turn 2 succeed!
            if (!msgsJson.includes('TURN2_FOLLOWUP') && flakyTurn1Calls === 0) {
              flakyTurn1Calls += 1
              res.writeHead(503, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Temporary upstream 503' } }))
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            const text = msgsJson.includes('TURN2_FOLLOWUP')
              ? 'TURN2_USING_RETRIED_HISTORY'
              : 'CLEAN_RETRY_ANSWER_T1'
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
              })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'dsh-t2-retry-model') {
            const msgsJson = JSON.stringify(body.messages || [])
            if (msgsJson.includes('DSH_TURN2_PROMPT')) {
              if (failDshTurn2Run) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: { message: 'Turn 2 non-retryable 400 failure' } }))
                return
              }
              res.writeHead(200, { 'Content-Type': 'text/event-stream' })
              res.write(
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'DSH_TURN2_RETRY_SUCCESS' } }] })}\n\n`,
              )
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
                })}\n\n`,
              )
              res.write('data: [DONE]\n\n')
              res.end()
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'DSH_TURN1_CLEAN_ANSWER' } }] })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
              })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'slow-abort-model') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Starting...' } }] })}\n\n`)
            const t = setTimeout(() => {
              res.write('data: [DONE]\n\n')
              res.end()
            }, 8000)
            req.on('close', () => clearTimeout(t))
            return
          }

          if (model === 'iso-writer-model') {
            const hasToolRes = (body.messages || []).some((m: any) => m.role === 'tool')
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            if (!hasToolRes && Array.isArray(body.tools) && body.tools.length > 0) {
              res.write(
                `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_write_iso',
                            type: 'function',
                            function: {
                              name: 'write_file',
                              arguments: JSON.stringify({
                                path: 'target.txt',
                                content: 'UPDATED_BY_WINNER_COLUMN\n',
                              }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                })}\n\n`,
              )
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'tool_calls' }],
                  usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
                })}\n\n`,
              )
            } else {
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: 'Updated target.txt in isolated workspace.' } }],
                })}\n\n`,
              )
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 },
                })}\n\n`,
              )
            }
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'md-code-model') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      content: 'Inline `ptr *a` and `x * y * z` and **bold text**.\n\n' + 'Line\n'.repeat(40),
                    },
                  },
                ],
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 30, completion_tokens: 25, total_tokens: 55 },
              })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'long-scroll-model') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            const tall = Array.from({ length: 80 }, (_, i) => `Long paragraph line ${i + 1}`).join('\n\n')
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: tall } }] })}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: `Reply from ${model}` } }],
            })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 35, completion_tokens: 15, total_tokens: 50 },
            })}\n\n`,
          )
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
        mockMemEndpoint = `http://127.0.0.1:${port}/mcp-mem`
        r()
      })
    })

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
              lanMemory: { endpointUrl: mockMemEndpoint, timeoutMs: 3000 },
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

    ws = new Batch2WsClient(wb.wsUrl, wb.launchToken)
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await new Promise<void>((r) => mockServer?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('deduplicates retries across history/leaderboard/draft/export, caches memory health, handles deleted workspaces & reuseEmpty, and masks blindMode end-to-end', async () => {
    const prov = await ws.rpc('hc:providers.save', {
      name: 'Batch2 Mock Provider',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [
        { id: 'retry-flaky-model', name: 'Retry Flaky' },
        { id: 'steady-model', name: 'Steady Model' },
        { id: 'slow-abort-model', name: 'Slow Abort' },
      ],
    })

    // 1. Health probe TTL cache: bootstrap + multi-column run + /health within 10s should share cached probe
    const callsBeforeBoot = memHealthCalls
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
    expect(memHealthCalls - callsBeforeBoot).toBeLessThanOrEqual(1)
    const cachedBaselineCalls = memHealthCalls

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
    const beforeT2Idx = recordedChatBodies.length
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
    const t2FlakyBody = recordedChatBodies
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
    expect(memHealthCalls).toBe(cachedBaselineCalls)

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
    const beforeCommits = memCommitCalls
    const emptyCommitRes = await ws.rpc('hc:memory.commitSummary', {
      sessionId: reused1.id,
      title: 'Should not write remote',
      content: 'No turns yet',
    })
    expect(emptyCommitRes.draftOnly).toBe(true)
    expect(memCommitCalls).toBe(beforeCommits)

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

    const beforeMemTurnBodies = recordedChatBodies.length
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
    const memBodies = recordedChatBodies.slice(beforeMemTurnBodies)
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
      baseUrl: mockBaseUrl,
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
    const wsTab2 = new Batch2WsClient(wb.wsUrl, wb.launchToken)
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
        baseUrl: mockBaseUrl,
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
        baseUrl: mockBaseUrl,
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
      failDshTurn2Run = true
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
      failDshTurn2Run = false
      const beforeRetryBodies = recordedChatBodies.length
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
      const retryBody = recordedChatBodies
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

      const beforeTurn3Bodies = recordedChatBodies.length
      await engine.sendTurn({
        sessionId: sess.id,
        prompt: 'DSH_TURN3_FINAL_CHECK',
      })
      for (let i = 0; i < 120; i += 1) {
        if (!engine.isSessionRunning(sess.id)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      const turn3Body = recordedChatBodies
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

  it('verifies live Vue DOM in headless Chromium: <=1080px embed layout, zero double scrollbars, maxColumns=3, unblurred Experiment flush, blind A/B alignment, apply confirmation, >5MB image guard, proportional scroll, and Blob export', async () => {
    const browserCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]
    const browserExe = browserCandidates.find((p) => existsSync(p))
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    // Pre-create a provider in the workbench DB for UI testing
    const uiProv = await ws.rpc('hc:providers.save', {
      name: 'UI E2E Provider',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [
        { id: 'md-code-model', name: 'MD Code Model' },
        { id: 'long-scroll-model', name: 'Long Scroll Model' },
        { id: 'iso-writer-model', name: 'Iso Writer Model' },
      ],
    })

    const isoDir = join(tmpDir, 'ui_iso_proj')
    mkdirSync(isoDir, { recursive: true })
    writeFileSync(join(isoDir, 'target.txt'), 'INITIAL_TARGET_TEXT\n', 'utf8')

    const uiSess = await ws.rpc('hc:sessions.create', {
      title: '浏览器全链路实测会话',
      cwd: isoDir,
      defaultEngine: 'api-harness',
      isolationMode: 'isolated-worktree',
      columns: [
        { id: 'ui_col_a', label: 'Col A', providerId: uiProv.id, modelId: 'md-code-model' },
        { id: 'ui_col_b', label: 'Col B', providerId: uiProv.id, modelId: 'iso-writer-model' },
      ],
    })

    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-b2-edge-'))
    const edgeProc = spawnChild(
      browserExe,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1024,768',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )

    try {
      const wsEndpoint = await new Promise<string>((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for DevTools WS')), 10000)
        let errText = ''
        edgeProc.stderr?.on('data', (chunk) => {
          errText += String(chunk)
          const m = /DevTools listening on (ws:\/\/[^\r\n]+)/.exec(errText)
          if (m?.[1]) {
            clearTimeout(timer)
            res(m[1])
          }
        })
        edgeProc.on('exit', (c) => {
          clearTimeout(timer)
          rej(new Error(`Browser exited early (${c})`))
        })
      })

      const dbgUrl = new URL(wsEndpoint)
      const targetsRes = await fetch(`http://${dbgUrl.host}/json/list`)
      const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>
      const pageWsUrl = targets.find((t) => t.type === 'page')?.webSocketDebuggerUrl
      expect(pageWsUrl).toBeTruthy()

      const cdp = new WebSocket(pageWsUrl!)
      let cdpSeq = 0
      const cdpPending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
      cdp.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as any
        if (typeof msg.id === 'number' && cdpPending.has(msg.id)) {
          const p = cdpPending.get(msg.id)!
          cdpPending.delete(msg.id)
          if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'))
          else p.res(msg.result)
        }
      })
      await new Promise<void>((res, rej) => {
        cdp.addEventListener('open', () => res(), { once: true })
        cdp.addEventListener('error', () => rej(new Error('CDP WS error')), { once: true })
      })

      const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
        const id = ++cdpSeq
        return new Promise<any>((res, rej) => {
          cdpPending.set(id, { res, rej })
          cdp.send(JSON.stringify({ id, method, params }))
        })
      }
      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const out = await sendCdp('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })
        if (out?.exceptionDetails) {
          throw new Error(out.exceptionDetails.text || 'Eval exception')
        }
        return out?.result?.value as T
      }

      // Set narrow 1024x768 viewport and open in ?embed=1 mode
      await sendCdp('Page.enable')
      await sendCdp('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const OrigWS = window.WebSocket;
          const tracked = [];
          window.__HC_TEST_WS__ = tracked;
          window.WebSocket = function (...args) {
            const sock = new OrigWS(...args);
            tracked.push(sock);
            return sock;
          };
          window.WebSocket.prototype = OrigWS.prototype;
          Object.assign(window.WebSocket, OrigWS);
        })();`,
      })
      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 768,
        deviceScaleFactor: 1.25, // Fractional 125% DPI to test zero double-scrollbar rounding!
        mobile: false,
      })
      await sendCdp('Page.navigate', { url: `${wb.baseUrl}/ops?embed=1` })

      for (let i = 0; i < 40; i += 1) {
        const clicked = await evalJs<boolean>(`(() => {
          const tabs = [...document.querySelectorAll('button, a')];
          const hit = tabs.find(el => el.textContent?.includes('模型对比台'));
          if (hit) { hit.click(); return true; }
          return false;
        })()`)
        if (clicked) break
        await new Promise((r) => setTimeout(r, 150))
      }

      let mounted = false
      for (let i = 0; i < 40; i += 1) {
        mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-composer-input'))`)
        if (mounted) break
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(mounted).toBe(true)

      // Select our pre-created uiSess via History drawer so we are on deterministic session
      await evalJs(`(async () => {
        const histBtn = document.querySelector('[data-testid="hc-btn-history"]');
        histBtn?.click();
        await new Promise(r => setTimeout(r, 100));
        const item = [...document.querySelectorAll('.hc-left-drawer .hc-item')].find(el => el.textContent?.includes('浏览器全链路实测会话'));
        item?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 200))

      // 1) Layout at 1024x768 @ 125% DPI + ?embed=1:
      //    - StatsDrawer auto-collapsed
      //    - .dsh-content has overflowY === 'hidden' and NO double scrollbar
      //    - maxColumns honored as 3 from bootstrap config
      const layoutCheck = await evalJs<{
        statsOpenOnLoad: boolean
        dshOverflowY: string
        dshScrollOverflow: number
        addColTitle: string
      }>(`(() => {
        const dshContent = document.querySelector('.dsh-content');
        const addColBtn = document.querySelector('[data-testid="hc-btn-add-col"]');
        return {
          statsOpenOnLoad: Boolean(document.querySelector('.hc-stats-drawer')),
          dshOverflowY: dshContent ? getComputedStyle(dshContent).overflowY : '',
          dshScrollOverflow: dshContent ? (dshContent.scrollHeight - dshContent.clientHeight) : 0,
          addColTitle: addColBtn?.getAttribute('title') || '',
        };
      })()`)
      expect(layoutCheck.statsOpenOnLoad).toBe(false)
      expect(layoutCheck.dshOverflowY).toBe('hidden')
      expect(layoutCheck.dshScrollOverflow).toBeLessThanOrEqual(0)
      expect(layoutCheck.addColTitle).toContain('最多 3 栏')

      // 2) ExperimentControlPanel right slide-over drawer (no vertical squeeze!) + presetId preserved on no-op blur + unblurred edit flushed on Send!
      const expLayout = await evalJs<{
        drawerRole: string
        drawerAriaModal: string
        drawerWidth: number
        drawerHeight: number
        viewportHeight: number
        columnsHeightBefore: number
        columnsHeightAfter: number
        presetAfterNoopBlur: string
      }>(`(async () => {
        const columnsHeightBefore = document.querySelector('.hc-columns-grid').getBoundingClientRect().height;
        const expBtn = document.querySelector('[data-testid="hc-btn-experiment"]');
        expBtn?.click();
        await new Promise(r => setTimeout(r, 80));

        // Enable structured output switch via stable data-testid
        const structuredSwitch = document.querySelector('[data-testid="hc-switch-structured"]');
        structuredSwitch?.click();
        await new Promise(r => setTimeout(r, 120));

        // Focus & blur JSON Schema textarea WITHOUT editing -> presetId MUST stay 'generic-analysis'
        const schemaTa = document.querySelector('[data-testid="hc-textarea-json-schema"]');
        schemaTa?.dispatchEvent(new Event('focus'));
        schemaTa?.dispatchEvent(new Event('blur'));
        await new Promise(r => setTimeout(r, 120));

        const presetSelect = document.querySelector('[data-testid="hc-select-so-preset"]');
        const presetVal = presetSelect?.value || '';

        // Turn structured output back off so iso-writer-model can run tools freely
        structuredSwitch?.click();
        await new Promise(r => setTimeout(r, 80));

        const drawerEl = document.querySelector('[data-testid="hc-experiment-drawer"]');
        const drawerRect = drawerEl.getBoundingClientRect();
        const colsRect = document.querySelector('.hc-columns-grid').getBoundingClientRect();
        return {
          drawerRole: drawerEl.getAttribute('role') || '',
          drawerAriaModal: drawerEl.getAttribute('aria-modal') || '',
          drawerWidth: drawerRect.width,
          drawerHeight: drawerRect.height,
          viewportHeight: window.innerHeight,
          columnsHeightBefore,
          columnsHeightAfter: colsRect.height,
          presetAfterNoopBlur: presetVal,
        };
      })()`)
      expect(expLayout.drawerRole).toBe('dialog')
      expect(expLayout.drawerAriaModal).toBe('true')
      expect(expLayout.drawerWidth).toBeLessThanOrEqual(420)
      expect(expLayout.drawerHeight).toBeGreaterThanOrEqual(expLayout.viewportHeight - 2)
      expect(expLayout.columnsHeightAfter).toBe(expLayout.columnsHeightBefore)
      expect(expLayout.columnsHeightAfter).toBeGreaterThan(315)
      expect(expLayout.presetAfterNoopBlur).toBe('generic-analysis')

      // Type into sharedSystemPrompt WITHOUT blurring, click Temperature '0' button inside ExperimentControlPanel
      // (verifying patchFairness does NOT clobber unblurred draft!), then type prompt and click Send!
      const beforeDomSendBodies = recordedChatBodies.length
      await evalJs(`(async () => {
        const compTa = document.querySelector('.hc-composer-input');
        compTa.value = 'Run DOM E2E turn';
        compTa.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();

        const sysTa = document.querySelector('[data-testid="hc-textarea-shared-system-prompt"]');
        sysTa.focus();
        sysTa.value = 'UNBLURRED_SHARED_SYSTEM_PROMPT_OK';
        sysTa.dispatchEvent(new Event('input', { bubbles: true }));

        // Click Temperature '0' button inside ExperimentControlPanel while sysTa is still unblurred!
        const tempZeroBtn = document.querySelector('[data-testid="hc-temp-btn-0"]');
        tempZeroBtn?.click();

        // Also edit sysTa further WITHOUT blurring and click Send directly!
        sysTa.value = 'UNBLURRED_SHARED_SYSTEM_PROMPT_OK_V2';
        sysTa.dispatchEvent(new Event('input', { bubbles: true }));
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)

      // Wait for both UI columns to finish running
      for (let i = 0; i < 60; i += 1) {
        const done = await evalJs<boolean>(`(() => {
          const badges = [...document.querySelectorAll('[data-testid="hc-col-status-badge"]')].map(el => el.getAttribute('data-status'));
          return badges.filter(s => s === 'completed').length >= 2;
        })()`)
        if (done) break
        await new Promise((r) => setTimeout(r, 100))
      }

      const domTurnBodies = recordedChatBodies.slice(beforeDomSendBodies)
      expect(domTurnBodies.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify(domTurnBodies[0].messages)).toContain('UNBLURRED_SHARED_SYSTEM_PROMPT_OK_V2')
      expect(domTurnBodies[0].temperature).toBe(0)

      // 3) Verify live DOM Markdown inline code spans were NOT corrupted by *
      const inlineCodeHtmls = await evalJs<string[]>(`
        [...document.querySelectorAll('.hc-md-body code.hc-inline-code')].map(el => el.innerHTML)
      `)
      expect(inlineCodeHtmls).toContain('ptr *a')
      expect(inlineCodeHtmls).toContain('x * y * z')

      // 4) Proportional scroll sync across columns with different scrollHeights
      const scrollSyncRatio = await evalJs<number>(`(async () => {
        const bodies = [...document.querySelectorAll('.hc-col-body')];
        // Artificially constrain both column scroll containers and pad column 1 to be much taller than column 0
        bodies[0].style.flex = 'none';
        bodies[0].style.height = '160px';
        bodies[1].style.flex = 'none';
        bodies[1].style.height = '160px';
        const spacer = document.createElement('div');
        spacer.style.flexShrink = '0';
        spacer.style.height = '800px';
        bodies[1].appendChild(spacer);

        const max0 = bodies[0].scrollHeight - bodies[0].clientHeight;
        bodies[0].scrollTop = Math.round(max0 * 0.5);
        bodies[0].dispatchEvent(new Event('scroll'));
        await new Promise(r => setTimeout(r, 60));
        const max1 = bodies[1].scrollHeight - bodies[1].clientHeight;
        return max1 > 0 ? bodies[1].scrollTop / max1 : -1;
      })()`)
      expect(scrollSyncRatio).toBeGreaterThan(0.42)
      expect(scrollSyncRatio).toBeLessThan(0.58)

      // 5) Apply winner isolation confirmation dialog: cancel keeps source untouched, confirm applies!
      await evalJs(`(async () => {
        const statsBtn = document.querySelector('[data-testid="hc-btn-stats"]');
        statsBtn?.click();
        await new Promise(r => setTimeout(r, 80));
        const verdictTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('裁决与记忆'));
        verdictTab?.click();
        await new Promise(r => setTimeout(r, 80));
        const applyBtn = [...document.querySelectorAll('.hc-iso-row button')].find(b => b.textContent?.includes('应用') && !b.disabled);
        applyBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 100))

      const hasConfirmDialog = await evalJs<boolean>(`Boolean(document.querySelector('.hc-confirm-card'))`)
      expect(hasConfirmDialog).toBe(true)
      // File on disk MUST still be untouched before confirming!
      expect(readFileSync(join(isoDir, 'target.txt'), 'utf8')).toBe('INITIAL_TARGET_TEXT\n')

      // Click Cancel first
      await evalJs(`(() => {
        const cancelBtn = [...document.querySelectorAll('.hc-confirm-card button')].find(b => b.textContent?.trim() === '取消');
        cancelBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 80))
      expect(readFileSync(join(isoDir, 'target.txt'), 'utf8')).toBe('INITIAL_TARGET_TEXT\n')

      // Click Apply again -> Confirm!
      await evalJs(`(async () => {
        const applyBtn = [...document.querySelectorAll('.hc-iso-row button')].find(b => b.textContent?.includes('应用') && !b.disabled);
        applyBtn?.click();
        await new Promise(r => setTimeout(r, 60));
        const okBtn = document.querySelector('.hc-confirm-ok');
        okBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 250))
      expect(readFileSync(join(isoDir, 'target.txt'), 'utf8')).toBe('UPDATED_BY_WINNER_COLUMN\n')

      // 6) Blind Mode in DiffModal + single-column targeted Turn 2 ('ui_col_b' = index 1 -> MUST be '候选 B', never '候选 A'!)
      await evalJs(`(async () => {
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const blindBtn = document.querySelector('[data-testid="hc-btn-blind"]');
        blindBtn?.click();
        await new Promise(r => setTimeout(r, 120));

        // Open DiffModal from StatsDrawer and inspect option labels
        const diffBtn = [...document.querySelectorAll('.hc-diff-actions button')].find(b => b.textContent?.includes('输出文本 Diff'));
        diffBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 150))
      const diffModalOptions = await evalJs<string[]>(`
        [...document.querySelectorAll('.hc-modal .hc-diff-controls select option')].map(o => o.textContent?.trim() || '')
      `)
      expect(diffModalOptions).toContain('候选 A')
      expect(diffModalOptions).toContain('候选 B')
      expect(diffModalOptions.join(' ')).not.toContain('md-code-model')
      expect(diffModalOptions.join(' ')).not.toContain('iso-writer-model')

      // Close DiffModal, target ONLY column 2 (ui_col_b), send Turn 2, and check StatsDrawer Live Telemetry label!
      await evalJs(`(async () => {
        document.querySelector('.hc-modal-head .icon-btn')?.click();
        await new Promise(r => setTimeout(r, 60));
        const targetSelect = document.querySelector('.hc-target-select');
        targetSelect.value = '${uiSess.columns[1].id}';
        targetSelect.dispatchEvent(new Event('change', { bubbles: true }));

        const compTa = document.querySelector('.hc-composer-input');
        compTa.value = 'Targeted only to second column';
        compTa.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)

      for (let i = 0; i < 40; i += 1) {
        const running = await evalJs<boolean>(`Boolean(document.querySelector('[data-testid="hc-streaming-hint"]'))`)
        if (!running && i > 3) break
        await new Promise((r) => setTimeout(r, 100))
      }

      const singleColStatLabel = await evalJs<string>(`(() => {
        const liveTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('实时统计'));
        liveTab?.click();
        return document.querySelector('.hc-stats-drawer .hc-cell-model')?.textContent?.trim() || '';
      })()`)
      //Wait for Vue tick on tab switch
      const singleColStatLabelAfterTick =
        singleColStatLabel ||
        (await evalJs<string>(
          `new Promise(r => setTimeout(() => r(document.querySelector('.hc-stats-drawer .hc-cell-model')?.textContent?.trim() || ''), 80))`,
        ))
      expect(singleColStatLabelAfterTick).toBe('候选 B')

      // Verify StatsDrawer Leaderboard tab ALSO masks real model names while blindMode is active!
      const blindLbCells = await evalJs<string[]>(`(async () => {
        const lbTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('历史排行'));
        lbTab?.click();
        await new Promise(r => setTimeout(r, 150));
        return [...document.querySelectorAll('.hc-stats-drawer .hc-cell-model')].map(el => el.textContent?.trim() || '');
      })()`)
      expect(blindLbCells.length).toBeGreaterThan(0)
      expect(blindLbCells.every((t) => t.startsWith('盲测隐藏'))).toBe(true)
      expect(blindLbCells.join(' ')).not.toContain('md-code-model')
      expect(blindLbCells.join(' ')).not.toContain('iso-writer-model')

      // 7) >5MB image guard & input.value reset + Blob <a download> export without window.open!
      const uxChecks = await evalJs<{
        windowOpenCalled: boolean
        downloadedNames: string[]
        attCountAfterOversize: number
        toastTexts: string[]
      }>(`(async () => {
        let windowOpenCalled = false;
        const downloadedNames = [];
        const origOpen = window.open;
        window.open = () => { windowOpenCalled = true; return null; };
        const origClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) {
            downloadedNames.push(this.download);
            return;
          }
          return origClick.call(this);
        };

        try {
          // Click MD and JSON export buttons via 更多 ▾ menu
          const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
          moreBtn?.click();
          await new Promise(r => setTimeout(r, 50));
          const mdBtn = document.querySelector('[data-testid="hc-export-md"]');
          mdBtn?.click();
          await new Promise(r => setTimeout(r, 150));
          moreBtn?.click();
          await new Promise(r => setTimeout(r, 50));
          const jsonBtn = document.querySelector('[data-testid="hc-export-json"]');
          jsonBtn?.click();
          await new Promise(r => setTimeout(r, 150));

          // Open Add+ popover and dispatch a >5MB (5.5MB) image File
          const addBtn = document.querySelector('[data-testid="hc-composer-add-btn"]');
          addBtn?.click();
          await new Promise(r => setTimeout(r, 60));
          const fileInput = document.querySelector('[data-testid="hc-composer-file-input"]');
          const bigFile = new File([new Uint8Array(5.5 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(bigFile);
          Object.defineProperty(fileInput, 'files', { value: dt.files, configurable: true });
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise(r => setTimeout(r, 100));

          const attCountAfterOversize = document.querySelectorAll('.hc-att-bar .dsh-badge').length;
          const toastTexts = [...document.querySelectorAll('[class*="toast"]')].map(el => el.textContent || '');
          return { windowOpenCalled, downloadedNames, attCountAfterOversize, toastTexts };
        } finally {
          window.open = origOpen;
          HTMLAnchorElement.prototype.click = origClick;
        }
      })()`)

      expect(uxChecks.windowOpenCalled).toBe(false)
      expect(uxChecks.downloadedNames.some((n) => n.endsWith('.md'))).toBe(true)
      expect(uxChecks.downloadedNames.some((n) => n.endsWith('.json'))).toBe(true)
      expect(uxChecks.attCountAfterOversize).toBe(0)
      expect(uxChecks.toastTexts.join(' ')).toContain('5MB')

      // 8) Reveal blind mode -> rapid simultaneous updateColumn edits (no lost updates) + same-model disambiguation
      await evalJs(`(async () => {
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const blindBtn = document.querySelector('[data-testid="hc-btn-blind"]');
        blindBtn?.click();
        await new Promise(r => setTimeout(r, 120));

        // Open override panels on BOTH columns and fire two simultaneous updateColumn changes in the same tick!
        const sliderBtns = [...document.querySelectorAll('[data-testid="hc-col-override-btn"]')];
        sliderBtns[0]?.click();
        sliderBtns[1]?.click();
        await Promise.resolve();

        // Set Column B to the exact same model as Column A AND set Column A reasoningEffort='low' simultaneously!
        const modelSelects = [...document.querySelectorAll('[data-testid="hc-col-model-select"]')];
        const colBModelSelect = modelSelects[1];
        colBModelSelect.value = modelSelects[0].value;
        const ovEffortSelectA = document.querySelectorAll('[data-testid="hc-col-override-box"]')[0].querySelector('[data-testid="hc-ov-effort"]');
        ovEffortSelectA.value = 'low';

        // Fire both in the exact same synchronous turn!
        ovEffortSelectA.dispatchEvent(new Event('change', { bubbles: true }));
        colBModelSelect.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await new Promise((r) => setTimeout(r, 250))

      const afterRapidCols = await ws.rpc('hc:sessions.get', { id: uiSess.id })
      expect(afterRapidCols.session.columns[0].reasoningEffort).toBe('low')
      expect(afterRapidCols.session.columns[1].modelId).toBe('md-code-model')

      const dupColBadges = await evalJs<string[]>(`
        [...document.querySelectorAll('[data-testid="hc-col-dup-badge"]')].map(el => el.textContent?.trim() || '')
      `)
      expect(dupColBadges).toContain('栏 A')
      expect(dupColBadges).toContain('栏 B')

      // 9) Populate StatsDrawer memory draft -> column change AND session switch clear draft & targetColumnId!
      const clearedState = await evalJs<{
        draftTitleBefore: string
        draftTitleAfterColAdd: string
        draftTitleAfter: string
        targetColAfter: string
      }>(`(async () => {
        const verdictTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('裁决与记忆'));
        verdictTab?.click();
        await new Promise(r => setTimeout(r, 60));
        const genBtn = [...document.querySelectorAll('.hc-mem-commit-box button')].find(b => b.textContent?.includes('自动生成草稿'));
        genBtn?.click();
        await new Promise(r => setTimeout(r, 150));
        const titleInput = document.querySelector('.hc-mem-commit-box input.dsh-input');
        const draftTitleBefore = titleInput?.value || '';

        // Add 3rd column (up to maxColumns=3) -> must clear stale memory draft on column change!
        const addColBtn = document.querySelector('[data-testid="hc-btn-add-col"]');
        addColBtn?.click();
        await new Promise(r => setTimeout(r, 120));
        const draftTitleAfterColAdd = titleInput?.value || '';

        // Generate draft again, then click New Session -> must clear on session switch too!
        genBtn?.click();
        await new Promise(r => setTimeout(r, 150));

        const newBtn = document.querySelector('[data-testid="hc-btn-new-session"]');
        newBtn?.click();
        await new Promise(r => setTimeout(r, 200));

        const titleInputAfter = document.querySelector('.hc-mem-commit-box input.dsh-input');
        const targetSelect = document.querySelector('.hc-target-select');
        return {
          draftTitleBefore,
          draftTitleAfterColAdd,
          draftTitleAfter: titleInputAfter?.value || '',
          targetColAfter: targetSelect?.value || '',
        };
      })()`)
      expect(clearedState.draftTitleBefore.length).toBeGreaterThan(0)
      expect(clearedState.draftTitleAfterColAdd).toBe('')
      expect(clearedState.draftTitleAfter).toBe('')
      expect(clearedState.targetColAfter).toBe('')

      // 10) WS disconnect + missed turn while offline -> auto-resync active session upon reconnect!
      const currentList = await ws.rpc('hc:sessions.list')
      const activeNewSessId = currentList[0].id
      await ws.rpc('hc:sessions.update', {
        id: activeNewSessId,
        patch: {
          columns: [{ id: 'c_resync', label: 'Resync', providerId: uiProv.id, modelId: 'md-code-model' }],
        },
      })
      await new Promise((r) => setTimeout(r, 100))

      // Force-close the browser's live WebSocket
      await evalJs(`window.__HC_TEST_WS__.forEach(s => { try { s.close(); } catch {} })`)
      await new Promise((r) => setTimeout(r, 80))

      // While browser WS is disconnected, complete a turn on activeNewSessId from backend!
      const missedTurn = await ws.rpc('hc:run.send', {
        sessionId: activeNewSessId,
        prompt: 'OFFLINE_MISSED_TURN_RESYNC_OK',
      })
      await ws.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'run:completed' &&
          (f.payload as any)?.run?.id === missedTurn.runs[0].id,
      )

      // Wait for client-sdk 1500ms reconnect + CompareArenaPage resyncAfterReconnect
      let resynced = false
      for (let i = 0; i < 35; i += 1) {
        resynced = await evalJs<boolean>(
          `document.body.innerText.includes('OFFLINE_MISSED_TURN_RESYNC_OK')`,
        )
        if (resynced) break
        await new Promise((r) => setTimeout(r, 120))
      }
      expect(resynced).toBe(true)

      cdp.close()
    } finally {
      try {
        edgeProc.kill()
      } catch {}
      await new Promise((r) => setTimeout(r, 250))
      try {
        rmSync(userDataDir, { recursive: true, force: true })
      } catch {}
    }
  }, 60000)
})
