import { createServer as createHttpServer } from 'node:http'

export interface Batch2MockState {
  recordedChatBodies: any[]
  flakyTurn1Calls: number
  failDshTurn2Run: boolean
  memHealthCalls: number
  memCommitCalls: number
  memSearchCalls: number
}

export interface Batch2MockServer {
  baseUrl: string
  memEndpoint: string
  state: Batch2MockState
  close: () => Promise<void>
}

export async function createBatch2MockServer(): Promise<Batch2MockServer> {
  const state: Batch2MockState = {
    recordedChatBodies: [],
    flakyTurn1Calls: 0,
    failDshTurn2Run: false,
    memHealthCalls: 0,
    memCommitCalls: 0,
    memSearchCalls: 0,
  }

  const server = createHttpServer((req, res) => {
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
          state.memHealthCalls += 1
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
          state.memSearchCalls += 1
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
          state.memCommitCalls += 1
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id,
              result: {
                structuredContent: {
                  proposalId: `prop_${state.memCommitCalls}`,
                  status: 'published',
                  reviewUrl: `http://nas.local/review/${state.memCommitCalls}?ws=${toolArgs.workspaceId}`,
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
        state.recordedChatBodies.push(body)
        const model = String(body.model || '')

        if (model === 'retry-flaky-model') {
          const msgsJson = JSON.stringify(body.messages || [])
          // First attempt on Turn 1 fails with 503; retry on Turn 1 and Turn 2 succeed!
          if (!msgsJson.includes('TURN2_FOLLOWUP') && state.flakyTurn1Calls === 0) {
            state.flakyTurn1Calls += 1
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
            if (state.failDshTurn2Run) {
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

  let baseUrl = ''
  let memEndpoint = ''
  await new Promise<void>((r) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      baseUrl = `http://127.0.0.1:${port}/v1`
      memEndpoint = `http://127.0.0.1:${port}/mcp-mem`
      r()
    })
  })

  return {
    baseUrl,
    memEndpoint,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}
