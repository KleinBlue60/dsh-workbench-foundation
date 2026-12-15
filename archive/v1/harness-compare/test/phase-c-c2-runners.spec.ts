import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { commandExists } from '@workbench/kernel'
import {
  ApiHarnessRunner,
  buildToolDefinitions,
  executeHarnessTool,
  isToolAllowedByExperiment,
} from '../src/server/runners/api-harness.js'
import { buildPatchYamlWithMeta, DshHeadlessRunner } from '../src/server/runners/dsh-headless.js'
import { createDefaultExperimentConfig, type ProviderProfile } from '../src/server/types.js'

const noopHooks = {
  onThinkingDelta: () => {},
  onTextDelta: () => {},
  onToolStart: () => {},
  onToolEnd: () => {},
  onUsage: () => {},
  onExternalSessionId: () => {},
}

describe('Phase C C2 Runners — RT-19, RT-23 & #7.6 DSH Packet Capture', () => {
  let tmpDir: string
  let projDir: string
  let mockSrv: HttpServer
  let mockBaseUrl: string
  const recordedResponsesBodies: any[] = []
  const recordedChatBodies: any[] = []
  const recordedDshBodies: any[] = []
  let responsesForceFallback = false

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-c2-run-'))
    projDir = join(tmpDir, 'proj')
    mkdirSync(projDir, { recursive: true })
    writeFileSync(join(projDir, 'sample.txt'), 'C2_SAMPLE_FILE_CONTENT\n', 'utf8')
    writeFileSync(join(projDir, 'AGENTS.md'), 'C2_SHARED_AGENTS_RULE_ALPHA\n', 'utf8')

    mockSrv = createHttpServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {}
        const url = req.url || ''

        if (url === '/dsh/chat/completions') {
          recordedDshBodies.push(body)
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_dsh_76',
              choices: [{ index: 0, delta: { content: 'DSH_CAPTURE_OK' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        if (url === '/v1/chat/completions') {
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

        if (url === '/v1/responses') {
          recordedResponsesBodies.push(body)
          if (responsesForceFallback && body.text?.format?.type === 'json_schema') {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Unsupported json_schema format' } }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
          const inputArr = Array.isArray(body.input) ? body.input : []
          const toolOut = inputArr.find((item: any) => item.type === 'function_call_output')

          if (!toolOut && Array.isArray(body.tools) && body.tools.length > 0) {
            res.write(
              `data: ${JSON.stringify({
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'function_call', id: 'fc_1', call_id: 'call_resp_1', name: 'read_file', arguments: '' },
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                type: 'response.function_call_arguments.delta',
                item_id: 'fc_1',
                output_index: 0,
                delta: '{"path":"sample',
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                type: 'response.function_call_arguments.done',
                item_id: 'fc_1',
                output_index: 0,
                arguments: '{"path":"sample.txt"}',
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                type: 'response.completed',
                response: { usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } },
              })}\n\n`,
            )
          } else {
            const payloadText = toolOut
              ? JSON.stringify({
                  summary: `READ:${String(toolOut.output).includes('C2_SAMPLE_FILE_CONTENT')}`,
                  steps: ['read_file'],
                  confidence: 0.99,
                })
              : JSON.stringify({ summary: 'direct', steps: ['ok'], confidence: 1 })
            res.write(
              `data: ${JSON.stringify({
                type: 'response.reasoning_summary_text.delta',
                delta: 'Resp thinking',
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                type: 'response.output_text.delta',
                delta: payloadText,
              })}\n\n`,
            )
            res.write(
              `data: ${JSON.stringify({
                type: 'response.completed',
                response: { usage: { input_tokens: 25, output_tokens: 15, total_tokens: 40 } },
              })}\n\n`,
            )
          }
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
        mockBaseUrl = `http://127.0.0.1:${addr.port}`
        r()
      })
    })
  })

  afterAll(async () => {
    await new Promise<void>((r) => mockSrv?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('RT-23: covers openai-responses tool loop + structured output + fallback, fine-grained api-harness tool switches, and unconditional mock DSH CLI', async () => {
    const baseTools = createDefaultExperimentConfig().tools
    expect(buildToolDefinitions({ ...baseTools, enabled: false }, true)).toEqual([])
    expect(buildToolDefinitions({ ...baseTools, fs: false }, true).map((d) => d.name)).toEqual([
      'search_text',
      'run_command',
      'memory_search',
      'memory_read_detail',
    ])
    expect(buildToolDefinitions({ ...baseTools, search: false }, true).map((d) => d.name)).not.toContain('search_text')
    expect(buildToolDefinitions({ ...baseTools, shell: false }, true).map((d) => d.name)).not.toContain('run_command')
    expect(buildToolDefinitions({ ...baseTools, mcp: false }, true).map((d) => d.name)).not.toContain('memory_search')
    expect(buildToolDefinitions(baseTools, false).map((d) => d.name)).not.toContain('memory_read_detail')

    expect(isToolAllowedByExperiment('web_fetch', baseTools)).toBe(false)
    expect(isToolAllowedByExperiment('subagent', baseTools)).toBe(false)
    expect(isToolAllowedByExperiment('todo_write', baseTools)).toBe(false)

    const noShellExp = createDefaultExperimentConfig()
    noShellExp.tools.shell = false
    const shellDenied = await executeHarnessTool(
      'run_command',
      JSON.stringify({ command: 'echo hi' }),
      {
        cwd: projDir,
        isolationMode: 'shared-cwd',
        experiment: noShellExp,
        signal: new AbortController().signal,
      } as any,
    )
    expect(shellDenied.ok).toBe(false)
    expect(shellDenied.errorText).toContain('disabled by experiment')

    const noMcpExp = createDefaultExperimentConfig()
    noMcpExp.tools.mcp = false
    const mcpDenied = await executeHarnessTool(
      'memory_search',
      JSON.stringify({ query: 'foo' }),
      {
        cwd: projDir,
        isolationMode: 'shared-cwd',
        memoryEnabled: true,
        searchMemoryFn: async () => '[]',
        experiment: noMcpExp,
        signal: new AbortController().signal,
      } as any,
    )
    expect(mcpDenied.ok).toBe(false)
    expect(mcpDenied.errorText).toContain('disabled by experiment')

    const apiRunner = new ApiHarnessRunner()
    const respProv: ProviderProfile = {
      id: 'p_resp_loop',
      name: 'Resp Loop',
      protocol: 'openai-responses',
      baseUrl: `${mockBaseUrl}/v1`,
      authMode: 'none',
      models: [{ id: 'gpt-resp-tool', name: 'GPT Resp Tool' }],
      isBuiltin: false,
      updatedAt: 0,
    }
    const respExp = createDefaultExperimentConfig()
    respExp.structuredOutput.enabled = true
    respExp.structuredOutput.mode = 'json-schema'

    const toolStarts: string[] = []
    const toolEnds: Array<{ name: string; ok: boolean }> = []
    recordedResponsesBodies.length = 0
    const respLoopRes = await apiRunner.run(
      {
        runId: 'r_resp_loop',
        sessionId: 's_resp_loop',
        turnId: 't_resp_loop',
        columnId: 'c1',
        prompt: 'Read sample.txt and summarize.',
        attachments: [],
        memoryEnabled: false,
        history: [],
        cwd: projDir,
        isolationMode: 'read-only',
        experiment: respExp,
        provider: respProv,
        modelId: 'gpt-resp-tool',
        dshCommand: 'dsh',
        timeoutMs: 10000,
        signal: new AbortController().signal,
      },
      {
        ...noopHooks,
        onToolStart: (ev) => toolStarts.push(ev.toolName),
        onToolEnd: (ev) => toolEnds.push({ name: ev.toolName, ok: ev.ok }),
      },
    )
    expect(respLoopRes.ok).toBe(true)
    expect(toolStarts).toEqual(['read_file'])
    expect(toolEnds).toEqual([{ name: 'read_file', ok: true }])
    expect(JSON.parse(respLoopRes.outputText).summary).toBe('READ:true')
    expect(recordedResponsesBodies).toHaveLength(2)
    expect(recordedResponsesBodies[0].text?.format?.type).toBe('json_schema')
    expect(recordedResponsesBodies[1].input.some((x: any) => x.type === 'function_call')).toBe(true)
    expect(recordedResponsesBodies[1].input.some((x: any) => x.type === 'function_call_output')).toBe(true)

    responsesForceFallback = true
    recordedResponsesBodies.length = 0
    const respFbExp = createDefaultExperimentConfig()
    respFbExp.tools.enabled = false
    respFbExp.structuredOutput.enabled = true
    respFbExp.structuredOutput.mode = 'json-schema'
    const respFbRes = await apiRunner.run(
      {
        runId: 'r_resp_fb2',
        sessionId: 's_resp_loop',
        turnId: 't_resp_fb2',
        columnId: 'c1',
        prompt: 'Direct JSON',
        attachments: [],
        memoryEnabled: false,
        history: [],
        cwd: projDir,
        isolationMode: 'read-only',
        experiment: respFbExp,
        provider: respProv,
        modelId: 'gpt-resp-tool',
        dshCommand: 'dsh',
        timeoutMs: 10000,
        signal: new AbortController().signal,
      },
      noopHooks,
    )
    responsesForceFallback = false
    expect(respFbRes.ok).toBe(true)
    expect(respFbRes.paramAdaptations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'json-object (native)',
        }),
      ]),
    )

    // Unconditional mock DSH CLI execution test (runs even when real dsh is absent!)
    const mockCliDir = join(tmpDir, 'mock-dsh-cli')
    mkdirSync(mockCliDir, { recursive: true })
    const mockCliJs = join(mockCliDir, 'mock-dsh.mjs')
    const cliCaptureFile = join(mockCliDir, 'capture.json')
    writeFileSync(
      mockCliJs,
      `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const patchIdx = args.indexOf('--patch');
const patchYaml = patchIdx >= 0 ? readFileSync(args[patchIdx + 1], 'utf8') : '';
const sessIdx = args.indexOf('--session-id');
const reqSess = sessIdx >= 0 ? args[sessIdx + 1] : null;
let stdinText = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdinText += chunk;
writeFileSync(${JSON.stringify(cliCaptureFile)}, JSON.stringify({ args, patchYaml, reqSess, stdinText }));
if (reqSess === 'stale-bad-session') {
  process.stderr.write('Session stale-bad-session does not exist; omit --session-id\\n');
  process.exit(1);
}
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ __hc: 'hook_ready' });
emit({ __hc: 'request_params', temperature: 0.7, reasoningEffort: 'high' });
emit({ session_id: 'mock_dsh_sess_42' });
emit({ __hc: 'stream_delta', step: 1, thinkingDelta: 'MockThink' });
emit({ type: 'tool_start', callId: 'mc1', toolName: 'read', args: { path: 'sample.txt' } });
emit({ type: 'tool_end', callId: 'mc1', toolName: 'read', status: 'ok', output: 'ok' });
emit({ __hc: 'stream_delta', step: 1, textDelta: 'MOCK_DSH_OK' });
emit({ __hc: 'step_message', turn: 1, step: 1, thinking: 'MockThink', text: 'MOCK_DSH_OK' });
emit({ usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 } });
`,
      'utf8',
    )
    const mockCmdPath =
      process.platform === 'win32' ? join(mockCliDir, 'mock-dsh.cmd') : join(mockCliDir, 'mock-dsh.sh')
    if (process.platform === 'win32') {
      writeFileSync(mockCmdPath, `@echo off\r\n"${process.execPath}" "${mockCliJs}" %*\r\n`, 'utf8')
    } else {
      writeFileSync(mockCmdPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockCliJs}" "$@"\n`, 'utf8')
      chmodSync(mockCmdPath, 0o755)
    }

    const dshRunner = new DshHeadlessRunner()
    const mockDshExp = createDefaultExperimentConfig()
    mockDshExp.fairness.injectWorkspaceInstructions = false
    mockDshExp.fairness.injectRuntimeContext = false
    const mockTools: string[] = []
    const mockDshRes = await dshRunner.run(
      {
        runId: 'r_mock_dsh',
        sessionId: 's_mock_dsh',
        turnId: 't_mock_dsh',
        columnId: 'col_a',
        prompt: 'Verify mock CLI protocol',
        attachments: [],
        memoryEnabled: false,
        history: [{ role: 'user', content: 'prev q' }, { role: 'assistant', content: 'prev a' }],
        cwd: projDir,
        isolationMode: 'read-only',
        experiment: mockDshExp,
        provider: {
          id: 'mock_cli_prov',
          name: 'Mock CLI',
          protocol: 'openai-completions',
          baseUrl: `${mockBaseUrl}/v1`,
          authMode: 'none',
          models: [{ id: 'mock-m', name: 'Mock M' }],
          isBuiltin: false,
          updatedAt: 0,
        },
        modelId: 'mock-m',
        temperature: 0.2,
        reasoningEffort: 'low',
        externalSessionId: 'stale-bad-session',
        dshCommand: mockCmdPath,
        timeoutMs: 15000,
        signal: new AbortController().signal,
      },
      {
        ...noopHooks,
        onToolStart: (ev) => mockTools.push(ev.toolName),
      },
    )
    expect(mockDshRes.ok).toBe(true)
    expect(mockDshRes.outputText).toBe('MOCK_DSH_OK')
    expect(mockDshRes.thinkingText).toBe('MockThink')
    expect(mockDshRes.externalSessionId).toBe('mock_dsh_sess_42')
    expect(mockTools).toEqual(['read'])
    expect(mockDshRes.paramAdaptations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ param: 'temperature', action: 'mapped', requested: '0.2', effective: '0.7' }),
        expect.objectContaining({ param: 'reasoningEffort', action: 'mapped', requested: 'low', effective: 'high' }),
      ]),
    )
    const capturedCli = JSON.parse(readFileSync(cliCaptureFile, 'utf8'))
    expect(capturedCli.reqSess).toBeNull()
    expect(capturedCli.stdinText).toContain('[Conversation History]')
    const patchList = yaml.load(capturedCli.patchYaml) as Array<Record<string, any>>
    expect(patchList.some((p) => p.id === 'agent-instructions' && p.disabled === true)).toBe(true)
    expect(patchList.find((p) => p.id === 'system-prompt')?.config.includeRuntimeContext).toBe(false)
  }, 30000)

  it('RT-19: aligns AGENTS.md and runtime context injection across dsh-headless and api-harness', async () => {
    const prov: ProviderProfile = {
      id: 'p_rt19',
      name: 'RT19',
      protocol: 'openai-completions',
      baseUrl: `${mockBaseUrl}/v1`,
      authMode: 'none',
      models: [{ id: 'm-rt19', name: 'M19' }],
      isBuiltin: false,
      updatedAt: 0,
    }
    const runner = new ApiHarnessRunner()

    recordedChatBodies.length = 0
    const expOn = createDefaultExperimentConfig()
    await runner.run(
      {
        runId: 'r_19_on',
        sessionId: 's19',
        turnId: 't1',
        columnId: 'c1',
        prompt: 'hi',
        attachments: [],
        memoryEnabled: false,
        history: [],
        cwd: projDir,
        isolationMode: 'read-only',
        experiment: expOn,
        provider: prov,
        modelId: 'm-rt19',
        dshCommand: 'dsh',
        timeoutMs: 8000,
        signal: new AbortController().signal,
      },
      noopHooks,
    )
    const sysOn = String(recordedChatBodies[0].messages[0].content)
    expect(sysOn).toContain('C2_SHARED_AGENTS_RULE_ALPHA')
    expect(sysOn).toContain('Workspace cwd:')
    expect(sysOn).toContain('Isolation mode: read-only')

    recordedChatBodies.length = 0
    const expOff = createDefaultExperimentConfig()
    expOff.fairness.neutralPersona = false
    expOff.fairness.injectWorkspaceInstructions = false
    expOff.fairness.injectRuntimeContext = false
    await runner.run(
      {
        runId: 'r_19_off',
        sessionId: 's19',
        turnId: 't2',
        columnId: 'c1',
        prompt: 'hi',
        attachments: [],
        memoryEnabled: false,
        history: [],
        cwd: projDir,
        isolationMode: 'read-only',
        experiment: expOff,
        provider: prov,
        modelId: 'm-rt19',
        dshCommand: 'dsh',
        timeoutMs: 8000,
        signal: new AbortController().signal,
      },
      noopHooks,
    )
    const sysOff = String(recordedChatBodies[0].messages[0].content)
    expect(sysOff).not.toContain('C2_SHARED_AGENTS_RULE_ALPHA')
    expect(sysOff).not.toContain('Workspace cwd:')

    const dshPatch = yaml.load(
      buildPatchYamlWithMeta({ provider: prov, modelId: 'm-rt19', experiment: expOff }).yaml,
    ) as Array<Record<string, any>>
    expect(dshPatch.some((p) => p.id === 'agent-instructions' && p.disabled === true)).toBe(true)
    expect(dshPatch.find((p) => p.id === 'system-prompt')?.config.includeRuntimeContext).toBe(false)

    const jail = join(tmpDir, 'agents-symlink-jail')
    const outDir = join(tmpDir, 'agents-outside')
    mkdirSync(jail, { recursive: true })
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'secret-agents.md'), 'ESCAPED_AGENTS_SECRET', 'utf8')
    let symlinkOk = false
    try {
      symlinkSync(join(outDir, 'secret-agents.md'), join(jail, 'AGENTS.md'), 'file')
      symlinkOk = true
    } catch {
      // Skip symlink sub-check on unprivileged Windows hosts without Developer Mode
    }
    if (symlinkOk) {
      recordedChatBodies.length = 0
      await runner.run(
        {
          runId: 'r_19_sym',
          sessionId: 's19',
          turnId: 't3',
          columnId: 'c1',
          prompt: 'hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: jail,
          isolationMode: 'read-only',
          experiment: expOn,
          provider: prov,
          modelId: 'm-rt19',
          dshCommand: 'dsh',
          timeoutMs: 8000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(String(recordedChatBodies[0].messages[0].content)).not.toContain('ESCAPED_AGENTS_SECRET')
    }
  })

  it('#7.6: captures real DSH upstream packets in tools.enabled && neutralPersona mode to verify zero model/provider leak', async () => {
    if (!commandExists('dsh')) return

    const dshHome = join(tmpDir, 'dsh-home-76')
    mkdirSync(dshHome, { recursive: true })
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    recordedDshBodies.length = 0

    try {
      const runner = new DshHeadlessRunner()
      const exp = createDefaultExperimentConfig()
      exp.tools.enabled = true
      exp.fairness.neutralPersona = true

      const res = await runner.run(
        {
          runId: 'r_76',
          sessionId: 's_76',
          turnId: 't_76',
          columnId: 'col_a',
          prompt: 'Say hello concisely.',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: projDir,
          isolationMode: 'read-only',
          experiment: exp,
          provider: {
            id: 'secret_prov_76',
            name: 'SecretProviderBrand76',
            protocol: 'openai-completions',
            baseUrl: `${mockBaseUrl}/dsh`,
            authMode: 'none',
            models: [{ id: 'secret-model-id-76', name: 'SecretModelDisplay76' }],
            isBuiltin: false,
            updatedAt: 0,
          },
          modelId: 'secret-model-id-76',
          dshCommand: 'dsh',
          timeoutMs: 30000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )

      expect(res.ok).toBe(true)
      expect(recordedDshBodies.length).toBeGreaterThanOrEqual(1)
      const msgsJson = JSON.stringify(recordedDshBodies[0].messages)
      expect(msgsJson).toContain('You are a coding agent.')
      expect(msgsJson).not.toContain('SecretProviderBrand76')
      expect(msgsJson).not.toContain('secret_prov_76')
      expect(msgsJson).not.toContain('secret-model-id-76')
      expect(msgsJson).not.toContain('SecretModelDisplay76')
      expect(msgsJson).not.toContain('powered by DeepSeek Harness')
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  }, 40000)
})
