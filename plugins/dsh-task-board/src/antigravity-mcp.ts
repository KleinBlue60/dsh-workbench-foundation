import http from 'node:http'
import { createInterface } from 'node:readline'
import {
  AGENT_TOKEN_HEADER,
  assertLoopbackUrl,
  readRuntimeInfo,
  resolveBaseUrlFromRuntime,
} from './agent-bridge-auth.js'
import {
  COMPLETE_RUN_OUTCOMES,
  TASK_RUN_ROLES,
  isCompleteRunOutcome,
  isTaskRunRole,
} from './types.js'

const NODE_ID = (process.env.TASK_BOARD_NODE_ID || 'antigravity').trim()
const NODE_NAME = (process.env.TASK_BOARD_NODE_NAME || 'Antigravity (反重力)').trim()
const DEFAULT_CAPS = ['code_edit', 'explore', 'test_run', 'cross_model_review', 'image_gen']
const DEFAULT_MAX_CONCURRENCY = Math.max(1, Number.parseInt(process.env.TASK_BOARD_MAX_CONCURRENCY || '2', 10) || 2)
const HEARTBEAT_INTERVAL_MS = 15_000
const RETRY_REGISTER_MS = 5_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

interface EndpointConfig {
  baseUrl: string
  token: string
}

function resolveEndpoint(): EndpointConfig | null {
  const envUrl = (process.env.TASK_BOARD_URL || '').trim().replace(/\/+$/, '')
  const envToken = (process.env.TASK_BOARD_AGENT_TOKEN || '').trim()
  if (envUrl && envToken) {
    try {
      assertLoopbackUrl(envUrl, 'TASK_BOARD_URL')
    } catch {
      return null
    }
    return { baseUrl: envUrl, token: envToken }
  }
  const info = readRuntimeInfo(process.env.DSH_HOME)
  if (!info) return null
  try {
    return {
      baseUrl: resolveBaseUrlFromRuntime(info),
      token: info.agentToken,
    }
  } catch {
    return null
  }
}

