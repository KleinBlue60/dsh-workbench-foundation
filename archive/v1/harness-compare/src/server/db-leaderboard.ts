import type { DatabaseSync } from 'node:sqlite'
import { safeJsonParse } from './db-schema.js'
import { createEmptyMetrics } from './telemetry.js'
import type { LeaderboardRow, RunMetrics, RunnerEngine } from './types.js'

interface LeaderboardBucket {
  engine: RunnerEngine
  providerId: string
  modelId: string
  runsCount: number
  completedCount: number
  failedRunCount: number
  durationSum: number
  durationCount: number
  ttftSum: number
  ttftCount: number
  stepsSum: number
  stepsDenomCount: number
  finishedToolCallsSum: number
  totalToolCalls: number
  failedToolCalls: number
  winCount: number
  judgedCount: number
  ratingSum: number
  ratingCount: number
  structureCheckedCount: number
  structurePassedCount: number
}

export function queryCompareLeaderboard(
  db: DatabaseSync,
  filter?: { engine?: RunnerEngine; tag?: string },
): LeaderboardRow[] {
  const sessionRows = db
    .prepare('SELECT id, tags_json FROM hc_sessions')
    .all() as Array<{ id: string; tags_json: string }>
  const allowedSessions = new Set<string>()
  for (const s of sessionRows) {
    if (filter?.tag) {
      const tags = safeJsonParse<string[]>(s.tags_json, [])
      if (!tags.includes(filter.tag)) continue
    }
    allowedSessions.add(s.id)
  }

  const rawRunRows = db
    .prepare('SELECT rowid AS _rowid, * FROM hc_runs ORDER BY started_at ASC, _rowid ASC')
    .all() as Array<Record<string, any>>

  // Deduplicate retries by (turn_id, column_id), keeping only the latest run per turn+column
  const latestRunByTurnCol = new Map<string, Record<string, any>>()
  for (const row of rawRunRows) {
    const sessionId = String(row.session_id)
    if (!allowedSessions.has(sessionId)) continue
    latestRunByTurnCol.set(`${row.turn_id}::${row.column_id}`, row)
  }

  const verdictRows = db
    .prepare('SELECT * FROM hc_verdicts ORDER BY created_at ASC, rowid ASC')
    .all() as Array<Record<string, any>>

  const verdictByTurn = new Map<string, { winnerColumnId?: string; ratings: Record<string, number> }>()
  for (const v of verdictRows) {
    verdictByTurn.set(String(v.turn_id), {
      winnerColumnId: v.winner_column_id ? String(v.winner_column_id) : undefined,
      ratings: safeJsonParse<Record<string, number>>(v.ratings_json, {}),
    })
  }

  const buckets = new Map<string, LeaderboardBucket>()
  const judgedTurnBuckets = new Set<string>()
  const wonTurnBuckets = new Set<string>()

  for (const row of latestRunByTurnCol.values()) {
    const engine = row.engine as RunnerEngine
    if (filter?.engine && engine !== filter.engine) continue

    const providerId = String(row.provider_id)
    const modelId = String(row.model_id)
    const key = `${engine}::${providerId}::${modelId}`
    let b = buckets.get(key)
    if (!b) {
      b = {
        engine,
        providerId,
        modelId,
        runsCount: 0,
        completedCount: 0,
        failedRunCount: 0,
        durationSum: 0,
        durationCount: 0,
        ttftSum: 0,
        ttftCount: 0,
        stepsSum: 0,
        stepsDenomCount: 0,
        finishedToolCallsSum: 0,
        totalToolCalls: 0,
        failedToolCalls: 0,
        winCount: 0,
        judgedCount: 0,
        ratingSum: 0,
        ratingCount: 0,
        structureCheckedCount: 0,
        structurePassedCount: 0,
      }
      buckets.set(key, b)
    }

    const status = String(row.status)
    const isFinishedNonAborted = status === 'completed' || status === 'failed'
    const metrics = safeJsonParse<RunMetrics>(row.metrics_json, createEmptyMetrics())

    b.runsCount += 1
    if (status === 'completed') b.completedCount += 1
    if (status === 'failed') b.failedRunCount += 1

    // Exclude running/queued/aborted runs from avgDurationMs, avgSteps, and avgToolCalls
    if (isFinishedNonAborted) {
      b.durationSum += metrics.durationMs || 0
      b.durationCount += 1
      b.stepsSum += metrics.stepsCount || 0
      b.stepsDenomCount += 1
      b.finishedToolCallsSum += metrics.toolCallsTotal || 0
    }

    if (typeof metrics.ttftMs === 'number' && isFinishedNonAborted) {
      b.ttftSum += metrics.ttftMs
      b.ttftCount += 1
    }
    b.totalToolCalls += metrics.toolCallsTotal || 0
    b.failedToolCalls += metrics.toolCallsFailed || 0
    if (metrics.structureCheck?.checked) {
      b.structureCheckedCount += 1
      if (metrics.structureCheck.valid) b.structurePassedCount += 1
    }

    const turnIdStr = String(row.turn_id)
    const verdict = verdictByTurn.get(turnIdStr)
    if (verdict) {
      const colId = String(row.column_id)
      if (verdict.winnerColumnId) {
        const turnBucketKey = `${turnIdStr}::${key}`
        if (!judgedTurnBuckets.has(turnBucketKey)) {
          judgedTurnBuckets.add(turnBucketKey)
          b.judgedCount += 1
        }
        if (verdict.winnerColumnId === colId && !wonTurnBuckets.has(turnBucketKey)) {
          wonTurnBuckets.add(turnBucketKey)
          b.winCount += 1
        }
      }
      const rating = verdict.ratings[colId]
      if (typeof rating === 'number' && rating > 0) {
        b.ratingSum += rating
        b.ratingCount += 1
      }
    }
  }

  return [...buckets.values()]
    .map((b) => ({
      engine: b.engine,
      providerId: b.providerId,
      modelId: b.modelId,
      runsCount: b.runsCount,
      completedCount: b.completedCount,
      failedRunCount: b.failedRunCount,
      avgDurationMs: b.durationCount > 0 ? Math.round(b.durationSum / b.durationCount) : 0,
      avgTtftMs: b.ttftCount > 0 ? Math.round(b.ttftSum / b.ttftCount) : null,
      avgSteps: b.stepsDenomCount > 0 ? Number((b.stepsSum / b.stepsDenomCount).toFixed(1)) : 0,
      avgToolCalls:
        b.stepsDenomCount > 0
          ? Number((b.finishedToolCallsSum / b.stepsDenomCount).toFixed(1))
          : 0,
      totalToolCalls: b.totalToolCalls,
      failedToolCalls: b.failedToolCalls,
      toolFailureRate:
        b.totalToolCalls > 0
          ? Number(((b.failedToolCalls / b.totalToolCalls) * 100).toFixed(1))
          : 0,
      winCount: b.winCount,
      judgedCount: b.judgedCount,
      winRate: b.judgedCount > 0 ? Number(((b.winCount / b.judgedCount) * 100).toFixed(1)) : 0,
      avgRating: b.ratingCount > 0 ? Number((b.ratingSum / b.ratingCount).toFixed(1)) : null,
      structureCheckedCount: b.structureCheckedCount,
      structurePassRate:
        b.structureCheckedCount > 0
          ? Number(((b.structurePassedCount / b.structureCheckedCount) * 100).toFixed(1))
          : null,
    }))
    .sort((a, b) => b.runsCount - a.runsCount || a.toolFailureRate - b.toolFailureRate)
}
