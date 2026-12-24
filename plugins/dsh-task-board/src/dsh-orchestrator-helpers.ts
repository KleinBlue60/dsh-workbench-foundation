import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BlindReviewPacket, TaskMessageRecord, TaskRecord } from './types.js'
import type { MechanicalGateEvaluationResult } from './mechanical-gate.js'

export interface AssistantRecordLike {
  type?: string
  event?: {
    type?: string
    data?: {
      message?: {
        content?: unknown
      }
      text?: unknown
    }
  }
}

/**
 * Extracts readable assistant text from `SessionController.wait()` output records,
 * tolerating multiple content block shapes across DSH 0.3.x builds.
 */
export function extractAssistantTextFromWaitOutput(
  records: ReadonlyArray<AssistantRecordLike> | undefined,
): string {
  if (!Array.isArray(records) || records.length === 0) return ''
  // SessionController.assistantOutput returns newest-first; reverse to chronological order
  const ordered = [...records].reverse()
  const chunks: string[] = []
  for (const rec of ordered) {
    const data = rec?.event?.data
    if (!data) continue
    const content = data.message?.content
    if (typeof content === 'string' && content.trim()) {
      chunks.push(content.trim())
      continue
    }
    if (Array.isArray(content)) {
      const parts: string[] = []
      for (const block of content) {
        if (typeof block === 'string' && block.trim()) {
          parts.push(block.trim())
        } else if (
          block &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string'
        ) {
          const t = (block as { text: string }).text.trim()
          if (t) parts.push(t)
        }
      }
      if (parts.length > 0) {
        chunks.push(parts.join('\n'))
        continue
      }
    }
    if (typeof data.text === 'string' && data.text.trim()) {
      chunks.push(data.text.trim())
    }
  }
  return chunks.join('\n\n').trim()
}

export function parseBlindReviewVerdict(reviewText: string): 'PASS' | 'REWORK' {
  const upper = reviewText.toUpperCase()
  if (/VERDICT\s*:\s*REWORK\b/.test(upper) || /裁决\s*[:：]\s*退回/.test(reviewText)) {
    return 'REWORK'
  }
  if (/VERDICT\s*:\s*PASS\b/.test(upper) || /裁决\s*[:：]\s*通过/.test(reviewText)) {
    return 'PASS'
  }
  return 'REWORK'
}

export function buildExplorePrompt(input: {
  task: TaskRecord
  projectRoot: string
  projectName: string
  recentMessages: TaskMessageRecord[]
}): string {
  const history = input.recentMessages
    .slice(-8)
    .map((m) => `[${m.senderKind === 'human' ? '用户' : 'AI'}] ${m.content}`)
    .join('\n')

  return [
    '你正在「任务看板」执行只读现状摸底与需求共创阶段。',
    '【硬约束】严禁修改、创建或删除任何项目文件；只做只读检查。',
    `项目：${input.projectName}（目录：${input.projectRoot}）`,
    `任务标题：${input.task.title}`,
    input.task.summary ? `补充描述：${input.task.summary}` : '',
    history ? `\n最近对话记录：\n${history}` : '',
    '\n请用简洁清晰的大白话回复：',
    '1. **现状**：简述相关文件/实现当前状态（基于你实际读到的代码）。',
    '2. **可行做法**：给出 2–3 种做法，标明 1 种推荐做法与取舍。',
    '3. **建议确认单**：用 3 行概括「要达成的效果 / 明确不做 / 验收点」，方便用户直接点确认开工。',
  ]
    .filter(Boolean)
    .join('\n')
}

export function buildImplementPrompt(input: {
  task: TaskRecord
  execCwd: string
  isGitWorktree: boolean
  recentMessages: TaskMessageRecord[]
}): string {
  const feedbackMsgs = input.recentMessages
    .filter((m) => m.senderKind === 'human' || m.content.includes('盲审') || m.content.includes('退回'))
    .slice(-6)
    .map((m) => `[${m.senderKind}] ${m.content}`)
    .join('\n')

  const acceptanceText = input.task.acceptanceItems
    .map((item) => `- [${item.frozen ? '必保' : '待验'}] ${item.label}`)
    .join('\n')

  return [
    '你正在「任务看板」执行正式开发阶段。',
    input.isGitWorktree
      ? `工作目录（仓外隔离 worktree，放心修改，不要动主分支）：${input.execCwd}`
      : `工作目录（非 Git 目录，请谨慎最小化修改）：${input.execCwd}`,
    `任务标题：${input.task.title}`,
    `锁定需求 (v${input.task.specVersion})：\n${input.task.lockedSpecText || input.task.summary || input.task.title}`,
    acceptanceText ? `\n验收清单：\n${acceptanceText}` : '',
    input.task.mustPreserveItemIds.length > 0
      ? `\n必须保持通过的已锁定项 ID：${input.task.mustPreserveItemIds.join(', ')}`
      : '',
    feedbackMsgs ? `\n近期反馈与返工上下文：\n${feedbackMsgs}` : '',
    '\n【硬约束】',
    '- 严禁修改 vitest.config.*、jest.config.*、tsconfig*.json、scripts/check-arch.mjs、.github/workflows/ 或 package.json 中的 scripts 字段。',
    '- 严禁添加跳过测试、关闭类型检查或绕过静态检查与 Git 钩子的抑制指令或参数。',
    '- 完成后请尽量运行项目相关单测/构建检查，并在最终回复中如实列出改动文件与测试结果（不要口头虚报）。',
    '- 不要自行执行 git commit，宿主会在机械检查后统一提交到隔离任务分支。',
  ]
    .filter(Boolean)
    .join('\n')
}

