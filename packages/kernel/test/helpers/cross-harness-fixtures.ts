import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitSync } from './dsh-relay-fixtures.js'

export interface ScriptedToolCall {
  name: string
  input: Record<string, unknown>
}

export interface FakeAnthropicTurnPlan {
  matchPrompt?: (promptText: string, requestCount: number) => boolean
  toolCalls?: ScriptedToolCall[]
  finalText: string | ((toolResults: Array<{ is_error?: boolean; content?: string }>) => string)
}

export interface FakeAnthropicServer {
  baseUrl: string
  requests: Array<{ messagesCount: number; lastRole?: string }>
  close: () => Promise<void>
}

function extractInitialUserPrompt(messages: Array<Record<string, any>>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) {
      const hasToolResult = msg.content.some((b: any) => b?.type === 'tool_result')
      if (hasToolResult) continue
      const texts = msg.content
        .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
        .map((b: any) => b.text)
      if (texts.length > 0) return texts.join('\n')
    }
  }
  return ''
}

function collectToolResults(messages: Array<Record<string, any>>): Array<{ is_error?: boolean; content?: string }> {
  const out: Array<{ is_error?: boolean; content?: string }> = []
  for (const m of messages) {
    if (m?.role !== 'user' || !Array.isArray(m.content)) continue
    for (const b of m.content) {
      if (b?.type === 'tool_result') {
        out.push({ is_error: Boolean(b.is_error), content: typeof b.content === 'string' ? b.content : '' })
      }
    }
  }
  return out
}

function countAssistantToolUsesSinceLastUserText(messages: Array<Record<string, any>>): number {
  let count = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role === 'user') {
      if (typeof m.content === 'string') break
      if (Array.isArray(m.content) && !m.content.some((b: any) => b?.type === 'tool_result')) break
    }
    if (m?.role === 'assistant' && Array.isArray(m.content)) {
      count += m.content.filter((b: any) => b?.type === 'tool_use').length
    }
  }
  return count
}

/**
 * Starts a local loopback fake Anthropic `/v1/messages` SSE server so tests can
 * execute the REAL local `claude.exe` binary deterministically offline.
 */
export async function startFakeAnthropicServer(
  resolvePlan: (promptText: string, reqIndex: number) => FakeAnthropicTurnPlan,
): Promise<FakeAnthropicServer> {
  const requests: Array<{ messagesCount: number; lastRole?: string }> = []
  let reqSeq = 0

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const bodyStr = Buffer.concat(chunks).toString('utf8')

    if (!req.url?.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'not_found', message: `Unhandled ${req.url}` } }))
      return
    }

    const body = JSON.parse(bodyStr || '{}') as { model?: string; stream?: boolean; messages?: Array<Record<string, any>> }
    const messages = Array.isArray(body.messages) ? body.messages : []
    reqSeq += 1
    requests.push({ messagesCount: messages.length, lastRole: messages.at(-1)?.role })

    const promptText = extractInitialUserPrompt(messages)
    const plan = resolvePlan(promptText, reqSeq)
    const toolCalls = plan.toolCalls ?? []
    const usedTools = countAssistantToolUsesSinceLastUserText(messages)
    const nextTool = usedTools < toolCalls.length ? toolCalls[usedTools] : undefined

    const msgId = `msg_${randomUUID().slice(0, 8)}`
    const toolUseId = `toolu_${randomUUID().slice(0, 8)}`
    const toolResults = collectToolResults(messages)
    const finalText = typeof plan.finalText === 'function' ? plan.finalText(toolResults) : plan.finalText

    if (body.stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      const sendEv = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }
      sendEv('message_start', {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: body.model || 'claude-sonnet-4-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 1 },
        },
      })
      if (nextTool) {
        sendEv('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: toolUseId, name: nextTool.name, input: {} },
        })
        sendEv('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(nextTool.input) },
        })
        sendEv('content_block_stop', { type: 'content_block_stop', index: 0 })
        sendEv('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 15 },
        })
      } else {
        const mid = Math.max(1, Math.floor(finalText.length / 2))
        const parts = finalText.length > 1 ? [finalText.slice(0, mid), finalText.slice(mid)] : [finalText]
        sendEv('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })
        for (const part of parts) {
          if (part) {
            sendEv('content_block_delta', {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: part },
            })
          }
        }
        sendEv('content_block_stop', { type: 'content_block_stop', index: 0 })
        sendEv('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 8 },
        })
      }
      sendEv('message_stop', { type: 'message_stop' })
      res.end()
      return
    }

    const content = nextTool
      ? [{ type: 'tool_use', id: toolUseId, name: nextTool.name, input: nextTool.input }]
      : [{ type: 'text', text: finalText }]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: body.model || 'claude-sonnet-4-5',
        content,
        stop_reason: nextTool ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 10 },
      }),
    )
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      await new Promise<void>((r) => {
        server.close(() => r())
        server.closeAllConnections?.()
      })
    },
  }
}

/**
 * Creates a sample Git repository with an ignored `node_modules/shared-dep` package
 * so Worktree dependency junction reuse and unit test execution are exercised realistically.
 */
export function initCrossHarnessSampleRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  gitSync(dir, ['init'])
  gitSync(dir, ['config', 'user.email', 'test@workbench.local'])
  gitSync(dir, ['config', 'user.name', 'Workbench Test'])

  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n', 'utf8')
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'sample-cross-harness-repo', type: 'module', version: '0.1.0' }, null, 2),
    'utf8',
  )
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a + b\n}\n', 'utf8')
  mkdirSync(join(dir, 'plan'), { recursive: true })
  writeFileSync(join(dir, 'plan', 'spec.md'), '# Target Spec\nAdd multiply(a, b) using shared-dep.\n', 'utf8')

  gitSync(dir, ['add', '.'])
  gitSync(dir, ['commit', '-m', 'init sample repo'])

  // Uncommitted local dependency folder (reused via junction in L1 git-worktree)
  mkdirSync(join(dir, 'node_modules', 'shared-dep'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules', 'shared-dep', 'index.js'),
    'export function scale(a, b) {\n  return a * b\n}\n',
    'utf8',
  )
}
