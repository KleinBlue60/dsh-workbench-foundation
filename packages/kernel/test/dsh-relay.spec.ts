import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import yaml from 'js-yaml'
import {
  HARNESS_ADAPTER_CONTRACT_VERSION,
  HOST_BRIDGE_PROTOCOL_VERSION,
  HOST_BRIDGE_RPC_METHODS,
} from '@workbench/shared'
import { createWorkbench, type WorkbenchInstance } from '../src/bootstrap.js'
import {
  STAGE1A_COMPONENT_MANIFESTS,
  validateComponentGraph,
} from '../src/components/manifests.js'
import { SandboxLimitError } from '../src/components/sandbox.js'
import {
  collectFilesRecursive,
  createFakeDshHostServices,
  FakeDshCordisCtx,
  gitSync,
  initTempGitRepo,
  WsRecorder,
} from './helpers/dsh-relay-fixtures.js'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')

describe('M2 Slice 2: Pure DSH Cross-Process Proxy & Multi-Session Isolated Relay', () => {
  const tempDirs: string[] = []
  const workbenches: WorkbenchInstance[] = []
  const fakeContexts: FakeDshCordisCtx[] = []

  const mkTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterAll(async () => {
    for (const ctx of fakeContexts) {
      await ctx.dispose().catch(() => {})
    }
    for (const wb of workbenches) {
      await wb.stop().catch(() => {})
    }
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it('enforces maxFileLines <= 800, archRules boundaries, frozen contracts, and DAG manifest validation', () => {
    const filesToCheck = [
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge')),
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/kernel/src')),
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/shared/src')),
      resolve(WORKSPACE_ROOT, 'packages/kernel/test/dsh-relay.spec.ts'),
      resolve(WORKSPACE_ROOT, 'packages/kernel/test/helpers/dsh-relay-fixtures.ts'),
    ]
    for (const file of filesToCheck) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).length
      expect(lines, `${file} exceeds 800 lines (${lines})`).toBeLessThanOrEqual(800)
    }

    for (const file of collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/kernel/src'))) {
      const src = readFileSync(file, 'utf8')
      expect(src).not.toMatch(/@workbench\/(dsh-bridge|web|client-sdk|plugin-)/)
    }
    for (const file of collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge')).filter((f) =>
      /\.(js|mjs|ts)$/.test(f),
    )) {
      const src = readFileSync(file, 'utf8')
      expect(src).not.toMatch(/from\s+['"](@workbench\/(kernel|web|client-sdk|plugin-)|hono|vue|node:sqlite)['"]/)
    }

    expect(HOST_BRIDGE_PROTOCOL_VERSION).toBe('1.0.0')
    expect(HARNESS_ADAPTER_CONTRACT_VERSION).toBe('1.0.0')
    expect(HOST_BRIDGE_RPC_METHODS).toEqual([
      'dsh.sessions.list',
      'dsh.sessions.create',
      'dsh.sessions.prompt',
      'dsh.sessions.cancel',
      'dsh.sessions.dispose',
      'dsh.sessions.setPermission',
      'dsh.worktrees.create',
      'dsh.worktrees.cleanup',
    ])

    const ordered = validateComponentGraph(STAGE1A_COMPONENT_MANIFESTS)
    expect(ordered.length).toBe(STAGE1A_COMPONENT_MANIFESTS.length)
    expect(() =>
      validateComponentGraph([
        {
          id: 'a',
          name: 'A',
          version: '1.0.0',
          kind: 'code',
          layer: 'capability',
          runtime: 'kernel',
          provides: ['cap-a'],
          requires: ['b'],
        },
        {
          id: 'b',
          name: 'B',
          version: '1.0.0',
          kind: 'code',
          layer: 'capability',
          runtime: 'kernel',
          provides: ['cap-b'],
          requires: ['a'],
        },
      ]),
    ).toThrow(/Circular component dependency/)
  })

  it('enforces HostBridge auth, workspaceId XOR cwd, mode:queue, text-delta/end filtering, unconditional approval next(), and Cordis 4.2 error isolation', async () => {
    const tmpDir = mkTmp('wb-m2-bridge-')
    const configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(configPath, yaml.dump({ plugins: [] }), 'utf8')

    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot: WORKSPACE_ROOT,
      configPath,
      dbPath: join(tmpDir, 'workbench.db'),
      watchServerFiles: false,
    })
    workbenches.push(wb)

    const unauthStatus = await new Promise<number>((res) => {
      const s = new WebSocket(`ws://127.0.0.1:${wb.port}/host-bridge`)
      s.once('unexpected-response', (_r, resp) => res(resp.statusCode || 0))
      s.once('error', () => res(401))
    })
    expect(unauthStatus).toBe(401)

    const queryStatus = await new Promise<number>((res) => {
      const s = new WebSocket(`ws://127.0.0.1:${wb.port}/host-bridge?token=${wb.launchToken}`)
      s.once('unexpected-response', (_r, resp) => res(resp.statusCode || 0))
      s.once('error', () => res(400))
    })
    expect(queryStatus).toBe(400)

    const badHelloRejected = await new Promise<boolean>((res) => {
      const s = new WebSocket(`ws://127.0.0.1:${wb.port}/host-bridge`, [
        'workbench.v1',
        `wb-token.${wb.launchToken}`,
      ])
      s.once('open', () => {
        s.send(
          JSON.stringify({
            type: 'host-bridge:hello',
            handshake: {
              token: 'wrong-token-value',
              hostCapabilities: {
                hasPermissionPresets: false,
                hasWorktrees: false,
                hasVoiceInput: false,
                availableSlots: [],
              },
            },
          }),
        )
      })
      s.once('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (frame.type === 'host-bridge:hello-ack' && frame.ok === false && frame.error === 'UNAUTHORIZED') {
          s.close()
          res(true)
        }
      })
      s.once('close', () => res(true))
    })
    expect(badHelloRejected).toBe(true)

    const hostProxyMod = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/host-proxy.js')).href
    )
    const fakeCtx = new FakeDshCordisCtx()
    fakeContexts.push(fakeCtx)
    const dshFake = createFakeDshHostServices(fakeCtx, { withWorktrees: false })

    const hostProxy = hostProxyMod.createDshHostProxy(fakeCtx, {
      availableSlots: ['conversation.input.dock', 'conversation.chat.turnTail'],
      dshVersion: '0.2.3-alpha.4',
    })
    hostProxy.setTarget({ host: '127.0.0.1', port: wb.port, token: wb.launchToken })

    for (let i = 0; i < 40 && !wb.ctx.hostBridge.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(wb.ctx.hostBridge.isConnected()).toBe(true)
    expect(wb.ctx.hostBridge.getCapabilities()?.hasPermissionPresets).toBe(true)
    expect(wb.ctx.hostBridge.getCapabilities()?.hasWorktrees).toBe(false)
    expect(wb.ctx.hostBridge.getCapabilities()?.dshVersion).toBe('0.2.3-alpha.4')

    fakeCtx.on('agent/assistant-stream', () => {
      throw new Error('noisy sibling plugin error')
    })

    await expect(
      wb.ctx.dshAdapter.createSession({ workspaceId: 'ws_main', cwd: tmpDir, permission: 'ask' } as any),
    ).rejects.toThrow(/mutual exclusivity/i)
    await expect(
      wb.ctx.dshAdapter.createSession({ permission: 'ask' } as any),
    ).rejects.toThrow(/requires workspaceId or cwd/i)

    const sByWs = await wb.ctx.dshAdapter.createSession({
      workspaceId: 'ws_main',
      permission: 'readonly',
      title: 'Plan via workspaceId',
    })
    expect(sByWs.harnessId).toBe('dsh')
    expect(sByWs.effectivePermission).toBe('readonly')
    expect(dshFake.presetStore.get(sByWs.sessionId)).toBe('read-only')
    expect(dshFake.wasDeprecatedCreateCalled()).toBe(false)
    expect(dshFake.wasSelectModelCalled()).toBe(false)

    const wtFallback = await wb.ctx.dshAdapter.createNativeWorktree({ sessionId: sByWs.sessionId })
    expect(wtFallback.ok).toBe(false)
    expect(wtFallback.code).toBe('WORKTREES_UNAVAILABLE')

    const receivedEvents: any[] = []
    wb.ctx.dshAdapter.onAssistantText((ev) => receivedEvents.push(ev))
    const approvals: any[] = []
    wb.ctx.dshAdapter.onApprovalRequest((ev) => approvals.push(ev))
    const questions: any[] = []
    wb.ctx.dshAdapter.onUserQuestion((ev) => questions.push(ev))

    const wsRec = new WsRecorder(wb.wsUrl, wb.launchToken)
    await wsRec.open()
    const syncBefore = wb.ctx.syncLog.getLatestGlobalSeq()

    dshFake.responderRef.onPrompt = async (req, session) => {
      expect(req.mode).toBe('queue')
      try {
        fakeCtx.emit('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'HIDDEN_THINKING' } },
        })
      } catch {}
      try {
        fakeCtx.emit('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'chunk', chunk: { type: 'usage', totalTokens: 99 } },
        })
      } catch {}
      try {
        fakeCtx.emit('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'Hello ' } },
        })
      } catch {}
      await new Promise((r) => setTimeout(r, 20))
      expect(receivedEvents.some((e) => e.completed)).toBe(false)
      try {
        fakeCtx.emit('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'World' } },
        })
      } catch {}
      try {
        fakeCtx.emit('agent/assistant-stream', {
          agent: { session },
          frame: { type: 'end', outcome: { kind: 'committed', eventType: 'assistant/message' } },
        })
      } catch {}
    }

    const promptAck = await wb.ctx.dshAdapter.enqueuePrompt({
      sessionId: sByWs.sessionId,
      text: 'Say hello',
    })
    expect(promptAck.accepted).toBe(true)
    expect(dshFake.promptCalls[0]?.request.mode).toBe('queue')
    expect(dshFake.promptCalls[0]?.hasSignal).toBe(true)

    for (let i = 0; i < 40 && !receivedEvents.some((e) => e.completed); i += 1) {
      await new Promise((r) => setTimeout(r, 25))
    }

    const deltas = receivedEvents.filter((e) => !e.completed).map((e) => e.delta)
    expect(deltas).toEqual(['Hello ', 'World'])
    expect(JSON.stringify(receivedEvents)).not.toContain('HIDDEN_THINKING')
    const endEv = receivedEvents.find((e) => e.completed)
    expect(endEv?.fullText).toBe('Hello World')
    expect(endEv?.turnId).toBe(promptAck.turnId)
    expect(wb.ctx.syncLog.getLatestGlobalSeq()).toBe(syncBefore)

    const approvalResult = await dshFake.approval.requestApproval({
      id: 'apr_1',
      agent: { session: dshFake.sessionMap.get(sByWs.sessionId) },
      toolName: 'apply_patch',
      summary: 'Edit src/app.ts',
    })
    expect(approvalResult).toBe('approved')

    const questionResult = await dshFake.approval.requestQuestion({
      id: 'uq_1',
      agent: { session: dshFake.sessionMap.get(sByWs.sessionId) },
      prompt: 'Proceed with test?',
    })
    expect(questionResult).toEqual({ answer: 'yes' })

    for (let i = 0; i < 30 && (approvals.length === 0 || questions.length === 0); i += 1) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(approvals[0]?.requestId).toBe('apr_1')
    expect(questions[0]?.requestId).toBe('uq_1')

    wsRec.close()
  })

  it('implements comp-permission 3-layer algebra, comp-harness-profile, comp-rule-pack, and comp-sandbox (Git Worktree + junction + GC + non-Git fence)', async () => {
    const tmpDir = mkTmp('wb-m2-caps-')
    const configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(configPath, yaml.dump({ plugins: [] }), 'utf8')

    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot: WORKSPACE_ROOT,
      configPath,
      dbPath: join(tmpDir, 'workbench.db'),
      watchServerFiles: false,
    })
    workbenches.push(wb)

    await wb.ctx.permission.setGlobalDefault('dsh', 'ask')
    expect(
      wb.ctx.permission.resolveSessionCeiling({ harnessId: 'dsh', sessionRequested: 'auto' }),
    ).toBe('ask')
    await expect(
      wb.ctx.permission.grantSessionPermission({
        sessionId: 's-1',
        harnessId: 'dsh',
        level: 'auto',
        grantedByHuman: false,
      }),
    ).rejects.toThrow(/Silent permission escalation forbidden/)
    await wb.ctx.permission.grantSessionPermission({
      sessionId: 's-1',
      harnessId: 'dsh',
      level: 'auto',
      grantedByHuman: true,
    })
    expect(
      wb.ctx.permission.resolveSessionCeiling({ sessionId: 's-1', harnessId: 'dsh' }),
    ).toBe('auto')

    const clamped = wb.ctx.permission.evaluateStepPermission({
      sessionId: 's-unprivileged',
      harnessId: 'dsh',
      sessionRequested: 'ask',
      stepPermission: 'auto',
    })
    expect(clamped.effective).toBe('ask')
    expect(clamped.clamped).toBe(true)
    expect(clamped.warningLevel).toBe('yellow')

    await wb.ctx.harnessProfile.upsert({
      harnessId: 'dsh',
      displayName: 'DeepSeek Harness Desktop',
      enabled: true,
      avatarIcon: 'dsh-native',
      avatarColor: '#1E4E79',
    })
    expect(wb.ctx.harnessProfile.get('dsh')?.displayName).toBe('DeepSeek Harness Desktop')

    const badYaml = wb.ctx.rulePack.parseYaml(`
flowId: bad
name: Bad Cyclic Flow
steps:
  - stepId: a
    title: A
    harnessId: dsh
    instruction: do A
    permission: readonly
    isolation: readonly-session
    handoffFromStepIds: [b]
  - stepId: b
    title: B
    harnessId: dsh
    instruction: do B
    permission: ask
    isolation: git-worktree
    handoffFromStepIds: [a]
`)
    expect(badYaml.ok).toBe(false)
    if (!badYaml.ok) {
      expect(badYaml.errors.some((e) => e.message.includes('Cycle detected'))).toBe(true)
    }

    const repoDir = join(tmpDir, 'repo')
    initTempGitRepo(repoDir)
    mkdirSync(join(repoDir, 'node_modules', 'fake-pkg'), { recursive: true })
    writeFileSync(join(repoDir, 'node_modules', 'fake-pkg', 'index.js'), 'export const x = 1\n', 'utf8')
    writeFileSync(join(repoDir, '.env'), 'TEST_SECRET=ok\n', 'utf8')

    const sb = await wb.ctx.sandbox.prepareSandbox({
      sessionId: 'sess-alpha',
      sourceCwd: repoDir,
      isolation: 'git-worktree',
      reuseNodeModules: true,
      copyEnvFiles: ['.env'],
      allocatePort: true,
    })
    expect(sb.kind).toBe('git-worktree')
    expect(sb.branchName?.startsWith('wb/sess-alpha')).toBe(true)
    expect(existsSync(join(sb.effectiveCwd, 'node_modules', 'fake-pkg', 'index.js'))).toBe(true)
    expect(readFileSync(join(sb.effectiveCwd, '.env'), 'utf8')).toBe('TEST_SECRET=ok\n')
    expect(Number(sb.env.WORKBENCH_PORT)).toBeGreaterThan(0)

    expect(wb.ctx.sandbox.checkPathAccess(sb.sandboxId, 'src/app.ts').allowed).toBe(true)
    expect(wb.ctx.sandbox.checkPathAccess(sb.sandboxId, '../outside.txt').isOutOfBounds).toBe(true)

    await wb.ctx.sandbox.cleanupSandbox(sb.sandboxId)
    expect(existsSync(join(repoDir, 'node_modules', 'fake-pkg', 'index.js'))).toBe(true)

    const orphanWt = join(tmpDir, 'orphan-wt')
    gitSync(repoDir, ['worktree', 'add', '-b', 'wb/orphan-dead', orphanWt, 'HEAD'])
    expect(existsSync(orphanWt)).toBe(true)
    const gcReport = await wb.ctx.sandbox.gcOrphans({ repoRoot: repoDir })
    expect(gcReport.removedBranches).toContain('wb/orphan-dead')
    expect(existsSync(orphanWt)).toBe(false)

    const nonGitDir = join(tmpDir, 'non-git')
    mkdirSync(join(nonGitDir, 'node_modules', 'ignored'), { recursive: true })
    mkdirSync(join(nonGitDir, '.venv', 'lib'), { recursive: true })
    writeFileSync(join(nonGitDir, 'node_modules', 'ignored', 'a.js'), 'skip', 'utf8')
    writeFileSync(join(nonGitDir, '.venv', 'lib', 'b.py'), 'skip', 'utf8')
    writeFileSync(join(nonGitDir, 'main.txt'), 'hello', 'utf8')

    const tempSb = await wb.ctx.sandbox.prepareSandbox({
      sessionId: 'non-git-1',
      sourceCwd: nonGitDir,
      isolation: 'temp-sandbox',
    })
    expect(tempSb.kind).toBe('temp-sandbox')
    expect(existsSync(join(tempSb.effectiveCwd, 'main.txt'))).toBe(true)
    expect(existsSync(join(tempSb.effectiveCwd, 'node_modules'))).toBe(false)
    expect(existsSync(join(tempSb.effectiveCwd, '.venv'))).toBe(false)
    writeFileSync(join(tempSb.effectiveCwd, 'main.txt'), 'hello updated', 'utf8')
    const diff = await wb.ctx.sandbox.computeDiff(tempSb.sandboxId)
    expect(diff).toEqual([{ path: 'main.txt', status: 'modified' }])

    writeFileSync(join(nonGitDir, 'big.txt'), 'x'.repeat(2048), 'utf8')
    await expect(
      wb.ctx.sandbox.prepareSandbox({
        sessionId: 'non-git-over',
        sourceCwd: nonGitDir,
        isolation: 'temp-sandbox',
        maxTotalBytes: 512,
      }),
    ).rejects.toThrow(SandboxLimitError)
  })

  it('executes full end-to-end pure DSH multi-session isolated relay, .git/info/exclude handoff, Busy-Aware debounce queue, and Ephemeral WS separation', async () => {
    const tmpDir = mkTmp('wb-m2-e2e-')
    const repoDir = join(tmpDir, 'project-repo')
    initTempGitRepo(repoDir)
    mkdirSync(join(repoDir, 'plan'), { recursive: true })
    writeFileSync(join(repoDir, 'plan', 'notes.md'), '# Architectural Plan\n- Step 2 implements feature\n', 'utf8')
    writeFileSync(join(repoDir, 'secret.env'), 'SHOULD_NOT_HANDOFF\n', 'utf8')
    gitSync(repoDir, ['add', 'plan/notes.md'])
    gitSync(repoDir, ['commit', '-m', 'add plan'])

    const configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(configPath, yaml.dump({ plugins: [] }), 'utf8')

    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot: WORKSPACE_ROOT,
      configPath,
      dbPath: join(tmpDir, 'workbench.db'),
      watchServerFiles: false,
    })
    workbenches.push(wb)

    const fakeCtx = new FakeDshCordisCtx()
    fakeContexts.push(fakeCtx)
    const dshFake = createFakeDshHostServices(fakeCtx, { withWorktrees: true })

    dshFake.responderRef.onPrompt = async (req, session) => {
      const promptStr = req.content?.[0]?.text || ''
      const emitFrame = (frame: any) => {
        try {
          fakeCtx.emit('agent/assistant-stream', { agent: { session }, frame })
        } catch {}
      }

      if (promptStr.includes('READONLY_PLAN_STEP')) {
        emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'Plan: ' } })
        emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'Create src/feature.ts' } })
        emitFrame({ type: 'end', outcome: { kind: 'committed' } })
      } else if (promptStr.includes('IMPLEMENT_IN_WORKTREE')) {
        expect(existsSync(join(session.header.cwd, '.workbench-handoff', 'plan', 'SUMMARY.md'))).toBe(true)
        expect(existsSync(join(session.header.cwd, '.workbench-handoff', 'plan', 'plan', 'notes.md'))).toBe(true)
        expect(existsSync(join(session.header.cwd, '.workbench-handoff', 'plan', 'secret.env'))).toBe(false)
        writeFileSync(join(session.header.cwd, 'src', 'feature.ts'), 'export const feature = 42\n', 'utf8')
        emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'Implemented in worktree' } })
        emitFrame({ type: 'end', outcome: { kind: 'committed' } })
      } else {
        const tag = promptStr.includes('BURST_1') ? 'Ack 1' : 'Ack 2'
        await new Promise((r) => setTimeout(r, 15))
        emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: tag } })
        emitFrame({ type: 'end', outcome: { kind: 'committed' } })
      }
      session.running = false
    }

    const hostProxyMod = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/host-proxy.js')).href
    )
    const hostProxy = hostProxyMod.createDshHostProxy(fakeCtx, {
      availableSlots: ['conversation.input.dock', 'conversation.chat.turnTail'],
    })
    hostProxy.setTarget({ host: '127.0.0.1', port: wb.port, token: wb.launchToken })
    for (let i = 0; i < 40 && !wb.ctx.hostBridge.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(wb.ctx.hostBridge.isConnected()).toBe(true)

    const wsRec = new WsRecorder(wb.wsUrl, wb.launchToken)
    await wsRec.open()

    await wb.ctx.permission.setGlobalDefault('dsh', 'ask')
    const parsedFlow = wb.ctx.rulePack.parseYaml(`
flowId: pure-dsh-relay-1
name: Pure DSH Multi-Session Relay
steps:
  - stepId: plan
    title: Plan Solution
    harnessId: dsh
    instruction: READONLY_PLAN_STEP
    permission: readonly
    isolation: readonly-session
  - stepId: implement
    title: Implement Feature
    harnessId: dsh
    instruction: IMPLEMENT_IN_WORKTREE
    permission: auto
    isolation: git-worktree
    handoffFromStepIds: [plan]
    handoffPolicy:
      mode: readonly-dir
      allowGlobs:
        - "plan/*.md"
      maxBytes: 65536
`)
    expect(parsedFlow.ok).toBe(true)
    if (!parsedFlow.ok) return

    const flowRes = await wb.ctx.sessionRouter.executeFlow(parsedFlow.flow, {
      sourceCwd: repoDir,
      sessionRequestedPermission: 'ask',
    })

    expect(flowRes.clampedSteps).toEqual(['implement'])
    expect(flowRes.steps.plan?.outputText).toBe('Plan: Create src/feature.ts')
    expect(flowRes.steps.implement?.outputText).toBe('Implemented in worktree')
    expect(flowRes.steps.implement?.branchName?.startsWith('wb/')).toBe(true)

    const implCwd = flowRes.steps.implement!.effectiveCwd!
    expect(implCwd).not.toBe(repoDir)
    expect(existsSync(join(repoDir, 'src', 'feature.ts'))).toBe(false)
    expect(existsSync(join(implCwd, 'src', 'feature.ts'))).toBe(true)

    const wtGitStatus = gitSync(implCwd, ['status', '--porcelain'])
    expect(wtGitStatus).toContain('src/feature.ts')
    expect(wtGitStatus).not.toContain('.workbench-handoff')

    await wsRec.waitForCount((f) => f.type === 'ephemeral:stream', 5)
    const ephFrames = wsRec.frames.filter((f) => f.type === 'ephemeral:stream')
    expect(ephFrames.length).toBeGreaterThanOrEqual(5)
    const syncRows = wb.ctx.syncLog.resume({
      channelId: `session:${flowRes.steps.implement!.sessionId}`,
      afterChannelSeq: 0,
    })
    expect(syncRows.some((e) => e.type === 'handoff.delivered')).toBe(true)
    expect(syncRows.some((e) => e.type === 'turn.completed')).toBe(true)
    expect(syncRows.some((e) => e.type === 'step.completed')).toBe(true)
    expect(syncRows.some((e) => e.type.includes('text-delta'))).toBe(false)

    const sImplId = flowRes.steps.implement!.sessionId
    const b1 = wb.ctx.sessionRouter.enqueueTurn({ sessionId: sImplId, text: 'BURST_1' })
    const b2 = wb.ctx.sessionRouter.enqueueTurn({ sessionId: sImplId, text: 'BURST_2' })
    const [r1, r2] = await Promise.all([b1.completion, b2.completion])
    expect(r1.fullText).toBe('Ack 1')
    expect(r2.fullText).toBe('Ack 2')
    expect(r1.turnId).not.toBe(r2.turnId)

    await wb.ctx.sessionRouter.disposeSession(flowRes.steps.plan!.sessionId)
    await wb.ctx.sessionRouter.disposeSession(sImplId)
    expect(existsSync(implCwd)).toBe(false)

    wsRec.close()
  })

  it('adapts DSH 0.3.0-rc.1 worktrees.cleanupOf(sessionId), approval callId/displayReason, and user-questions questions[]', async () => {
    const tmpDir = mkTmp('wb-dsh-030-')
    const configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(configPath, yaml.dump({ plugins: [] }), 'utf8')

    const wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot: WORKSPACE_ROOT,
      configPath,
      dbPath: join(tmpDir, 'workbench.db'),
      watchServerFiles: false,
    })
    workbenches.push(wb)

    const fakeCtx = new FakeDshCordisCtx()
    fakeContexts.push(fakeCtx)
    const dshFake = createFakeDshHostServices(fakeCtx, { withWorktrees: false })

    const cleanupCalls: Array<{ sessionId: unknown; revision: unknown }> = []
    fakeCtx.provide('worktrees', {
      async create() {
        return { path: join(tmpDir, 'wt'), branch: 'wb/test', baseCommit: 'HEAD' }
      },
      async cleanupOf(sessionId: unknown, revision: unknown) {
        cleanupCalls.push({ sessionId, revision })
        return { status: 'done' }
      },
    })

    const hostProxyMod = await import(
      pathToFileURL(resolve(WORKSPACE_ROOT, 'packages/dsh-bridge/host-proxy.js')).href
    )
    const hostProxy = hostProxyMod.createDshHostProxy(fakeCtx, {
      availableSlots: ['conversation.input.dock'],
      dshVersion: '0.3.0-rc.1',
    })
    hostProxy.setTarget({ host: '127.0.0.1', port: wb.port, token: wb.launchToken })
    for (let i = 0; i < 40 && !wb.ctx.hostBridge.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 40))
    }
    expect(wb.ctx.hostBridge.isConnected()).toBe(true)

    const s030 = await wb.ctx.dshAdapter.createSession({
      workspaceId: 'ws_main',
      permission: 'ask',
      title: 'DSH 0.3.0-rc.1 compat',
    })

    const approvals: any[] = []
    const questions: any[] = []
    wb.ctx.dshAdapter.onApprovalRequest((ev) => approvals.push(ev))
    wb.ctx.dshAdapter.onUserQuestion((ev) => questions.push(ev))

    const session = dshFake.sessionMap.get(s030.sessionId)
    await dshFake.approval.requestApproval({
      callId: 'call_030_apr',
      agent: { session },
      toolName: 'bash',
      displayReason: 'Run workspace unit tests',
      reason: 'raw reason fallback',
    })
    await dshFake.approval.requestQuestion({
      callId: 'call_030_uq',
      agent: { session },
      questions: [{ header: 'Scope', question: 'Include integration checks?' }],
    })
    await dshFake.approval.requestQuestion({
      id: 'uq_030_str',
      agent: { session },
      questions: ['Confirm cleanup?'],
    })

    for (let i = 0; i < 30 && (approvals.length < 1 || questions.length < 2); i += 1) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(approvals[0]).toMatchObject({
      sessionId: s030.sessionId,
      requestId: 'call_030_apr',
      toolName: 'bash',
      summary: 'Run workspace unit tests',
    })
    expect(questions[0]).toMatchObject({
      sessionId: s030.sessionId,
      requestId: 'call_030_uq',
      prompt: 'Include integration checks?',
    })
    expect(questions[1]).toMatchObject({
      sessionId: s030.sessionId,
      requestId: 'uq_030_str',
      prompt: 'Confirm cleanup?',
    })

    const cleanupRes = await wb.ctx.dshAdapter.cleanupNativeWorktree({ sessionId: s030.sessionId })
    expect(cleanupRes.ok).toBe(true)
    expect(cleanupCalls).toEqual([{ sessionId: s030.sessionId, revision: null }])
    expect(typeof cleanupCalls[0]?.sessionId).toBe('string')
  })
})
