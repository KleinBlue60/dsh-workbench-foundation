import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  canonicalizeJsonJcs as protocolCanonicalizeJsonJcs,
  type ApprovalLedgerPort as ProtocolApprovalLedgerPort,
  type EstopStorePort as ProtocolEstopStorePort,
} from '../../../packages/protocol/src/approval-ledger.js'
import {
  BoardDomainError,
  TaskBoardStore,
  apply,
  canonicalizeJsonJcs,
  computeApprovalParamsSha256,
  createApprovalLedger,
  createEstopStore,
  type DshCordisContext,
} from '../src/index.js'

const cleanupFns: Array<() => void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanupFns.length > 0) cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('R2 Persistent Approval Ledger & E-Stop Store (Invariants A1–A4)', () => {
  it('matches @workbench/protocol port contracts & RFC 8785 JCS canonicalization byte-for-byte', () => {
    const store = new TaskBoardStore({ dbPath: ':memory:' })
    cleanupFns.push(() => store.close())

    // Compile-time structural assignability to @workbench/protocol ports
    const ledger: ProtocolApprovalLedgerPort = createApprovalLedger(store)
    const estop: ProtocolEstopStorePort = createEstopStore(store)
    expect(typeof ledger.createRequest).toBe('function')
    expect(typeof estop.latch).toBe('function')

    const sample = { z: -0, a: [1, { b: '你好', a: true }], m: 42.5 }
    expect(canonicalizeJsonJcs(sample)).toBe(protocolCanonicalizeJsonJcs(sample))
    expect(computeApprovalParamsSha256({ b: 2, a: 1 })).toBe(
      computeApprovalParamsSha256({ a: 1, b: 2 }),
    )
  })

  it('enforces Invariant A1 & A2: atomic decision, 20-way concurrent claim race (1 winner), replay reject & JCS/policy binding', async () => {
    let clock = 100_000
    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => clock })
    cleanupFns.push(() => store.close())
    const ledger = createApprovalLedger(store)

    const proj = store.createProject({ name: 'ArmProj', rootPath: '/repo/arm' })
    const task = store.createTask({ projectId: proj.id, title: 'Move arm safely' })
    store.lockSpec({ taskId: task.id, specText: 'Move joint 1 to 15 deg', autoQueue: true })

    const params = { joints: [15, 0, 0, 0, 0, 0], speedPct: 20 }
    const paramsSha = computeApprovalParamsSha256(params)

    const req1 = ledger.createRequest({
      requestKey: 'req-arm-001',
      taskId: task.id,
      specVersion: 1,
      policyVersion: 1,
      nodeId: 'arm-1',
      method: 'arm.move_joints',
      sideEffects: 'physical',
      paramsSha256: paramsSha,
      paramsSummaryJson: JSON.stringify(params),
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
      manifestFingerprint: 'fp-v1',
    })
    expect(req1.id).toBe(1)
    expect(req1.state).toBe('pending')
    expect(req1.manifestFingerprint).toBe('fp-v1')

    // Replay of identical request_key MUST be rejected (UNIQUE constraint)
    let replayErr: unknown
    try {
      ledger.createRequest({
        requestKey: 'req-arm-001',
        taskId: task.id,
        specVersion: 1,
        policyVersion: 1,
        nodeId: 'arm-1',
        method: 'arm.move_joints',
        sideEffects: 'physical',
        paramsSha256: paramsSha,
        paramsSummaryJson: '{}',
        requesterPrincipal: 'agent:dsh',
        expiresAtMs: clock + 60_000,
      })
    } catch (err) {
      replayErr = err
    }
    expect(replayErr).toBeInstanceOf(BoardDomainError)
    expect((replayErr as BoardDomainError).httpStatus).toBe(409)

    // Policy version mismatch cannot decide
    expect(
      ledger.decide({ id: req1.id, decision: 'approved', actor: 'owner', policyVersion: 99, nowMs: clock }),
    ).toBeNull()

    // First-writer-wins atomic decision
    const approved = ledger.decide({
      id: req1.id,
      decision: 'approved',
      actor: 'owner',
      reason: 'verified clear workspace',
      policyVersion: 1,
      nowMs: clock + 100,
    })
    expect(approved?.state).toBe('approved')
    expect(
      ledger.decide({ id: req1.id, decision: 'denied', actor: 'owner', policyVersion: 1, nowMs: clock + 200 }),
    ).toBeNull()

    // Tampered params_sha256, wrong policyVersion, or drifted manifest fingerprint MUST fail claim
    expect(
      ledger.claimForExecution({
        id: req1.id,
        paramsSha256: computeApprovalParamsSha256({ joints: [90, 0, 0, 0, 0, 0], speedPct: 100 }),
        policyVersion: 1,
        nowMs: clock + 300,
      }),
    ).toBeNull()
    expect(
      ledger.claimForExecution({ id: req1.id, paramsSha256: paramsSha, policyVersion: 2, nowMs: clock + 300 }),
    ).toBeNull()
    expect(
      ledger.claimForExecution({
        id: req1.id,
        paramsSha256: paramsSha,
        policyVersion: 1,
        manifestFingerprint: 'fp-rugpull-v2',
        nowMs: clock + 300,
      }),
    ).toBeNull()
    // P2-3: omitting manifestFingerprint when row has manifest_fingerprint IS NOT NULL MUST also fail
    expect(
      ledger.claimForExecution({
        id: req1.id,
        paramsSha256: paramsSha,
        policyVersion: 1,
        nowMs: clock + 300,
      }),
    ).toBeNull()

    // 20-way concurrent claim race -> EXACTLY 1 winner, 19 nulls!
    const claims = await Promise.all(
      Array.from({ length: 20 }, () =>
        Promise.resolve().then(() =>
          ledger.claimForExecution({
            id: req1.id,
            paramsSha256: paramsSha,
            policyVersion: 1,
            manifestFingerprint: 'fp-v1',
            nowMs: clock + 400,
          }),
        ),
      ),
    )
    const winners = claims.filter((c) => c !== null)
    expect(winners.length).toBe(1)
    expect(winners[0]!.state).toBe('executing')

    // Second execution claim (replay after execution) MUST fail
    const completed = ledger.completeExecution({ id: req1.id, outcome: 'executed', nowMs: clock + 500 })
    expect(completed?.state).toBe('executed')
    expect(
      ledger.claimForExecution({ id: req1.id, paramsSha256: paramsSha, policyVersion: 1, nowMs: clock + 600 }),
    ).toBeNull()

    // Expired request transitions to expired on late decide
    const expReq = ledger.createRequest({
      requestKey: 'req-exp-002',
      policyVersion: 1,
      nodeId: 'arm-1',
      method: 'arm.grip',
      sideEffects: 'physical',
      paramsSha256: paramsSha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 1000,
    })
    expect(expReq.id).toBe(2) // AUTOINCREMENT strictly monotonic
    expect(
      ledger.decide({ id: expReq.id, decision: 'approved', actor: 'owner', policyVersion: 1, nowMs: clock + 1001 }),
    ).toBeNull()
    expect(ledger.getById(expReq.id)?.state).toBe('expired')
  })

  it('enforces Invariant A3: supersedes approvals on task pause, spec bump, cancel, policy bump, manifest drift & E-Stop', () => {
    let clock = 200_000
    const store = new TaskBoardStore({ dbPath: ':memory:', now: () => clock })
    cleanupFns.push(() => store.close())
    const ledger = createApprovalLedger(store)
    const estop = createEstopStore(store)

    const proj = store.createProject({ name: 'FenceProj', rootPath: '/repo/fence' })
    const task = store.createTask({ projectId: proj.id, title: 'Fenced task' })
    store.lockSpec({ taskId: task.id, specText: 'Spec v1', autoQueue: true })
    store.claimTask({ taskId: task.id, nodeId: 'dsh:default', expectedSpecVersion: 1 })
    const sha = computeApprovalParamsSha256({ x: 10 })

    // 1. Task pause atomically supersedes pending & approved approvals for that task
    const aPause = ledger.createRequest({
      requestKey: 'req-pause-1',
      taskId: task.id,
      policyVersion: 1,
      nodeId: 'phone-1',
      method: 'phone.tap',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
    })
    expect(ledger.decide({ id: aPause.id, decision: 'approved', actor: 'owner', policyVersion: 1 })).not.toBeNull()
    store.pauseTask(task.id, 'human_check')
    expect(ledger.getById(aPause.id)?.state).toBe('superseded')
    expect(ledger.claimForExecution({ id: aPause.id, paramsSha256: sha, policyVersion: 1 })).toBeNull()

    // 2. Resume -> create approval -> spec_version bump supersedes it
    store.resumeTask(task.id)
    const aSpec = ledger.createRequest({
      requestKey: 'req-spec-1',
      taskId: task.id,
      policyVersion: 1,
      nodeId: 'phone-1',
      method: 'phone.tap',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
    })
    store.bumpSpecVersion({ taskId: task.id, reason: 'spec_changed' })
    expect(ledger.getById(aSpec.id)?.state).toBe('superseded')

    // 3. Cancel task supersedes approval
    const aCancel = ledger.createRequest({
      requestKey: 'req-cancel-1',
      taskId: task.id,
      policyVersion: 1,
      nodeId: 'phone-1',
      method: 'phone.tap',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
    })
    store.cancelTask(task.id, 'cancelled')
    expect(ledger.getById(aCancel.id)?.state).toBe('superseded')

    // 4. Policy version bump & manifest fingerprint drift supersede
    const aPolicy = ledger.createRequest({
      requestKey: 'req-pol-1',
      policyVersion: 1,
      nodeId: 'arm-2',
      method: 'arm.home',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
      manifestFingerprint: 'fp-old',
    })
    expect(ledger.supersede({ nodeId: 'arm-2', method: 'arm.home', expectedManifestFingerprint: 'fp-new' })).toBe(1)
    expect(ledger.getById(aPolicy.id)?.state).toBe('superseded')

    const aPolicy2 = ledger.createRequest({
      requestKey: 'req-pol-2',
      policyVersion: 1,
      nodeId: 'arm-2',
      method: 'arm.home',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
    })
    expect(ledger.supersede({ policyVersionBelow: 2, reason: 'policy_reloaded' })).toBe(1)
    expect(ledger.getById(aPolicy2.id)?.state).toBe('superseded')

    // 5. E-Stop latch supersedes pending/approved approvals & blocks execution claims hierarchically
    const aEstop = ledger.createRequest({
      requestKey: 'req-estop-1',
      tenantId: 'team-a',
      policyVersion: 2,
      nodeId: 'arm-9',
      method: 'arm.move_pose',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: clock + 60_000,
    })
    expect(ledger.decide({ id: aEstop.id, decision: 'approved', actor: 'owner', policyVersion: 2 })).not.toBeNull()
    estop.latch({ scope: { tenantId: 'team-a', nodeId: 'arm-9' }, reason: 'operator_button', latchedBy: 'owner' })
    expect(estop.isLatched({ tenantId: 'team-a', nodeId: 'arm-9' })).toBe(true)
    expect(estop.isLatched({ tenantId: 'team-b', nodeId: 'arm-9' })).toBe(false)
    expect(ledger.getById(aEstop.id)?.state).toBe('superseded')
  })

  it('enforces Invariant A4: uncertain non-retry, persistent E-Stop latch & startup recovery via apply() + ctx.provide', () => {
    const dir = makeTempDir('tb-approval-boot-')
    const dbPath = join(dir, 'board.sqlite')
    const sha = computeApprovalParamsSha256({ speedPct: 15 })

    // Run 1: markUncertain latches E-Stop & cannot be retried; leave second approval mid-flight in 'executing' (crash simulation)
    const store1 = new TaskBoardStore({ dbPath })
    const ledger1 = createApprovalLedger(store1)
    const estop1 = createEstopStore(store1)

    const timeoutReq = ledger1.createRequest({
      requestKey: 'req-timeout-1',
      policyVersion: 1,
      nodeId: 'arm-timeout',
      method: 'arm.move_joints',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: Date.now() + 60_000,
    })
    ledger1.decide({ id: timeoutReq.id, decision: 'approved', actor: 'owner', policyVersion: 1 })
    expect(ledger1.claimForExecution({ id: timeoutReq.id, paramsSha256: sha, policyVersion: 1 })?.state).toBe('executing')
    const unc = ledger1.markUncertain(timeoutReq.id, 'RPC_TIMEOUT')
    expect(unc?.state).toBe('uncertain')
    expect(estop1.isLatched({ nodeId: 'arm-timeout' })).toBe(true)
    // Terminal 'uncertain' MUST NEVER be re-claimed, re-decided, or overwritten
    expect(ledger1.claimForExecution({ id: timeoutReq.id, paramsSha256: sha, policyVersion: 1 })).toBeNull()
    expect(ledger1.decide({ id: timeoutReq.id, decision: 'approved', actor: 'owner', policyVersion: 1 })).toBeNull()
    expect(ledger1.completeExecution({ id: timeoutReq.id, outcome: 'executed' })).toBeNull()

    const orphanReq = ledger1.createRequest({
      requestKey: 'req-crash-orphan-1',
      policyVersion: 1,
      nodeId: 'arm-crash',
      method: 'arm.move_pose',
      sideEffects: 'physical',
      paramsSha256: sha,
      paramsSummaryJson: '{}',
      requesterPrincipal: 'agent:dsh',
      expiresAtMs: Date.now() + 60_000,
    })
    ledger1.decide({ id: orphanReq.id, decision: 'approved', actor: 'owner', policyVersion: 1 })
    expect(ledger1.claimForExecution({ id: orphanReq.id, paramsSha256: sha, policyVersion: 1 })?.state).toBe('executing')
    store1.close()

    // Run 2: boot plugin via apply() -> MUST wire ctx.provide('approvalLedger' & 'estopStore') & recover orphan executing -> uncertain + E-Stop!
    const provided = new Map<string, unknown>()
    const disposers: Array<() => void> = []
    const ctx: DshCordisContext = {
      provide(name, val) {
        provided.set(name, val)
      },
      inject() {},
      effect(factory) {
        disposers.push(factory())
      },
    }
    apply(ctx, { dbPath, dshHome: dir, autoStartWorkers: false, enableAutoOrchestrator: false })
    cleanupFns.push(() => {
      while (disposers.length > 0) disposers.pop()!()
    })

    const bootLedger = provided.get('approvalLedger') as ReturnType<typeof createApprovalLedger>
    const bootEstop = provided.get('estopStore') as ReturnType<typeof createEstopStore>
    expect(bootLedger).toBeDefined()
    expect(bootEstop).toBeDefined()

    // Orphan executing approval was automatically recovered to terminal 'uncertain' on startup
    const recoveredRow = bootLedger.getById(orphanReq.id)
    expect(recoveredRow?.state).toBe('uncertain')
    expect(recoveredRow?.executionError).toContain('Recovered orphan executing approval')

    // BOTH E-Stop latches persisted across restart!
    expect(bootEstop.isLatched({ nodeId: 'arm-timeout' })).toBe(true)
    expect(bootEstop.isLatched({ nodeId: 'arm-crash' })).toBe(true)
    expect(bootEstop.listActiveLatches().length).toBe(2)

    // Explicit owner reset clears only the targeted latch
    const cleared = bootEstop.reset({ scope: { nodeId: 'arm-crash' }, resetBy: 'owner' })
    expect(cleared?.latched).toBe(false)
    expect(bootEstop.isLatched({ nodeId: 'arm-crash' })).toBe(false)
    expect(bootEstop.isLatched({ nodeId: 'arm-timeout' })).toBe(true)
  })
})
