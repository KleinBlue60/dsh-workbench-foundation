import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ApiHarnessRunner } from '../src/server/runners/api-harness.js'
import { createDefaultExperimentConfig } from '../src/server/types.js'

describe('Batch 1 Regressions — Multi-Protocol Tool Merging, ThoughtSignature & Timeout', () => {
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
