import type {
  ConnectionState,
  DesktopRowKey,
  GateStatusSnapshot,
  HarnessNodeRecord,
  NodeConnState,
  ProjectRecord,
  TaskRecord,
  TaskStage,
} from './types-client.js'

export interface StageMeta {
  key: DesktopRowKey
  label: string
  dotCls: string
  pillCls: string
  avCls: string
  emptyHint: string
}

export const BOARD_ROWS: readonly StageMeta[] = [
  {
    key: 'confirm',
    label: '等你确认',
    dotCls: 'tb-dot-confirm',
    pillCls: 'tb-pill-confirm',
    avCls: 'is-confirm',
    emptyHint: '暂无待确认需求',
  },
  {
    key: 'developing',
    label: 'AI 正在做',
    dotCls: 'tb-dot-dev',
    pillCls: 'tb-pill-dev',
    avCls: 'is-dev',
    emptyHint: '拖入确认后的需求开始执行',
  },
  {
    key: 'verifying',
    label: '自动检查中',
    dotCls: 'tb-dot-verify',
    pillCls: 'tb-pill-verify',
    avCls: 'is-verify',
    emptyHint: 'AI 完工后自动进入双关检查',
  },
  {
    key: 'testing',
    label: '等你试用',
    dotCls: 'tb-dot-test',
    pillCls: 'tb-pill-test',
    avCls: 'is-test',
    emptyHint: '检查通过后在此实测验收',
  },
] as const

export const CONN_META: Readonly<
  Record<NodeConnState, { label: string; glyph: string; glyphCls: string; pillCls: string }>
> = {
  active_online: { label: '在线', glyph: '●', glyphCls: 'is-active', pillCls: 'tb-pill-test' },
  standby_wakeable: { label: '待命秒唤', glyph: '◐', glyphCls: 'is-standby', pillCls: 'tb-pill-dev' },
  offline_pending: { label: '未连接', glyph: '○', glyphCls: 'is-off', pillCls: '' },
  error: { label: '异常', glyph: '!', glyphCls: 'is-error', pillCls: 'tb-pill-danger' },
  unavailable: { label: '未安装', glyph: '–', glyphCls: 'is-off', pillCls: '' },
}

export function getStageLabel(stage: TaskStage): string {
  switch (stage) {
    case 'confirm':
      return '等你确认'
    case 'queued':
      return '排队待领取'
    case 'developing':
      return 'AI 正在做'
    case 'verifying':
      return '自动检查中'
    case 'testing':
      return '等你试用'
    case 'pr_open':
      return '等待合并'
    case 'done':
      return '已完成'
    case 'cancelled':
      return '已取消'
  }
}

export function getTaskRowKey(task: TaskRecord): DesktopRowKey | null {
  if (task.stage === 'confirm') return 'confirm'
  if (task.stage === 'queued' || task.stage === 'developing') return 'developing'
  if (task.stage === 'verifying') return 'verifying'
  if (task.stage === 'testing') return 'testing'
  return null
}

/**
 * §5.4 Rule 2: Pause is ONLY permitted for actively claimed `developing` / `verifying` tasks.
 */
export function canPauseTask(task: TaskRecord): boolean {
  return (
    (task.stage === 'developing' || task.stage === 'verifying') &&
    Boolean(task.claimedByNodeId) &&
    !task.stoppedReason &&
    !task.paused
  )
}

export function canResumeTask(task: TaskRecord): boolean {
  return task.paused && !task.stoppedReason
}

/**
 * §5.4 Rule 3: Consistent offline/reconnecting gate across Mobile & Desktop.
 */
export function isMutationBlockedOffline(conn: ConnectionState): boolean {
  return conn !== 'connected'
}

