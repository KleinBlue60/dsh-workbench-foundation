import type {
  ColumnRun,
  CompareSession,
  CompareTurn,
  CompareVerdict,
  DiffLine,
  TextDiffResult,
} from './types.js'

function indexToCandidateCode(idx: number): string {
  if (idx < 26) return String.fromCharCode(65 + idx)
  const hi = Math.floor(idx / 26)
  const lo = idx % 26
  return `${String.fromCharCode(64 + hi)}${String.fromCharCode(65 + lo)}`
}

export function getBlindCandidateLabel(
  columns: Array<{ id: string }>,
  columnId: string,
  allRuns?: Array<{ columnId: string }>,
): string {
  const idx = columns.findIndex((c) => c.id === columnId)
  if (idx >= 0) {
    return `候选 ${indexToCandidateCode(idx)}`
  }
  if (allRuns?.length) {
    const activeIds = new Set(columns.map((c) => c.id))
    const removedIds: string[] = []
    for (const r of allRuns) {
      if (!activeIds.has(r.columnId) && !removedIds.includes(r.columnId)) {
        removedIds.push(r.columnId)
      }
    }
    const remIdx = removedIds.indexOf(columnId)
    if (remIdx >= 0) {
      return `候选 ${indexToCandidateCode(columns.length + remIdx)} (已移除)`
    }
  }
  return '候选 ? (已移除)'
}

export function dedupeLatestRuns(
  runs: ColumnRun[],
  columnsOrder?: Array<{ id: string }>,
): ColumnRun[] {
  const byTurnCol = new Map<string, ColumnRun>()
  for (const r of runs) {
    byTurnCol.set(`${r.turnId}::${r.columnId}`, r)
  }
  const deduped = [...byTurnCol.values()]
  if (!columnsOrder?.length) return deduped
  const orderMap = new Map<string, number>()
  columnsOrder.forEach((c, idx) => orderMap.set(c.id, idx))
  return deduped.sort((a, b) => {
    if (a.turnId !== b.turnId) return 0
    const ia = orderMap.get(a.columnId) ?? Number.MAX_SAFE_INTEGER
    const ib = orderMap.get(b.columnId) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })
}

export function computeLineDiff(
  leftText: string,
  rightText: string,
  leftLabel = 'Left',
  rightLabel = 'Right',
): TextDiffResult {
  const a = leftText.replace(/\r\n/g, '\n').split('\n')
  const b = rightText.replace(/\r\n/g, '\n').split('\n')

  // Guard LCS matrix size for huge outputs
  const maxLines = 1500
  const leftLines = a.length > maxLines ? a.slice(0, maxLines) : a
  const rightLines = b.length > maxLines ? b.slice(0, maxLines) : b

  const n = leftLines.length
  const m = rightLines.length
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))

  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    const li = leftLines[i]
    for (let j = m - 1; j >= 0; j -= 1) {
      if (li === rightLines[j]) {
        row[j] = nextRow[j + 1]! + 1
      } else {
        row[j] = Math.max(nextRow[j]!, row[j + 1]!)
      }
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  let additions = 0
  let deletions = 0
  let unchanged = 0

  while (i < n && j < m) {
    if (leftLines[i] === rightLines[j]) {
      lines.push({
        type: 'context',
        leftLine: i + 1,
        rightLine: j + 1,
        text: leftLines[i]!,
      })
      unchanged += 1
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({
        type: 'del',
        leftLine: i + 1,
        text: leftLines[i]!,
      })
      deletions += 1
      i += 1
    } else {
      lines.push({
        type: 'add',
        rightLine: j + 1,
        text: rightLines[j]!,
      })
      additions += 1
      j += 1
    }
  }

  while (i < n) {
    lines.push({ type: 'del', leftLine: i + 1, text: leftLines[i]! })
    deletions += 1
    i += 1
  }
  while (j < m) {
    lines.push({ type: 'add', rightLine: j + 1, text: rightLines[j]! })
    additions += 1
    j += 1
  }

  return {
    leftLabel,
    rightLabel,
    additions,
    deletions,
    unchanged,
    lines,
  }
}

