import { randomBytes } from 'node:crypto'
import { Context, Service } from 'cordis'
import '@workbench/kernel'
import './collab.js'
import type { Context as HonoContext } from 'hono'
import type {
  BlackboardPatch,
  MemoryCommitInput,
  MessageArtifact,
  MessageKind,
} from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    mcpServer: McpServerService
  }
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: Record<string, any>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

const PROTOCOL_VERSION = '2025-03-26'

const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'workbench_list_workspaces',
    description: 'List all collaborative project workspaces with active session & pending approval counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'workbench_join_workspace',
    description:
      'Single-step join macro: register or refresh a Harness session, fetch unread inbox messages, and read the current live blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
        harness: { type: 'string', description: 'Harness identifier (e.g. dsh, workbuddy, claude-code)' },
        label: { type: 'string', description: 'Human-readable session label' },
        externalSessionId: { type: 'string', description: 'Optional external harness session ID for reuse' },
      },
      required: ['workspaceId', 'harness'],
    },
  },
  {
    name: 'workbench_register_session',
    description: 'Register or refresh a Harness session in a project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        harness: { type: 'string' },
        label: { type: 'string' },
        externalSessionId: { type: 'string' },
      },
      required: ['workspaceId', 'harness'],
    },
  },
  {
    name: 'workbench_send_message',
    description:
      'Send a message or handoff to another Harness/session or human. Automatically enforces maxHops circuit breaker and approvalPolicy gates.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        fromSessionId: { type: 'string' },
        to: { type: 'string', description: 'Target sessionId, harness name (e.g. dsh, workbuddy), "all", or "human"' },
        content: { type: 'string' },
        kind: { type: 'string', enum: ['chat', 'handoff', 'result', 'system'] },
        threadId: { type: 'string' },
        parentMessageId: { type: 'string' },
        ackRequired: { type: 'boolean' },
        artifacts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              uri: { type: 'string' },
              summary: { type: 'string' },
            },
            required: ['name'],
          },
        },
      },
      required: ['workspaceId', 'fromSessionId', 'to', 'content'],
    },
  },
  {
    name: 'workbench_reply_message',
    description: 'Reply to and acknowledge a message, optionally patching the live blackboard in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string' },
        fromSessionId: { type: 'string' },
        content: { type: 'string' },
        ack: { type: 'boolean' },
        blackboardPatch: { type: 'object' },
      },
      required: ['messageId', 'fromSessionId', 'content'],
    },
  },
  {
    name: 'workbench_pull_inbox',
    description: 'Non-blocking pull of unread messages addressed to a session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        ack: { type: 'boolean' },
        limit: { type: 'number' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'workbench_wait_message',
    description: 'Long-poll wait (up to 60s) for incoming messages addressed to a session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        timeoutSec: { type: 'number', minimum: 1, maximum: 60 },
        ack: { type: 'boolean' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'workbench_get_channel_history',
    description: 'Read collaboration channel message history for a workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        limit: { type: 'number' },
        beforeId: { type: 'string' },
        threadId: { type: 'string' },
      },
      required: ['workspaceId'],
    },
  },
  {
    name: 'workbench_read_blackboard',
    description: 'Read the lightweight Live Blackboard for a workspace (goal, constraints, variables, pinnedRefs, handoffs, markdown).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
      },
      required: ['workspaceId'],
    },
  },
  {
    name: 'workbench_update_blackboard',
    description: 'Incrementally patch the Live Blackboard and broadcast updates in real time.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        patch: { type: 'object' },
        actor: { type: 'string' },
      },
      required: ['workspaceId', 'patch', 'actor'],
    },
  },
  {
    name: 'workbench_reserve_files',
    description: 'Acquire advisory file edit reservations (leases with TTL) to prevent concurrent edits across Harnesses.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        sessionId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        ttlSec: { type: 'number' },
        exclusive: { type: 'boolean' },
        reason: { type: 'string' },
      },
      required: ['workspaceId', 'sessionId', 'paths'],
    },
  },
  {
    name: 'workbench_release_files',
    description: 'Release advisory file edit reservations held by a session.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        sessionId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
      },
      required: ['workspaceId', 'sessionId'],
    },
  },
  {
    name: 'workbench_search_memory',
    description: 'Search both the hot Live Blackboard and cold lan-memory long-term memory bridge.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        workspaceId: { type: 'string' },
        scope: { type: 'string', enum: ['hot', 'cold', 'all'] },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'workbench_commit_memory',
    description: 'Commit a decision, pitfall, verified solution, or summary to lan-memory.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        kind: { type: 'string', enum: ['decision', 'pitfall', 'verified', 'summary'] },
        title: { type: 'string' },
        content: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['workspaceId', 'kind', 'title', 'content'],
    },
  },
]

