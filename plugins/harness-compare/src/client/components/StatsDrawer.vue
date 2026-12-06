<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  Award,
  BarChart2,
  Database,
  Eye,
  FileDiff,
  FolderCheck,
  GitCompare,
  Star,
  Trash2,
  Trophy,
  X,
} from 'lucide-vue-next'
import { FAILURE_LABELS } from '../types.js'
import type {
  ColumnRun,
  CompareSession,
  CompareTurn,
  CompareVerdict,
  FailureCategory,
  LeaderboardRow,
  RunnerEngine,
} from '../types.js'

const props = defineProps<{
  session: CompareSession
  turns: CompareTurn[]
  runs: ColumnRun[]
  verdicts: CompareVerdict[]
  leaderboard: LeaderboardRow[]
  memoryOnline: boolean
  onRefreshLeaderboard: (filter: { engine?: RunnerEngine; tag?: string }) => void
  onSaveVerdict: (payload: {
    turnId: string
    winnerColumnId?: string
    ratings: Record<string, number>
    notes: string
  }) => Promise<void>
  onOpenTextDiff: () => void
  onOpenWorkspaceDiff: (columnId: string) => void
  onApplyWinner: (columnId: string) => Promise<void>
  onCleanupIsolation: () => Promise<void>
  onLoadMemoryDraft: (turnId?: string) => Promise<{
    kind: 'decision' | 'pitfall' | 'verified'
    title: string
    content: string
    tags: string[]
  }>
  onCommitMemory: (payload: {
    turnId?: string
    kind: 'decision' | 'pitfall' | 'verified'
    title: string
    content: string
    tags: string[]
  }) => Promise<void>
  onRevealBlind: () => void
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const activeTab = ref<'live' | 'leaderboard' | 'verdict'>('live')
const engineFilter = ref<'' | RunnerEngine>('')
const tagFilter = ref('')
const sortKey = ref<'runsCount' | 'toolFailureRate' | 'avgDurationMs' | 'winRate'>('runsCount')
const sortAsc = ref(false)

const latestTurn = computed(() => props.turns[props.turns.length - 1])
const latestRuns = computed(() => {
  const t = latestTurn.value
  if (!t) return []
  const byCol = new Map<string, ColumnRun>()
  for (const r of props.runs) {
    if (r.turnId === t.id) {
      byCol.set(r.columnId, r)
    }
  }
  const orderMap = new Map<string, number>()
  props.session.columns.forEach((c, idx) => orderMap.set(c.id, idx))
  return [...byCol.values()].sort((a, b) => {
    const ia = orderMap.get(a.columnId) ?? Number.MAX_SAFE_INTEGER
    const ib = orderMap.get(b.columnId) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })
})

const latestVerdict = computed(() => {
  const t = latestTurn.value
  if (!t) return undefined
  return props.verdicts.find((v) => v.turnId === t.id)
})

const winnerColumnId = ref<string>('')
const ratings = ref<Record<string, number>>({})
const notes = ref('')

const memKind = ref<'decision' | 'pitfall' | 'verified'>('decision')
const memTitle = ref('')
const memContent = ref('')
const memTags = ref('')
const committingMem = ref(false)

const resetMemoryDraftFields = () => {
  memKind.value = 'decision'
  memTitle.value = ''
  memContent.value = ''
  memTags.value = ''
}

watch(
  () => [
    props.session.id,
    props.session.blindMode,
    latestTurn.value?.id ?? '',
    props.session.columns.map((c) => `${c.id}:${c.providerId}:${c.modelId}`).join('|'),
  ],
  (nextKey, prevKey) => {
    if (prevKey !== undefined && JSON.stringify(nextKey) !== JSON.stringify(prevKey)) {
      resetMemoryDraftFields()
    }
  },
)

watch(
  [latestTurn, latestVerdict],
  () => {
    winnerColumnId.value = latestVerdict.value?.winnerColumnId ?? ''
    ratings.value = { ...(latestVerdict.value?.ratings ?? {}) }
    notes.value = latestVerdict.value?.notes ?? ''
  },
  { immediate: true },
)

watch(
  () => props.session.columns.map((c) => c.id).join(','),
  () => {
    if (
      winnerColumnId.value &&
      !latestVerdict.value?.winnerColumnId &&
      !props.session.columns.some((c) => c.id === winnerColumnId.value)
    ) {
      winnerColumnId.value = ''
    }
  },
)

const duplicateModelIds = computed(() => {
  const counts = new Map<string, number>()
  for (const c of props.session.columns) {
    counts.set(c.modelId, (counts.get(c.modelId) ?? 0) + 1)
  }
  for (const r of latestRuns.value) {
    if (!props.session.columns.some((c) => c.id === r.columnId)) {
      counts.set(r.modelId, (counts.get(r.modelId) ?? 0) + 1)
    }
  }
  const dup = new Set<string>()
  for (const [m, cnt] of counts.entries()) {
    if (cnt > 1) dup.add(m)
  }
  return dup
})

const removedColumnIndexMap = computed(() => {
  const activeIds = new Set(props.session.columns.map((c) => c.id))
  const map = new Map<string, number>()
  let offset = 0
  for (const r of props.runs) {
    if (!activeIds.has(r.columnId) && !map.has(r.columnId)) {
      map.set(r.columnId, props.session.columns.length + offset)
      offset += 1
    }
  }
  return map
})

const displayRunName = (run: ColumnRun) => {
  const colIdx = props.session.columns.findIndex((c) => c.id === run.columnId)
  if (props.session.blindMode) {
    if (colIdx >= 0) {
      return `候选 ${String.fromCharCode(65 + colIdx)}`
    }
    const remIdx = removedColumnIndexMap.value.get(run.columnId)
    return remIdx !== undefined
      ? `候选 ${String.fromCharCode(65 + remIdx)} (已移除)`
      : '候选 ? (已移除)'
  }
  if (duplicateModelIds.value.has(run.modelId)) {
    return colIdx >= 0
      ? `${run.modelId} (栏 ${String.fromCharCode(65 + colIdx)})`
      : `${run.modelId} (${run.columnLabel})`
  }
  return run.modelId
}

const maxDuration = computed(() =>
  Math.max(1, ...latestRuns.value.map((r) => r.metrics.durationMs)),
)

const aggregatedFailures = computed(() => {
  const rows: Array<{
    runLabel: string
    category: FailureCategory
    count: number
  }> = []
  latestRuns.value.forEach((run) => {
    for (const [cat, count] of Object.entries(run.metrics.failureBreakdown)) {
      if (count > 0 && cat !== 'none') {
        rows.push({
          runLabel: displayRunName(run),
          category: cat as FailureCategory,
          count,
        })
      }
    }
  })
  return rows
})

const sortedLeaderboard = computed(() => {
  const list = [...props.leaderboard]
  list.sort((a, b) => {
    const av = a[sortKey.value]
    const bv = b[sortKey.value]
    return sortAsc.value ? av - bv : bv - av
  })
  return list
})

const toggleSort = (key: typeof sortKey.value) => {
  if (sortKey.value === key) {
    sortAsc.value = !sortAsc.value
  } else {
    sortKey.value = key
    sortAsc.value = key === 'toolFailureRate' || key === 'avgDurationMs'
  }
}

const applyLeaderboardFilter = () => {
  props.onRefreshLeaderboard({
    engine: engineFilter.value || undefined,
    tag: tagFilter.value.trim() || undefined,
  })
}

const setRating = (colId: string, stars: number) => {
  ratings.value = { ...ratings.value, [colId]: stars }
}

const submitVerdict = async () => {
  if (!latestTurn.value) return
  await props.onSaveVerdict({
    turnId: latestTurn.value.id,
    winnerColumnId: winnerColumnId.value || undefined,
    ratings: ratings.value,
    notes: notes.value,
  })
}

const generateDraft = async () => {
  const d = await props.onLoadMemoryDraft(latestTurn.value?.id)
  memKind.value = d.kind
  memTitle.value = d.title
  memContent.value = d.content
  memTags.value = d.tags.join(', ')
}

const commitMemory = async () => {
  if (!memTitle.value.trim() || !memContent.value.trim()) return
  committingMem.value = true
  try {
    await props.onCommitMemory({
      turnId: latestTurn.value?.id,
      kind: memKind.value,
      title: memTitle.value.trim(),
      content: memContent.value.trim(),
      tags: memTags.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    })
  } finally {
    committingMem.value = false
  }
}
</script>

<template>
  <aside class="hc-stats-drawer">
    <div class="hc-drawer-head">
      <div class="hc-tabs">
        <button
          class="hc-tab"
          :data-active="activeTab === 'live'"
          @click="activeTab = 'live'"
        >
          <BarChart2 :size="13" />
          <span>实时统计</span>
        </button>
        <button
          class="hc-tab"
          :data-active="activeTab === 'leaderboard'"
          @click="
            activeTab = 'leaderboard';
            applyLeaderboardFilter()
          "
        >
          <Trophy :size="13" />
          <span>历史排行</span>
        </button>
        <button
          class="hc-tab"
          :data-active="activeTab === 'verdict'"
          @click="activeTab = 'verdict'"
        >
          <Award :size="13" />
          <span>裁决与记忆</span>
        </button>
      </div>
      <button class="icon-btn" title="收起统计抽屉" @click="emit('close')">
        <X :size="14" />
      </button>
    </div>

    <div class="hc-drawer-body">
      <!-- Tab 1: Live Telemetry -->
      <div v-if="activeTab === 'live'" class="hc-tab-pane">
        <div v-if="!latestRuns.length" class="hc-empty-tip">
          发送评测任务后，此处将实时汇总各模型的耗时、TTFT、Token 拆解、工具调用分布与工具失败率。
        </div>

        <template v-else>
          <div class="hc-sec-title">本轮多维遥测对比 (Turn {{ latestTurn?.turnIndex }})</div>
          <div class="hc-table-wrap">
            <table class="hc-stat-table">
              <thead>
                <tr>
                  <th>模型</th>
                  <th>TTFT / 耗时</th>
                  <th>速率</th>
                  <th>Token (思考)</th>
                  <th>工具 / 总步</th>
                  <th>工具失败率</th>
                  <th>结构合规</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in latestRuns" :key="r.id">
                  <td class="hc-cell-model" :title="displayRunName(r)">{{ displayRunName(r) }}</td>
                  <td class="dsh-mono">
                    {{ r.metrics.ttftMs != null ? `${r.metrics.ttftMs}ms` : '-' }} /
                    {{ (r.metrics.durationMs / 1000).toFixed(1) }}s
                  </td>
                  <td class="dsh-mono">
                    {{ r.metrics.tokensPerSec != null ? `${r.metrics.tokensPerSec}/s` : '-' }}
                  </td>
                  <td class="dsh-mono">
                    {{ r.metrics.totalTokens }}
                    <span v-if="r.metrics.reasoningTokens">({{ r.metrics.reasoningTokens }})</span>
                  </td>
                  <td
                    class="dsh-mono"
                    :title="`工具调用 ${r.metrics.toolCallsTotal} 次 / 时间线总步数 ${r.metrics.stepsCount}`"
                  >
                    {{ r.metrics.toolCallsTotal }} / {{ r.metrics.stepsCount }}
                  </td>
                  <td>
                    <span
                      class="dsh-badge"
                      :class="
                        r.metrics.toolCallsTotal === 0
                          ? ''
                          : r.metrics.toolFailureRate > 0
                            ? 'dsh-badge-danger'
                            : 'dsh-badge-success'
                      "
                    >
                      {{ r.metrics.toolCallsFailed }}/{{ r.metrics.toolCallsTotal }} ({{
                        r.metrics.toolFailureRate
                      }}%)
                    </span>
                  </td>
                  <td>
                    <span
                      v-if="r.metrics.structureCheck?.checked"
                      class="dsh-badge"
                      :class="
                        r.metrics.structureCheck.valid ? 'dsh-badge-success' : 'dsh-badge-danger'
                      "
                    >
                      {{ r.metrics.structureCheck.valid ? '合规 ✓' : '违约 ✗' }}
                    </span>
                    <span v-else class="hc-muted">-</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="hc-sec-title">耗时对比条</div>
          <div class="hc-bars">
            <div v-for="r in latestRuns" :key="r.id" class="hc-bar-row">
              <div class="hc-bar-label">
                <span>{{ displayRunName(r) }}</span>
                <span class="dsh-mono">{{ (r.metrics.durationMs / 1000).toFixed(2) }}s</span>
              </div>
              <div class="hc-bar-track">
                <div
                  class="hc-bar-fill"
                  :style="{ width: `${Math.max(4, (r.metrics.durationMs / maxDuration) * 100)}%` }"
                />
              </div>
            </div>
          </div>

          <div class="hc-sec-title">按工具调用明细</div>
          <div class="hc-tool-stats">
            <div v-for="r in latestRuns" :key="r.id" class="hc-sub-card">
              <div class="hc-sub-title">{{ displayRunName(r) }}</div>
              <div v-if="!r.metrics.toolStatsByName.length" class="hc-muted">未使用工具</div>
              <div
                v-for="ts in r.metrics.toolStatsByName"
                :key="ts.toolName"
                class="hc-tool-stat-row"
              >
                <span class="dsh-mono">{{ ts.toolName }}</span>
                <span class="dsh-mono">
                  {{ ts.total }}次 · 失败 {{ ts.failed }} ({{ ts.failureRate }}%) ·
                  {{ ts.avgDurationMs }}ms
                </span>
              </div>
            </div>
          </div>

          <div v-if="aggregatedFailures.length" class="hc-sec-title">失败归因分布</div>
          <div v-if="aggregatedFailures.length" class="hc-fail-list">
            <div v-for="(f, i) in aggregatedFailures" :key="i" class="hc-fail-item">
              <span>{{ f.runLabel }}</span>
              <span class="dsh-badge dsh-badge-danger">
                {{ FAILURE_LABELS[f.category] }} × {{ f.count }}
              </span>
            </div>
          </div>
        </template>
      </div>

      <!-- Tab 2: Historical Leaderboard -->
      <div v-else-if="activeTab === 'leaderboard'" class="hc-tab-pane">
        <div class="hc-filter-row">
          <select v-model="engineFilter" class="dsh-select hc-f-ctrl" @change="applyLeaderboardFilter">
            <option value="">全部引擎</option>
            <option value="dsh-headless">dsh-headless</option>
            <option value="api-harness">api-harness</option>
          </select>
          <input
            v-model="tagFilter"
            class="dsh-input hc-f-ctrl"
            placeholder="按标签筛选..."
            @keydown.enter="applyLeaderboardFilter"
          />
          <button class="dsh-btn dsh-btn-sm" @click="applyLeaderboardFilter">刷新</button>
        </div>

        <div v-if="session.blindMode" class="hc-sub-card">
          <div class="hc-muted">
            当前处于盲测模式，排行榜模型名称已临时遮蔽，完成评分揭晓后自动恢复。
          </div>
        </div>

        <div v-if="!sortedLeaderboard.length" class="hc-empty-tip">
          暂无已持久化的对比记录（无痕模式不计入排行榜）。
        </div>

        <div v-else class="hc-table-wrap">
          <table class="hc-stat-table">
            <thead>
              <tr>
                <th>模型</th>
                <th class="hc-sortable" @click="toggleSort('runsCount')">次数</th>
                <th class="hc-sortable" @click="toggleSort('toolFailureRate')">工具失败率</th>
                <th class="hc-sortable" @click="toggleSort('avgDurationMs')">均耗时</th>
                <th class="hc-sortable" @click="toggleSort('winRate')">胜率</th>
                <th>结构合规率</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(row, rIdx) in sortedLeaderboard"
                :key="`${row.engine}-${row.providerId}-${row.modelId}`"
              >
                <td>
                  <div class="hc-cell-model">
                    {{ session.blindMode ? `盲测隐藏 #${rIdx + 1}` : row.modelId }}
                  </div>
                  <div class="hc-muted dsh-mono">{{ row.engine }}</div>
                </td>
                <td class="dsh-mono">{{ row.runsCount }}</td>
                <td>
                  <span
                    class="dsh-badge"
                    :class="row.toolFailureRate > 15 ? 'dsh-badge-danger' : 'dsh-badge-success'"
                    :title="`工具调用共 ${row.totalToolCalls} 次（均 ${row.avgToolCalls}/轮），失败 ${row.failedToolCalls} 次；时间线均步数 ${row.avgSteps}`"
                  >
                    {{ row.failedToolCalls }}/{{ row.totalToolCalls }} ({{ row.toolFailureRate }}%)
                  </span>
                </td>
                <td class="dsh-mono">{{ (row.avgDurationMs / 1000).toFixed(1) }}s</td>
                <td
                  class="dsh-mono"
                  :title="`已裁决 ${row.judgedCount} 轮中胜出 ${row.winCount} 次`"
                >
                  {{ row.judgedCount > 0 ? `${row.winRate}%` : '-' }}
                  <span v-if="row.avgRating">({{ row.avgRating }}★)</span>
                </td>
                <td class="dsh-mono">
                  {{ row.structurePassRate != null ? `${row.structurePassRate}%` : '-' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Tab 3: Verdict, Diff & Memory Commit -->
      <div v-else class="hc-tab-pane">
        <div v-if="session.blindMode" class="hc-sub-card">
          <div class="hc-sub-title">盲测模式已开启</div>
          <p class="hc-muted" style="margin: 4px 0 8px">
            先完成选优评分后再揭晓各栏真实模型，避免品牌偏见。
          </p>
          <button class="dsh-btn dsh-btn-sm dsh-btn-primary" @click="props.onRevealBlind()">
            <Eye :size="12" />
            <span>立即揭晓真实模型</span>
          </button>
        </div>

        <div class="hc-sec-title">结果对比与隔离改动</div>
        <div class="hc-diff-actions">
          <button
            class="dsh-btn dsh-btn-sm"
            :disabled="latestRuns.length < 2"
            @click="props.onOpenTextDiff()"
          >
            <GitCompare :size="12" />
            <span>输出文本 Diff</span>
          </button>
          <button
            v-if="session.isolationMode === 'isolated-worktree'"
            class="dsh-btn dsh-btn-sm"
            @click="props.onCleanupIsolation()"
          >
            <Trash2 :size="12" />
            <span>清理隔离目录</span>
          </button>
        </div>

        <div v-if="session.isolationMode === 'isolated-worktree' && latestRuns.length" class="hc-iso-list">
          <div v-for="r in latestRuns" :key="r.id" class="hc-iso-row">
            <span>{{ displayRunName(r) }} ({{ r.diffSummary.length }} 文件改动)</span>
            <div class="hc-iso-btns">
              <button class="dsh-btn dsh-btn-sm" @click="props.onOpenWorkspaceDiff(r.columnId)">
                <FileDiff :size="12" />
                <span>Diff</span>
              </button>
              <button
                class="dsh-btn dsh-btn-sm dsh-btn-primary"
                :disabled="!r.diffSummary.length"
                @click="props.onApplyWinner(r.columnId)"
              >
                <FolderCheck :size="12" />
                <span>应用</span>
              </button>
            </div>
          </div>
        </div>

        <div class="hc-sec-title">人工裁决与打分</div>
        <div v-if="latestTurn" class="hc-verdict-box">
          <label class="hc-field">
            <span>本轮胜出栏</span>
            <select v-model="winnerColumnId" class="dsh-select">
              <option value="">未选定</option>
              <option v-for="r in latestRuns" :key="r.id" :value="r.columnId">
                {{ displayRunName(r) }}
              </option>
            </select>
          </label>

          <div v-for="r in latestRuns" :key="r.id" class="hc-rating-row">
            <span>{{ displayRunName(r) }}</span>
            <div class="hc-stars">
              <button
                v-for="s in 5"
                :key="s"
                class="hc-star-btn"
                :data-filled="(ratings[r.columnId] ?? 0) >= s"
                @click="setRating(r.columnId, s)"
              >
                <Star :size="13" />
              </button>
            </div>
          </div>

          <textarea
            v-model="notes"
            class="dsh-textarea"
            rows="2"
            placeholder="记录选优原因、幻觉或工具踩坑备注..."
          />

          <button class="dsh-btn dsh-btn-sm dsh-btn-primary" @click="submitVerdict">
            保存裁决
          </button>
        </div>

        <div class="hc-sec-title">
          沉淀结论到 lan-memory
          <span class="dsh-badge" :class="memoryOnline ? 'dsh-badge-success' : ''">
            {{ memoryOnline ? '在线' : '离线降级' }}
          </span>
        </div>
        <div class="hc-mem-commit-box">
          <button class="dsh-btn dsh-btn-sm" @click="generateDraft">
            <Database :size="12" />
            <span>从本轮统计自动生成草稿</span>
          </button>

          <select v-model="memKind" class="dsh-select">
            <option value="decision">架构/选型决策 (decision)</option>
            <option value="pitfall">工具/模型避坑 (pitfall)</option>
            <option value="verified">已验证结论 (verified)</option>
          </select>

          <input v-model="memTitle" class="dsh-input" placeholder="记忆标题..." />
          <textarea v-model="memContent" class="dsh-textarea" rows="5" placeholder="Markdown 结论正文..." />
          <input v-model="memTags" class="dsh-input" placeholder="标签（逗号分隔）..." />

          <button
            class="dsh-btn dsh-btn-sm dsh-btn-primary"
            :disabled="committingMem || !memTitle.trim() || !memContent.trim()"
            @click="commitMemory"
          >
            {{ committingMem ? '提交中...' : '提交沉淀至 lan-memory' }}
          </button>

          <div v-if="latestVerdict?.memoryCommitStatus" class="hc-muted dsh-mono">
            上次提交状态: {{ latestVerdict.memoryCommitStatus }}
            <span v-if="latestVerdict.memoryCommitId">({{ latestVerdict.memoryCommitId }})</span>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.hc-stats-drawer {
  width: 390px;
  max-width: 100%;
  flex-shrink: 0;
  border-left: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

@media (max-width: 1120px) {
  .hc-stats-drawer {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(380px, 92vw);
    z-index: 25;
    box-shadow: var(--dsw-alias-shadow-lg);
  }
}

.hc-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-sidebar);
}

.hc-tabs {
  display: flex;
  gap: 4px;
}

.hc-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: var(--dsw-radius-sm);
  border: none;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.hc-tab[data-active='true'] {
  background: var(--dsw-alias-bg-active);
  color: var(--dsw-alias-text-primary);
  font-weight: 600;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
}

.icon-btn:hover {
  background: var(--dsw-alias-bg-hover);
}

.hc-drawer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
}

.hc-tab-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-sec-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-text-secondary);
  margin-top: 4px;
}

