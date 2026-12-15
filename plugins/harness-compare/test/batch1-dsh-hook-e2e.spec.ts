import { execFileSync } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commandExists } from '@workbench/kernel'
import { DshHeadlessRunner } from '../src/server/runners/dsh-headless.js'
import { ensureDshHookPluginUrl } from '../src/server/runners/dsh-hook-plugin.js'
import { createDefaultExperimentConfig } from '../src/server/types.js'

describe('Batch 1 Regressions — Real DSH CLI + Hook Plugin E2E', () => {
  let tmpDir: string
  let projectDir: string
  let mockServer: ReturnType<typeof createHttpServer>
  let mockBaseUrl: string
  const dshRecordedBodies: any[] = []

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b1-dsh-hook-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'sample.txt'), 'Sample line 1\n', 'utf8')
    writeFileSync(join(projectDir, 'AGENTS.md'), 'SECRET_AGENTS_MD_POLLUTION_MARKER\n', 'utf8')

    mockServer = createHttpServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as any
          const model = String(body.model || '')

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
  })

  afterAll(async () => {
    await new Promise<void>((r) => mockServer?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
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

  it('restricts memory and MCP tools via tools.getAll(targetAgent) in DSH 0.3.0-rc.1 and preserves restrictableNames fallback', () => {
    const hookUrl = ensureDshHookPluginUrl()
    const runProbe = (cfg: { memoryEnabled?: boolean; mcpEnabled?: boolean }, mode: 'getAll' | 'view') => {
      const script = `
        import { apply } from ${JSON.stringify(hookUrl)};
        const handlers = {};
        const restrictCalls = [];
        const fakeCtx = {
          systemPrompt: { section: () => {} },
          get: () => ({ currentInitiator: () => null }),
          on: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
        };
        apply(fakeCtx, { jsonOutput: false, ...${JSON.stringify(cfg)} });
        const sampleTools = [
          { name: 'read' },
          { name: 'memory_search' },
          { name: 'lan_memory_save' },
          { name: 'mcp_github_issue' },
          { name: 'run_code' },
        ];
        const toolsApi = ${JSON.stringify(mode)} === 'getAll'
          ? { getAll: () => sampleTools }
          : { view: () => ({ restrictableNames: new Set(['read', 'memory_search', 'mcp_docs', 'run_code']) }) };
        const targetAgent = {
          session: {},
          ctx: { tools: { ...toolsApi, restrict: (arg) => restrictCalls.push(arg) } },
        };
        for (const fn of handlers['agent/created'] ?? []) fn({ agent: targetAgent });
        process.stdout.write(JSON.stringify(restrictCalls));
      `
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
      return JSON.parse(out) as Array<Record<string, any>>
    }

    // DSH 0.3.0-rc.1: getAll(targetAgent) exists, view() does NOT exist
    expect(runProbe({ memoryEnabled: false, mcpEnabled: true }, 'getAll')).toEqual([
      { deny: ['memory_search', 'lan_memory_save'] },
    ])
    expect(runProbe({ memoryEnabled: true, mcpEnabled: false }, 'getAll')).toEqual([
      { deny: ['memory_search', 'mcp_github_issue'] },
    ])
    expect(runProbe({ memoryEnabled: false, mcpEnabled: false }, 'getAll')).toEqual([
      { deny: ['memory_search', 'lan_memory_save', 'mcp_github_issue'] },
    ])

    // Older mock/version fallback: view(targetAgent).restrictableNames when getAll is absent
    expect(runProbe({ memoryEnabled: false, mcpEnabled: false }, 'view')).toEqual([
      { deny: ['memory_search', 'mcp_docs'] },
    ])
  })
})