const MCP_RESOURCES = [
  {
    uri: 'workbench://workspaces',
    name: 'All Workspaces',
    description: 'Index of all collaborative project workspaces (JSON).',
    mimeType: 'application/json',
  },
]

const MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'workbench://workspace/{workspaceId}/blackboard',
    name: 'Workspace Live Blackboard',
    description: 'Current Live Blackboard snapshot rendered in Markdown.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'workbench://workspace/{workspaceId}/channel',
    name: 'Workspace Channel Summary',
    description: 'Latest 30 collaboration channel messages rendered in Markdown.',
    mimeType: 'text/markdown',
  },
]

export class McpServerService extends Service {
  static inject = ['server', 'collab', 'workbenchLogger']

  private sessions = new Map<string, { createdAt: number }>()
  private sseControllers = new Set<{
    controller: ReadableStreamDefaultController<Uint8Array>
    keepalive: ReturnType<typeof setInterval>
  }>()

  constructor(ctx: Context) {
    super(ctx, 'mcpServer')
    this.registerRoutes()

    ctx.effect(() => () => {
      for (const entry of [...this.sseControllers]) {
        clearInterval(entry.keepalive)
        try {
          entry.controller.close()
        } catch {
          // ignore
        }
        this.sseControllers.delete(entry)
      }
      this.sessions.clear()
    }, 'mcpServer.cleanup()')
  }

  get toolNames(): string[] {
    return MCP_TOOLS.map((t) => t.name)
  }

  private registerRoutes() {
    const app = this.ctx.server.app

    app.post('/mcp', async (c) => this.handlePost(c))
    app.get('/mcp', (c) => this.handleGet(c))
    app.delete('/mcp', (c) => this.handleDelete(c))
  }