function requestJson(
  endpoint: EndpointConfig,
  method: string,
  subPath: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    let fullUrl: URL
    try {
      fullUrl = assertLoopbackUrl(`${endpoint.baseUrl}${subPath}`, 'TASK_BOARD_URL')
    } catch (err) {
      reject(err)
      return
    }
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = http.request(
      {
        hostname: fullUrl.hostname.replace(/^\[|\]$/g, ''),
        port: fullUrl.port || 80,
        path: `${fullUrl.pathname}${fullUrl.search}`,
        method,
        timeout: timeoutMs,
        headers: {
          [AGENT_TOKEN_HEADER]: endpoint.token,
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        let totalBytes = 0
        let overflowed = false
        res.on('data', (c: Buffer) => {
          totalBytes += c.byteLength
          if (totalBytes > MAX_RESPONSE_BYTES) {
            overflowed = true
            res.destroy()
            req.destroy(new Error(`Task board response exceeded ${MAX_RESPONSE_BYTES} bytes`))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          if (overflowed) return
          const text = Buffer.concat(chunks).toString('utf8')
          try {
            const data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
            resolve({ status: res.statusCode ?? 0, data })
          } catch {
            resolve({ status: res.statusCode ?? 0, data: { ok: false, raw: text } })
          }
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error(`Task board request timed out (${method} ${subPath})`))
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function registerOnline(endpoint: EndpointConfig): Promise<boolean> {
  try {
    const res = await requestJson(endpoint, 'POST', '/nodes', {
      id: NODE_ID,
      displayName: NODE_NAME,
      kind: 'external_agent',
      connState: 'active_online',
      loadState: 'idle',
      declaredCapabilities: DEFAULT_CAPS,
      verifiedCapabilities: DEFAULT_CAPS,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      errorReason: null,
      lastHeartbeatAt: Date.now(),
    }, 5_000)
    return res.status >= 200 && res.status < 300
  } catch {
    return false
  }
}

async function sendHeartbeat(endpoint: EndpointConfig, connState: 'active_online' | 'offline_pending'): Promise<boolean> {
  try {
    const res = await requestJson(
      endpoint,
      'POST',
      `/nodes/${encodeURIComponent(NODE_ID)}/heartbeat`,
      { connState, loadState: 'idle' },
      3_000,
    )
    return res.status >= 200 && res.status < 300
  } catch {
    return false
  }
}

const TOOL_DEFINITIONS = [
  {
    name: 'task_board_status',
    description: 'Inspect the local DSH Task Board health, online harness nodes (including Antigravity), projects, and active task counts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'task_board_list_tasks',
    description: 'List tasks from the local DSH Task Board with optional projectId and stage filters.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        stage: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task_board_get_task',
    description: 'Fetch full task details, collaboration messages, and recorded runs from the local DSH Task Board.',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_board_wait_events',
    description: 'Zero-polling long-poll wait for new DSH Task Board events after afterEventId (up to 25s).',
    inputSchema: {
      type: 'object',
      properties: {
        afterEventId: { type: 'number' },
        timeoutMs: { type: 'number' },
        projectId: { type: 'string' },
        taskId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task_board_reply',
    description: 'Post a reply message into a Task Board task chat stream attributed to this Antigravity node.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        content: { type: 'string' },
        senderSessionId: { type: 'string' },
      },
      required: ['taskId', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_board_claim_task',
    description: 'Claim a queued task and register an active run for this Antigravity node.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        expectedSpecVersion: { type: 'number' },
        role: { type: 'string', enum: [...TASK_RUN_ROLES] },
        sessionId: { type: 'string' },
      },
      required: ['taskId', 'expectedSpecVersion', 'sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_board_complete_run',
    description: 'Complete a previously registered Task Board run with outcome and summary.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        runId: { type: 'string' },
        submittedSpecVersion: { type: 'number' },
        outcome: { type: 'string', enum: [...COMPLETE_RUN_OUTCOMES] },
        summary: { type: 'string' },
        artifactHash: { type: 'string' },
      },
      required: ['taskId', 'runId', 'submittedSpecVersion', 'outcome'],
      additionalProperties: false,
    },
  },
] as const

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const endpoint = resolveEndpoint()
  if (!endpoint) {
    return {
      ok: false,
      error: 'DSH Task Board is not running (runtime.json not found). Start `dsh web` first.',
    }
  }
  await ensureOnline(endpoint)

  switch (name) {
    case 'task_board_status': {
      const [h, n, p, t] = await Promise.all([
        requestJson(endpoint, 'GET', '/health'),
        requestJson(endpoint, 'GET', '/nodes'),
        requestJson(endpoint, 'GET', '/projects'),
        requestJson(endpoint, 'GET', '/tasks'),
      ])
      return {
        health: h.data,
        nodes: n.data.nodes ?? [],
        projects: p.data.projects ?? [],
        taskCount: Array.isArray(t.data.tasks) ? t.data.tasks.length : 0,
      }
    }
    case 'task_board_list_tasks': {
      const qs = new URLSearchParams()
      if (typeof args.projectId === 'string' && args.projectId) qs.set('projectId', args.projectId)
      if (typeof args.stage === 'string' && args.stage) qs.set('stage', args.stage)
      const q = qs.toString()
      const res = await requestJson(endpoint, 'GET', `/tasks${q ? `?${q}` : ''}`)
      return res.data
    }
    case 'task_board_get_task': {
      const taskId = String(args.taskId ?? '')
      const res = await requestJson(endpoint, 'GET', `/tasks/${encodeURIComponent(taskId)}`)
      return res.data
    }
    case 'task_board_wait_events': {
      const qs = new URLSearchParams()
      if (typeof args.afterEventId === 'number') qs.set('afterEventId', String(args.afterEventId))
      const rawTo = typeof args.timeoutMs === 'number' ? args.timeoutMs : 20_000
      const safeTo = Math.max(200, Math.min(rawTo, 25_000))
      qs.set('timeoutMs', String(safeTo))
      if (typeof args.projectId === 'string' && args.projectId) qs.set('projectId', args.projectId)
      if (typeof args.taskId === 'string' && args.taskId) qs.set('taskId', args.taskId)
      const res = await requestJson(endpoint, 'GET', `/events/wait?${qs.toString()}`, undefined, safeTo + 5_000)
      return res.data
    }
    case 'task_board_reply': {
      const taskId = String(args.taskId ?? '')
      const content = String(args.content ?? '')
      const res = await requestJson(endpoint, 'POST', `/tasks/${encodeURIComponent(taskId)}/messages`, {
        senderKind: 'ai',
        senderId: NODE_ID,
        senderSessionId:
          typeof args.senderSessionId === 'string' && args.senderSessionId
            ? args.senderSessionId
            : `agy_${NODE_ID}`,
        content,
      })
      return res.data
    }
    case 'task_board_claim_task': {
      const taskId = String(args.taskId ?? '')
      const expectedSpecVersion = Number(args.expectedSpecVersion)
      const rawRole = args.role === undefined ? 'implement' : args.role
      if (!isTaskRunRole(rawRole)) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          error: `Invalid run role "${String(rawRole)}". Allowed values: ${TASK_RUN_ROLES.join(', ')}`,
        }
      }
      const sessionId = String(args.sessionId ?? '')
      const claim = await requestJson(endpoint, 'POST', `/tasks/${encodeURIComponent(taskId)}/claim`, {
        nodeId: NODE_ID,
        expectedSpecVersion,
      })
      if (claim.status < 200 || claim.status >= 300) return claim.data
      const run = await requestJson(endpoint, 'POST', `/tasks/${encodeURIComponent(taskId)}/runs`, {
        specVersion: expectedSpecVersion,
        role: rawRole,
        nodeId: NODE_ID,
        sessionId,
      })
      if (run.status < 200 || run.status >= 300) return run.data
      return { ok: true, task: claim.data.task, run: run.data.run }
    }
    case 'task_board_complete_run': {
      const taskId = String(args.taskId ?? '')
      const runId = String(args.runId ?? '')
      const rawOutcome = args.outcome === undefined ? 'accepted' : args.outcome
      if (!isCompleteRunOutcome(rawOutcome)) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          error: `Invalid run outcome "${String(rawOutcome)}". Allowed values: ${COMPLETE_RUN_OUTCOMES.join(', ')}`,
        }
      }
      const res = await requestJson(
        endpoint,
        'POST',
        `/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/complete`,
        {
          submittedSpecVersion: Number(args.submittedSpecVersion),
          outcome: rawOutcome,
          ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
          ...(typeof args.artifactHash === 'string' ? { artifactHash: args.artifactHash } : {}),
        },
      )
      return res.data
    }
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

let activeEndpoint: EndpointConfig | null = null
let registered = false
let hbTimer: ReturnType<typeof setInterval> | null = null
let shuttingDown = false

async function ensureOnline(endpoint: EndpointConfig): Promise<void> {
  if (activeEndpoint && activeEndpoint.baseUrl === endpoint.baseUrl && activeEndpoint.token === endpoint.token && registered) {
    return
  }
  activeEndpoint = endpoint
  registered = await registerOnline(endpoint)
}

async function maintainConnection(): Promise<void> {
  if (shuttingDown) return
  const endpoint = resolveEndpoint()
  if (!endpoint) {
    registered = false
    activeEndpoint = null
    return
  }
  if (!registered || !activeEndpoint || activeEndpoint.token !== endpoint.token || activeEndpoint.baseUrl !== endpoint.baseUrl) {
    activeEndpoint = endpoint
    registered = await registerOnline(endpoint)
    return
  }
  const ok = await sendHeartbeat(endpoint, 'active_online')
  if (!ok) {
    registered = await registerOnline(endpoint)
  }
}

function writeJsonRpc(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

async function handleRpcLine(line: string): Promise<void> {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> }
  try {
    msg = JSON.parse(trimmed) as typeof msg
  } catch {
    return
  }
  const id = msg.id
  const method = msg.method
  if (!method) return

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return
  }
  if (method === 'initialize') {
    const clientProto = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-03-26'
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientProto,
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-task-board', version: '0.1.0' },
      },
    })
    return
  }
  if (method === 'ping') {
    writeJsonRpc({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'tools/list') {
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      result: { tools: TOOL_DEFINITIONS },
    })
    return
  }
  if (method === 'tools/call') {
    const toolName = typeof msg.params?.name === 'string' ? msg.params.name : ''
    const toolArgs =
      msg.params?.arguments && typeof msg.params.arguments === 'object'
        ? (msg.params.arguments as Record<string, unknown>)
        : {}
    try {
      const output = await callTool(toolName, toolArgs)
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        },
      })
    } catch (err) {
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      })
    }
    return
  }
  if (id !== undefined) {
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  if (hbTimer) {
    clearInterval(hbTimer)
    hbTimer = null
  }
  if (activeEndpoint && registered) {
    await sendHeartbeat(activeEndpoint, 'offline_pending')
  }
  process.exit(0)
}

function main(): void {
  void maintainConnection()
  hbTimer = setInterval(() => {
    void maintainConnection()
  }, registered ? HEARTBEAT_INTERVAL_MS : RETRY_REGISTER_MS)
  hbTimer.unref?.()

  // Switch between fast reconnect (5s) and normal heartbeat (15s) cleanly
  let lastState = false
  const paceTimer = setInterval(() => {
    if (shuttingDown || lastState === registered) return
    lastState = registered
    if (hbTimer) clearInterval(hbTimer)
    hbTimer = setInterval(() => {
      void maintainConnection()
    }, registered ? HEARTBEAT_INTERVAL_MS : RETRY_REGISTER_MS)
    hbTimer.unref?.()
  }, 1_000)
  paceTimer.unref?.()

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    void handleRpcLine(line)
  })
  rl.on('close', () => {
    void shutdown()
  })
  process.on('SIGINT', () => {
    void shutdown()
  })
  process.on('SIGTERM', () => {
    void shutdown()
  })
}

main()
