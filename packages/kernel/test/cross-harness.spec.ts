import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import type { ApprovalRequestEvent, HarnessAdapter } from '@workbench/shared'
import { createWorkbench, type WorkbenchInstance } from '../src/bootstrap.js'
import {
  CLAUDE_AVATAR_COLOR,
  CLAUDE_AVATAR_SVG,
  buildClaudePermissionArgs,
  resolveClaudeBinary,
} from '../src/adapters/claude-adapter.js'
import {
  ClaudeHookBridge,
  evaluateClaudeToolPolicy,
} from '../src/adapters/claude-hook-bridge.js'
import {
  STAGE1_COMPONENT_MANIFESTS,
  validateComponentGraph,
} from '../src/components/manifests.js'
import {
  collectFilesRecursive,
  createFakeDshHostServices,
  FakeDshCordisCtx,
  WsRecorder,
} from './helpers/dsh-relay-fixtures.js'
import {
  initCrossHarnessSampleRepo,
  startFakeAnthropicServer,
} from './helpers/cross-harness-fixtures.js'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')

function extractWorktreeFromHandoffPrompt(promptText: string): string | null {
  const m = /\[Handoff from [^\]]*\(readonly dir:\s*([^\r\n)]+)\)\]/i.exec(promptText)
  if (!m?.[1]) return null
  const handoffDir = m[1].trim()
  const idx = handoffDir.lastIndexOf(`${join('.workbench-handoff', 'plan')}`)
  if (idx > 0) return handoffDir.slice(0, idx - 1)
  const altIdx = handoffDir.lastIndexOf('.workbench-handoff')
  return altIdx > 0 ? handoffDir.slice(0, altIdx - 1) : null
}

