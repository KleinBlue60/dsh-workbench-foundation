import { createServer as createHttpServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ServerToClientFrame } from '@workbench/shared'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import * as CollabLegacyPlugin from '../src/index.js'
import { AcpAdapter } from '../src/adapters/acp.js'
import { LanMemoryBridge } from '../src/adapters/lan-memory-bridge.js'

class TestWsClient {
  private ws: WebSocket
  private seq = 0
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  public frames: ServerToClientFrame[] = []
  private frameWaiters: Array<(frame: ServerToClientFrame) => void> = []

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.addEventListener('message', (evt) => {
      const frame = JSON.parse(String(evt.data)) as ServerToClientFrame
      this.frames.push(frame)
      for (const w of this.frameWaiters) w(frame)

      if (frame.type === 'rpc:res') {
        const p = this.pending.get(frame.id)
        if (p) {
          this.pending.delete(frame.id)
          if (frame.ok) p.resolve(frame.data)
          else p.reject(new Error(frame.error?.message || 'RPC error'))
        }
      }
    })
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.addEventListener('open', () => resolveOpen(), { once: true })
      this.ws.addEventListener('error', () => rejectOpen(new Error('WS error')), { once: true })
    })
  }

  async waitForFrame(predicate: (f: ServerToClientFrame) => boolean, timeoutMs = 5000): Promise<ServerToClientFrame> {
    const existing = this.frames.find(predicate)
    if (existing) return existing
    return await new Promise((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        this.frameWaiters = this.frameWaiters.filter((x) => x !== onFrame)
        rejectFrame(new Error('Timed out waiting for WS frame'))
      }, timeoutMs)

      const onFrame = (f: ServerToClientFrame) => {
        if (predicate(f)) {
          clearTimeout(timer)
          this.frameWaiters = this.frameWaiters.filter((x) => x !== onFrame)
          resolveFrame(f)
        }
      }
      this.frameWaiters.push(onFrame)
    })
  }

  subscribe(key: string) {
    this.ws.send(JSON.stringify({ type: 'state:sub', key }))
  }

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `collab_${++this.seq}`
    return await new Promise<T>((resolveRpc, rejectRpc) => {
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

async function mcpPost(baseUrl: string, token: string, body: unknown, sessionId?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  }
  if (sessionId) headers['Mcp-Session-Id'] = sessionId
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id') || undefined,
    json: text ? JSON.parse(text) : null,
  }
}

async function mcpToolCall<T = any>(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  sessionId?: string,
) {
  const res = await mcpPost(
    baseUrl,
    token,
    {
      jsonrpc: '2.0',
      id: `tc_${Date.now()}_${Math.random()}`,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    sessionId,
  )
  expect(res.status).toBe(200)
  expect(res.json.result?.isError).not.toBe(true)
  return res.json.result.structuredContent as T
}

function runProcess(command: string, args: string[], stdinText?: string, timeoutMs = 10000) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveProc, rejectProc) => {
    const proc = spawn(command, args, { shell: false, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      rejectProc(new Error(`Process timed out: ${command} ${args.join(' ')}`))
    }, timeoutMs)

    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (c) => (stdout += c))
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (c) => (stderr += c))
    proc.on('error', (e) => {
      clearTimeout(timer)
      rejectProc(e)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      resolveProc({ code, stdout, stderr })
    })

    if (stdinText !== undefined) {
      proc.stdin.write(stdinText)
      proc.stdin.end()
    }
  })
}

