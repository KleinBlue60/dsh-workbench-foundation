<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Award, BarChart2, Trophy, X } from 'lucide-vue-next'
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
import { buildIsolationRunsByColumn, getLatestRunsForTurn } from '../utils/run-helpers.js'
import StatsVerdictTab from './StatsVerdictTab.vue'

const props = defineProps<{
  overlay?: boolean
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

const closeBtnRef = ref<HTMLButtonElement | null>(null)
const activeTab = ref<'live' | 'leaderboard' | 'verdict'>('live')
const engineFilter = ref<'' | RunnerEngine>('')
const tagFilter = ref('')
const isTagComposing = ref(false)
const sortKey = ref<'runsCount' | 'toolFailureRate' | 'avgDurationMs' | 'winRate'>('runsCount')
const sortAsc = ref(false)

const latestTurn = computed(() => props.turns[props.turns.length - 1])
const latestRuns = computed(() =>
  getLatestRunsForTurn(props.turns, props.runs, props.session.columns),
)
const isolationRuns = computed(() =>
  buildIsolationRunsByColumn(props.session.columns, props.runs),
)

const latestVerdict = computed(() => {
  const t = latestTurn.value
  if (!t) return undefined
  return props.verdicts.find((v) => v.turnId === t.id)
})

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

const adaptedRuns = computed(() =>
  latestRuns.value.filter((r) => Boolean(r.metrics.paramAdaptations?.length)),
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

const onTagFilterEnter = (ev: KeyboardEvent) => {
  if (ev.isComposing || isTagComposing.value || ev.keyCode === 229) return
  applyLeaderboardFilter()
}

const focusCloseBtnIfOverlay = async () => {
  if (!props.overlay) return
  await nextTick()
  closeBtnRef.value?.focus()
}

onMounted(() => {
  void focusCloseBtnIfOverlay()
})

watch(
  () => props.overlay,
  (isOv, wasOv) => {
    if (isOv && !wasOv) void focusCloseBtnIfOverlay()
  },
)
</script>

<template>
  <div
    id="hc-stats-backdrop"
    :class="overlay ? 'hc-stats-backdrop' : 'hc-stats-dock'"
    :data-testid="overlay ? 'hc-stats-backdrop' : undefined"
    @click.self="overlay && emit('close')"
  >
    <aside
      class="hc-stats-drawer"
      :class="{ 'hc-stats-drawer-overlay': overlay }"
      :role="overlay ? 'dialog' : undefined"
      :aria-modal="overlay ? 'true' : undefined"
      :aria-label="overlay ? '统计与裁决抽屉' : undefined"
      tabindex="-1"
      data-testid="hc-stats-drawer"
    >
      <div class="hc-drawer-head">
        <div class="hc-tabs" role="tablist">
          <button
            type="button"
            class="hc-tab"
            :data-active="activeTab === 'live'"
            @click="activeTab = 'live'"
          >
            <BarChart2 :size="13" />
            <span>实时统计</span>
          </button>
          <button
            type="button"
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
            type="button"
            class="hc-tab"
            :data-active="activeTab === 'verdict'"
            @click="activeTab = 'verdict'"
          >
            <Award :size="13" />
            <span>裁决与记忆</span>
          </button>
        </div>
        <button
          ref="closeBtnRef"
          type="button"
          class="icon-btn"
          data-testid="hc-stats-close"
          aria-label="收起统计抽屉"
          title="收起统计抽屉"
          @click="emit('close')"
        >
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
                  <th>参数状态</th>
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
                  <td>
                    <span
                      v-if="r.metrics.paramAdaptations?.length"
                      class="dsh-badge dsh-badge-warn"
                      data-testid="hc-stats-param-adapt-badge"
                      :title="
                        r.metrics.paramAdaptations
                          .map((a) => `${a.param}: ${a.requested} → ${a.effective} (${a.reason})`)
                          .join('\n')
                      "
                    >
                      降级 {{ r.metrics.paramAdaptations.length }}
                    </span>
                    <span v-else class="hc-muted">一致</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <template v-if="adaptedRuns.length">
            <div class="hc-sec-title">参数降级与改写披露</div>
            <div class="hc-adapt-list" data-testid="hc-stats-param-adapt-list">
              <div v-for="r in adaptedRuns" :key="r.id" class="hc-sub-card hc-adapt-card">
                <div class="hc-sub-title">{{ displayRunName(r) }}</div>
                <div
                  v-for="(ad, ai) in r.metrics.paramAdaptations"
                  :key="ai"
                  class="hc-adapt-row"
                >
                  <div class="hc-adapt-row-head">
                    <span class="dsh-badge dsh-badge-warn">{{ ad.param }}</span>
                    <span class="dsh-mono">{{ ad.requested }} → {{ ad.effective }}</span>
                  </div>
                  <div class="hc-muted">{{ ad.reason }}</div>
                </div>
              </div>
            </div>
          </template>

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
            data-testid="hc-leaderboard-tag-input"
            placeholder="按标签筛选..."
            @compositionstart="isTagComposing = true"
            @compositionend="isTagComposing = false"
            @keydown.enter="onTagFilterEnter"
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
      <StatsVerdictTab
        v-else
        :session="session"
        :latest-turn="latestTurn"
        :latest-runs="latestRuns"
        :isolation-runs="isolationRuns"
        :latest-verdict="latestVerdict"
        :memory-online="memoryOnline"
        :display-run-name="displayRunName"
        :on-save-verdict="onSaveVerdict"
        :on-open-text-diff="onOpenTextDiff"
        :on-open-workspace-diff="onOpenWorkspaceDiff"
        :on-apply-winner="onApplyWinner"
        :on-cleanup-isolation="onCleanupIsolation"
        :on-load-memory-draft="onLoadMemoryDraft"
        :on-commit-memory="onCommitMemory"
        :on-reveal-blind="onRevealBlind"
      />
    </div>
    </aside>
  </div>
</template>

<style scoped>
.hc-stats-dock {
  display: flex;
  flex-shrink: 0;
  min-height: 0;
}

.hc-stats-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(15, 23, 42, 0.38);
  display: flex;
  justify-content: flex-end;
}

.hc-stats-drawer {
  width: 390px;
  max-width: 100%;
  height: 100%;
  flex-shrink: 0;
  border-left: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  color: var(--dsw-alias-text-primary);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.hc-stats-drawer-overlay {
  width: min(420px, 92vw);
  background: var(--dsw-alias-bg-canvas);
  box-shadow: var(--dsw-alias-shadow-lg);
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
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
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
.hc-adapt-list {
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

.hc-adapt-card {
  border-color: var(--dsw-alias-warn);
}

.hc-adapt-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 4px;
}

.hc-adapt-row-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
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
.hc-fail-item {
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

.hc-filter-row .dsh-select,
.hc-filter-row .dsh-input {
  flex: 1;
  min-width: 0;
}

.hc-f-ctrl {
  height: 26px;
  padding: 2px 8px;
  font-size: 12px;
}
</style>
