import type { ColumnConfig, ColumnRun, CompareTurn } from '../types.js'

function sortRunsByColumns(runs: ColumnRun[], columns: ColumnConfig[]): ColumnRun[] {
  const orderMap = new Map<string, number>()
  columns.forEach((c, idx) => orderMap.set(c.id, idx))
  return [...runs].sort((a, b) => {
    const ia = orderMap.get(a.columnId) ?? Number.MAX_SAFE_INTEGER
    const ib = orderMap.get(b.columnId) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })
}

export function getLatestRunsForTurn(
  turns: CompareTurn[],
  runs: ColumnRun[],
  columns: ColumnConfig[],
): ColumnRun[] {
  const last = turns[turns.length - 1]
  if (!last) return []
  const byCol = new Map<string, ColumnRun>()
  for (const r of runs) {
    if (r.turnId === last.id) {
      byCol.set(r.columnId, r)
    }
  }
  return sortRunsByColumns([...byCol.values()], columns)
}

/**
 * Preserves the latest run containing isolation diffSummary per column even after
 * single-column targeted follow-ups (`targetColumnId`), keeping active column order.
 */
export function buildIsolationRunsByColumn(
  columns: ColumnConfig[],
  runs: ColumnRun[],
): ColumnRun[] {
  const dedupedByTurnCol = new Map<string, ColumnRun>()
  for (const r of runs) {
    dedupedByTurnCol.set(`${r.turnId}::${r.columnId}`, r)
  }

  const latestWithDiffOrCompleted = new Map<string, ColumnRun>()
  const latestOverall = new Map<string, ColumnRun>()

  for (const r of dedupedByTurnCol.values()) {
    latestOverall.set(r.columnId, r)
    if (r.diffSummary.length > 0 || r.status === 'completed') {
      latestWithDiffOrCompleted.set(r.columnId, r)
    }
  }

  const result: ColumnRun[] = []
  for (const col of columns) {
    const picked = latestWithDiffOrCompleted.get(col.id) ?? latestOverall.get(col.id)
    if (picked) {
      result.push(picked)
    }
  }
  return result
}
