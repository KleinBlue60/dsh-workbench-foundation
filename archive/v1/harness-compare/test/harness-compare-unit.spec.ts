import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { WorkspaceIsolationManager } from '../src/server/isolation.js'
import {
  buildDshArgs,
  buildPatchYaml,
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