export function buildBlindReviewPrompt(input: {
  packet: BlindReviewPacket
  diffExcerpt: string
}): string {
  const { packet } = input
  const trimmedDiff =
    input.diffExcerpt.length > 16_000
      ? `${input.diffExcerpt.slice(0, 16_000)}\n... [diff truncated]`
      : input.diffExcerpt

  return [
    '你是「任务看板」的独立盲审节点（Fresh Context）。你看不到开发会话的自评，只基于客观现场做防作弊复核。',
    '【硬约束】严禁修改任何文件；只做只读审查。',
    `任务：${packet.taskId}（specVersion v${packet.specVersion}）`,
    `锁定需求：\n${packet.lockedSpecText || '（无）'}`,
    `机械门禁结论：pathPolicy=${packet.mechanicalGateSummary.pathPolicyStatus}, testBaselinePassed=${packet.mechanicalGateSummary.testBaselinePassed}`,
    `变更文件：${packet.mechanicalGateSummary.changedPaths.join(', ') || '（无）'}`,
    `产物指纹：${packet.artifactHash || '（无）'}`,
    trimmedDiff ? `\n客观 Diff 摘要：\n\`\`\`diff\n${trimmedDiff}\n\`\`\`` : '',
    '\n请在第一行严格输出：`VERDICT: PASS` 或 `VERDICT: REWORK`',
    '随后用简洁大白话给出：',
    '1. 核心改动与潜在风险（如发现明显 bug、越界或违背需求则判 REWORK）；',
    '2. 建议用户人工实测的 2–3 条具体核对项。',
  ]
    .filter(Boolean)
    .join('\n')
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function writeDeliveryReportHtml(input: {
  dshHome?: string
  task: TaskRecord
  gate: MechanicalGateEvaluationResult
  reviewSummary: string
  implSummary: string
  branchName?: string | null
}): { docRoot: string; entryFile: string; fullPath: string } {
  const baseHome = input.dshHome?.trim() || process.env.DSH_HOME?.trim() || resolve(process.cwd(), '.dsh')
  const safeTask = input.task.id.replace(/[^a-zA-Z0-9._-]/g, '_')
  const docRoot = join(baseHome, 'task-board', 'preview-docs', safeTask, `v${input.task.specVersion}`)
  mkdirSync(docRoot, { recursive: true })
  const entryFile = 'report.html'
  const fullPath = join(docRoot, entryFile)

  const changedRows = input.gate.changedPaths
    .map((p) => `<li><code>${escapeHtml(p)}</code></li>`)
    .join('')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>交付验收报告 · ${escapeHtml(input.task.title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px; background: #f5f5f7; color: #1d1d1f; line-height: 1.55; }
  .card { max-width: 820px; margin: 0 auto 16px; background: #fff; border: 1px solid #e5e5ea; border-radius: 14px; padding: 20px; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  h2 { margin: 0 0 10px; font-size: 15px; color: #3a3a3c; }
  .meta { font-size: 12px; color: #6e6e73; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; background: #e6f7f5; color: #0f766e; font-weight: 600; }
  pre { white-space: pre-wrap; word-break: break-word; background: #f8f9fa; border: 1px solid #e5e5ea; border-radius: 10px; padding: 12px; font-size: 13px; }
  code { background: #f2f2f7; padding: 1px 5px; border-radius: 5px; font-size: 12px; }
</style>
</head>
<body>
  <div class="card">
    <span class="badge">v${input.task.specVersion} · 独立盲审已通过</span>
    <h1>${escapeHtml(input.task.title)}</h1>
    <div class="meta">分支：${escapeHtml(input.branchName || '非 Git 目录')} ｜ 产物指纹：<code>${escapeHtml((input.gate.artifactHash || 'none').slice(0, 12))}</code> ｜ 机械门禁：${escapeHtml(input.gate.pathPolicy.status)}</div>
  </div>
  <div class="card">
    <h2>锁定需求</h2>
    <pre>${escapeHtml(input.task.lockedSpecText || input.task.summary || input.task.title)}</pre>
  </div>
  <div class="card">
    <h2>变更文件（${input.gate.changedPaths.length}）</h2>
    ${changedRows ? `<ul>${changedRows}</ul>` : '<p class="meta">无检测到文件变更。</p>'}
  </div>
  <div class="card">
    <h2>开发节点执行摘要</h2>
    <pre>${escapeHtml(input.implSummary || '（无摘要）')}</pre>
  </div>
  <div class="card">
    <h2>独立盲审意见</h2>
    <pre>${escapeHtml(input.reviewSummary || '（无意见）')}</pre>
  </div>
</body>
</html>`
  writeFileSync(fullPath, html, 'utf8')
  return { docRoot, entryFile, fullPath }
}

/**
 * Safely attaches NTFS directory junctions (or POSIX dir symlinks) for gitignored
 * `node_modules` directories inside an out-of-repo worktree so tests run without reinstalling.
 */
export function attachWorkspaceNodeModulesJunctions(repoRoot: string, worktreePath: string): number {
  let count = 0
  const linkIfNeeded = (src: string, dst: string) => {
    if (!existsSync(src) || existsSync(dst)) return
    try {
      const parent = resolve(dst, '..')
      if (!existsSync(parent)) return
      symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      count += 1
    } catch {
      // Non-fatal: workspace may not need every package node_modules
    }
  }
  linkIfNeeded(join(repoRoot, 'node_modules'), join(worktreePath, 'node_modules'))
  return count
}
