import { timingSafeEqual, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { WebServerRequestMiddleware } from './preview-sandbox-proxy.js'

export const AGENT_TOKEN_HEADER = 'x-task-board-agent-token'

export interface AgentRuntimeInfo {
  version: 1
  pid: number
  host: string
  port: number
  apiPrefix: string
  agentToken: string
  dshHome: string
  startedAt: number
}

export function resolveRuntimeInfoPath(dshHome?: string): string {
  const base = (dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')).trim()
  return join(base, 'task-board', 'runtime.json')
}

export function createAgentToken(): string {
  return randomBytes(32).toString('base64url')
}

export function writeRuntimeInfo(info: AgentRuntimeInfo): string {
  const filePath = resolveRuntimeInfoPath(info.dshHome)
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const serialized = JSON.stringify(info, null, 2)
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(tmpPath, filePath)
  } catch {
    writeFileSync(filePath, serialized, { encoding: 'utf8', mode: 0o600 })
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort temp cleanup
    }
  }
  return filePath
}

export function readRuntimeInfo(dshHome?: string): AgentRuntimeInfo | null {
  const filePath = resolveRuntimeInfoPath(dshHome)
  if (!existsSync(filePath)) return null
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AgentRuntimeInfo>
    if (
      raw.version !== 1 ||
      typeof raw.pid !== 'number' ||
      typeof raw.host !== 'string' ||
      typeof raw.port !== 'number' ||
      raw.port <= 0 ||
      typeof raw.apiPrefix !== 'string' ||
      typeof raw.agentToken !== 'string' ||
      raw.agentToken.length < 16
    ) {
      return null
    }
    return raw as AgentRuntimeInfo
  } catch {
    return null
  }
}

export function removeRuntimeInfoIfOwned(
  filePath: string,
  expectedPid: number,
  expectedToken: string,
): void {
  if (!existsSync(filePath)) return
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AgentRuntimeInfo>
    if (raw.pid === expectedPid && raw.agentToken === expectedToken) {
      unlinkSync(filePath)
    }
  } catch {
    // Non-fatal on shutdown
  }
}

function isLoopbackAddr(addr: string | undefined): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/**
 * Accepts only same-machine requests (loopback or matching local socket address)
 * and strictly rejects any request carrying an `Origin` header (anti-browser CSRF/CORS).
 */
export function isSameMachineRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.trim().length > 0) return false
  if (Array.isArray(origin) && origin.length > 0) return false

  const remote = req.socket?.remoteAddress
  const local = req.socket?.localAddress
  if (isLoopbackAddr(remote)) return true
  if (remote && local && remote === local) return true
  return false
}

function readSingleHeader(req: IncomingMessage, lowerName: string): string | undefined {
  const val = req.headers[lowerName]
  if (typeof val === 'string') return val.trim() || undefined
  if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') {
    return val[0].trim() || undefined
  }
  return undefined
}

export function verifyAgentTokenHeader(
  req: IncomingMessage,
  expectedToken: string | undefined,
): boolean {
  if (!expectedToken || expectedToken.length < 16) return false
  if (!isSameMachineRequest(req)) return false
  const supplied = readSingleHeader(req, AGENT_TOKEN_HEADER)
  if (!supplied) return false
  const a = Buffer.from(supplied, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * `webserver/request` middleware enabling authenticated local external Agents
 * (e.g. Antigravity stdio MCP / lifecycle hook) to talk directly to task-board
 * routes on loopback using the 256-bit `runtime.json` token without browser cookies.
 *
 * - No `x-task-board-agent-token` header -> passes through untouched to DSH cookie auth.
 * - Header present but invalid / cross-origin / remote -> `403` fail-closed.
 * - Valid token from same machine -> invokes `handler(req, res)` directly.
 */
export function createLocalAgentMiddleware(opts: {
  apiPrefix: string
  expectedToken: string
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
}): WebServerRequestMiddleware {
  const prefix = opts.apiPrefix.endsWith('/') ? opts.apiPrefix.slice(0, -1) : opts.apiPrefix
  return async (req: IncomingMessage, res: ServerResponse, next: () => Promise<void> | void): Promise<void> => {
    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      await next()
      return
    }
    const headerPresent = req.headers[AGENT_TOKEN_HEADER] !== undefined
    if (!headerPresent) {
      await next()
      return
    }
    if (!verifyAgentTokenHeader(req, opts.expectedToken)) {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify({ ok: false, error: 'Forbidden (invalid local agent token)' }))
      return
    }
    await opts.handler(req, res)
  }
}

export function resolveBaseUrlFromRuntime(info: AgentRuntimeInfo): string {
  const host = info.host === '::' || info.host === '0.0.0.0' || !info.host ? '127.0.0.1' : info.host
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `http://${formattedHost}:${info.port}${info.apiPrefix}`
}
