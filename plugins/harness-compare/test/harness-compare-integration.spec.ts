import { createServer as createHttpServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { commandExists, createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import { DshHeadlessRunner } from '../src/server/runners/dsh-headless.js'
import { createDefaultExperimentConfig } from '../src/server/types.js'
import { TestWsClient } from './_helpers/test-harness.js'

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
    const reqCounts: Record<string, number> = {}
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

    wsClient = new TestWsClient(wb.wsUrl, wb.launchToken, 'hc_test')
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