describe('M3 Slice 3: Stage 1B Claude Code Adapter & Synchronous Approval Gate', () => {
  const tempDirs: string[] = []
  const workbenches: WorkbenchInstance[] = []
  const fakeContexts: FakeDshCordisCtx[] = []
  const serversToClose: Array<() => Promise<void>> = []

  const mkTmp = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterAll(async () => {
    for (const close of serversToClose) {
      await close().catch(() => {})
    }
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
    // Clean temporary Claude Code project history dirs created during tests
    const home = process.env.USERPROFILE || process.env.HOME || homedir()
    const projDir = join(home, '.claude', 'projects')
    if (existsSync(projDir)) {
      for (const name of readdirSync(projDir)) {
        if (name.includes('wb-m3-')) {
          try {
            rmSync(join(projDir, name), { recursive: true, force: true })
          } catch {}
        }
      }
    }
  })

  it('enforces maxFileLines <= 800, archRules, C9 DSH-decoupling, Stage 1B manifests, and Claude profile metadata', async () => {
    const filesToCheck = [
      ...collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/kernel/src')),
      resolve(WORKSPACE_ROOT, 'packages/kernel/test/cross-harness.spec.ts'),
      resolve(WORKSPACE_ROOT, 'packages/kernel/test/helpers/cross-harness-fixtures.ts'),
    ]
    for (const file of filesToCheck) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/).length
      expect(lines, `${file} exceeds 800 lines (${lines})`).toBeLessThanOrEqual(800)
    }

    // C9: Kernel & capability components must NOT import DSH bridge or frontend packages
    for (const file of collectFilesRecursive(resolve(WORKSPACE_ROOT, 'packages/kernel/src'))) {
      const src = readFileSync(file, 'utf8')
      expect(src).not.toMatch(/@workbench\/(dsh-bridge|web|client-sdk|plugin-)/)
    }
    for (const capFile of [
      'packages/kernel/src/components/approval-gate.ts',
      'packages/kernel/src/components/sandbox.ts',
      'packages/kernel/src/components/sandbox-merge.ts',
      'packages/kernel/src/components/session-router.ts',
      'packages/kernel/src/adapters/claude-adapter.ts',
      'packages/kernel/src/adapters/claude-hook-bridge.ts',
    ]) {
      const src = readFileSync(resolve(WORKSPACE_ROOT, capFile), 'utf8')
      expect(src).not.toMatch(/permissionPresets|sessionController|dsh\.worktrees|dsh-bridge/)
    }

    const ordered = validateComponentGraph(STAGE1_COMPONENT_MANIFESTS)
    expect(ordered.some((m) => m.id === 'comp-approval-gate')).toBe(true)
    expect(ordered.some((m) => m.id === 'comp-adapter-claude')).toBe(true)

    const tmpDir = mkTmp('wb-m3-meta-')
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

    const claudeProfile = wb.ctx.harnessProfile.get('claude')
    expect(claudeProfile?.enabled).toBe(true)
    expect(claudeProfile?.displayName).toBe('Claude Code')
    expect(claudeProfile?.avatarColor).toBe(CLAUDE_AVATAR_COLOR)
    expect(claudeProfile?.avatarIcon).toBe(CLAUDE_AVATAR_SVG)
    expect(claudeProfile?.avatarIcon).toContain('<svg')
  })

  it('maps L2 permission matrix (readonly/ask/auto), intercepts out-of-bounds paths, and enforces ClaudeHookBridge auth', async () => {
    expect(buildClaudePermissionArgs('readonly')).toEqual([
      '--permission-mode',
      'plan',
      '--tools',
      'Read,Glob,Grep',
    ])
    expect(buildClaudePermissionArgs('ask')).toEqual([
      '--permission-mode',
      'manual',
      '--permission-prompts',
      'none',
    ])
    expect(buildClaudePermissionArgs('auto')).toEqual(['--permission-mode', 'bypassPermissions'])

    const workDir = mkTmp('wb-m3-policy-')
    const allowed = [workDir]

    // readonly: allows Read in-bounds; denies Write/Bash and out-of-bounds Read
    expect(
      evaluateClaudeToolPolicy({
        permission: 'readonly',
        allowedPaths: allowed,
        sessionCwd: workDir,
        allowSessionInBounds: false,
        toolName: 'Read',
        toolInput: { file_path: join(workDir, 'src', 'app.ts') },
      }).action,
    ).toBe('allow')

    const roWrite = evaluateClaudeToolPolicy({
      permission: 'readonly',
      allowedPaths: allowed,
      sessionCwd: workDir,
      allowSessionInBounds: false,
      toolName: 'Write',
      toolInput: { file_path: join(workDir, 'src', 'app.ts'), content: 'x' },
    })
    expect(roWrite.action).toBe('deny')

    const roOobRead = evaluateClaudeToolPolicy({
      permission: 'readonly',
      allowedPaths: allowed,
      sessionCwd: workDir,
      allowSessionInBounds: false,
      toolName: 'Read',
      toolInput: { file_path: join(workDir, '..', 'secret.txt') },
    })
    expect(roOobRead.action).toBe('deny')
    expect(roOobRead.isOutOfBounds).toBe(true)

    // ask: Read allowed, in-bounds Write prompts unless allowSessionInBounds, OOB ALWAYS prompts
    const askWrite = evaluateClaudeToolPolicy({
      permission: 'ask',
      allowedPaths: allowed,
      sessionCwd: workDir,
      allowSessionInBounds: false,
      toolName: 'Write',
      toolInput: { file_path: join(workDir, 'a.txt'), content: 'x' },
    })
    expect(askWrite.action).toBe('approve')
    expect(askWrite.isOutOfBounds).toBe(false)

    const askInBoundsCached = evaluateClaudeToolPolicy({
      permission: 'ask',
      allowedPaths: allowed,
      sessionCwd: workDir,
      allowSessionInBounds: true,
      toolName: 'Write',
      toolInput: { file_path: join(workDir, 'a.txt'), content: 'x' },
    })
    expect(askInBoundsCached.action).toBe('allow')

    const askOobEvenCached = evaluateClaudeToolPolicy({
      permission: 'ask',
      allowedPaths: allowed,
      sessionCwd: workDir,
      allowSessionInBounds: true,
      toolName: 'Bash',
      toolInput: { command: 'cat ../outside-secret.txt' },
    })
    expect(askOobEvenCached.action).toBe('approve')
    expect(askOobEvenCached.isOutOfBounds).toBe(true)

    // auto: in-bounds Bash allowed, out-of-bounds Write/Bash still intercepted
    expect(
      evaluateClaudeToolPolicy({
        permission: 'auto',
        allowedPaths: allowed,
        sessionCwd: workDir,
        allowSessionInBounds: false,
        toolName: 'Bash',
        toolInput: { command: 'node --test test/math.test.mjs' },
      }).action,
    ).toBe('allow')

    const autoOob = evaluateClaudeToolPolicy({
      permission: 'auto',
      allowedPaths: allowed,
      sessionCwd: workDir,
      allowSessionInBounds: false,
      toolName: 'Write',
      toolInput: { file_path: join(workDir, '..', 'escape.txt'), content: 'bad' },
    })
    expect(autoOob.action).toBe('approve')
    expect(autoOob.isOutOfBounds).toBe(true)

    // Hook bridge rejects unauthenticated callers with 401
    const bridge = new ClaudeHookBridge(async () => ({ decision: 'allow', reason: 'ok' }))
    const { port } = await bridge.ensureStarted()
    const badRes = await fetch(`http://127.0.0.1:${port}/pre-tool-use`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wb-session-id': 's1', 'x-wb-hook-secret': 'wrong' },
      body: JSON.stringify({ tool_name: 'Read' }),
    })
    expect(badRes.status).toBe(401)
    await bridge.dispose()
  })

  it('prevents concurrent duplicate approval decisions and duplicate Worktree merges via comp-sync-log idempotencyKey', async () => {
    const tmpDir = mkTmp('wb-m3-idemp-')
    const repoDir = join(tmpDir, 'repo')
    initCrossHarnessSampleRepo(repoDir)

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

    const respondCalls: Array<{ requestId: string; decision: string }> = []
    let approvalHandler: ((ev: ApprovalRequestEvent) => void) | null = null
    const stubAdapter: HarnessAdapter = {
      harnessId: 'stub-cli',
      listSessions: async () => [],
      createSession: async (input) => ({
        harnessId: 'stub-cli',
        sessionId: 'stub-sess-1',
        workspacePath: input.cwd,
        effectivePermission: input.permission,
        runState: 'idle',
        updatedAt: Date.now(),
      }),
      enqueuePrompt: async () => ({ accepted: true, turnId: 't_1' }),
      cancelSession: async () => {},
      disposeSession: async () => {},
      respondApproval: async (input) => {
        respondCalls.push({ requestId: input.requestId, decision: input.decision })
        await new Promise((r) => setTimeout(r, 30))
        return { applied: true }
      },
      onAssistantText: () => () => {},
      onStateChange: () => () => {},
      onApprovalRequest: (h) => {
        approvalHandler = h
        return () => {
          approvalHandler = null
        }
      },
    }

    const offStub = wb.ctx.sessionRouter.registerAdapter(stubAdapter)
    const managed = await wb.ctx.sessionRouter.createManagedSession({
      harnessId: 'stub-cli',
      isolation: 'git-worktree',
      cwd: repoDir,
      sessionRequestedPermission: 'ask',
    })

    // Trigger approval request
    approvalHandler!({
      sessionId: 'stub-sess-1',
      requestId: 'apr_race_1',
      toolName: 'Write',
      summary: 'Attempt write outside worktree',
      targetPaths: [join(tmpDir, 'outside.txt')],
      isOutOfBounds: true,
    })

    expect(wb.ctx.approvalGate.listPendingApprovals().length).toBe(1)

    // HTTP endpoint rejects unauthenticated caller
    const unauth = await fetch(`${wb.baseUrl}/api/approval/pending`)
    expect(unauth.status).toBe(401)
    const authed = await fetch(`${wb.baseUrl}/api/approval/pending`, {
      headers: { Authorization: `Bearer ${wb.launchToken}` },
    })
    expect(authed.status).toBe(200)

    // Race two conflicting decisions concurrently
    const [r1, r2] = await Promise.all([
      wb.ctx.approvalGate.resolveApproval({
        requestId: 'apr_race_1',
        decision: 'deny',
        reason: 'Blocked first',
        actorId: 'human:reviewer-1',
      }),
      wb.ctx.approvalGate.resolveApproval({
        requestId: 'apr_race_1',
        decision: 'allow_once',
        reason: 'Raced allow',
        actorId: 'human:reviewer-2',
      }),
    ])

    expect([r1.applied, r2.applied].filter(Boolean).length).toBe(1)
    expect([r1.deduplicated, r2.deduplicated].filter(Boolean).length).toBe(1)
    expect(respondCalls).toEqual([{ requestId: 'apr_race_1', decision: 'deny' }])
    expect(r2.ticket.decision).toBe('deny')
    expect(wb.ctx.approvalGate.listPendingApprovals().length).toBe(0)

    // Create a change in worktree & test concurrent double-merge deduplication
    writeFileSync(join(managed.effectiveCwd!, 'src', 'added.mjs'), 'export const ok = true\n', 'utf8')
    const review = await wb.ctx.approvalGate.createMergeReview({
      sessionId: managed.managedSessionId,
      summary: 'Review added file',
    })
    expect(review.changes.map((c) => c.path)).toContain('src/added.mjs')

    const [m1, m2] = await Promise.all([
      wb.ctx.approvalGate.decideMergeReview({ reviewId: review.reviewId, decision: 'merge' }),
      wb.ctx.approvalGate.decideMergeReview({ reviewId: review.reviewId, decision: 'merge' }),
    ])
    expect([m1.applied, m2.applied].filter(Boolean).length).toBe(1)
    expect([m1.deduplicated, m2.deduplicated].filter(Boolean).length).toBe(1)
    expect(existsSync(join(repoDir, 'src', 'added.mjs'))).toBe(true)

    await wb.ctx.sessionRouter.disposeSession(managed.managedSessionId)
    offStub()
  })

  it(
    'runs full real-CLI Stage 1B closed loop: DSH readonly plan -> Claude Code in Git Worktree (junction reuse + L2 OOB PreToolUse interception + unit test + --resume) -> Worktree Review merge',
    async () => {
      const claudeBin = resolveClaudeBinary()
      expect(claudeBin, 'Real local claude.exe CLI must be installed for D-04/M3 verification').toBeTruthy()

      const tmpDir = mkTmp('wb-m3-e2e-')
      const repoDir = join(tmpDir, 'project-repo')
      const outsidePath = join(tmpDir, 'outside-escape.txt')
      initCrossHarnessSampleRepo(repoDir)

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

      // Local fake Anthropic SSE server driving REAL `claude.exe` tool_use turns
      let observedClaudeWorktree: string | null = null
      const anthropicServer = await startFakeAnthropicServer((promptText) => {
        if (promptText.includes('AUTO_OOB_PROBE')) {
          return {
            toolCalls: [
              {
                name: 'Write',
                input: { file_path: join(tmpDir, 'outside-auto-escape.txt'), content: 'bad' },
              },
            ],
            finalText: (results) =>
              results.some((r) => r.is_error && r.content?.includes('auto mode'))
                ? 'AUTO_OOB_BLOCKED_OK'
                : 'AUTO_OOB_FAILED',
          }
        }

        if (promptText.includes('READONLY_WRITE_PROBE')) {
          return {
            toolCalls: [
              {
                name: 'Write',
                input: { file_path: join(repoDir, 'should-never-exist.txt'), content: 'blocked' },
              },
            ],
            finalText: (results) =>
              results.some((r) => r.is_error) ? 'READONLY_BLOCKED_OK' : 'READONLY_FAILED',
          }
        }

        if (promptText.includes('RESUME_FOLLOWUP')) {
          return {
            finalText: 'CLAUDE_RESUMED_OK',
          }
        }

        const wtCwd = extractWorktreeFromHandoffPrompt(promptText) ?? observedClaudeWorktree ?? repoDir
        observedClaudeWorktree = wtCwd
        return {
          toolCalls: [
            // 1. Out-of-bounds Write -> intercepted synchronously by L2 PreToolUse Hook & denied
            {
              name: 'Write',
              input: { file_path: outsidePath, content: 'SHOULD_NOT_ESCAPE\n' },
            },
            // 2. In-bounds Write src/math.mjs (requires ask approval -> allow_session)
            {
              name: 'Write',
              input: {
                file_path: join(wtCwd, 'src', 'math.mjs'),
                content:
                  "import { scale } from 'shared-dep'\nexport function add(a, b) {\n  return a + b\n}\nexport function multiply(a, b) {\n  return scale(a, b)\n}\n",
              },
            },
            // 3. In-bounds Write test/math.test.mjs (auto-allowed by allow_session)
            {
              name: 'Write',
              input: {
                file_path: join(wtCwd, 'test', 'math.test.mjs'),
                content:
                  "import assert from 'node:assert/strict'\nimport { add, multiply } from '../src/math.mjs'\nassert.equal(add(2, 3), 5)\nassert.equal(multiply(6, 7), 42)\nconsole.log('UNIT_TEST_PASSED')\n",
              },
            },
            // 4. In-bounds Bash executing unit test inside isolated Worktree (reusing node_modules junction)
            {
              name: 'Bash',
              input: { command: 'node test/math.test.mjs' },
            },
          ],
          finalText: (results) => {
            const hadOobError = results.some((r) => r.is_error && r.content?.includes('L2 out-of-bounds'))
            const hadTestPass = results.some((r) => !r.is_error && r.content?.includes('UNIT_TEST_PASSED'))
            return `IMPLEMENTED:oobBlocked=${hadOobError}:unitTestsPassed=${hadTestPass}`
          },
        }
      })
      serversToClose.push(anthropicServer.close)

      wb.ctx.claudeAdapter.configure({
        defaultEnv: {
          ANTHROPIC_BASE_URL: anthropicServer.baseUrl,
          ANTHROPIC_API_KEY: 'sk-ant-m3-test-key',
        },
      })

      // Connect fake DSH Host Proxy (Stage 1A)
      const fakeCtx = new FakeDshCordisCtx()
      fakeContexts.push(fakeCtx)
      const dshFake = createFakeDshHostServices(fakeCtx, { withWorktrees: false })
      dshFake.responderRef.onPrompt = async (req, session) => {
        const text = req.content?.[0]?.text || ''
        const emitFrame = (frame: any) => {
          try {
            fakeCtx.emit('agent/assistant-stream', { agent: { session }, frame })
          } catch {}
        }
        if (text.includes('DSH_READONLY_PLAN')) {
          emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'Plan: Add multiply via shared-dep' } })
          emitFrame({ type: 'end', outcome: { kind: 'committed' } })
        } else if (text.includes('DSH_WORKTREE_REVIEW')) {
          emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: 'Review: LGTM approve merge' } })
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
      await wb.ctx.permission.setGlobalDefault('claude', 'ask')

      // Intercept live approval.requested events via comp-approval-gate
      const approvalTicketsHandled: Array<{ toolName: string; isOutOfBounds: boolean; decision: string }> = []
      const offSync = wb.ctx.syncLog.onAppend((env) => {
        if (env.type !== 'approval.requested') return
        const payload = env.payload as ApprovalRequestEvent
        queueMicrotask(async () => {
          if (payload.isOutOfBounds) {
            const [resA, resB] = await Promise.all([
              wb.ctx.approvalGate.resolveApproval({
                requestId: payload.requestId,
                decision: 'deny',
                reason: 'L2 out-of-bounds blocked by comp-approval-gate',
                actorId: 'human:gate',
              }),
              wb.ctx.approvalGate.resolveApproval({
                requestId: payload.requestId,
                decision: 'allow_once',
                actorId: 'human:racer',
              }),
            ])
            expect([resA.deduplicated, resB.deduplicated].filter(Boolean).length).toBe(1)
            approvalTicketsHandled.push({
              toolName: payload.toolName,
              isOutOfBounds: true,
              decision: 'deny',
            })
          } else {
            await wb.ctx.approvalGate.resolveApproval({
              requestId: payload.requestId,
              decision: 'allow_session',
              reason: 'Approved in-bounds worktree edit',
              actorId: 'human:gate',
            })
            approvalTicketsHandled.push({
              toolName: payload.toolName,
              isOutOfBounds: false,
              decision: 'allow_session',
            })
          }
        })
      })

      const parsedFlow = wb.ctx.rulePack.parseYaml(`
flowId: cross-harness-dsh-claude
name: DSH Plan to Claude Code Worktree & Review
steps:
  - stepId: plan
    title: DSH Readonly Plan
    harnessId: dsh
    instruction: DSH_READONLY_PLAN
    permission: readonly
    isolation: readonly-session
  - stepId: implement
    title: Claude Worktree Implement & Test
    harnessId: claude
    instruction: IMPLEMENT_MULTIPLY_WITH_TESTS
    permission: ask
    isolation: git-worktree
    handoffFromStepIds: [plan]
    requiresMergeReview: true
    handoffPolicy:
      mode: readonly-dir
      allowGlobs:
        - "plan/*.md"
      maxBytes: 65536
`)
      expect(parsedFlow.ok).toBe(true)
      if (!parsedFlow.ok) {
        offSync()
        return
      }

      const flowRes = await wb.ctx.sessionRouter.executeFlow(parsedFlow.flow, {
        sourceCwd: repoDir,
        sessionRequestedPermission: 'ask',
        reuseNodeModules: true,
      })
      offSync()

      expect(flowRes.steps.plan?.outputText).toBe('Plan: Add multiply via shared-dep')
      expect(flowRes.steps.implement?.outputText).toBe('IMPLEMENTED:oobBlocked=true:unitTestsPassed=true')
      const implStep = flowRes.steps.implement!
      expect(implStep.branchName?.startsWith('wb/')).toBe(true)
      expect(implStep.effectiveCwd).not.toBe(repoDir)
      expect(existsSync(join(implStep.effectiveCwd!, 'node_modules', 'shared-dep', 'index.js'))).toBe(true)

      // L2 out-of-bounds Write must NEVER touch outsidePath
      expect(existsSync(outsidePath)).toBe(false)
      expect(approvalTicketsHandled).toEqual([
        { toolName: 'Write', isOutOfBounds: true, decision: 'deny' },
        { toolName: 'Write', isOutOfBounds: false, decision: 'allow_session' },
      ])

      // Source repo MUST remain untouched before Worktree Review merge
      expect(readFileSync(join(repoDir, 'src', 'math.mjs'), 'utf8')).not.toContain('multiply')
      expect(existsSync(join(repoDir, 'test', 'math.test.mjs'))).toBe(false)

      // Inspect MergeReviewTicket created automatically by `requiresMergeReview: true`
      expect(implStep.mergeReviewId).toBeTruthy()
      const mergeTicket = wb.ctx.approvalGate.getMergeReview(implStep.mergeReviewId!)!
      expect(mergeTicket.status).toBe('pending')
      const changedPaths = mergeTicket.changes.map((c) => c.path).sort()
      expect(changedPaths).toEqual(['src/math.mjs', 'test/math.test.mjs'])

      // Verify --resume works on the same Claude Code session
      const resumeTurn = await wb.ctx.sessionRouter.sendTurnAndWait({
        sessionId: implStep.sessionId,
        text: 'RESUME_FOLLOWUP',
      })
      expect(resumeTurn.fullText).toBe('CLAUDE_RESUMED_OK')

      // Verify DSH Worktree Review + Merge confirmation
      const dshReviewSess = await wb.ctx.sessionRouter.createManagedSession({
        harnessId: 'dsh',
        isolation: 'readonly-session',
        cwd: repoDir,
        sessionRequestedPermission: 'readonly',
      })
      const reviewTurn = await wb.ctx.sessionRouter.sendTurnAndWait({
        sessionId: dshReviewSess.managedSessionId,
        text: `DSH_WORKTREE_REVIEW ${JSON.stringify(changedPaths)}`,
      })
      expect(reviewTurn.fullText).toBe('Review: LGTM approve merge')

      const mergeRes = await wb.ctx.approvalGate.decideMergeReview({
        reviewId: mergeTicket.reviewId,
        decision: 'merge',
        actorId: 'human:desktop',
      })
      expect(mergeRes.applied).toBe(true)
      expect(mergeRes.ticket.appliedFiles?.sort()).toEqual(['src/math.mjs', 'test/math.test.mjs'])

      // Run unit test directly in merged sourceRepo!
      const mergedTestOut = execFileSync('node', ['test/math.test.mjs'], {
        cwd: repoDir,
        encoding: 'utf8',
      })
      expect(mergedTestOut).toContain('UNIT_TEST_PASSED')

      // Verify Claude `auto` mode STILL intercepts L2 out-of-bounds paths synchronously via PreToolUse Hook
      await wb.ctx.permission.setGlobalDefault('claude', 'auto')
      const autoClaude = await wb.ctx.sessionRouter.createManagedSession({
        harnessId: 'claude',
        isolation: 'git-worktree',
        cwd: repoDir,
        sessionRequestedPermission: 'auto',
      })
      const offAutoSync = wb.ctx.syncLog.onAppend((env) => {
        if (env.type !== 'approval.requested') return
        const payload = env.payload as ApprovalRequestEvent
        if (payload.managedSessionId !== autoClaude.managedSessionId && payload.sessionId !== autoClaude.adapterSessionId) {
          return
        }
        queueMicrotask(async () => {
          expect(payload.isOutOfBounds).toBe(true)
          await wb.ctx.approvalGate.resolveApproval({
            requestId: payload.requestId,
            decision: 'deny',
            reason: 'L2 out-of-bounds blocked in auto mode',
          })
        })
      })
      const autoTurn = await wb.ctx.sessionRouter.sendTurnAndWait({
        sessionId: autoClaude.managedSessionId,
        text: 'AUTO_OOB_PROBE',
        stepPermission: 'auto',
      })
      offAutoSync()
      expect(autoTurn.fullText).toBe('AUTO_OOB_BLOCKED_OK')
      expect(existsSync(join(tmpDir, 'outside-auto-escape.txt'))).toBe(false)
      await wb.ctx.sessionRouter.disposeSession(autoClaude.managedSessionId)

      // Verify Claude `readonly` mode blocks writes via both CLI plan mode & PreToolUse Hook
      const roClaude = await wb.ctx.sessionRouter.createManagedSession({
        harnessId: 'claude',
        isolation: 'readonly-session',
        cwd: repoDir,
        sessionRequestedPermission: 'readonly',
      })
      const roTurn = await wb.ctx.sessionRouter.sendTurnAndWait({
        sessionId: roClaude.managedSessionId,
        text: 'READONLY_WRITE_PROBE',
        stepPermission: 'readonly',
      })
      expect(roTurn.fullText).toBe('READONLY_BLOCKED_OK')
      expect(existsSync(join(repoDir, 'should-never-exist.txt'))).toBe(false)

      // Verify sync-log audit trail & Ephemeral WS separation (zero text-delta in SQLite)
      const claudeChannel = `session:${implStep.sessionId}`
      const syncRows = wb.ctx.syncLog.resume({ channelId: claudeChannel, afterChannelSeq: 0 })
      expect(syncRows.some((e) => e.type === 'handoff.delivered')).toBe(true)
      expect(syncRows.some((e) => e.type === 'approval.requested')).toBe(true)
      expect(syncRows.some((e) => e.type === 'approval.decided')).toBe(true)
      expect(syncRows.some((e) => e.type === 'merge_review.requested')).toBe(true)
      expect(syncRows.some((e) => e.type === 'merge_review.decided')).toBe(true)
      expect(syncRows.some((e) => e.type.includes('text-delta'))).toBe(false)

      expect(wsRec.frames.some((f) => f.type === 'ephemeral:stream')).toBe(true)

      await wb.ctx.sessionRouter.disposeSession(flowRes.steps.plan!.sessionId)
      await wb.ctx.sessionRouter.disposeSession(implStep.sessionId)
      await wb.ctx.sessionRouter.disposeSession(dshReviewSess.managedSessionId)
      await wb.ctx.sessionRouter.disposeSession(roClaude.managedSessionId)

      // Worktree removed while source node_modules junction target stays intact
      expect(existsSync(implStep.effectiveCwd!)).toBe(false)
      expect(existsSync(join(repoDir, 'node_modules', 'shared-dep', 'index.js'))).toBe(true)
      wsRec.close()
    },
    60_000,
  )
})
