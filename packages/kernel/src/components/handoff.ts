import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Context, Service } from 'cordis'
import type { HandoffPolicy } from '@workbench/shared'
import { matchSimpleGlob, runGit, safeJoin, walkControlledFiles } from './sandbox-paths.js'

declare module 'cordis' {
  interface Context {
    handoff: HandoffService
  }
}

export const HANDOFF_DIR_NAME = '.workbench-handoff'
export const DEFAULT_HANDOFF_MAX_BYTES = 256 * 1024

export interface HandoffDeliverInput {
  fromStepId: string
  fromSessionId: string
  sourceCwd?: string
  targetCwd?: string
  summaryText: string
  policy?: HandoffPolicy
}

export interface HandoffResult {
  mode: HandoffPolicy['mode']
  fromStepId: string
  summaryText: string
  truncated: boolean
  totalBytes: number
  handoffDir?: string
  copiedFiles: string[]
  gitExcluded: boolean
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, bytes: buf.byteLength }
  }
  const sliced = buf.subarray(0, Math.max(0, maxBytes - 20)).toString('utf8')
  const finalStr = `${sliced}\n...[truncated]`
  return {
    text: finalStr,
    truncated: true,
    bytes: Buffer.byteLength(finalStr, 'utf8'),
  }
}

function sanitizeStepId(stepId: string): string {
  return stepId.replace(/[^a-zA-Z0-9._-]/g, '-') || 'step'
}

/**
 * `comp-handoff` — Cross-isolation artifact relay (`inline-summary` or read-only
 * `.workbench-handoff/` directory excluded cleanly via Git `info/exclude`).
 */
export class HandoffService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'handoff')
  }

  async ensureGitExclude(targetCwd: string): Promise<boolean> {
    const absTarget = resolve(targetCwd)
    if (!existsSync(absTarget)) return false

    const isGit = await runGit(absTarget, ['rev-parse', '--is-inside-work-tree'])
    if (!isGit.ok || isGit.stdout.trim() !== 'true') return false

    // Resolve --git-common-dir so BOTH normal checkouts and linked Git Worktrees
    // (where `.git` is a file) write to the real `<commonDir>/info/exclude`.
    const commonRes = await runGit(absTarget, ['rev-parse', '--git-common-dir'])
    const rawGitDir = commonRes.ok ? commonRes.stdout.trim() : ''
    if (!rawGitDir) return false

    const gitCommonDir = resolve(absTarget, rawGitDir)
    const infoDir = join(gitCommonDir, 'info')
    const excludePath = join(infoDir, 'exclude')

    await mkdir(infoDir, { recursive: true })
    let existing = ''
    if (existsSync(excludePath)) {
      existing = readFileSync(excludePath, 'utf8')
    }
    const entry = `${HANDOFF_DIR_NAME}/`
    const hasEntry = existing
      .split(/\r?\n/)
      .some((line) => line.trim() === entry || line.trim() === HANDOFF_DIR_NAME)
    if (!hasEntry) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
      writeFileSync(excludePath, `${existing}${prefix}${entry}\n`, 'utf8')
    }
    return true
  }

  async deliver(input: HandoffDeliverInput): Promise<HandoffResult> {
    const policy: HandoffPolicy = input.policy ?? {
      mode: 'inline-summary',
      maxBytes: DEFAULT_HANDOFF_MAX_BYTES,
    }
    const maxBytes = Math.max(256, policy.maxBytes ?? DEFAULT_HANDOFF_MAX_BYTES)
    const boundedSummary = truncateUtf8(input.summaryText || '', maxBytes)

    if (policy.mode === 'inline-summary' || !input.targetCwd) {
      return {
        mode: 'inline-summary',
        fromStepId: input.fromStepId,
        summaryText: boundedSummary.text,
        truncated: boundedSummary.truncated,
        totalBytes: boundedSummary.bytes,
        copiedFiles: [],
        gitExcluded: false,
      }
    }

    const absTarget = resolve(input.targetCwd)
    const gitExcluded = await this.ensureGitExclude(absTarget)
    const safeStep = sanitizeStepId(input.fromStepId)
    const handoffDir = join(absTarget, HANDOFF_DIR_NAME, safeStep)

    // Clear previous read-only handoff files if re-delivering same stepId
    if (existsSync(handoffDir)) {
      this.makeTreeWritable(handoffDir)
      rmSync(handoffDir, { recursive: true, force: true })
    }
    await mkdir(handoffDir, { recursive: true })

    let remainingBytes = maxBytes
    const summaryFile = join(handoffDir, 'SUMMARY.md')
    const summaryWritten = truncateUtf8(input.summaryText || '', remainingBytes)
    await writeFile(summaryFile, summaryWritten.text, 'utf8')
    remainingBytes -= summaryWritten.bytes
    try {
      chmodSync(summaryFile, 0o444)
    } catch {}

    const copiedFiles: string[] = []
    let truncated = summaryWritten.truncated

    if (input.sourceCwd && existsSync(input.sourceCwd) && Array.isArray(policy.allowGlobs) && policy.allowGlobs.length > 0) {
      const absSource = resolve(input.sourceCwd)
      const candidates = await walkControlledFiles(absSource)
      for (const rel of candidates) {
        if (!policy.allowGlobs.some((glob) => matchSimpleGlob(rel, glob))) continue
        const srcFull = safeJoin(absSource, rel)
        const dstFull = safeJoin(handoffDir, rel)
        if (!srcFull || !dstFull) continue
        try {
          const st = await lstat(srcFull)
          if (!st.isFile()) continue
          if (st.size > remainingBytes) {
            truncated = true
            continue
          }
          await mkdir(dirname(dstFull), { recursive: true })
          const buf = await readFile(srcFull)
          await writeFile(dstFull, buf)
          remainingBytes -= buf.byteLength
          copiedFiles.push(rel)
          try {
            chmodSync(dstFull, 0o444)
          } catch {}
        } catch {
          // Skip unreadable files
        }
      }
    }

    return {
      mode: 'readonly-dir',
      fromStepId: input.fromStepId,
      summaryText: summaryWritten.text,
      truncated,
      totalBytes: maxBytes - remainingBytes,
      handoffDir,
      copiedFiles,
      gitExcluded,
    }
  }

  private makeTreeWritable(dirPath: string): void {
    try {
      const files = walkControlledFilesSyncSafe(dirPath)
      for (const f of files) {
        try {
          chmodSync(f, 0o644)
        } catch {}
      }
    } catch {}
  }
}

import { readdirSync } from 'node:fs'

function walkControlledFilesSyncSafe(root: string, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = join(root, e.name)
    if (e.isDirectory()) walkControlledFilesSyncSafe(full, out)
    else if (e.isFile()) out.push(full)
  }
  return out
}
