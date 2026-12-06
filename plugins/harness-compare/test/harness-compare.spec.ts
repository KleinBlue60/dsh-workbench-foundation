import { execFileSync } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { commandExists, createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'
import { WorkspaceIsolationManager } from '../src/server/isolation.js'
import {
  buildDshArgs,
  buildPatchYaml,
  DshHeadlessRunner,
  parseDshNdjsonLine,
} from '../src/server/runners/dsh-headless.js'
import {
  classifyToolFailure,
  computeLineDiff,
  computeRunMetrics,
  detectRepeatToolLoop,
  validateStructuredOutput,
} from '../src/server/telemetry.js'
import { createDefaultExperimentConfig, type TimelineStep } from '../src/server/types.js'

class TestWsClient {
  private ws: WebSocket
  private seq = 0
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  public frames: ServerToClientFrame[] = []
  private frameWaiters: Array<(frame: ServerToClientFrame) => void> = []

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.addEventListener('message', (evt) => {
      const frame = JSON.parse(String(evt.data)) as ServerToClientFrame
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
      this.ws.addEventListener('open', () => resolveOpen(), { once: true })
      this.ws.addEventListener('error', () => rejectOpen(new Error('WS error')), { once: true })
    })
  }

  async waitForFrame(
    predicate: (f: ServerToClientFrame) => boolean,
    timeoutMs = 8000,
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

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `hc_test_${++this.seq}`
    return await new Promise<T>((resolveRpc, rejectRpc) => {
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('Harness Compare Unit Tests', () => {
  it('classifies all 8 tool failure categories and detects repeat loops', () => {
    expect(classifyToolFailure({ ok: true })).toBe('none')
    expect(classifyToolFailure({ ok: false, aborted: true })).toBe('aborted')
    expect(classifyToolFailure({ ok: false, isRepeatLoop: true })).toBe('repeat_loop')
    expect(classifyToolFailure({ ok: false, errorText: 'Schema error: invalid JSON arguments' })).toBe(
      'schema_error',
    )
    expect(
      classifyToolFailure({ ok: false, errorText: 'Permission denied: read-only isolation mode' }),
    ).toBe('permission_denied')
    expect(classifyToolFailure({ ok: false, errorText: 'Command timed out after 30000ms' })).toBe(
      'timeout',
    )
    expect(classifyToolFailure({ ok: false, errorText: 'HTTP 429 rate limit exceeded' })).toBe(
      'provider_error',
    )
    expect(
      classifyToolFailure({
        ok: false,
        errorText: '[MISSING_CREDENTIAL] llm-deepseek: no API key',
      }),
    ).toBe('provider_error')
    expect(classifyToolFailure({ ok: false, exitCode: 2, errorText: 'File not found' })).toBe(
      'exec_error',
    )

    const prior: Array<{ toolName?: string; argsJson?: string }> = [
      { toolName: 'read_file', argsJson: '{"path":"a.ts","startLine":1}' },
      { toolName: 'read_file', argsJson: '{"startLine":1,"path":"a.ts"}' },
    ]
    expect(
      detectRepeatToolLoop(prior, 'read_file', '{"path":"a.ts","startLine":1}'),
    ).toBe(true)
    expect(detectRepeatToolLoop(prior, 'list_dir', '{"path":"."}')).toBe(false)
  })

  it('computes run metrics and line diffs accurately', () => {
    const steps: TimelineStep[] = [
      {
        id: 's1',
        runId: 'r1',
        seq: 1,
        kind: 'tool_call',
        toolName: 'read_file',
        ok: true,
        failureCategory: 'none',
        durationMs: 25,
        createdAt: 1000,
      },
      {
        id: 's2',
        runId: 'r1',
        seq: 2,
        kind: 'tool_call',
        toolName: 'write_file',
        ok: false,
        failureCategory: 'permission_denied',
        durationMs: 5,
        createdAt: 1030,
      },
    ]

    const metrics = computeRunMetrics({
      startedAt: 1000,
      finishedAt: 3000,
      firstTokenAt: 1250,
      inputTokens: 120,
      outputTokens: 80,
      reasoningTokens: 20,
      cacheReadTokens: 10,
      thinkingChars: 42,
      outputChars: 150,
      steps,
    })

    expect(metrics.ttftMs).toBe(250)
    expect(metrics.durationMs).toBe(2000)
    // outputTokens (80) already includes reasoningTokens (20): 80 tok / 2s = 40 tok/s, total = 200
    expect(metrics.tokensPerSec).toBe(40)
    expect(metrics.totalTokens).toBe(200)
    expect(metrics.toolCallsTotal).toBe(2)
    expect(metrics.toolCallsFailed).toBe(1)
    expect(metrics.toolFailureRate).toBe(50)
    expect(metrics.failureBreakdown.permission_denied).toBe(1)

    const diff = computeLineDiff('a\nb\nc', 'a\nb2\nc\nd', 'A', 'B')
    expect(diff.additions).toBe(2)
    expect(diff.deletions).toBe(1)
    expect(diff.unchanged).toBe(2)
  })

  it('builds secret-free DSH patch YAML, orders --patch before --json, and parses NDJSON', () => {
    const args = buildDshArgs({
      patchFile: '/tmp/patch.yml',
      permissionMode: 'read-only',
      externalSessionId: 'ses_abc',
    })
    expect(args.indexOf('--patch')).toBeGreaterThan(-1)
    expect(args.indexOf('--patch')).toBeLessThan(args.indexOf('--json'))
    expect(args.indexOf('--patch')).toBeLessThan(args.indexOf('--permission-mode'))
    expect(args[args.length - 1]).toBe('-')

    const exp = createDefaultExperimentConfig()
    exp.tools.enabled = false
    exp.fairness.neutralPersona = true

    const patchYaml = buildPatchYaml({
      provider: {
        id: 'custom_1',
        name: 'My Custom',
        protocol: 'openai-completions',
        baseUrl: 'https://example.com/v1',
        authMode: 'local-secret',
        localSecret: 'sk-super-secret-value-12345',
        models: [{ id: 'm1', name: 'm1' }],
        isBuiltin: false,
        updatedAt: 0,
      },
      modelId: 'm1',
      reasoningEffort: 'high',
      experiment: exp,
    })

    expect(patchYaml).not.toContain('sk-super-secret-value-12345')
    expect(patchYaml).toContain('HC_RUN_API_KEY')
    expect(patchYaml).toContain('agent-default-model')
    expect(patchYaml).toContain('tool-fs')
    expect(patchYaml).toContain('disabled: true')
    expect(patchYaml).toContain('You are a coding agent.')

    const groupExp = createDefaultExperimentConfig()
    groupExp.tools.shell = false
    groupExp.tools.web = false
    groupExp.tools.planning = false
    groupExp.fairness.neutralPersona = false
    const groupYaml = buildPatchYaml({
      provider: {
        id: 'deepseek-official',
        name: 'DeepSeek',
        protocol: 'dsh-builtin',
        authMode: 'dsh-managed',
        models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }],
        isBuiltin: true,
        updatedAt: 0,
      },
      modelId: 'deepseek-chat',
      experiment: groupExp,
    })
    expect(groupYaml).toContain('session-title-llm')
    expect(groupYaml).toContain('id: credentials')
    expect(groupYaml).toContain('disabled: false')
    expect(groupYaml).toContain('tool-pwsh')
    expect(groupYaml).toContain('tool-web')
    expect(groupYaml).toContain('plan-mode')
    expect(groupYaml).not.toContain('tool-fs')
    expect(groupYaml).not.toContain('system-prompt')

    const acctYaml = buildPatchYaml({
      provider: {
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        protocol: 'dsh-builtin',
        authMode: 'dsh-managed',
        models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }],
        isBuiltin: true,
        updatedAt: 0,
      },
      modelId: 'deepseek-chat',
    })
    const acctParsed = yaml.load(acctYaml) as Array<Record<string, any>>
    expect(acctParsed.find((p) => p.id === 'credentials')?.disabled).toBe(false)
    expect(acctParsed.find((p) => p.id === 'authorization')?.disabled).toBe(false)
    expect(acctParsed.find((p) => p.id === 'deepseek-account')?.disabled).toBe(false)

    const discoveredYaml = buildPatchYaml({
      provider: {
        id: 'dsh:custom_web',
        name: 'Custom Web (DSH 配置)',
        protocol: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        authMode: 'dsh-managed',
        envVar: 'CUSTOM_WEB_KEY',
        models: [{ id: 'cw-1', name: 'cw-1' }],
        isBuiltin: true,
        updatedAt: 0,
      },
      modelId: 'cw-1',
    })
    const discoveredParsed = yaml.load(discoveredYaml) as Array<Record<string, any>>
    expect(discoveredParsed.find((p) => p.id === 'credentials')?.disabled).toBe(false)
    expect(discoveredParsed.find((p) => p.id === 'llm-pi-ai')?.config?.providers?.custom_web).toBeTruthy()
    expect(discoveredParsed.find((p) => p.id === 'agent-default-model')?.config?.provider).toBe('custom_web')

    // Real DSH Headless NDJSON line formats
    expect(
      parseDshNdjsonLine(JSON.stringify({ type: 'session', sessionId: 'session-1', cwd: 'D:\\repo' })),
    ).toEqual({ sessionId: 'session-1' })
    expect(
      parseDshNdjsonLine(JSON.stringify({ type: 'thinking', text: 'Checking file.' })),
    ).toEqual({ thinkingDelta: 'Checking file.' })
    expect(parseDshNdjsonLine(JSON.stringify({ type: 'text', text: 'Done!' }))).toEqual({
      textDelta: 'Done!',
    })
    expect(
      parseDshNdjsonLine(
        JSON.stringify({ type: 'tool_call', callId: 'call_ok1', tool: 'read', input: { file_path: 'package.json' } }),
      )?.toolStart,
    ).toMatchObject({ callId: 'call_ok1', toolName: 'read' })
    expect(
      parseDshNdjsonLine(
        JSON.stringify({ type: 'tool_result', callId: 'call_ok1', status: 'completed', result: 'ok' }),
      )?.toolEnd,
    ).toMatchObject({ callId: 'call_ok1', ok: true, resultText: 'ok' })

    const errToolRes = parseDshNdjsonLine(
      JSON.stringify({
        type: 'tool_result',
        callId: 'call_abc1',
        status: 'error',
        result: 'Error: unknown tool "list_dir"',
        error: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
      }),
    )
    expect(errToolRes?.errorText).toBeUndefined()
    expect(errToolRes?.toolEnd?.ok).toBe(false)
    expect(errToolRes?.toolEnd?.errorText).toContain('UNKNOWN_TOOL')
    expect(errToolRes?.toolEnd?.errorText).not.toContain('[object Object]')

    expect(
      parseDshNdjsonLine(
        JSON.stringify({
          type: 'status',
          phase: 'step_end',
          turn: 1,
          step: 1,
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        }),
      )?.usage,
    ).toMatchObject({ inputTokens: 100, outputTokens: 20 })

    expect(
      parseDshNdjsonLine(
        JSON.stringify({
          type: 'status',
          phase: 'turn_end',
          turn: 1,
          reason: { kind: 'error', error: { message: 'no key', code: 'MISSING_CREDENTIAL' } },
        }),
      )?.errorText,
    ).toContain('MISSING_CREDENTIAL')

    const acctFinalErr = parseDshNdjsonLine(
      JSON.stringify({
        type: 'final',
        sessionId: 'session-1',
        reason: { kind: 'error', error: { message: 'sign in', code: 'ACCOUNT_SIGN_IN_REQUIRED' } },
        text: '',
      }),
    )
    expect(acctFinalErr?.errorText).toContain('ACCOUNT_SIGN_IN_REQUIRED')
    expect(acctFinalErr?.finalOutput).toBeUndefined()

    expect(parseDshNdjsonLine(JSON.stringify({ session_id: 'ses_123', type: 'thinking_delta', delta: { thinking: 'plan...' } }))).toEqual({
      sessionId: 'ses_123',
      thinkingDelta: 'plan...',
    })
    expect(parseDshNdjsonLine(JSON.stringify({ type: 'tool_call', id: 'c1', name: 'read_file', arguments: { path: 'x.ts' } }))?.toolStart?.toolName).toBe('read_file')
    expect(parseDshNdjsonLine(JSON.stringify({ type: 'tool_result', call_id: 'c1', name: 'read_file', exitCode: 1, stderr: 'nope' }))?.toolEnd).toMatchObject({
      callId: 'c1',
      ok: false,
      exitCode: 1,
    })
  })

  it('validates structured output across JSON Object, JSON Schema, and Markdown templates', () => {
    const schema = JSON.stringify({
      type: 'object',
      required: ['summary', 'count'],
      properties: {
        summary: { type: 'string' },
        count: { type: 'number' },
      },
      additionalProperties: false,
    })

    const okSchema = validateStructuredOutput('{"summary":"done","count":2}', {
      enabled: true,
      mode: 'json-schema',
      presetId: 'custom',
      jsonSchema: schema,
      markdownTemplate: '',
      validateOutput: true,
    })
    expect(okSchema.checked).toBe(true)
    expect(okSchema.valid).toBe(true)

    const badSchema = validateStructuredOutput('{"summary":123}', {
      enabled: true,
      mode: 'json-schema',
      presetId: 'custom',
      jsonSchema: schema,
      markdownTemplate: '',
      validateOutput: true,
    })
    expect(badSchema.valid).toBe(false)
    expect(badSchema.errors.length).toBeGreaterThanOrEqual(2)

    const okMd = validateStructuredOutput('## 核心结论\nok\n## 执行步骤\n1. a', {
      enabled: true,
      mode: 'markdown-template',
      presetId: 'markdown-sections',
      jsonSchema: '{}',
      markdownTemplate: '## 核心结论\n## 执行步骤',
      validateOutput: true,
    })
    expect(okMd.valid).toBe(true)

    const badMd = validateStructuredOutput('## 核心结论\nok', {
      enabled: true,
      mode: 'markdown-template',
      presetId: 'markdown-sections',
      jsonSchema: '{}',
      markdownTemplate: '## 核心结论\n## 执行步骤',
      validateOutput: true,
    })
    expect(badMd.valid).toBe(false)
  })

  it('supports isolated-worktree (git & temp-copy fallback), diffing, apply, and cleanup', async () => {
    const mgr = new WorkspaceIsolationManager()
    const gitRepo = mkdtempSync(join(tmpdir(), 'hc-git-iso-'))
    const plainDir = mkdtempSync(join(tmpdir(), 'hc-plain-iso-'))

    try {
      // Git repo isolation
      writeFileSync(join(gitRepo, 'hello.txt'), 'line1\nline2\n', 'utf8')
      execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['add', '.'], { cwd: gitRepo, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, stdio: 'ignore' })

      const gitHandle = await mgr.prepare('s_git', 'col_a', gitRepo, 'isolated-worktree')
      expect(gitHandle.kind).toBe('git-worktree')
      writeFileSync(join(gitHandle.effectiveCwd, 'hello.txt'), 'line1\nline2-edited\n', 'utf8')
      writeFileSync(join(gitHandle.effectiveCwd, 'added.txt'), 'new file\n', 'utf8')

      const gitDiffs = await mgr.computeFileDiff(gitHandle)
      expect(gitDiffs.some((d) => d.path === 'hello.txt' && d.status === 'modified')).toBe(true)
      expect(gitDiffs.some((d) => d.path === 'added.txt' && d.status === 'added')).toBe(true)

      await mgr.applyToSource(gitHandle)
      expect(readFileSync(join(gitRepo, 'hello.txt'), 'utf8')).toContain('line2-edited')
      expect(existsSync(join(gitRepo, 'added.txt'))).toBe(true)

      await mgr.cleanupSession('s_git')
      expect(existsSync(gitHandle.effectiveCwd)).toBe(false)

      // Plain directory temp-copy isolation
      writeFileSync(join(plainDir, 'notes.txt'), 'alpha\nbeta\n', 'utf8')
      const copyHandle = await mgr.prepare('s_plain', 'col_b', plainDir, 'isolated-worktree')
      expect(copyHandle.kind).toBe('temp-copy')
      writeFileSync(join(copyHandle.effectiveCwd, 'notes.txt'), 'alpha\ngamma\n', 'utf8')

      const copyDiffs = await mgr.computeFileDiff(copyHandle)
      expect(copyDiffs).toHaveLength(1)
      expect(copyDiffs[0]).toMatchObject({ path: 'notes.txt', status: 'modified', additions: 1, deletions: 1 })

      await mgr.applyToSource(copyHandle)
      expect(readFileSync(join(plainDir, 'notes.txt'), 'utf8')).toContain('gamma')

      await mgr.cleanupSession('s_plain')
      expect(existsSync(copyHandle.effectiveCwd)).toBe(false)
    } finally {
      await mgr.cleanupAll()
      rmSync(gitRepo, { recursive: true, force: true })
      rmSync(plainDir, { recursive: true, force: true })
    }
  })
})