export function buildMemoryCommitDraft(input: {
  session: CompareSession
  turn?: CompareTurn
  runs: ColumnRun[]
  allSessionRuns?: ColumnRun[]
  verdict?: CompareVerdict
}): { kind: 'decision' | 'pitfall' | 'verified'; title: string; content: string; tags: string[] } {
  const { session, turn, verdict } = input
  const latestRuns = dedupeLatestRuns(input.runs, session.columns)
  const refRuns = input.allSessionRuns ?? input.runs
  const isBlind = Boolean(session.blindMode)

  const colTitle = (r: ColumnRun) =>
    isBlind ? getBlindCandidateLabel(session.columns, r.columnId, refRuns) : r.columnLabel
  const modelTitle = (r: ColumnRun) =>
    isBlind ? getBlindCandidateLabel(session.columns, r.columnId, refRuns) : r.modelId
  const providerModelTitle = (r: ColumnRun) =>
    isBlind ? '[盲测隐藏]' : `${r.providerId}/${r.modelId}`

  const winner = verdict?.winnerColumnId
    ? latestRuns.find((r) => r.columnId === verdict.winnerColumnId)
    : undefined

  const highFailureRuns = latestRuns.filter(
    (r) => r.metrics.toolFailureRate >= 25 || r.status === 'failed',
  )
  const kind: 'decision' | 'pitfall' | 'verified' = winner
    ? 'decision'
    : highFailureRuns.length > 0
      ? 'pitfall'
      : 'verified'

  const promptPreview = turn?.prompt
    ? turn.prompt.replace(/\s+/g, ' ').slice(0, 60)
    : session.title

  const title = winner
    ? `Harness ${isBlind ? '盲测' : ''}对比优选: ${modelTitle(winner)} (${session.defaultEngine})`
    : highFailureRuns.length > 0
      ? `Harness ${isBlind ? '盲测' : ''}工具踩坑: ${highFailureRuns.map((r) => modelTitle(r)).join(', ')}`
      : `Harness ${isBlind ? '盲测' : ''}对比记录: ${promptPreview}`

  const exp = session.experiment
  const enabledTools = exp
    ? exp.tools.enabled
      ? Object.entries(exp.tools)
          .filter(([k, v]) => k !== 'enabled' && v)
          .map(([k]) => k)
          .join(', ') || '无'
      : '全部禁用（纯对话）'
    : '默认全开'

  const lines: string[] = [
    `## 对比场景`,
    `- **会话**: ${session.title}`,
    `- **引擎 / 隔离**: ${session.defaultEngine} / ${session.isolationMode}`,
    `- **记忆注入**: ${session.memoryEnabled ? '开启' : '关闭'}`,
    `- **实验控制**: 工具层 [${enabledTools}] | 结构输出 [${exp?.structuredOutput.enabled ? exp.structuredOutput.mode : '关闭'}] | 公平锁定 [${exp?.fairness.lockUniformParams ? '开' : '关'}]`,
    turn ? `- **测试任务**: ${turn.prompt.slice(0, 400)}` : '',
    '',
    `## 多模型多维遥测结果`,
    `| 栏位 | 模型 | 状态 | 耗时 | 工具调用 (失败率) | 结构合规 | Token | 评分 |`,
    `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |`,
  ].filter(Boolean)

  for (const r of latestRuns) {
    const rating = verdict?.ratings?.[r.columnId]
    const failSummary = Object.entries(r.metrics.failureBreakdown)
      .filter(([, count]) => count > 0)
      .map(([cat, count]) => `${cat}:${count}`)
      .join(', ')
    const structText = r.metrics.structureCheck?.checked
      ? r.metrics.structureCheck.valid
        ? '合规 ✓'
        : `违约 (${r.metrics.structureCheck.errors[0] ?? ''})`
      : '-'
    lines.push(
      `| ${colTitle(r)} | ${providerModelTitle(r)} | ${r.status} | ${(r.metrics.durationMs / 1000).toFixed(2)}s | ${r.metrics.toolCallsTotal} (失败 ${r.metrics.toolCallsFailed}, ${r.metrics.toolFailureRate}%${failSummary ? ` · ${failSummary}` : ''}) | ${structText} | ${r.metrics.totalTokens} | ${rating ? `${rating}/5` : '-'} |`,
    )
  }

  if (winner) {
    lines.push(
      '',
      `## 人工裁决优选`,
      `- **胜出**: ${colTitle(winner)} (${providerModelTitle(winner)})`,
    )
  }
  if (verdict?.notes?.trim()) {
    lines.push('', `## 结论备注`, verdict.notes.trim())
  }

  return {
    kind,
    title,
    content: lines.join('\n'),
    tags: ['harness-compare', session.defaultEngine, ...session.tags].slice(0, 8),
  }
}