const PAUSE_NEGATION_RE =
  /(?:先别|不要|别|不用|不必|切勿|千万别|do\s+not|don't|dont)\s*(?:暂停|停下|停止|pause|stop)/i
const PAUSE_POSITIVE_RE =
  /(?:^|[\s，,。!！?？;；])(?:暂停|先暂停|停一下|停下来|先停下|pause|hold\s+on)(?:$|[\s，,。!！?？;；]|吧|一下|任务|当前)/i

export function detectClientPauseIntent(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (PAUSE_NEGATION_RE.test(trimmed)) return false
  return PAUSE_POSITIVE_RE.test(trimmed)
}

const SPEC_CHANGE_RE =
  /(?:改需求|需求改|换成|改成|重构为|另外加个|推翻|重做|change\s+spec|revise\s+spec)/i
const SPEC_NEGATION_RE = /(?:不用改需求|别改需求|不是改需求|只是补充)/i

export function detectSpecChangeIntent(text: string, task: TaskRecord): boolean {
  if (task.stage === 'confirm' || task.stage === 'done' || task.stage === 'cancelled') return false
  const trimmed = text.trim()
  if (!trimmed || SPEC_NEGATION_RE.test(trimmed)) return false
  return SPEC_CHANGE_RE.test(trimmed)
}

export function isTaskGateBlocked(
  task: TaskRecord,
  gatesByTask: Record<string, GateStatusSnapshot | undefined>,
): boolean {
  if (task.circuitBreakerReason) return true
  const gate = gatesByTask[task.id]
  return Boolean(gate && !gate.passed)
}

export function isTaskAbnormal(
  task: TaskRecord,
  gatesByTask: Record<string, GateStatusSnapshot | undefined>,
): boolean {
  return Boolean(task.stoppedReason || task.paused || isTaskGateBlocked(task, gatesByTask))
}

export function isTaskWaitingHuman(task: TaskRecord): boolean {
  return task.stage === 'confirm' || task.stage === 'testing'
}

export function isDragTransitionAllowed(
  task: TaskRecord,
  from: DesktopRowKey,
  to: DesktopRowKey,
): boolean {
  if (from === to) return true
  if (task.stoppedReason) return false
  const key = `${from}->${to}`
  return (
    key === 'confirm->developing' ||
    key === 'testing->developing' ||
    key === 'developing->confirm' ||
    key === 'verifying->confirm' ||
    key === 'testing->confirm'
  )
}

export function getDragBlockReason(
  task: TaskRecord,
  from: DesktopRowKey,
  to: DesktopRowKey,
): string {
  if (from === to) return ''
  if (task.stoppedReason) return '节点离线已停线，需先处理停线'
  if (from === 'confirm' && (to === 'verifying' || to === 'testing')) {
    return '需先确认开工并通过自动检查'
  }
  if (from === 'developing' && (to === 'verifying' || to === 'testing')) {
    return '需先完成开发并通过自动测试'
  }
  if (from === 'verifying' && to === 'testing') {
    return '需等待独立盲审复核通过'
  }
  return '不支持直接跳至该阶段'
}

export interface AvatarBadgeInfo {
  label: string
  glyph: string
  toneCls: 'is-ag' | 'is-dsh' | 'is-cl' | 'is-sys' | 'is-me'
  sessionKey: string
}

const SESSION_TONE_POOL: ReadonlyArray<'is-ag' | 'is-dsh' | 'is-cl'> = [
  'is-dsh',
  'is-ag',
  'is-cl',
]

function hashString(input: string): number {
  let h = 0
  for (let i = 0; i < input.length; i += 1) {
    h = (h * 31 + input.charCodeAt(i)) >>> 0
  }
  return h
}

/**
 * Exact session-ID avatar mapping (never guesses from message order or author text prefix).
 */
export function mapSessionAvatar(
  senderKind: 'human' | 'ai' | 'system',
  senderId: string,
  senderSessionId: string | null | undefined,
  nodesById: Record<string, HarnessNodeRecord | undefined>,
): AvatarBadgeInfo {
  if (senderKind === 'human') {
    return { label: '我', glyph: '我', toneCls: 'is-me', sessionKey: 'human' }
  }
  if (senderKind === 'system') {
    return { label: '系统', glyph: '系', toneCls: 'is-sys', sessionKey: 'system' }
  }
  const node = nodesById[senderId]
  const displayName = node?.displayName ?? senderId
  const sessionKey = (senderSessionId ?? '').trim() || senderId
  const lowId = senderId.toLowerCase()
  const toneCls: AvatarBadgeInfo['toneCls'] =
    lowId.includes('ag') || lowId.includes('antigravity')
      ? 'is-ag'
      : lowId.includes('cl') || lowId.includes('claude')
        ? 'is-cl'
        : lowId.includes('dsh')
          ? 'is-dsh'
          : SESSION_TONE_POOL[hashString(sessionKey) % SESSION_TONE_POOL.length] ?? 'is-dsh'

  const clean = displayName.replace(/^本机\s*/i, '').trim()
  const glyph = clean.slice(0, 1).toUpperCase() || 'A'
  return {
    label: displayName,
    glyph,
    toneCls,
    sessionKey,
  }
}

export function formatShortTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatUpdatedLabel(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`
  const nowDate = new Date(now)
  const d = new Date(ts)
  if (
    nowDate.getFullYear() === d.getFullYear() &&
    nowDate.getMonth() === d.getMonth() &&
    nowDate.getDate() === d.getDate()
  ) {
    return formatShortTime(ts)
  }
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function isActiveProject(project: ProjectRecord): boolean {
  return project.status === 'active'
}

export function filterTasksByProjectAndQuery(
  tasks: TaskRecord[],
  projectsById: Record<string, ProjectRecord | undefined>,
  selectedProjectId: string | 'all',
  query: string,
): TaskRecord[] {
  const q = query.trim().toLowerCase()
  return tasks.filter((task) => {
    const project = projectsById[task.projectId]
    // §5.4 Rule 4: Never render orphan tasks under another project.
    if (!project || project.status !== 'active') return false
    if (selectedProjectId !== 'all' && task.projectId !== selectedProjectId) return false
    if (!q) return true
    return (
      task.title.toLowerCase().includes(q) ||
      task.summary.toLowerCase().includes(q) ||
      task.id.toLowerCase().includes(q) ||
      project.name.toLowerCase().includes(q)
    )
  })
}

export function summarizePool(nodes: HarnessNodeRecord[]): {
  ready: number
  total: number
  hasError: boolean
  hasWarn: boolean
  missingLabel: string
} {
  const ready = nodes.filter(
    (n) => n.connState === 'active_online' || n.connState === 'standby_wakeable',
  ).length
  const hasError = nodes.some((n) => n.connState === 'error')
  const hasWarn = ready < nodes.length && !hasError
  const hasVision = nodes.some(
    (n) =>
      (n.connState === 'active_online' || n.connState === 'standby_wakeable') &&
      [...n.verifiedCapabilities, ...n.declaredCapabilities].some((c) =>
        /多模态|生图|vision|image/i.test(c),
      ),
  )
  return {
    ready,
    total: nodes.length,
    hasError,
    hasWarn: hasWarn || (nodes.length > 0 && !hasVision),
    missingLabel: nodes.length > 0 && !hasVision ? ' · 缺生图' : '',
  }
}

export function splitMessageSummary(content: string): {
  summary: string
  detail: string
  isLong: boolean
} {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  if (lines.length <= 1 && content.length <= 120) {
    return { summary: '', detail: content, isLong: false }
  }
  const summary = (lines[0] ?? '').trim()
  const detail = lines.slice(1).join('\n').trim()
  if (!detail) {
    return { summary: '', detail: summary, isLong: summary.length > 160 }
  }
  const isLong = detail.split('\n').length > 4 || detail.length > 220
  return { summary, detail, isLong }
}

export function safeExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw, window.location.origin)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
}