.hc-empty-tip {
  padding: 20px 10px;
  text-align: center;
  color: var(--dsw-alias-text-muted);
  font-size: 12px;
}

.hc-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
}

.hc-stat-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}

.hc-stat-table th,
.hc-stat-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  text-align: left;
  white-space: nowrap;
}

.hc-stat-table th {
  background: var(--dsw-alias-bg-elevated);
  color: var(--dsw-alias-text-secondary);
  font-weight: 600;
}

.hc-sortable {
  cursor: pointer;
}

.hc-cell-model {
  font-weight: 600;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hc-bars {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hc-bar-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.hc-bar-label {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
}

.hc-bar-track {
  height: 7px;
  border-radius: var(--dsw-radius-pill);
  background: var(--dsw-alias-bg-elevated);
  overflow: hidden;
}

.hc-bar-fill {
  height: 100%;
  border-radius: var(--dsw-radius-pill);
  background: var(--dsw-alias-accent-solid);
}

.hc-tool-stats,
.hc-fail-list,
.hc-iso-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hc-sub-card {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
}

.hc-sub-title {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
}

.hc-muted {
  font-size: 11.5px;
  color: var(--dsw-alias-text-muted);
}

.hc-tool-stat-row,
.hc-fail-item,
.hc-iso-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
  padding: 2px 0;
}

.hc-filter-row {
  display: flex;
  gap: 6px;
}

.hc-f-ctrl {
  height: 26px;
  padding: 2px 8px;
  font-size: 12px;
}

.hc-diff-actions,
.hc-iso-btns {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.hc-verdict-box,
.hc-mem-commit-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hc-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.hc-rating-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
}

.hc-stars {
  display: flex;
  gap: 3px;
}

.hc-star-btn {
  border: none;
  background: transparent;
  padding: 2px;
  cursor: pointer;
  color: var(--dsw-alias-border-strong);
}

.hc-star-btn[data-filled='true'] {
  color: var(--dsw-alias-warn);
}
</style>