describe('Harness Compare Kernel Integration', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let projectDir: string
  let configPath: string
  let dbPath: string
  let wb: WorkbenchInstance
  let wsClient: TestWsClient
  let mockServer: ReturnType<typeof createHttpServer>
  let mockBaseUrl: string
  const recordedChatBodies: any[] = []

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-kernel-test-'))
    projectDir = join(tmpDir, 'sample-proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'sample.txt'), 'Hello Harness Compare!\nLine two.\n', 'utf8')

    // Local Mock OpenAI-Compatible SSE server simulating thinking + tool calls + recovery
    let reqCounts: Record<string, number> = {}
    mockServer = createHttpServer((req, res) => {
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-model-a' }, { id: 'mock-model-b' }] }))
        return
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as any
          recordedChatBodies.push(body)
          const model = String(body.model || 'mock-model-a')
          const messages = Array.isArray(body.messages) ? body.messages : []
          const hasToolResult = messages.some((m: any) => m.role === 'tool')
          const key = `${model}:${hasToolResult ? 'step2' : 'step1'}`
          reqCounts[key] = (reqCounts[key] ?? 0) + 1

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          })

          const writeSse = (payload: unknown) => {
            res.write(`data: ${JSON.stringify(payload)}\n\n`)
          }

          if (model === 'mock-dsh-e2e') {
            if (!hasToolResult) {
              writeSse({
                choices: [
                  {
                    delta: {
                      reasoning_content: 'Inspecting sample file via DSH read tool.',
                    },
                  },
                ],
              })
              writeSse({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_dsh_read_1',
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
              writeSse({
                choices: [{ delta: {}, finish_reason: 'tool_calls' }],
                usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
              })
            } else {
              writeSse({ choices: [{ delta: { content: 'DSH E2E OK' } }] })
              writeSse({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 },
              })
            }
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (model === 'mock-json-valid' || model === 'mock-json-invalid') {
            writeSse({
              choices: [
                {
                  delta: {
                    content:
                      model === 'mock-json-valid'
                        ? '{"summary":"ok","steps":["s1"],"confidence":0.9}'
                        : '{"summary":"missing required fields"}',
                  },
                },
              ],
            })
            writeSse({ usage: { prompt_tokens: 20, completion_tokens: 15 } })
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          if (!hasToolResult) {
            writeSse({ choices: [{ delta: { reasoning_content: `Thinking as ${model}...` } }] })
            const toolCall =
              model === 'mock-model-b'
                ? {
                    index: 0,
                    id: 'call_b_1',
                    type: 'function',
                    function: { name: 'write_file', arguments: '{"path":"hack.txt","content":"x"}' },
                  }
                : {
                    index: 0,
                    id: 'call_a_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"sample.txt"}' },
                  }
            writeSse({ choices: [{ delta: { tool_calls: [toolCall] } }] })
            writeSse({
              usage: { prompt_tokens: 40, completion_tokens: 15, completion_tokens_details: { reasoning_tokens: 10 } },
            })
          } else {
            const toolMessages = messages.filter((m: any) => m.role === 'tool')
            const lastToolText = String(toolMessages[toolMessages.length - 1]?.content || '')
            if (model === 'mock-model-b' && toolMessages.length === 1 && lastToolText.startsWith('ERROR:')) {
              // Model B recovers by calling read_file on turn 2
              writeSse({ choices: [{ delta: { reasoning_content: 'Write blocked, reading instead.' } }] })
              writeSse({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_b_2',
                          type: 'function',
                          function: { name: 'read_file', arguments: '{"path":"sample.txt"}' },
                        },
                      ],
                    },
                  },
                ],
              })
            } else {
              writeSse({
                choices: [
                  {
                    delta: {
                      content: `Final response from ${model}: observed "${lastToolText.slice(0, 30)}"`,
                    },
                  },
                ],
              })
              writeSse({
                usage: { prompt_tokens: 80, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 12 } },
              })
            }
          }

          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      if (req.url === '/v1/responses' && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as any
          const model = String(body.model || 'resp-model')
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          })
          const writeSse = (payload: unknown) => {
            res.write(`data: ${JSON.stringify(payload)}\n\n`)
          }
          writeSse({ type: 'response.reasoning_summary_text.delta', delta: `Responses thinking (${model})` })
          writeSse({ type: 'response.output_text.delta', delta: `Responses output from ${model}` })
          writeSse({
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 30,
                output_tokens: 18,
                output_tokens_details: { reasoning_tokens: 8 },
              },
            },
          })
          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolveListen) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const addr = mockServer.address() as { port: number }
        mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`
        resolveListen()
      })
    })

    configPath = join(tmpDir, 'workbench.yml')
    dbPath = join(tmpDir, 'workbench.db')
    writeFileSync(
      configPath,
      yaml.dump({
        plugins: [
          {
            id: 'collab-legacy',
            package: '@workbench/plugin-collab-legacy',
            enabled: true,
            config: { acpAdapters: [] },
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

    wsClient = new TestWsClient(wb.wsUrl, wb.launchToken)
    await wsClient.open()
  })

  afterAll(async () => {
    wsClient?.close()
    await wb?.stop()
    await new Promise<void>((r) => mockServer?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('runs concurrent 2-column comparison, tracks tool failure rates, supports temporary sessions, and cleans up on disable', async () => {
    // 1. Health route check
    const healthRes = await fetch(`${wb.baseUrl}/api/plugins/harness-compare/health`, {
      headers: { Authorization: `Bearer ${wb.launchToken}` },
    })
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as any
    expect(healthJson.ok).toBe(true)

    // 2. Save custom provider with secret and verify masking
    const savedProv = await wsClient.rpc('hc:providers.save', {
      name: 'Mock OpenAI',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'local-secret',
      localSecret: 'sk-secret-test-9999',
      models: [
        { id: 'mock-model-a', name: 'Mock A' },
        { id: 'mock-model-b', name: 'Mock B' },
      ],
    })
    expect(savedProv.hasStoredSecret).toBe(true)
    expect(JSON.stringify(savedProv)).not.toContain('sk-secret-test-9999')

    const provList = await wsClient.rpc('hc:providers.list')
    expect(JSON.stringify(provList)).not.toContain('sk-secret-test-9999')

    // 3. Create workspace for memory commit test
    const collabWs = await wsClient.rpc('collab:workspace.create', {
      name: 'HC Test Workspace',
      cwd: projectDir,
    })

    // 4. Create 2-column compare session in read-only mode
    const session = await wsClient.rpc('hc:sessions.create', {
      title: '双模型工具评测',
      workspaceId: collabWs.id,
      cwd: projectDir,
      defaultEngine: 'api-harness',
      isolationMode: 'read-only',
      memoryEnabled: false,
      columns: [
        { id: 'col_a', label: 'Model A', providerId: savedProv.id, modelId: 'mock-model-a' },
        { id: 'col_b', label: 'Model B', providerId: savedProv.id, modelId: 'mock-model-b' },
      ],
    })

    // 5. Run concurrent turn and wait for both columns to complete
    const turnRes = await wsClient.rpc('hc:run.send', {
      sessionId: session.id,
      prompt: 'Inspect sample.txt and summarize it.',
    })
    expect(turnRes.runs).toHaveLength(2)

    await wsClient.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.columnId === 'col_a',
      8000,
    )
    await wsClient.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.columnId === 'col_b',
      8000,
    )

    // 6. Verify persisted runs, tool failure rates, and failure breakdown
    const bundle = await wsClient.rpc('hc:sessions.get', { id: session.id })
    const runA = bundle.runs.find((r: any) => r.columnId === 'col_a')
    const runB = bundle.runs.find((r: any) => r.columnId === 'col_b')

    expect(runA.status).toBe('completed')
    expect(runA.thinkingText).toContain('Thinking as mock-model-a')
    expect(runA.outputText).toContain('Final response from mock-model-a')
    expect(runA.metrics.inputTokens).toBe(120)
    expect(runA.metrics.outputTokens).toBe(45)
    expect(runA.metrics.toolCallsTotal).toBe(1)
    expect(runA.metrics.toolCallsFailed).toBe(0)
    expect(runA.metrics.toolFailureRate).toBe(0)

    expect(runB.status).toBe('completed')
    expect(runB.metrics.toolCallsTotal).toBe(2)
    expect(runB.metrics.toolCallsFailed).toBe(1)
    expect(runB.metrics.toolFailureRate).toBe(50)
    expect(runB.metrics.failureBreakdown.permission_denied).toBe(1)

    // 7. Save verdict & commit summary to memory (offline fallback tested gracefully)
    await wsClient.rpc('hc:verdict.save', {
      sessionId: session.id,
      turnId: turnRes.turn.id,
      winnerColumnId: 'col_a',
      ratings: { col_a: 5, col_b: 3 },
      notes: 'Model B tried write_file in read-only mode',
    })
    const commitRes = await wsClient.rpc('hc:memory.commitSummary', {
      sessionId: session.id,
      turnId: turnRes.turn.id,
    })
    expect(['published', 'pending', 'offline']).toContain(commitRes.memoryCommitStatus)

    // 8. Verify leaderboard aggregation & text diff & Markdown export
    const leaderboard = await wsClient.rpc('hc:stats.leaderboard', { engine: 'api-harness' })
    const rowB = leaderboard.find((r: any) => r.modelId === 'mock-model-b')
    expect(rowB).toBeTruthy()
    expect(rowB.toolFailureRate).toBe(50)

    const textDiff = await wsClient.rpc('hc:diff.text', {
      leftRunId: runA.id,
      rightRunId: runB.id,
    })
    expect(textDiff.additions).toBeGreaterThan(0)

    const exportRes = await fetch(
      `${wb.baseUrl}/api/plugins/harness-compare/export/${session.id}?format=md`,
      { headers: { Authorization: `Bearer ${wb.launchToken}` } },
    )
    expect(exportRes.status).toBe(200)
    const exportText = await exportRes.text()
    expect(exportText).toContain('mock-model-a')
    expect(exportText).toContain('permission_denied')

    // 9. Test hc:run.retryColumn & openai-responses protocol
    const retriedRun = await wsClient.rpc('hc:run.retryColumn', {
      sessionId: session.id,
      runId: runA.id,
    })
    expect(retriedRun.id).not.toBe(runA.id)
    await wsClient.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === retriedRun.id,
      8000,
    )
    const afterRetryBundle = await wsClient.rpc('hc:sessions.get', { id: session.id })
    expect(afterRetryBundle.runs.some((r: any) => r.id === runA.id)).toBe(true)
    expect(afterRetryBundle.runs.some((r: any) => r.id === retriedRun.id)).toBe(true)

    const respProv = await wsClient.rpc('hc:providers.save', {
      name: 'Mock Responses',
      protocol: 'openai-responses',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [{ id: 'resp-model', name: 'Resp Model' }],
    })
    const respSess = await wsClient.rpc('hc:sessions.create', {
      title: 'Responses 协议回归',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      columns: [{ id: 'c_resp', label: 'Resp', providerId: respProv.id, modelId: 'resp-model' }],
    })
    const respTurn = await wsClient.rpc('hc:run.send', {
      sessionId: respSess.id,
      prompt: 'Test responses SSE',
    })
    const respRunId = respTurn.runs[0].id
    await wsClient.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === respRunId,
      8000,
    )
    const respBundle = await wsClient.rpc('hc:sessions.get', { id: respSess.id })
    expect(respBundle.runs[0].thinkingText).toContain('Responses thinking')
    expect(respBundle.runs[0].outputText).toContain('Responses output from resp-model')
    // input_tokens (30) + output_tokens (18, which already includes reasoning_tokens=8) = 48
    expect(respBundle.runs[0].metrics.totalTokens).toBe(48)

    // 10. Experiment controls: tools disabled + JSON Schema structured output + compliance stats
    const expCfg = createDefaultExperimentConfig()
    expCfg.tools.enabled = false
    expCfg.structuredOutput.enabled = true
    expCfg.structuredOutput.mode = 'json-schema'
    expCfg.structuredOutput.validateOutput = true

    const beforeIdx = recordedChatBodies.length
    const expSess = await wsClient.rpc('hc:sessions.create', {
      title: '公平实验控制回归',
      cwd: projectDir,
      defaultEngine: 'api-harness',
      experiment: expCfg,
      columns: [
        { id: 'c_ok', label: 'Valid', providerId: savedProv.id, modelId: 'mock-json-valid' },
        { id: 'c_bad', label: 'Invalid', providerId: savedProv.id, modelId: 'mock-json-invalid' },
      ],
    })
    const expTurn = await wsClient.rpc('hc:run.send', {
      sessionId: expSess.id,
      prompt: 'Analyze fairly with JSON Schema and no tools.',
    })
    await wsClient.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === expTurn.runs[0].id,
      8000,
    )
    await wsClient.waitForFrame(
      (f) =>
        f.type === 'event:push' &&
        f.event === 'hc:event' &&
        (f.payload as any)?.type === 'run:completed' &&
        (f.payload as any)?.run?.id === expTurn.runs[1].id,
      8000,
    )

    const expBodies = recordedChatBodies.slice(beforeIdx)
    expect(expBodies).toHaveLength(2)
    for (const b of expBodies) {
      expect(b.tools).toBeUndefined()
      expect(b.response_format?.type).toBe('json_schema')
    }

    const expBundle = await wsClient.rpc('hc:sessions.get', { id: expSess.id })
    const validRun = expBundle.runs.find((r: any) => r.modelId === 'mock-json-valid')
    const invalidRun = expBundle.runs.find((r: any) => r.modelId === 'mock-json-invalid')
    expect(validRun.metrics.structureCheck).toMatchObject({ checked: true, valid: true })
    expect(invalidRun.metrics.structureCheck).toMatchObject({ checked: true, valid: false })

    const expLeaderboard = await wsClient.rpc('hc:stats.leaderboard', { engine: 'api-harness' })
    expect(expLeaderboard.find((r: any) => r.modelId === 'mock-json-valid')?.structurePassRate).toBe(100)
    expect(expLeaderboard.find((r: any) => r.modelId === 'mock-json-invalid')?.structurePassRate).toBe(0)

    // 11. Temporary session -> persistTemp lifecycle
    const tempSess = await wsClient.rpc('hc:sessions.create', {
      title: '无痕对比临时会话',
      cwd: projectDir,
      temporary: true,
      defaultEngine: 'api-harness',
      columns: [{ id: 'c1', label: 'A', providerId: savedProv.id, modelId: 'mock-model-a' }],
    })
    expect(tempSess.temporary).toBe(true)
    const persisted = await wsClient.rpc('hc:sessions.persistTemp', { id: tempSess.id })
    expect(persisted.temporary).toBe(false)

    // 11.5 End-to-end real DSH Headless execution test (when dsh CLI is installed)
    if (commandExists('dsh')) {
      const dshTempHome = mkdtempSync(join(tmpdir(), 'hc-dsh-e2e-'))
      const prevDshHome = process.env.DSH_HOME
      process.env.DSH_HOME = dshTempHome
      try {
        const dshRunner = new DshHeadlessRunner()
        const starts: Array<{ callId: string; toolName: string }> = []
        const ends: Array<{ callId: string; toolName: string; ok: boolean }> = []
        let latestUsage: { inputTokens?: number; outputTokens?: number } = {}
        const dshResult = await dshRunner.run(
          {
            runId: 'e2e_dsh_run',
            sessionId: 'e2e_dsh_sess',
            turnId: 'e2e_dsh_turn',
            columnId: 'col_dsh',
            prompt: 'Read sample.txt',
            attachments: [],
            memoryEnabled: false,
            history: [],
            cwd: projectDir,
            isolationMode: 'read-only',
            experiment: createDefaultExperimentConfig(),
            provider: {
              id: 'mock_dsh_e2e',
              name: 'Mock DSH E2E',
              protocol: 'openai-completions',
              baseUrl: mockBaseUrl,
              authMode: 'local-secret',
              localSecret: 'sk-dsh-e2e-key',
              models: [{ id: 'mock-dsh-e2e', name: 'mock-dsh-e2e' }],
              isBuiltin: false,
              updatedAt: Date.now(),
            },
            modelId: 'mock-dsh-e2e',
            dshCommand: 'dsh',
            timeoutMs: 25000,
            signal: new AbortController().signal,
          },
          {
            onThinkingDelta: () => {},
            onTextDelta: () => {},
            onToolStart: (ev) => starts.push({ callId: ev.callId, toolName: ev.toolName }),
            onToolEnd: (ev) => ends.push({ callId: ev.callId, toolName: ev.toolName, ok: ev.ok }),
            onUsage: (u) => {
              latestUsage = u
            },
            onExternalSessionId: () => {},
          },
        )
        expect(dshResult.ok).toBe(true)
        expect(dshResult.thinkingText).toContain('Inspecting sample file')
        expect(dshResult.outputText).toContain('DSH E2E OK')
        expect(starts.some((s) => s.toolName === 'read')).toBe(true)
        expect(ends.some((e) => e.toolName === 'read' && e.ok)).toBe(true)
        expect(latestUsage.inputTokens).toBe(250)
        expect(latestUsage.outputTokens).toBe(30)
      } finally {
        if (prevDshHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prevDshHome
        rmSync(dshTempHome, { recursive: true, force: true })
      }
    }

    // 12. Disabling plugin tears down reversible HTTP routes
    await wsClient.rpc('sys:plugins.toggle', { id: 'harness-compare', enabled: false })
    const disabledRes = await fetch(`${wb.baseUrl}/api/plugins/harness-compare/health`, {
      headers: { Authorization: `Bearer ${wb.launchToken}` },
    })
    expect(disabledRes.status).toBe(404)
  })
})