describe('Cross-Harness Collaboration, Blackboard, MCP, Adapters & CLI', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let configPath: string
  let dbPath: string
  let wb: WorkbenchInstance
  let wsClient: TestWsClient

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-collab-test-'))
    configPath = join(tmpDir, 'workbench.yml')
    dbPath = join(tmpDir, 'workbench.db')
    writeFileSync(configPath, 'plugins: []\n', 'utf-8')

    wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot,
      configPath,
      dbPath,
      watchServerFiles: false,
    })

    await wb.ctx.use(CollabLegacyPlugin, { acpAdapters: [] })

    wsClient = new TestWsClient(wb.wsUrl, wb.launchToken)
    await wsClient.open()
  }, 20000)

  afterAll(async () => {
    wsClient?.close()
    await wb?.stop()
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('creates workspaces, updates Live Blackboard, and pushes WS state patches', async () => {
    wsClient.subscribe('collab:workspaces')
    const initialSnap = await wsClient.waitForFrame(
      (f) => f.type === 'state:snapshot' && f.key === 'collab:workspaces',
    )
    expect(initialSnap.type).toBe('state:snapshot')

    const created = await wsClient.rpc<any>('collab:workspace.create', {
      name: 'Alpha Quant',
      cwd: tmpDir,
      approvalPolicy: 'auto',
      maxHops: 3,
    })
    expect(created.id).toMatch(/^ws_/)
    expect(created.name).toBe('Alpha Quant')

    const bbKey = `collab:ws:${created.id}:blackboard`
    wsClient.subscribe(bbKey)
    await wsClient.waitForFrame((f) => f.type === 'state:snapshot' && f.key === bbKey)

    wsClient.frames.length = 0
    const updatedBb = await wsClient.rpc<any>('collab:blackboard.update', {
      workspaceId: created.id,
      patch: {
        goal: 'Optimize backtest slippage model',
        constraints: ['No external deps', 'Keep node:sqlite WAL'],
        variables: { targetSharpe: 2.1 },
      },
      actor: 'tester',
    })
    expect(updatedBb.version).toBe(2)
    expect(updatedBb.markdown).toContain('Optimize backtest slippage model')

    const patchFrame = await wsClient.waitForFrame(
      (f) => f.type === 'state:patch' && f.key === bbKey,
    )
    expect(patchFrame.type).toBe('state:patch')
    if (patchFrame.type === 'state:patch') {
      expect((patchFrame.data as any).version).toBe(2)
    }

    const pinnedBb = await wsClient.rpc<any>('collab:blackboard.pinRef', {
      workspaceId: created.id,
      ref: 'mem://page/7',
      title: 'Slippage Pitfall Memo',
      actor: 'tester',
    })
    expect(pinnedBb.pinnedRefs).toHaveLength(1)
    expect(pinnedBb.pinnedRefs[0].ref).toBe('mem://page/7')
  })

  it('exposes 14 MCP tools & 3 resources over Streamable HTTP and supports dual-session join/wait/reply', async () => {
    const init = await mcpPost(wb.baseUrl, wb.launchToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest-mcp', version: '1.0.0' },
      },
    })
    expect(init.status).toBe(200)
    expect(init.sessionId).toBeTruthy()
    const mcpSid = init.sessionId!

    const toolsRes = await mcpPost(wb.baseUrl, wb.launchToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, mcpSid)
    const toolNames = (toolsRes.json.result.tools as Array<{ name: string }>).map((t) => t.name)
    expect(toolNames).toHaveLength(14)
    expect(toolNames).toContain('workbench_join_workspace')
    expect(toolNames).toContain('workbench_wait_message')
    expect(toolNames).toContain('workbench_reserve_files')

    const ws = wb.ctx.collab.createWorkspace({ name: 'Dual Harness Room', maxHops: 3 })

    // Verify 3 MCP resources & templates
    const templatesRes = await mcpPost(
      wb.baseUrl,
      wb.launchToken,
      { jsonrpc: '2.0', id: 3, method: 'resources/templates/list' },
      mcpSid,
    )
    expect(templatesRes.json.result.resourceTemplates).toHaveLength(2)

    const resList = await mcpPost(wb.baseUrl, wb.launchToken, { jsonrpc: '2.0', id: 4, method: 'resources/list' }, mcpSid)
    const uris = (resList.json.result.resources as Array<{ uri: string }>).map((r) => r.uri)
    expect(uris).toContain('workbench://workspaces')
    expect(uris).toContain(`workbench://workspace/${ws.id}/blackboard`)
    expect(uris).toContain(`workbench://workspace/${ws.id}/channel`)

    const readBb = await mcpPost(
      wb.baseUrl,
      wb.launchToken,
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'resources/read',
        params: { uri: `workbench://workspace/${ws.id}/blackboard` },
      },
      mcpSid,
    )
    expect(readBb.json.result.contents[0].text).toContain('Dual Harness Room')

    // GET /mcp SSE probe
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${wb.baseUrl}/mcp`, {
      signal: sseAbort.signal,
      headers: { Authorization: `Bearer ${wb.launchToken}` },
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    sseAbort.abort()

    // Dual-session join macro
    const dshJoin = await mcpToolCall<any>(
      wb.baseUrl,
      wb.launchToken,
      'workbench_join_workspace',
      { workspaceId: ws.id, harness: 'dsh', label: 'DSH' },
      mcpSid,
    )
    const wbJoin = await mcpToolCall<any>(
      wb.baseUrl,
      wb.launchToken,
      'workbench_join_workspace',
      { workspaceId: ws.id, harness: 'workbuddy', label: 'WorkBuddy' },
      mcpSid,
    )
    expect(dshJoin.sessionId).toBeTruthy()
    expect(wbJoin.sessionId).toBeTruthy()
    expect(wbJoin.blackboard.workspaceId).toBe(ws.id)

    // WorkBuddy starts long-poll wait; DSH sends handoff -> wakes immediately
    const waitPromise = mcpToolCall<any>(
      wb.baseUrl,
      wb.launchToken,
      'workbench_wait_message',
      { sessionId: wbJoin.sessionId, timeoutSec: 10, ack: true },
      mcpSid,
    )
    await new Promise((r) => setTimeout(r, 60))

    const sent = await mcpToolCall<any>(
      wb.baseUrl,
      wb.launchToken,
      'workbench_send_message',
      {
        workspaceId: ws.id,
        fromSessionId: dshJoin.sessionId,
        to: 'workbuddy',
        content: 'Please implement parser.ts and update blackboard',
        kind: 'handoff',
      },
      mcpSid,
    )
    expect(sent.status).toBe('queued')

    const waited = await waitPromise
    expect(waited.timedOut).toBe(false)
    expect(waited.messages).toHaveLength(1)
    expect(waited.messages[0].id).toBe(sent.messageId)

    // WorkBuddy replies with blackboardPatch
    const reply = await mcpToolCall<any>(
      wb.baseUrl,
      wb.launchToken,
      'workbench_reply_message',
      {
        messageId: sent.messageId,
        fromSessionId: wbJoin.sessionId,
        content: 'Implemented parser.ts and verified unit checks',
        ack: true,
        blackboardPatch: {
          goal: 'Parser completed',
          variables: { parserReady: true },
        },
      },
      mcpSid,
    )
    expect(reply.blackboardVersion).toBeGreaterThanOrEqual(2)

    const dshInbox = await mcpToolCall<any>(
      wb.baseUrl,
      wb.launchToken,
      'workbench_pull_inbox',
      { sessionId: dshJoin.sessionId, ack: true },
      mcpSid,
    )
    expect(dshInbox.messages).toHaveLength(1)
    expect(dshInbox.messages[0].content).toContain('Implemented parser.ts')

    // DELETE /mcp session cleanup
    const delRes = await fetch(`${wb.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: {
        'Mcp-Session-Id': mcpSid,
        Authorization: `Bearer ${wb.launchToken}`,
      },
    })
    expect(delRes.status).toBe(200)
  })

  it('triggers maxHops=3 circuit breaker and releases after human approval', async () => {
    const ws = wb.ctx.collab.createWorkspace({ name: 'Circuit Breaker WS', maxHops: 3 })
    const sA = wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'dsh', label: 'DSH' })
    const sB = wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'workbuddy', label: 'WB' })

    // Hop 1
    const m1 = await wb.ctx.collab.sendMessage({
      workspaceId: ws.id,
      fromSessionId: sA.id,
      to: sB.id,
      content: 'hop 1',
      kind: 'handoff',
    })
    expect(m1.hopCount).toBe(1)
    expect(m1.status).toBe('queued')

    // Hop 2
    const r2 = await wb.ctx.collab.replyMessage({
      messageId: m1.id,
      fromSessionId: sB.id,
      content: 'hop 2',
    })
    expect(r2.hopCount).toBe(2)
    expect(r2.status).toBe('queued')

    // Hop 3
    const r3 = await wb.ctx.collab.replyMessage({
      messageId: r2.replyMessageId,
      fromSessionId: sA.id,
      content: 'hop 3',
    })
    expect(r3.hopCount).toBe(3)
    expect(r3.status).toBe('queued')

    // Hop 4 -> circuit_broken!
    wsClient.frames.length = 0
    const r4 = await wb.ctx.collab.replyMessage({
      messageId: r3.replyMessageId,
      fromSessionId: sB.id,
      content: 'hop 4 exceeds maxHops',
    })
    expect(r4.hopCount).toBe(4)
    expect(r4.status).toBe('circuit_broken')

    const alertFrame = await wsClient.waitForFrame(
      (f) => f.type === 'event:push' && f.event === 'collab:approval_needed',
    )
    expect(alertFrame.type).toBe('event:push')

    // Target inbox must NOT contain circuit_broken message yet
    const blockedInbox = wb.ctx.collab.pullInbox(sA.id)
    expect(blockedInbox.messages.some((m) => m.id === r4.replyMessageId)).toBe(false)

    // Human approves -> status becomes queued, hopCount resets, target receives it
    const approveRes = await fetch(`${wb.baseUrl}/api/messages/${r4.replyMessageId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wb.launchToken}` },
    })
    expect(approveRes.status).toBe(200)
    const approvedJson = (await approveRes.json()) as { ok: boolean; data: any }
    expect(approvedJson.data.status).toBe('queued')
    expect(approvedJson.data.hopCount).toBe(0)

    const unblockedInbox = wb.ctx.collab.pullInbox(sA.id, { ack: true })
    expect(unblockedInbox.messages.some((m) => m.id === r4.replyMessageId)).toBe(true)
  })

  it('enforces per-workspace approvalPolicy=approve and Cordis collab/before-handoff hooks', async () => {
    const ws = wb.ctx.collab.createWorkspace({
      name: 'Manual Approval WS',
      approvalPolicy: 'approve',
      maxHops: 3,
    })
    const sA = wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'dsh', label: 'DSH' })
    const sB = wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'workbuddy', label: 'WB' })

    const m1 = await wb.ctx.collab.sendMessage({
      workspaceId: ws.id,
      fromSessionId: sA.id,
      to: sB.id,
      content: 'deploy prod',
      kind: 'handoff',
    })
    expect(m1.status).toBe('pending_approval')
    expect(wb.ctx.collab.pullInbox(sB.id).messages).toHaveLength(0)

    wb.ctx.collab.approveMessage(m1.id)
    const afterApprove = wb.ctx.collab.pullInbox(sB.id, { ack: true })
    expect(afterApprove.messages).toHaveLength(1)

    const m2 = await wb.ctx.collab.sendMessage({
      workspaceId: ws.id,
      fromSessionId: sA.id,
      to: sB.id,
      content: 'drop database',
    })
    const rejected = wb.ctx.collab.rejectMessage(m2.id, 'unsafe')
    expect(rejected.status).toBe('rejected')

    // Test Cordis collab/before-handoff bail interception
    const disposeHook = wb.ctx.on('collab/before-handoff', ({ message }) => {
      if (message.content.includes('FORBIDDEN_TOKEN')) {
        return { action: 'reject', reason: 'hook policy' }
      }
    })
    try {
      const m3 = await wb.ctx.collab.sendMessage({
        workspaceId: ws.id,
        fromSessionId: sA.id,
        to: sB.id,
        content: 'contains FORBIDDEN_TOKEN',
      })
      expect(m3.status).toBe('rejected')
      expect(m3.meta?.rejectReason).toBe('hook policy')
    } finally {
      disposeHook()
    }
  })

  it('detects and resolves advisory file reservation conflicts across sessions', async () => {
    const ws = wb.ctx.collab.createWorkspace({ name: 'File Lease WS' })
    const sA = wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'dsh', label: 'DSH' })
    const sB = wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'workbuddy', label: 'WB' })

    const resA = await mcpToolCall<any>(wb.baseUrl, wb.launchToken, 'workbench_reserve_files', {
      workspaceId: ws.id,
      sessionId: sA.id,
      paths: ['src/kernel.ts'],
      ttlSec: 120,
      exclusive: true,
      reason: 'refactoring',
    })
    expect(resA.granted).toHaveLength(1)
    expect(resA.conflicts).toHaveLength(0)

    const resB = await mcpToolCall<any>(wb.baseUrl, wb.launchToken, 'workbench_reserve_files', {
      workspaceId: ws.id,
      sessionId: sB.id,
      paths: ['src/kernel.ts', 'src/ui.vue'],
      ttlSec: 120,
      exclusive: true,
    })
    expect(resB.granted).toHaveLength(1)
    expect(resB.granted[0].path).toBe('src/ui.vue')
    expect(resB.conflicts).toHaveLength(1)
    expect(resB.conflicts[0].path).toBe('src/kernel.ts')
    expect(resB.conflicts[0].holderSessionId).toBe(sA.id)

    const relA = await mcpToolCall<any>(wb.baseUrl, wb.launchToken, 'workbench_release_files', {
      workspaceId: ws.id,
      sessionId: sA.id,
      paths: ['src/kernel.ts'],
    })
    expect(relA.releasedCount).toBe(1)

    const resBRetry = await mcpToolCall<any>(wb.baseUrl, wb.launchToken, 'workbench_reserve_files', {
      workspaceId: ws.id,
      sessionId: sB.id,
      paths: ['src/kernel.ts'],
    })
    expect(resBRetry.granted).toHaveLength(1)
    expect(resBRetry.conflicts).toHaveLength(0)
  })

  it('runs AcpAdapter, CliRunnerService NDJSON, and LanMemoryBridge (offline & online)', async () => {
    // 1. Mock ACP stdio server
    const mockAcpScript = join(tmpDir, 'mock-acp.mjs')
    writeFileSync(
      mockAcpScript,
      `
      import { createInterface } from 'node:readline'
      const rl = createInterface({ input: process.stdin })
      rl.on('line', (line) => {
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
        } else if (msg.method === 'session/new') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext_acp_1' } }) + '\\n')
        } else if (msg.method === 'session/prompt') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { content: { text: 'ACP ' } } } }) + '\\n')
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { content: { text: 'OK' } } } }) + '\\n')
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
        }
      })
      `,
      'utf-8',
    )

    const acpAdapter = new AcpAdapter({
      id: 'mock-acp',
      displayName: 'MockACP',
      command: process.execPath,
      args: [mockAcpScript],
    })
    const unregisterAcp = wb.ctx.collab.registerAdapter(acpAdapter)
    try {
      const ws = wb.ctx.collab.createWorkspace({ name: 'ACP Dispatch WS' })
      wb.ctx.collab.registerSession({ workspaceId: ws.id, harness: 'mock-acp', label: 'MockACP' })

      wsClient.frames.length = 0
      await wb.ctx.collab.sendMessage({
        workspaceId: ws.id,
        to: 'mock-acp',
        content: 'Run ACP check',
      })

      // Wait for push adapter reply to be persisted in channel
      const deadline = Date.now() + 5000
      let replies: any[] = []
      while (Date.now() < deadline) {
        replies = wb.ctx.collab
          .getChannelHistory(ws.id)
          .filter((m) => m.fromHarness === 'mock-acp')
        if (replies.length > 0) break
        await new Promise((r) => setTimeout(r, 40))
      }
      expect(replies).toHaveLength(1)
      expect(replies[0].content).toBe('ACP OK')
    } finally {
      unregisterAcp()
      acpAdapter.dispose()
    }

    // 2. Mock CLI NDJSON runner
    const mockCliScript = join(tmpDir, 'mock-cli.mjs')
    writeFileSync(
      mockCliScript,
      `
      console.log(JSON.stringify({ session_id: 'cli_ext_9', delta: { text: 'CLI-' } }))
      console.log(JSON.stringify({ delta: { text: process.env.WORKBENCH_WORKSPACE_ID || 'none' } }))
      `,
      'utf-8',
    )

    const chunks: string[] = []
    let capturedExtId = ''
    const cliRes = await wb.ctx.cliRunner.execute(
      {
        id: 'mock-cli',
        displayName: 'MockCLI',
        command: process.execPath,
        argsTemplate: [mockCliScript, '{{prompt}}'],
        inputMode: 'arg',
        outputMode: 'ndjson',
        ndjsonMap: { deltaPath: 'delta.text', sessionIdPath: 'session_id' },
        timeoutMs: 10000,
      },
      {
        dispatchId: 'd_cli_1',
        workspaceId: 'ws_cli_test',
        sessionId: 'sess_cli_test',
        messageId: 'm_cli_test',
        prompt: 'hello',
        blackboardMarkdown: '',
        signal: new AbortController().signal,
      },
      {
        onChunk: (d) => chunks.push(d),
        onExternalSessionId: (id) => (capturedExtId = id),
      },
    )
    expect(cliRes.ok).toBe(true)
    expect(cliRes.output).toBe('CLI-ws_cli_test')
    expect(capturedExtId).toBe('cli_ext_9')

    // 3. LanMemoryBridge offline + online mock HTTP MCP
    const offlineHealth = await wb.ctx.collab.checkMemoryHealth()
    expect(offlineHealth.online).toBe(false)
    const offlineCommit = await wb.ctx.collab.commitMemory({
      workspaceId: wb.ctx.collab.listWorkspaces()[0]!.id,
      kind: 'verified',
      title: 'Offline test',
      content: 'Should degrade cleanly',
    })
    expect(offlineCommit.status).toBe('offline')

    const mockLanSrv = createHttpServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const rpc = JSON.parse(body)
        const tool = rpc.params?.name
        let structured: any = {}
        if (tool === 'memory_list_anchors') {
          structured = { dates: ['2026-11-30'], topics: ['cordis'] }
        } else if (tool === 'memory_scan_summaries') {
          structured = {
            items: [
              {
                id: 'sum_1',
                title: 'Cordis v4 Fiber Guardrail',
                summary: 'Always dispose SQLite handles inside ctx.effect',
                pageRef: 'mem://page/42',
                tags: ['cordis'],
              },
            ],
          }
        } else if (tool === 'memory_read_page') {
          structured = { content: 'Full page content for page 42' }
        } else if (tool === 'memory_propose_learning') {
          structured = {
            proposalId: 'prop_77',
            status: 'published',
            reviewUrl: 'http://nas.local/review/prop_77',
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { structuredContent: structured },
          }),
        )
      })
    })

    await new Promise<void>((r) => mockLanSrv.listen(0, '127.0.0.1', () => r()))
    const lanPort = (mockLanSrv.address() as { port: number }).port
    const onlineBridge = new LanMemoryBridge({ endpointUrl: `http://127.0.0.1:${lanPort}/mcp` })
    try {
      expect((await onlineBridge.checkHealth()).online).toBe(true)
      const hits = await onlineBridge.search({ text: 'Guardrail' })
      expect(hits.length).toBeGreaterThanOrEqual(1)
      expect(hits[0]?.pageRef).toBe('mem://page/42')
      expect(await onlineBridge.readDetail('mem://page/42')).toBe('Full page content for page 42')
      const committed = await onlineBridge.commit({
        workspaceId: 'ws_1',
        kind: 'pitfall',
        title: 'Test Pitfall',
        content: 'Details',
      })
      expect(committed.status).toBe('published')
      expect(committed.reviewUrl).toBe('http://nas.local/review/prop_77')
    } finally {
      await new Promise<void>((r) => mockLanSrv.close(() => r()))
    }
  })

  it('supports thin kernel CLI status & authenticated sync resume commands', async () => {
    const distCli = resolve(workspaceRoot, 'packages', 'kernel', 'dist', 'cli.js')
    const srcCli = resolve(workspaceRoot, 'packages', 'kernel', 'src', 'cli.ts')
    const tsxCli = resolve(workspaceRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
    const runCli = (cliArgs: string[], stdinText?: string) =>
      existsSync(distCli)
        ? runProcess(process.execPath, [distCli, ...cliArgs], stdinText)
        : runProcess(process.execPath, [tsxCli, srcCli, ...cliArgs], stdinText)

    const st = await runCli(['status', '--url', wb.baseUrl, '--json'])
    expect(st.code).toBe(0)
    expect(JSON.parse(st.stdout).ok).toBe(true)

    wb.ctx.syncLog.append({
      channelId: 'cli-check',
      componentId: 'collab-legacy',
      type: 'ping',
      originPlatform: 'windows',
      actorId: 'test',
      payload: { ok: true },
    })

    const syncRes = await runCli([
      'sync',
      'resume',
      '--channel',
      'cli-check',
      '--url',
      wb.baseUrl,
      '--token',
      wb.launchToken,
      '--json',
    ])
    expect(syncRes.code).toBe(0)
    const parsedSync = JSON.parse(syncRes.stdout)
    expect(parsedSync.ok).toBe(true)
    expect(parsedSync.data.events).toHaveLength(1)

    // Unreachable Kernel -> exit code 2
    const unreachable = await runCli(['status', '--url', 'http://127.0.0.1:1', '--json'])
    expect(unreachable.code).toBe(2)
  })

  it('supports Chinese Windows cwd paths, quote stripping, and collab:fs.listDirs', async () => {
    const chineseCwd = 'D:\\项目文件\\antigravity\\工作台'

    // 1. WS RPC collab:workspace.create with unquoted & quoted Chinese Windows path
    const wsUnquoted = await wsClient.rpc<any>('collab:workspace.create', {
      name: '中文路径测试',
      cwd: chineseCwd,
      approvalPolicy: 'auto',
      maxHops: 3,
    })
    expect(wsUnquoted.cwd).toBe(chineseCwd)

    const wsQuoted = await wsClient.rpc<any>('collab:workspace.create', {
      name: '带引号中文路径',
      cwd: `"${chineseCwd}"`,
    })
    expect(wsQuoted.cwd).toBe(chineseCwd)

    // 2. HTTP REST POST /api/workspaces with Chinese cwd & Blackboard Markdown verification
    const restRes = await fetch(`${wb.baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${wb.launchToken}`,
      },
      body: JSON.stringify({ name: 'REST 中文目录', cwd: chineseCwd }),
    })
    expect(restRes.status).toBe(201)
    const restJson = (await restRes.json()) as { ok: boolean; data: any }
    expect(restJson.ok).toBe(true)
    expect(restJson.data.cwd).toBe(chineseCwd)

    const bb = wb.ctx.collab.readBlackboard(wsUnquoted.id)
    expect(bb.markdown).toContain(chineseCwd)

    // 3. Directory browser RPC & HTTP REST
    const rootList = await wsClient.rpc<any>('collab:fs.listDirs', { path: '' })
    expect(rootList.currentPath).toBe('')
    expect(rootList.drives.length).toBeGreaterThan(0)
    expect(rootList.shortcuts.length).toBeGreaterThan(0)

    const subDir = join(tmpDir, '中文目录测试')
    mkdirSync(subDir, { recursive: true })
    const tmpList = await wsClient.rpc<any>('collab:fs.listDirs', { path: tmpDir })
    expect(tmpList.exists).toBe(true)
    expect(tmpList.isDirectory).toBe(true)
    expect(tmpList.dirs.some((d: any) => d.name === '中文目录测试' && d.path === subDir)).toBe(true)

    const httpListRes = await fetch(
      `${wb.baseUrl}/api/fs/list-dirs?path=${encodeURIComponent(subDir)}`,
      { headers: { Authorization: `Bearer ${wb.launchToken}` } },
    )
    expect(httpListRes.status).toBe(200)
    const httpListJson = (await httpListRes.json()) as { ok: boolean; data: any }
    expect(httpListJson.ok).toBe(true)
    expect(httpListJson.data.currentPath).toBe(subDir)
    expect(httpListJson.data.parentPath).toBe(tmpDir)

    const missingList = await wsClient.rpc<any>('collab:fs.listDirs', {
      path: join(tmpDir, 'does-not-exist-xyz'),
    })
    expect(missingList.exists).toBe(false)
  })
})
