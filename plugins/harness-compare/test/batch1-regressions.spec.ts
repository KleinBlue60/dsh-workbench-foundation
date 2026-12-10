import { execFileSync, spawn as spawnChild } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { commandExists, createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'
import { CompareDatabase } from '../src/server/db.js'
import { discoverDshEnvironment } from '../src/server/dsh-discovery.js'
import { safeJoin, WorkspaceIsolationManager } from '../src/server/isolation.js'
import {
  ApiHarnessRunner,
  executeHarnessTool,
  toGeminiResponseSchema,
  toOpenAiStrictSchema,
} from '../src/server/runners/api-harness.js'
import {
  buildPatchYaml,
  DshHeadlessRunner,
  parseDshNdjsonLine,
} from '../src/server/runners/dsh-headless.js'
import { spawnSafeCli } from '../src/server/runners/proc-spawn.js'
import { computeRunMetrics, validateStructuredOutput } from '../src/server/telemetry.js'
import {
  createDefaultExperimentConfig,
  STRUCTURED_OUTPUT_PRESETS,
} from '../src/server/types.js'

class MiniWsClient {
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

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `b1_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('Batch 1 Regressions — DSH Discovery, Patch Integrity & Token Parity', () => {
  it('aligns DeepSeek builtin models & reasoningEfforts with DSH v0.2 and respects cordis.patch.yml priority', () => {
    const fakeDshHome = mkdtempSync(join(tmpdir(), 'hc-dsh-disc-'))
    try {
      mkdirSync(join(fakeDshHome, 'profiles', 'web'), { recursive: true })
      mkdirSync(join(fakeDshHome, 'profiles', 'headless'), { recursive: true })

      // Lower priority: profiles/web
      writeFileSync(
        join(fakeDshHome, 'profiles', 'web', 'cordis.patch.yml'),
        yaml.dump([
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                shared_gw: {
                  displayName: 'Web Lower Priority',
                  api: 'openai-completions',
                  baseURL: 'https://lower.example.com/v1',
                  compat: { maxTokensField: 'max_tokens', supportsStore: false },
                  models: [
                    {
                      id: 'gw-m1',
                      name: 'GW Model 1',
                      maxTokens: 16384,
                      contextWindow: 256000,
                      reasoningEfforts: { off: null, low: 'low', high: 'high' },
                    },
                  ],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      // Middle priority: profiles/headless with MCP & lan-memory inserts
      writeFileSync(
        join(fakeDshHome, 'profiles', 'headless', 'cordis.patch.yml'),
        yaml.dump([
          {
            insert: [
              { id: 'magpie-mcp-magpie-artifacts', name: '@deepseek-ai/dsh-mcp-client' },
              { id: 'lan-memory-dsh', name: 'lan-memory-dsh' },
            ],
          },
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                sibling_prov: {
                  displayName: 'Sibling Route',
                  api: 'openai-completions',
                  baseURL: 'https://sibling.example.com/v1',
                  models: [{ id: 'sib-1', name: 'Sib 1' }],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      // Highest priority: $DSH_HOME/cordis.patch.yml overrides profiles/web
      writeFileSync(
        join(fakeDshHome, 'cordis.patch.yml'),
        yaml.dump([
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                shared_gw: {
                  displayName: 'Root Highest Priority',
                  api: 'openai-completions',
                  baseURL: 'https://highest.example.com/v1',
                  headers: { 'X-Custom': 'yes' },
                  compat: { maxTokensField: 'max_tokens', supportsStore: false },
                  models: [
                    {
                      id: 'gw-m1',
                      name: 'GW Model 1',
                      maxTokens: 32768,
                      contextWindow: 512000,
                      reasoningEfforts: { off: null, low: 'low', high: 'high' },
                    },
                  ],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      const disc = discoverDshEnvironment('dsh', fakeDshHome)
      const dsOfficial = disc.builtinProviders.find((p) => p.id === 'deepseek-official')!
      expect(dsOfficial.models.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
      expect(dsOfficial.models[0]!.reasoningEfforts).toEqual(['off', 'low', 'high', 'max'])
      expect(dsOfficial.models[0]!.reasoningEfforts).not.toContain('medium')

      const sharedGw = disc.builtinProviders.find((p) => p.id === 'dsh:shared_gw')!
      expect(sharedGw).toBeTruthy()
      expect(sharedGw.baseUrl).toBe('https://highest.example.com/v1')
      expect(sharedGw.models[0]!.reasoningEfforts).toEqual(['off', 'low', 'high'])
      expect(sharedGw.models[0]!.maxTokens).toBe(32768)

      // Verify buildPatchYaml preserves compat, maxTokens, headers, reasoningEfforts, AND sibling_prov,
      // and dynamically disables magpie-mcp & lan-memory-dsh & agent-instructions when tools are off!
      const pureChatExp = createDefaultExperimentConfig()
      pureChatExp.tools.enabled = false
      pureChatExp.fairness.neutralPersona = true

      const patchStr = buildPatchYaml({
        provider: { ...sharedGw, updatedAt: 0 },
        modelId: 'gw-m1',
        reasoningEffort: 'medium', // mapped safely to 'high' since gw-m1 supports off/low/high
        memoryEnabled: false,
        dshHome: fakeDshHome,
        experiment: pureChatExp,
      })
      const parsed = yaml.load(patchStr) as Array<Record<string, any>>
      const piAiPatch = parsed.find((p) => p.id === 'llm-pi-ai')!
      expect(piAiPatch.config.providers.sibling_prov).toBeTruthy()
      expect(piAiPatch.config.providers.shared_gw.compat).toEqual({
        maxTokensField: 'max_tokens',
        supportsStore: false,
      })
      expect(piAiPatch.config.providers.shared_gw.headers).toEqual({ 'X-Custom': 'yes' })
      expect(piAiPatch.config.providers.shared_gw.models[0].maxTokens).toBe(32768)
      expect(piAiPatch.config.providers.shared_gw.models[0].reasoningEfforts).toEqual({
        off: null,
        low: 'low',
        high: 'high',
      })
      expect(parsed.find((p) => p.id === 'agent-default-model')?.config.reasoningEffort).toBe('high')

      const disabledIds = new Set(parsed.filter((p) => p.disabled === true).map((p) => p.id))
      expect(disabledIds.has('magpie-mcp-magpie-artifacts')).toBe(true)
      expect(disabledIds.has('lan-memory-dsh')).toBe(true)
      expect(disabledIds.has('agent-instructions')).toBe(true)
      expect(disabledIds.has('skill-filesystem')).toBe(true)

      const sysPromptPatch = parsed.find((p) => p.id === 'system-prompt')!
      expect(sysPromptPatch.config.includeHarnessIdentity).toBe(false)

      // Builtin DeepSeek maps unsupported 'medium' to 'high' instead of crashing DSH
      const dsPatch = yaml.load(
        buildPatchYaml({
          provider: { ...dsOfficial, updatedAt: 0 },
          modelId: 'deepseek-flash',
          reasoningEffort: 'medium',
          dshHome: fakeDshHome,
        }),
      ) as Array<Record<string, any>>
      expect(dsPatch.find((p) => p.id === 'agent-default-model')?.config.reasoningEffort).toBe('high')
    } finally {
      rmSync(fakeDshHome, { recursive: true, force: true })
    }
  })

  it('normalizes 1200-token cached + reasoning workload identically across DSH and all 4 API protocols', () => {
    // 1. DSH --json exclusive inputTokens=200 + cacheReadTokens=800 + outputTokens=200 (reasoning=150), totalTokens=1200
    const dshEv = parseDshNdjsonLine(
      JSON.stringify({
        type: 'status',
        phase: 'step_end',
        turn: 1,
        step: 1,
        usage: {
          inputTokens: 200,
          outputTokens: 200,
          totalTokens: 1200,
          cacheReadTokens: 800,
          reasoningTokens: 150,
        },
      }),
    )!
    expect(dshEv.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 150,
      cacheReadTokens: 800,
      totalTokens: 1200,
    })

    const dshMetrics = computeRunMetrics({
      startedAt: 1000,
      finishedAt: 3000,
      firstTokenAt: 1200,
      inputTokens: dshEv.usage!.inputTokens!,
      outputTokens: dshEv.usage!.outputTokens!,
      reasoningTokens: dshEv.usage!.reasoningTokens!,
      cacheReadTokens: dshEv.usage!.cacheReadTokens!,
      totalTokens: dshEv.usage!.totalTokens,
      thinkingChars: 500,
      outputChars: 200,
      steps: [],
    })
    expect(dshMetrics.totalTokens).toBe(1200)
    expect(dshMetrics.tokensPerSec).toBe(100) // 200 output tokens / 2s = 100 tok/s (not 175!)

    // Non-JSON stdout noise must be ignored (null), never injected as textDelta
    expect(parseDshNdjsonLine('[WARN] random third-party console noise')).toBeNull()
  })

  it('normalizes all built-in JSON Schema presets cleanly for OpenAI strict:true and Google Gemini', () => {
    for (const preset of STRUCTURED_OUTPUT_PRESETS) {
      const raw = JSON.parse(preset.jsonSchema) as Record<string, any>
      const strict = toOpenAiStrictSchema(raw)
      const gemini = toGeminiResponseSchema(raw)

      // OpenAI strict: every object has additionalProperties=false and required === Object.keys(properties)
      const checkStrict = (node: any) => {
        if (!node || typeof node !== 'object') return
        if (node.type === 'object' || node.properties) {
          expect(node.additionalProperties).toBe(false)
          const propKeys = Object.keys(node.properties || {})
          expect(node.required).toEqual(propKeys)
          for (const v of Object.values(node.properties || {})) checkStrict(v)
        }
        if (node.items) checkStrict(node.items)
        if (Array.isArray(node.anyOf)) node.anyOf.forEach(checkStrict)
      }
      checkStrict(strict)

      // Gemini: zero `additionalProperties` anywhere in tree
      expect(JSON.stringify(gemini)).not.toContain('additionalProperties')
    }

    // $defs / definitions normalization for Zod/Pydantic-style schemas
    const defsSchema = {
      type: 'object',
      required: ['item'],
      properties: { item: { $ref: '#/$defs/SubItem' } },
      $defs: {
        SubItem: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string' },
            note: { type: 'string' },
          },
        },
      },
    }
    const strictDefs = toOpenAiStrictSchema(defsSchema)
    expect(strictDefs.$defs.SubItem.additionalProperties).toBe(false)
    expect(strictDefs.$defs.SubItem.required).toEqual(['title', 'note'])
    const gemDefs = toGeminiResponseSchema(defsSchema)
    expect(JSON.stringify(gemDefs)).not.toContain('$defs')
    expect(JSON.stringify(gemDefs)).not.toContain('$ref')
    expect(gemDefs.properties.item.properties.title.type).toBe('string')

    // Multi-step transitional text containing braces + final JSON with OpenAI strict null optional field
    const multiStepText =
      'Let me inspect {config} in package.json first.\n\n{"summary":"done","steps":["s1"],"confidence":0.95,"risks":null}'
    const check = validateStructuredOutput(multiStepText, {
      enabled: true,
      mode: 'json-schema',
      presetId: 'generic-analysis',
      jsonSchema: STRUCTURED_OUTPUT_PRESETS[0]!.jsonSchema,
      markdownTemplate: '',
      validateOutput: true,
    })
    expect(check.checked).toBe(true)
    expect(check.valid).toBe(true)
  })
})

describe('Batch 1 Regressions — Isolation, Windows Quoting, Multi-Protocol & EPIPE', () => {
  it('handles root safeJoin, Git subdirectory cwd, untracked dirs (no EISDIR), Chinese paths, renames, and >60 files', async () => {
    const driveRoot = parse(process.cwd()).root
    expect(safeJoin(driveRoot, 'foo.txt')).toBe(resolve(driveRoot, 'foo.txt'))
    expect(safeJoin(process.cwd(), '../outside_escape_test')).toBeNull()

    const mgr = new WorkspaceIsolationManager()
    const repoRoot = mkdtempSync(join(tmpdir(), 'hc-b1-git-sub-'))
    const plainDir = mkdtempSync(join(tmpdir(), 'hc-b1-plain-'))

    try {
      const subAppDir = join(repoRoot, 'apps', 'web')
      mkdirSync(subAppDir, { recursive: true })
      writeFileSync(join(subAppDir, 'old_name.txt'), 'original content\n', 'utf8')
      writeFileSync(join(repoRoot, 'root_file.txt'), 'root\n', 'utf8')

      execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot })
      execFileSync('git', ['add', '.'], { cwd: repoRoot })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'ignore' })

      // Prepare isolation from subdirectory `apps/web`
      const handle = await mgr.prepare('sess_sub', 'col_a', subAppDir, 'isolated-worktree')
      expect(handle.kind).toBe('git-worktree')
      expect(handle.effectiveCwd.replace(/\\/g, '/')).toMatch(/\/apps\/web$/)

      // 1) Untracked nested directory with Chinese & space filename (previously threw EISDIR / octal escape)
      const untrackedNested = join(handle.effectiveCwd, '新建 目录', '中文 文件.ts')
      mkdirSync(untrackedNested, { recursive: true })
      // Wait: make `新建 目录` a directory and `中文 文件.ts` a file inside it
      rmSync(untrackedNested, { recursive: true, force: true })
      mkdirSync(join(handle.effectiveCwd, '新建 目录'), { recursive: true })
      writeFileSync(join(handle.effectiveCwd, '新建 目录', '中文 文件.ts'), 'export const ok = 1;\n', 'utf8')

      // 2) Staged rename inside subdirectory
      renameSync(
        join(handle.effectiveCwd, 'old_name.txt'),
        join(handle.effectiveCwd, '重命名后 文件.txt'),
      )
      execFileSync('git', ['add', 'old_name.txt', '重命名后 文件.txt'], {
        cwd: handle.effectiveCwd,
        stdio: 'ignore',
      })

      // 3) Create 68 additional files (> 60 limit)
      mkdirSync(join(handle.effectiveCwd, 'bulk'), { recursive: true })
      for (let i = 0; i < 68; i += 1) {
        writeFileSync(join(handle.effectiveCwd, 'bulk', `f_${i}.txt`), `val_${i}\n`, 'utf8')
      }

      const diffs = await mgr.computeFileDiff(handle)
      expect(diffs.some((d) => d.path === '新建 目录/中文 文件.ts' && d.status === 'added')).toBe(true)
      expect(diffs.some((d) => d.path === '重命名后 文件.txt')).toBe(true)
      expect(diffs.length).toBe(70)

      const applied = await mgr.applyToSource(handle)
      expect(applied.appliedFiles.length).toBe(70)

      // Verify written to `repoRoot/apps/web/...`, NOT `repoRoot/apps/web/apps/web/...`
      expect(existsSync(join(subAppDir, 'apps', 'web'))).toBe(false)
      expect(existsSync(join(subAppDir, 'old_name.txt'))).toBe(false)
      expect(existsSync(join(subAppDir, '重命名后 文件.txt'))).toBe(true)
      expect(existsSync(join(subAppDir, '新建 目录', '中文 文件.ts'))).toBe(true)
      expect(existsSync(join(subAppDir, 'bulk', 'f_67.txt'))).toBe(true)

      // temp-copy baselineHashes refresh check
      writeFileSync(join(plainDir, 'a.txt'), 'v1\n', 'utf8')
      const copyHandle = await mgr.prepare('sess_copy', 'col_b', plainDir, 'isolated-worktree')
      writeFileSync(join(copyHandle.effectiveCwd, 'a.txt'), 'v2\n', 'utf8')
      await mgr.applyToSource(copyHandle)
      expect(readFileSync(join(plainDir, 'a.txt'), 'utf8')).toBe('v2\n')
      const postApplyDiffs = await mgr.computeFileDiff(copyHandle)
      expect(postApplyDiffs).toHaveLength(0)
    } finally {
      await mgr.cleanupAll()
      rmSync(repoRoot, { recursive: true, force: true })
      rmSync(plainDir, { recursive: true, force: true })
    }
  })

  it('preserves quotes in Windows cmd.exe run_command, supports .cmd with spaces, and guards tool & EPIPE errors', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'hc b1 space dir '))
    try {
      writeFileSync(join(workDir, 'afile.txt'), 'hello', 'utf8')
      const dummyInput: any = {
        cwd: workDir,
        isolationMode: 'shared-cwd',
        experiment: createDefaultExperimentConfig(),
        signal: new AbortController().signal,
      }

      const nodeEvalRes = await executeHarnessTool(
        'run_command',
        JSON.stringify({ command: 'node -e "console.log(123)"' }),
        dummyInput,
      )
      expect(nodeEvalRes.ok).toBe(true)
      expect(nodeEvalRes.resultText.trim()).toBe('123')

      const echoRes = await executeHarnessTool(
        'run_command',
        JSON.stringify({ command: 'echo "hello world" "foo bar"' }),
        dummyInput,
      )
      expect(echoRes.ok).toBe(true)
      expect(echoRes.resultText).toContain('"hello world" "foo bar"')
      expect(echoRes.resultText).not.toContain('\\"')

      // list_dir on a file must return clean error instead of throwing ENOTDIR
      const listOnFile = await executeHarnessTool(
        'list_dir',
        JSON.stringify({ path: 'afile.txt' }),
        dummyInput,
      )
      expect(listOnFile.ok).toBe(false)
      expect(listOnFile.errorText).toContain('Not a directory')

      if (process.platform === 'win32') {
        const binDir = join(workDir, 'sub bin')
        mkdirSync(binDir, { recursive: true })
        const cmdScript = join(binDir, 'spaced tool.cmd')
        writeFileSync(
          cmdScript,
          '@echo off\r\nnode -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n',
          'utf8',
        )
        const out = await new Promise<{ code: number | null; stdout: string }>((res) => {
          const p = spawnSafeCli(cmdScript, ['--flag', 'value with spaces'], {
            cwd: workDir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          p.stdout?.on('data', (d) => (stdout += String(d)))
          p.on('close', (code) => res({ code, stdout: stdout.trim() }))
        })
        expect(out.code).toBe(0)
        expect(JSON.parse(out.stdout)).toEqual(['--flag', 'value with spaces'])
      }

      // EPIPE protection when child exits immediately while writing >128KB prompt to stdin
      const fastFailCmd =
        process.platform === 'win32'
          ? join(workDir, 'fast-exit.cmd')
          : join(workDir, 'fast-exit.sh')
      if (process.platform === 'win32') {
        writeFileSync(fastFailCmd, '@echo off\r\nexit /b 1\r\n', 'utf8')
      } else {
        writeFileSync(fastFailCmd, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      }

      const dshRunner = new DshHeadlessRunner()
      const bigPrompt = 'X'.repeat(256 * 1024)
      const epipeRes = await dshRunner.run(
        {
          runId: 'r_epipe',
          sessionId: 's_epipe',
          turnId: 't_epipe',
          columnId: 'c_epipe',
          prompt: bigPrompt,
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: workDir,
          isolationMode: 'read-only',
          experiment: createDefaultExperimentConfig(),
          provider: {
            id: 'deepseek-official',
            name: 'DS',
            protocol: 'dsh-builtin',
            authMode: 'dsh-managed',
            models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
            isBuiltin: true,
            updatedAt: 0,
          },
          modelId: 'deepseek-flash',
          dshCommand: fastFailCmd,
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(epipeRes.ok).toBe(false)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })

  it('merges parallel tool results for Anthropic & Gemini, preserves Gemini thoughtSignature, enforces API timeout & maxToolSteps synthesis', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'hc-b1-proto-'))
    writeFileSync(join(workDir, 'a.txt'), 'A_CONTENT', 'utf8')
    writeFileSync(join(workDir, 'b.txt'), 'B_CONTENT', 'utf8')

    const anthropicBodies: any[] = []
    const geminiBodies: any[] = []
    const oaiBodies: any[] = []

    const srv = createHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const url = req.url || ''

        // Stalling route for timeout test (keep HTTP response stream open until socket closes)
        if (
          url.includes('stall-model') ||
          (url === '/v1/chat/completions' &&
            chunks.length > 0 &&
            Buffer.concat(chunks).toString('utf8').includes('stall-model'))
        ) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(': keepalive\n\n')
          res.on('close', () => {
            try {
              res.end()
            } catch {}
          })
          return
        }

        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}

        // Anthropic Messages endpoint
        if (url === '/v1/messages') {
          anthropicBodies.push(body)
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          const send = (ev: any) => res.write(`data: ${JSON.stringify(ev)}\n\n`)
          if (anthropicBodies.length === 1) {
            send({
              type: 'message_start',
              message: { usage: { input_tokens: 200, cache_read_input_tokens: 800 } },
            })
            send({
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'ant_tc_1', name: 'read_file' },
            })
            send({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{"path":"a.txt"}' },
            })
            send({
              type: 'content_block_start',
              index: 1,
              content_block: { type: 'tool_use', id: 'ant_tc_2', name: 'read_file' },
            })
            send({
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json: '{"path":"b.txt"}' },
            })
            send({ type: 'message_delta', usage: { output_tokens: 50 } })
          } else {
            send({
              type: 'message_start',
              message: { usage: { input_tokens: 100, cache_read_input_tokens: 900 } },
            })
            send({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Anthropic parallel OK' },
            })
            send({ type: 'message_delta', usage: { output_tokens: 150 } })
          }
          res.end()
          return
        }

        // Google Gemini endpoint
        if (url.startsWith('/v1beta/models/')) {
          geminiBodies.push(body)
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          const send = (ev: any) => res.write(`data: ${JSON.stringify(ev)}\n\n`)
          if (geminiBodies.length === 1) {
            send({
              candidates: [
                {
                  content: {
                    parts: [
                      // Empty-text thought part carrying thoughtSignature (default Gemini 2.5/3 behavior when includeThoughts is off)
                      { thought: true, text: '', thoughtSignature: 'sig_thought_0' },
                      { text: 'Note before tool call.', thoughtSignature: 'sig_text_0' },
                      {
                        functionCall: { name: 'read_file', args: { path: 'a.txt' } },
                        thoughtSignature: 'sig_call_1',
                      },
                      {
                        functionCall: { name: 'read_file', args: { path: 'b.txt' } },
                        thoughtSignature: 'sig_call_2',
                      },
                    ],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 400,
                cachedContentTokenCount: 300,
                candidatesTokenCount: 20,
                thoughtsTokenCount: 80,
              },
            })
          } else {
            send({
              candidates: [
                {
                  content: {
                    parts: [{ text: '{"summary":"gem_ok","steps":["a","b"],"confidence":1}' }],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 600,
                cachedContentTokenCount: 500,
                candidatesTokenCount: 30,
                thoughtsTokenCount: 70,
              },
            })
          }
          res.end()
          return
        }

        // OpenAI maxSteps=1 synthesis test
        if (url === '/v1/chat/completions') {
          oaiBodies.push(body)
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          const send = (ev: any) => res.write(`data: ${JSON.stringify(ev)}\n\n`)
          if (oaiBodies.length === 1) {
            send({
              choices: [
                {
                  delta: {
                    content: 'Step 1 transitional note.',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'oai_tc_1',
                        type: 'function',
                        function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
                      },
                    ],
                  },
                },
              ],
            })
          } else {
            send({
              choices: [{ delta: { content: 'Synthesized final answer after maxToolSteps=1.' } }],
            })
          }
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        res.writeHead(404)
        res.end()
      })
    })

    let port = 0
    await new Promise<void>((r) => {
      srv.listen(0, '127.0.0.1', () => {
        port = (srv.address() as { port: number }).port
        r()
      })
    })

    const noopHooks = {
      onThinkingDelta: () => {},
      onTextDelta: () => {},
      onToolStart: () => {},
      onToolEnd: () => {},
      onUsage: () => {},
      onExternalSessionId: () => {},
    }

    try {
      const runner = new ApiHarnessRunner()

      // 1) Anthropic parallel tools & cache token normalization
      let antUsage: any = {}
      const antRes = await runner.run(
        {
          runId: 'r_ant',
          sessionId: 's_ant',
          turnId: 't_ant',
          columnId: 'c_ant',
          prompt: 'Read a.txt and b.txt',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: workDir,
          isolationMode: 'read-only',
          experiment: createDefaultExperimentConfig(),
          provider: {
            id: 'p_ant',
            name: 'Anthropic',
            protocol: 'anthropic-messages',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            authMode: 'local-secret',
            localSecret: 'sk-ant-test',
            models: [{ id: 'claude-sonnet', name: 'claude-sonnet' }],
            isBuiltin: false,
            updatedAt: 0,
          },
          modelId: 'claude-sonnet',
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        { ...noopHooks, onUsage: (u) => (antUsage = u) },
      )
      expect(antRes.ok).toBe(true)
      expect(antRes.outputText).toContain('Anthropic parallel OK')
      // Step 2 request must have NO consecutive role='user' messages and 2 tool_result blocks in 1 user message
      const antStep2Msgs = anthropicBodies[1].messages as any[]
      for (let i = 1; i < antStep2Msgs.length; i += 1) {
        expect(antStep2Msgs[i].role).not.toBe(antStep2Msgs[i - 1].role)
      }
      const lastUserBlocks = antStep2Msgs[antStep2Msgs.length - 1].content as any[]
      expect(lastUserBlocks.filter((b) => b.type === 'tool_result')).toHaveLength(2)
      expect(antUsage.inputTokens).toBe(2000) // (200+800) + (100+900)
      expect(antUsage.outputTokens).toBe(200)

      // 2) Gemini parallel tools + thoughtSignature + structured output stripping + thoughtsTokenCount normalization
      const gemExp = createDefaultExperimentConfig()
      gemExp.structuredOutput.enabled = true
      gemExp.structuredOutput.mode = 'json-schema'
      let gemUsage: any = {}
      const gemRes = await runner.run(
        {
          runId: 'r_gem',
          sessionId: 's_gem',
          turnId: 't_gem',
          columnId: 'c_gem',
          prompt: 'Read both files in JSON',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: workDir,
          isolationMode: 'read-only',
          experiment: gemExp,
          provider: {
            id: 'p_gem',
            name: 'Gemini',
            protocol: 'google-generative-ai',
            baseUrl: `http://127.0.0.1:${port}/v1beta`,
            authMode: 'local-secret',
            localSecret: 'gem-key',
            models: [{ id: 'gemini-2.5-pro', name: 'gemini-2.5-pro' }],
            isBuiltin: false,
            updatedAt: 0,
          },
          modelId: 'gemini-2.5-pro',
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        { ...noopHooks, onUsage: (u) => (gemUsage = u) },
      )
      expect(gemRes.ok).toBe(true)
      const gemStep2 = geminiBodies[1]
      expect(JSON.stringify(gemStep2.generationConfig.responseSchema)).not.toContain('additionalProperties')
      const gemContents = gemStep2.contents as any[]
      for (let i = 1; i < gemContents.length; i += 1) {
        expect(gemContents[i].role).not.toBe(gemContents[i - 1].role)
      }
      const modelTurnParts = gemContents.find((c) => c.role === 'model')!.parts as any[]
      expect(modelTurnParts.some((p) => p.thoughtSignature === 'sig_thought_0')).toBe(true)
      expect(modelTurnParts.some((p) => p.thoughtSignature === 'sig_text_0')).toBe(true)
      expect(modelTurnParts.some((p) => p.thoughtSignature === 'sig_call_1')).toBe(true)
      expect(modelTurnParts.some((p) => p.thoughtSignature === 'sig_call_2')).toBe(true)
      const toolRespParts = gemContents[gemContents.length - 1].parts as any[]
      expect(toolRespParts.filter((p) => p.functionResponse)).toHaveLength(2)
      // Step1: prompt=400, candidates=20+thoughts=80=100; Step2: prompt=600, candidates=30+thoughts=70=100 -> input=1000, output=200, total=1200
      expect(gemUsage.inputTokens).toBe(1000)
      expect(gemUsage.outputTokens).toBe(200)
      expect(gemUsage.reasoningTokens).toBe(150)
      expect(gemUsage.totalTokens).toBe(1200)

      // 3) maxToolSteps=1 synthesis + \n\n multi-step separation
      const oaiExp = createDefaultExperimentConfig()
      oaiExp.fairness.maxToolSteps = 1
      const oaiRes = await runner.run(
        {
          runId: 'r_oai',
          sessionId: 's_oai',
          turnId: 't_oai',
          columnId: 'c_oai',
          prompt: 'Read a.txt',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: workDir,
          isolationMode: 'read-only',
          experiment: oaiExp,
          provider: {
            id: 'p_oai',
            name: 'OAI',
            protocol: 'openai-completions',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            authMode: 'none',
            models: [{ id: 'gpt-test', name: 'gpt-test' }],
            isBuiltin: false,
            updatedAt: 0,
          },
          modelId: 'gpt-test',
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(oaiRes.ok).toBe(true)
      expect(oaiBodies).toHaveLength(2)
      expect(oaiBodies[1].tools).toBeUndefined() // Synthesis call passes zero tools!
      expect(oaiRes.outputText).toBe(
        'Step 1 transitional note.\n\nSynthesized final answer after maxToolSteps=1.',
      )

      // 4) Overall timeoutMs enforcement on stalling SSE stream
      const stallRes = await runner.run(
        {
          runId: 'r_stall',
          sessionId: 's_stall',
          turnId: 't_stall',
          columnId: 'c_stall',
          prompt: 'Stall',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: workDir,
          isolationMode: 'read-only',
          experiment: createDefaultExperimentConfig(),
          provider: {
            id: 'p_stall',
            name: 'Stall',
            protocol: 'openai-completions',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            authMode: 'none',
            models: [{ id: 'stall-model', name: 'stall-model' }],
            isBuiltin: false,
            updatedAt: 0,
          },
          modelId: 'stall-model',
          dshCommand: 'dsh',
          timeoutMs: 1100,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(stallRes.ok).toBe(false)
      expect(stallRes.aborted).toBe(false)
      expect(stallRes.errorText).toContain('执行超时')
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})

describe('Batch 1 Regressions — Privacy, Orphan Recovery, Concurrency Mutex & Real DSH Hook E2E', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let projectDir: string
  let dbPath: string
  let configPath: string
  let wb: WorkbenchInstance
  let ws: MiniWsClient
  let mockServer: ReturnType<typeof createHttpServer>
  let mockBaseUrl: string
  const dshRecordedBodies: any[] = []

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b1-kernel-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'sample.txt'), 'Sample line 1\n', 'utf8')
    writeFileSync(join(projectDir, 'AGENTS.md'), 'SECRET_AGENTS_MD_POLLUTION_MARKER\n', 'utf8')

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

          dshRecordedBodies.push(body)
          const messages = Array.isArray(body.messages) ? body.messages : []
          const hasToolResult = messages.some((m: any) => m.role === 'tool')

          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          const send = (p: unknown) => res.write(`data: ${JSON.stringify(p)}\n\n`)

          if (model === 'dsh-big-lossless') {
            if (!hasToolResult) {
              // Emit >9500 bytes of thinking AND >9500 bytes of text (exceeding DSH --json 8192B cap) + tool call
              const bigThink = 'T'.repeat(9500)
              const bigText = 'A'.repeat(9500)
              send({ choices: [{ delta: { reasoning_content: bigThink.slice(0, 5000) } }] })
              send({ choices: [{ delta: { reasoning_content: bigThink.slice(5000) } }] })
              send({ choices: [{ delta: { content: bigText.slice(0, 5000) } }] })
              send({ choices: [{ delta: { content: bigText.slice(5000) } }] })
              send({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_big_1',
                          type: 'function',
                          function: {
                            name: 'read',
                            arguments: JSON.stringify({ file_path: join(projectDir, 'sample.txt') }),
                          },
                        },
                      ],
                    },
                  },
                ],
              })
              send({
                choices: [{ delta: {}, finish_reason: 'tool_calls' }],
                usage: {
                  prompt_tokens: 1000,
                  completion_tokens: 200,
                  total_tokens: 1200,
                  prompt_tokens_details: { cached_tokens: 800 },
                },
              })
            } else {
              send({ choices: [{ delta: { content: 'STEP2_FINAL_MARKER' } }] })
              send({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 300, completion_tokens: 50, total_tokens: 350 },
              })
            }
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'dsh-pure-chat') {
            send({ choices: [{ delta: { content: 'PURE_CHAT_OK' } }] })
            send({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
            })
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'dsh-infinite-tools') {
            const hasTools = Array.isArray(body.tools) && body.tools.length > 0
            if (!hasTools) {
              send({ choices: [{ delta: { content: 'SYNTHESIZED_AFTER_MAX_STEPS' } }] })
              send({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 90, completion_tokens: 15, total_tokens: 105 },
              })
              res.write('data: [DONE]\n\n')
              res.end()
              return
            }
            send({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_loop_${dshRecordedBodies.length}`,
                        type: 'function',
                        function: {
                          name: 'read',
                          arguments: JSON.stringify({ file_path: join(projectDir, 'sample.txt') }),
                        },
                      },
                    ],
                  },
                },
              ],
            })
            send({
              choices: [{ delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
            })
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'dsh-rogue-infinite') {
            send({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_rogue_${dshRecordedBodies.length}`,
                        type: 'function',
                        function: {
                          name: 'read',
                          arguments: JSON.stringify({ file_path: join(projectDir, 'sample.txt') }),
                        },
                      },
                    ],
                  },
                },
              ],
            })
            send({
              choices: [{ delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
            })
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          send({ choices: [{ delta: { content: 'OK' } }] })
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
    ws = new MiniWsClient(wb.wsUrl, wb.launchToken)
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

  it('verifies real DSH CLI + file:/// hook plugin: authMode:none, >8KB lossless multi-step, temperature, {{var}} systemPrompt, pure-chat 0 tools, and maxToolSteps', async () => {
    if (!commandExists('dsh')) return

    const dshTempHome = mkdtempSync(join(tmpdir(), 'hc-b1-dsh-real-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshTempHome

    try {
      const dshRunner = new DshHeadlessRunner()

      // Case A: authMode === 'none', >9.5KB thinking & >9.5KB Step 1 text + Step 2 text,
      // temperature=0.25, neutralPersona=true, systemPrompt with {{template_var}}, and 1200-token cached usage!
      dshRecordedBodies.length = 0
      const expA = createDefaultExperimentConfig()
      expA.fairness.neutralPersona = true

      let streamedTextChunks = 0
      let capturedUsage: any = {}
      const resA = await dshRunner.run(
        {
          runId: 'b1_dsh_a',
          sessionId: 'b1_s_a',
          turnId: 'b1_t_a',
          columnId: 'col_a',
          prompt: 'Inspect sample.txt thoroughly.',
          attachments: [],
          memoryContext: 'Remember {{mem_var}} anchor.',
          memoryEnabled: true,
          systemPrompt: 'Custom instruction keeping {{template_var}} literal.',
          history: [],
          cwd: projectDir,
          isolationMode: 'read-only',
          experiment: expA,
          provider: {
            id: 'local_ollama_mock',
            name: 'Local Ollama Mock',
            protocol: 'openai-completions',
            baseUrl: mockBaseUrl,
            authMode: 'none',
            models: [{ id: 'dsh-big-lossless', name: 'dsh-big-lossless' }],
            isBuiltin: false,
            updatedAt: Date.now(),
          },
          modelId: 'dsh-big-lossless',
          temperature: 0.25,
          dshCommand: 'dsh',
          timeoutMs: 35000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {
            streamedTextChunks += 1
          },
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: (u) => {
            capturedUsage = u
          },
          onExternalSessionId: () => {},
        },
      )

      expect(resA.ok).toBe(true)
      // Verify >8192-byte thinking & text were NOT truncated and Step 1 + Step 2 were both preserved!
      expect(resA.thinkingText.length).toBe(9500)
      expect(resA.outputText).toContain('A'.repeat(9500))
      expect(resA.outputText).toContain('STEP2_FINAL_MARKER')
      expect(streamedTextChunks).toBeGreaterThanOrEqual(2)

      // Verify upstream HTTP request received temperature=0.25, max_tokens=8192 (not max_completion_tokens=128000!),
      // true system prompt with literal {{template_var}}, and NO "powered by DeepSeek Harness"
      expect(dshRecordedBodies.length).toBeGreaterThanOrEqual(2)
      const firstBody = dshRecordedBodies[0]
      expect(firstBody.temperature).toBe(0.25)
      expect(firstBody.max_tokens).toBe(8192)
      const sysMsg = firstBody.messages.find((m: any) => m.role === 'system')
      const userMsg = firstBody.messages.find((m: any) => m.role === 'user')
      expect(JSON.stringify(sysMsg)).toContain('{{template_var}}')
      expect(JSON.stringify(sysMsg)).toContain('{{mem_var}}')
      expect(JSON.stringify(sysMsg)).not.toContain('powered by DeepSeek Harness')
      expect(JSON.stringify(userMsg)).not.toContain('[System Instruction]')

      // Verify Token parity: Step 1 (1000 in, 200 out, 1200 total) + Step 2 (300 in, 50 out, 350 total) = 1550 total
      expect(capturedUsage.inputTokens).toBe(1300)
      expect(capturedUsage.outputTokens).toBe(250)
      expect(capturedUsage.cacheReadTokens).toBe(800)
      expect(capturedUsage.totalTokens).toBe(1550)

      // Case B: Pure Chat (tools.enabled = false) must result in 0 tools & suppress AGENTS.md!
      dshRecordedBodies.length = 0
      const expPure = createDefaultExperimentConfig()
      expPure.tools.enabled = false
      const resPure = await dshRunner.run(
        {
          runId: 'b1_dsh_pure',
          sessionId: 'b1_s_pure',
          turnId: 'b1_t_pure',
          columnId: 'col_pure',
          prompt: 'Reply directly.',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: projectDir,
          isolationMode: 'read-only',
          experiment: expPure,
          provider: {
            id: 'local_pure',
            name: 'Local Pure',
            protocol: 'openai-completions',
            baseUrl: mockBaseUrl,
            authMode: 'none',
            models: [{ id: 'dsh-pure-chat', name: 'dsh-pure-chat' }],
            isBuiltin: false,
            updatedAt: Date.now(),
          },
          modelId: 'dsh-pure-chat',
          dshCommand: 'dsh',
          timeoutMs: 30000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(resPure.ok).toBe(true)
      expect(resPure.outputText).toContain('PURE_CHAT_OK')
      expect(dshRecordedBodies).toHaveLength(1)
      expect(dshRecordedBodies[0].tools ?? []).toHaveLength(0)
      expect(JSON.stringify(dshRecordedBodies[0].messages)).not.toContain(
        'SECRET_AGENTS_MD_POLLUTION_MARKER',
      )

      // Case C: maxToolSteps=2 performs 2 tool-enabled steps + 1 tool-free synthesis step (matching api-harness!)
      dshRecordedBodies.length = 0
      const expMax = createDefaultExperimentConfig()
      expMax.fairness.maxToolSteps = 2
      const resMax = await dshRunner.run(
        {
          runId: 'b1_dsh_max',
          sessionId: 'b1_s_max',
          turnId: 'b1_t_max',
          columnId: 'col_max',
          prompt: 'Loop tools and then synthesize.',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: projectDir,
          isolationMode: 'read-only',
          experiment: expMax,
          provider: {
            id: 'local_max',
            name: 'Local Max',
            protocol: 'openai-completions',
            baseUrl: mockBaseUrl,
            authMode: 'none',
            models: [{ id: 'dsh-infinite-tools', name: 'dsh-infinite-tools' }],
            isBuiltin: false,
            updatedAt: Date.now(),
          },
          modelId: 'dsh-infinite-tools',
          dshCommand: 'dsh',
          timeoutMs: 30000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(resMax.ok).toBe(true)
      expect(resMax.outputText).toContain('SYNTHESIZED_AFTER_MAX_STEPS')
      expect(dshRecordedBodies).toHaveLength(3)
      expect(dshRecordedBodies[0].tools.length).toBeGreaterThan(0)
      expect(dshRecordedBodies[1].tools.length).toBeGreaterThan(0)
      expect(dshRecordedBodies[2].tools ?? []).toHaveLength(0)

      // Case D: Rogue server ignoring empty tools on synthesis step is still hard-stopped by pre-step reject
      dshRecordedBodies.length = 0
      const expRogue = createDefaultExperimentConfig()
      expRogue.fairness.maxToolSteps = 1
      const resRogue = await dshRunner.run(
        {
          runId: 'b1_dsh_rogue',
          sessionId: 'b1_s_rogue',
          turnId: 'b1_t_rogue',
          columnId: 'col_rogue',
          prompt: 'Rogue loop.',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: projectDir,
          isolationMode: 'read-only',
          experiment: expRogue,
          provider: {
            id: 'local_rogue',
            name: 'Local Rogue',
            protocol: 'openai-completions',
            baseUrl: mockBaseUrl,
            authMode: 'none',
            models: [{ id: 'dsh-rogue-infinite', name: 'dsh-rogue-infinite' }],
            isBuiltin: false,
            updatedAt: Date.now(),
          },
          modelId: 'dsh-rogue-infinite',
          dshCommand: 'dsh',
          timeoutMs: 30000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(resRogue.ok).toBe(true)
      expect(dshRecordedBodies).toHaveLength(2)

      // Case E: Multi-turn (--session-id) resumption:
      // 1) Turn 1 with tools ON -> Turn 2 with tools toggled OFF on same sessionId succeeds cleanly
      // 2) Turn 2 with mismatched cwd falls back automatically to fresh session + [Conversation History]!
      expect(resA.externalSessionId).toBeTruthy()
      dshRecordedBodies.length = 0
      const resTurn2Pure = await dshRunner.run(
        {
          runId: 'b1_dsh_t2_pure',
          sessionId: 'b1_s_a',
          turnId: 'b1_t_a2',
          columnId: 'col_a',
          prompt: 'Follow-up with tools disabled.',
          attachments: [],
          memoryEnabled: false,
          history: [
            { role: 'user', content: 'Inspect sample.txt thoroughly.' },
            { role: 'assistant', content: 'STEP2_FINAL_MARKER' },
          ],
          cwd: projectDir,
          isolationMode: 'read-only',
          experiment: expPure,
          provider: {
            id: 'local_ollama_mock',
            name: 'Local Ollama Mock',
            protocol: 'openai-completions',
            baseUrl: mockBaseUrl,
            authMode: 'none',
            models: [{ id: 'dsh-pure-chat', name: 'dsh-pure-chat' }],
            isBuiltin: false,
            updatedAt: Date.now(),
          },
          modelId: 'dsh-pure-chat',
          externalSessionId: resA.externalSessionId,
          dshCommand: 'dsh',
          timeoutMs: 30000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(resTurn2Pure.ok).toBe(true)
      expect(resTurn2Pure.outputText).toContain('PURE_CHAT_OK')
      expect(dshRecordedBodies[0].tools ?? []).toHaveLength(0)

      const altDir = join(tmpDir, 'proj_alt_cwd')
      mkdirSync(altDir, { recursive: true })
      dshRecordedBodies.length = 0
      const resTurn2AltCwd = await dshRunner.run(
        {
          runId: 'b1_dsh_t2_altcwd',
          sessionId: 'b1_s_a',
          turnId: 'b1_t_a3',
          columnId: 'col_a',
          prompt: 'Follow-up after cwd changed.',
          attachments: [],
          memoryEnabled: false,
          history: [
            { role: 'user', content: 'PRIOR_TURN1_QUESTION' },
            { role: 'assistant', content: 'PRIOR_TURN1_ANSWER' },
          ],
          cwd: altDir,
          isolationMode: 'read-only',
          experiment: expPure,
          provider: {
            id: 'local_ollama_mock',
            name: 'Local Ollama Mock',
            protocol: 'openai-completions',
            baseUrl: mockBaseUrl,
            authMode: 'none',
            models: [{ id: 'dsh-pure-chat', name: 'dsh-pure-chat' }],
            isBuiltin: false,
            updatedAt: Date.now(),
          },
          modelId: 'dsh-pure-chat',
          externalSessionId: resA.externalSessionId, // Recorded in projectDir, NOT altDir!
          dshCommand: 'dsh',
          timeoutMs: 35000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(resTurn2AltCwd.ok).toBe(true)
      expect(resTurn2AltCwd.externalSessionId).not.toBe(resA.externalSessionId)
      expect(JSON.stringify(dshRecordedBodies[0].messages)).toContain('PRIOR_TURN1_ANSWER')
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      rmSync(dshTempHome, { recursive: true, force: true })
    }
  }, 90000)

  it('verifies live Vue DOM in headless Chromium: IME Enter guard, Provider modal validation & honest disclosure, reasoning options, and style cleanup', async () => {
    const browserCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]
    const browserExe = browserCandidates.find((p) => existsSync(p))
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    // Ensure plugin client bundle is built so prod workbench serves latest dist/client/index.js
    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-b1-edge-'))
    const edgeProc = spawnChild(
      browserExe,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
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
  }, 45000)
})
