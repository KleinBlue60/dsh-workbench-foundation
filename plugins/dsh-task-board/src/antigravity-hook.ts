import http from 'node:http'
import {
  AGENT_TOKEN_HEADER,
  assertLoopbackUrl,
  readRuntimeInfo,
  resolveBaseUrlFromRuntime,
} from './agent-bridge-auth.js'

const NODE_ID = (process.env.TASK_BOARD_NODE_ID || 'antigravity').trim()
const TIMEOUT_MS = 1_200
const MAX_RESPONSE_BYTES = 1024 * 1024

interface HookInput {
  hookEventName?: string
  invocationNum?: number
  conversationId?: string
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let raw = ''
    const timer = setTimeout(() => resolve(raw), 500)
    timer.unref?.()
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk: string) => {
      raw += chunk
    })
    process.stdin.on('end', () => {
      clearTimeout(timer)
      resolve(raw)
    })
    process.stdin.on('error', () => {
      clearTimeout(timer)
      resolve(raw)
    })
  })
}

function getJson(baseUrl: string, token: string, subPath: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let fullUrl: URL
    try {
      fullUrl = assertLoopbackUrl(`${baseUrl}${subPath}`, 'TASK_BOARD_URL')
    } catch {
      resolve(null)
      return
    }
    const req = http.request(
      {
        hostname: fullUrl.hostname.replace(/^\[|\]$/g, ''),
        port: fullUrl.port || 80,
        path: `${fullUrl.pathname}${fullUrl.search}`,
        method: 'GET',
        timeout: TIMEOUT_MS,
        headers: { [AGENT_TOKEN_HEADER]: token },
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
            req.destroy()
            resolve(null)
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          if (overflowed) return
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            resolve(null)
            return
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
          } catch {
            resolve(null)
          }
        })
      },
    )
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
    req.end()
  })
}

function emitEmpty(): void {
  process.stdout.write('{}\n')
}

async function main(): Promise<void> {
  const raw = await readStdin()
  let input: HookInput = {}
  try {
    input = raw.trim() ? (JSON.parse(raw) as HookInput) : {}
  } catch {
    emitEmpty()
    return
  }

  const eventName = input.hookEventName || ''
  if (eventName === 'PreInvocation' && input.invocationNum !== 0) {
    emitEmpty()
    return
  }
  if (eventName !== 'SessionStart' && eventName !== 'PreInvocation') {
    emitEmpty()
    return
  }

  const envUrl = (process.env.TASK_BOARD_URL || '').trim().replace(/\/+$/, '')
  const envToken = (process.env.TASK_BOARD_AGENT_TOKEN || '').trim()
  let baseUrl: string
  let token: string
  if (envUrl && envToken) {
    try {
      assertLoopbackUrl(envUrl, 'TASK_BOARD_URL')
    } catch {
      emitEmpty()
      return
    }
    baseUrl = envUrl
    token = envToken
  } else {
    const info = readRuntimeInfo(process.env.DSH_HOME)
    if (!info) {
      emitEmpty()
      return
    }
    try {
      baseUrl = resolveBaseUrlFromRuntime(info)
    } catch {
      emitEmpty()
      return
    }
    token = info.agentToken
  }

  const tasksRes = await getJson(baseUrl, token, '/tasks')
  const tasks = Array.isArray(tasksRes?.tasks)
    ? (tasksRes.tasks as Array<{
        id?: string
        title?: string
        stage?: string
        paused?: boolean
        assignedNodeId?: string | null
        reviewerNodeId?: string | null
      }>)
    : []

  const activeForMe = tasks.filter(
    (t) =>
      !t.paused &&
      (t.stage === 'confirm' ||
        t.stage === 'queued' ||
        t.stage === 'developing' ||
        t.stage === 'verifying') &&
      (t.assignedNodeId === NODE_ID || t.reviewerNodeId === NODE_ID),
  )

  if (activeForMe.length === 0) {
    emitEmpty()
    return
  }

  const lines = activeForMe
    .slice(0, 5)
    .map((t) => `- [${t.id}] (${t.stage}) ${t.title ?? ''}`)
    .join('\n')

  const payload = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `DSH Task Board has ${activeForMe.length} active task(s) assigned to ${NODE_ID}:\n${lines}\nUse task_board_get_task / task_board_reply / task_board_claim_task / task_board_complete_run MCP tools when relevant.`,
        },
      },
    ],
  }
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

main().catch(() => {
  emitEmpty()
})
