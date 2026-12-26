import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { redactSensitiveText } from './memory-outbox-worker.js'
import { buildMinimalEnvWhitelist, killProcessTree } from './process-manager.js'
import { assertValidGitRef, readGitHeadSha, runGit } from './project-binder.js'
import {
  assertInsideRoot,
  assertOutsideRepo,
  detachNtfsJunctions,
  resolveWorktreesRoot,
} from './worktree-manager.js'
import {
  BoardDomainError,
  type ShadowMergeCommandResult,
  type ShadowMergeRehearsalResult,
} from './types.js'

const MAX_COMMAND_OUTPUT_BYTES = 128 * 1024

export interface ShadowMergeCommandSpec {
  name: string
  command: string
  args?: string[]
  timeoutMs?: number
}

export interface RehearseShadowMergeInput {
  projectRoot: string
  baseBranch: string
  branchName: string
  dshHome?: string
  commands?: ShadowMergeCommandSpec[]
  timeoutMs?: number
  env?: Record<string, string>
}

async function runVerificationCommand(
  cwd: string,
  spec: ShadowMergeCommandSpec,
  defaultTimeoutMs: number,
  env: Record<string, string>,
): Promise<ShadowMergeCommandResult> {
  const args = spec.args ?? []
  const timeoutMs = Math.max(500, Math.min(300_000, spec.timeoutMs ?? defaultTimeoutMs))
  const startedAt = Date.now()
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let captured = 0
  let timedOut = false

  const append = (target: Buffer[], chunk: Buffer | string) => {
    if (captured >= MAX_COMMAND_OUTPUT_BYTES) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    const rem = MAX_COMMAND_OUTPUT_BYTES - captured
    if (buf.byteLength > rem) {
      target.push(buf.subarray(0, rem))
      captured = MAX_COMMAND_OUTPUT_BYTES
    } else {
      target.push(buf)
      captured += buf.byteLength
    }
  }

  return await new Promise<ShadowMergeCommandResult>((resolveRes) => {
    const child = spawn(spec.command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRes({
        name: spec.name,
        command: spec.command,
        args: [...args],
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: redactSensitiveText(Buffer.concat(stdoutChunks).toString('utf8')),
        stderr: redactSensitiveText(Buffer.concat(stderrChunks).toString('utf8')),
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) {
        void killProcessTree(child.pid).finally(() => finish(null))
      } else {
        finish(null)
      }
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (c: Buffer) => append(stdoutChunks, c))
    child.stderr?.on('data', (c: Buffer) => append(stderrChunks, c))
    child.once('error', (err) => {
      append(stderrChunks, err.message)
      finish(1)
    })
    child.once('close', (code) => finish(code))
  })
}

/**
 * Rehearses merging `branchName` into `baseBranch` inside an isolated temporary shadow worktree
 * WITHOUT touching the repository's real `main` worktree, runs deterministic verification commands,
 * captures exit codes + logs, and unconditionally removes the shadow worktree.
 */
export async function rehearseShadowMerge(
  input: RehearseShadowMergeInput,
): Promise<ShadowMergeRehearsalResult> {
  const startedAt = Date.now()
  const repoRoot = resolve(input.projectRoot)
  const baseBranch = assertValidGitRef(input.baseBranch, 'baseBranch')
  const branchName = assertValidGitRef(input.branchName, 'branchName')

  const baseShaRes = runGit(repoRoot, ['rev-parse', baseBranch])
  if (!baseShaRes.ok || !baseShaRes.stdout.trim()) {
    throw new BoardDomainError(
      'PREFLIGHT_BLOCKED',
      `Failed to resolve baseBranch "${baseBranch}": ${baseShaRes.stderr.trim()}`,
      409,
    )
  }
  const baseHeadSha = baseShaRes.stdout.trim()

  const branchShaRes = runGit(repoRoot, ['rev-parse', branchName])
  if (!branchShaRes.ok || !branchShaRes.stdout.trim()) {
    throw new BoardDomainError(
      'PREFLIGHT_BLOCKED',
      `Failed to resolve branchName "${branchName}": ${branchShaRes.stderr.trim()}`,
      409,
    )
  }
  const branchHeadSha = branchShaRes.stdout.trim()

  const worktreesRoot = resolveWorktreesRoot(input.dshHome)
  const shadowDir = assertInsideRoot(
    resolve(worktreesRoot, '_shadow', `rehearsal_${randomUUID().slice(0, 12)}`),
    worktreesRoot,
    'shadowWorktreePath',
  )
  assertOutsideRepo(shadowDir, repoRoot)
  mkdirSync(resolve(shadowDir, '..'), { recursive: true })

  const addRes = runGit(repoRoot, ['worktree', 'add', '--detach', shadowDir, baseHeadSha])
  if (!addRes.ok) {
    throw new BoardDomainError(
      'CONFLICT',
      `Failed to create shadow rehearsal worktree: ${addRes.stderr.trim()}`,
      409,
    )
  }

  let mergedCleanly = false
  let conflictOutput: string | null = null
  const commandResults: ShadowMergeCommandResult[] = []
  let result: ShadowMergeRehearsalResult | null = null

  try {
    const mergeRes = runGit(shadowDir, ['merge', '--no-ff', '--no-commit', branchName])
    if (!mergeRes.ok) {
      conflictOutput = `${mergeRes.stdout}\n${mergeRes.stderr}`.trim()
      runGit(shadowDir, ['merge', '--abort'])
      result = {
        ok: false,
        mergedCleanly: false,
        baseHeadSha,
        branchHeadSha,
        conflictOutput,
        commandResults,
        durationMs: Date.now() - startedAt,
        shadowCleanedUp: false,
      }
    } else {
      mergedCleanly = true

      const cmdEnv = input.env ?? buildMinimalEnvWhitelist({ targetKind: 'generic' })
      const defaultTimeoutMs = input.timeoutMs ?? 60_000
      for (const cmd of input.commands ?? []) {
        const res = await runVerificationCommand(shadowDir, cmd, defaultTimeoutMs, cmdEnv)
        commandResults.push(res)
        if (res.timedOut || res.exitCode !== 0) {
          break
        }
      }

      const allCommandsPassed = commandResults.every((r) => !r.timedOut && r.exitCode === 0)
      result = {
        ok: mergedCleanly && allCommandsPassed,
        mergedCleanly,
        baseHeadSha: readGitHeadSha(shadowDir) ?? baseHeadSha,
        branchHeadSha,
        conflictOutput: null,
        commandResults,
        durationMs: Date.now() - startedAt,
        shadowCleanedUp: false,
      }
    }
  } finally {
    let cleaned = false
    try {
      runGit(shadowDir, ['merge', '--abort'])
    } catch {
      // Ignore if no merge in progress
    }
    try {
      detachNtfsJunctions(shadowDir, worktreesRoot)
      const rmRes = runGit(repoRoot, ['worktree', 'remove', '--force', shadowDir])
      if (!rmRes.ok && existsSync(shadowDir)) {
        rmSync(shadowDir, { recursive: true, force: true })
      }
      runGit(repoRoot, ['worktree', 'prune'])
      cleaned = !existsSync(shadowDir)
    } catch {
      cleaned = !existsSync(shadowDir)
    }
    if (result) {
      result.shadowCleanedUp = cleaned
    }
  }

  if (!result) {
    throw new BoardDomainError('CONFLICT', 'Shadow merge rehearsal failed unexpectedly', 500)
  }
  return result
}