  private async handlePost(c: HonoContext): Promise<Response> {
    let payload: unknown
    try {
      payload = await c.req.json()
    } catch {
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        },
        400,
      )
    }

    let sessionId = c.req.header('mcp-session-id') || undefined
    const isBatch = Array.isArray(payload)
    const requests = (isBatch ? payload : [payload]) as JsonRpcRequest[]

    if (!requests.length) {
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty batch' },
        },
        400,
      )
    }

    const responses: JsonRpcResponse[] = []
    for (const req of requests) {
      if (!req || typeof req.method !== 'string') {
        responses.push({
          jsonrpc: '2.0',
          id: req?.id ?? null,
          error: { code: -32600, message: 'Invalid Request' },
        })
        continue
      }

      if (req.method === 'initialize' && !sessionId) {
        sessionId = `mcp_${randomBytes(6).toString('hex')}`
        this.sessions.set(sessionId, { createdAt: Date.now() })
      }

      // Notification (no id) -> execute side-effect if any, do not emit response object
      if (req.id === undefined) {
        continue
      }

      const res = await this.dispatchJsonRpc(req)
      responses.push(res)
    }

    const headers: Record<string, string> = {
      'Cache-Control': 'no-store',
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId
    }

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers })
    }

    const accept = c.req.header('accept') || ''
    const wantsOnlySse =
      accept.includes('text/event-stream') && !accept.includes('application/json')

    const bodyData = isBatch ? responses : responses[0]!
    if (wantsOnlySse) {
      const ssePayload = `event: message\ndata: ${JSON.stringify(bodyData)}\n\n`
      return new Response(ssePayload, {
        status: 200,
        headers: {
          ...headers,
          'Content-Type': 'text/event-stream; charset=utf-8',
        },
      })
    }

    return new Response(JSON.stringify(bodyData), {
      status: 200,
      headers: {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
      },
    })
  }

  private handleGet(c: HonoContext): Response {
    const encoder = new TextEncoder()
    let registered:
      | {
          controller: ReadableStreamDefaultController<Uint8Array>
          keepalive: ReturnType<typeof setInterval>
        }
      | undefined

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode(`: connected dsh-workbench mcp\n\n`))
        const keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`))
          } catch {
            clearInterval(keepalive)
          }
        }, 15000)
        keepalive.unref?.()
        registered = { controller, keepalive }
        this.sseControllers.add(registered)
      },
      cancel: () => {
        if (registered) {
          clearInterval(registered.keepalive)
          this.sseControllers.delete(registered)
        }
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  }

  private handleDelete(c: HonoContext): Response {
    const sessionId = c.req.header('mcp-session-id')
    if (sessionId) {
      this.sessions.delete(sessionId)
    }
    return c.json({ ok: true, closed: Boolean(sessionId) })
  }

  private async dispatchJsonRpc(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null
    const params = req.params ?? {}

    try {
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: {
                name: 'dsh-workbench',
                version: '0.1.0',
              },
            },
          }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }

        case 'tools/call': {
          const name = String(params.name || '')
          const args = (params.arguments && typeof params.arguments === 'object'
            ? params.arguments
            : {}) as Record<string, any>
          try {
            const output = await this.executeTool(name, args)
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
                structuredContent: output,
                isError: false,
              },
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
                isError: true,
              },
            }
          }
        }

        case 'resources/list': {
          const workspaces = this.ctx.collab.listWorkspaces()
          const dynamicResources = workspaces.flatMap((ws) => [
            {
              uri: `workbench://workspace/${ws.id}/blackboard`,
              name: `${ws.name} · Blackboard`,
              description: `Live Blackboard for workspace ${ws.name}`,
              mimeType: 'text/markdown',
            },
            {
              uri: `workbench://workspace/${ws.id}/channel`,
              name: `${ws.name} · Channel`,
              description: `Latest 30 messages for workspace ${ws.name}`,
              mimeType: 'text/markdown',
            },
          ])
          return {
            jsonrpc: '2.0',
            id,
            result: { resources: [...MCP_RESOURCES, ...dynamicResources] },
          }
        }

        case 'resources/templates/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { resourceTemplates: MCP_RESOURCE_TEMPLATES },
          }

        case 'resources/read': {
          const uri = String(params.uri || '')
          const content = this.readResource(uri)
          return {
            jsonrpc: '2.0',
            id,
            result: { contents: [content] },
          }
        }

        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts: [] } }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          }
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      }
    }
  }

  private async executeTool(name: string, args: Record<string, any>): Promise<unknown> {
    const collab = this.ctx.collab

    switch (name) {
      case 'workbench_list_workspaces':
        return { workspaces: collab.listWorkspaces() }

      case 'workbench_join_workspace': {
        const res = collab.joinWorkspace({
          workspaceId: String(args.workspaceId),
          harness: String(args.harness),
          label: args.label ? String(args.label) : undefined,
          externalSessionId: args.externalSessionId ? String(args.externalSessionId) : undefined,
        })
        return {
          sessionId: res.sessionId,
          workspace: res.workspace,
          blackboard: res.blackboard,
          unreadMessages: res.unreadMessages,
        }
      }

      case 'workbench_register_session': {
        const session = collab.registerSession({
          workspaceId: String(args.workspaceId),
          harness: String(args.harness),
          label: args.label ? String(args.label) : undefined,
          externalSessionId: args.externalSessionId ? String(args.externalSessionId) : undefined,
        })
        return {
          sessionId: session.id,
          workspaceId: session.workspaceId,
          session,
        }
      }

      case 'workbench_send_message': {
        const msg = await collab.sendMessage({
          workspaceId: String(args.workspaceId),
          fromSessionId: args.fromSessionId ? String(args.fromSessionId) : undefined,
          to: String(args.to),
          content: String(args.content),
          kind: args.kind as MessageKind | undefined,
          threadId: args.threadId ? String(args.threadId) : undefined,
          parentMessageId: args.parentMessageId ? String(args.parentMessageId) : undefined,
          ackRequired: args.ackRequired !== undefined ? Boolean(args.ackRequired) : undefined,
          artifacts: Array.isArray(args.artifacts) ? (args.artifacts as MessageArtifact[]) : undefined,
        })
        return {
          messageId: msg.id,
          status: msg.status,
          hopCount: msg.hopCount,
          maxHops: msg.maxHops,
          threadId: msg.threadId,
          message: msg,
        }
      }

      case 'workbench_reply_message': {
        return await collab.replyMessage({
          messageId: String(args.messageId),
          fromSessionId: String(args.fromSessionId),
          content: String(args.content),
          ack: args.ack !== undefined ? Boolean(args.ack) : true,
          blackboardPatch: args.blackboardPatch as BlackboardPatch | undefined,
        })
      }

      case 'workbench_pull_inbox': {
        return collab.pullInbox(String(args.sessionId), {
          ack: Boolean(args.ack),
          limit: args.limit !== undefined ? Number(args.limit) : undefined,
        })
      }

      case 'workbench_wait_message': {
        const res = await collab.waitMessage(
          String(args.sessionId),
          args.timeoutSec !== undefined ? Number(args.timeoutSec) : 30,
          Boolean(args.ack),
        )
        return {
          timedOut: res.timedOut,
          messages: res.messages,
          blackboardVersion: res.blackboardVersion,
        }
      }

      case 'workbench_get_channel_history': {
        const messages = collab.getChannelHistory(String(args.workspaceId), {
          limit: args.limit !== undefined ? Number(args.limit) : undefined,
          beforeId: args.beforeId ? String(args.beforeId) : undefined,
          threadId: args.threadId ? String(args.threadId) : undefined,
        })
        return { messages }
      }

      case 'workbench_read_blackboard': {
        const bb = collab.readBlackboard(String(args.workspaceId))
        return {
          version: bb.version,
          goal: bb.goal,
          constraints: bb.constraints,
          variables: bb.variables,
          pinnedRefs: bb.pinnedRefs,
          handoffs: bb.handoffs,
          fileReservations: bb.fileReservations,
          markdown: bb.markdown,
        }
      }

      case 'workbench_update_blackboard': {
        const res = collab.updateBlackboard(
          String(args.workspaceId),
          (args.patch ?? {}) as BlackboardPatch,
          args.actor ? String(args.actor) : 'mcp',
        )
        return {
          version: res.version,
          updatedFields: res.updatedFields,
          blackboard: res.blackboard,
        }
      }

      case 'workbench_reserve_files': {
        return collab.reserveFiles({
          workspaceId: String(args.workspaceId),
          sessionId: String(args.sessionId),
          paths: Array.isArray(args.paths) ? args.paths.map(String) : [],
          ttlSec: args.ttlSec !== undefined ? Number(args.ttlSec) : undefined,
          exclusive: args.exclusive !== undefined ? Boolean(args.exclusive) : true,
          reason: args.reason ? String(args.reason) : undefined,
        })
      }

      case 'workbench_release_files': {
        return collab.releaseFiles({
          workspaceId: String(args.workspaceId),
          sessionId: String(args.sessionId),
          paths: Array.isArray(args.paths) ? args.paths.map(String) : undefined,
        })
      }

      case 'workbench_search_memory': {
        return await collab.searchMemory({
          query: String(args.query ?? ''),
          workspaceId: args.workspaceId ? String(args.workspaceId) : undefined,
          scope: (args.scope as 'hot' | 'cold' | 'all' | undefined) || 'all',
          limit: args.limit !== undefined ? Number(args.limit) : undefined,
        })
      }

      case 'workbench_commit_memory': {
        return await collab.commitMemory({
          workspaceId: String(args.workspaceId),
          kind: args.kind as MemoryCommitInput['kind'],
          title: String(args.title),
          content: String(args.content),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        })
      }

      default:
        throw new Error(`Unknown tool "${name}"`)
    }
  }

  private readResource(uri: string): { uri: string; mimeType: string; text: string } {
    if (uri === 'workbench://workspaces') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ workspaces: this.ctx.collab.listWorkspaces() }, null, 2),
      }
    }

    const bbMatch = /^workbench:\/\/workspace\/([^/]+)\/blackboard$/.exec(uri)
    if (bbMatch) {
      const wsId = decodeURIComponent(bbMatch[1]!)
      const bb = this.ctx.collab.readBlackboard(wsId)
      return {
        uri,
        mimeType: 'text/markdown',
        text: bb.markdown,
      }
    }

    const chMatch = /^workbench:\/\/workspace\/([^/]+)\/channel$/.exec(uri)
    if (chMatch) {
      const wsId = decodeURIComponent(chMatch[1]!)
      const ws = this.ctx.collab.getWorkspace(wsId)
      if (!ws) throw new Error(`Workspace "${wsId}" not found`)
      const messages = this.ctx.collab.getChannelHistory(wsId, { limit: 30 })
      const lines = [
        `# Channel Summary: ${ws.name} (latest ${messages.length})`,
        '',
        ...messages.map((m) => {
          const ts = new Date(m.createdAt).toISOString()
          return `- **${m.fromLabel}** (${m.fromHarness}) -> \`${m.to}\` [${m.kind}/${m.status} · Hop ${m.hopCount}/${m.maxHops}] (${ts}): ${m.content}`
        }),
      ]
      return {
        uri,
        mimeType: 'text/markdown',
        text: lines.join('\n'),
      }
    }

    throw new Error(`Resource not found: ${uri}`)
  }
}
