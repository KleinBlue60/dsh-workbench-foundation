import React, { useEffect, useRef, useState } from 'react'
import { CONN_META, formatShortTime } from '../domain-helpers.js'
import type {
  HarnessNodeRecord,
  PreflightBaselineChoice,
  PreflightCheckReport,
  TaskRecord,
  TaskRunRecord,
  UiPreferences,
} from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { IconClose } from './icons.js'

export function SettingsModal({
  board,
  onClose,
}: {
  board: UseTaskBoardState
  onClose: () => void
}) {
  const set = (patch: Partial<UiPreferences>) => board.updatePrefs(patch)
  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">偏好与运维</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div className="tb-setting-row">
          <span>外观主题</span>
          <select
            className="tb-select"
            style={{ width: 140 }}
            value={board.prefs.theme}
            onChange={(e) => set({ theme: e.target.value as UiPreferences['theme'] })}
          >
            <option value="auto">跟随宿主</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </div>
        <div className="tb-setting-row">
          <span>界面形态</span>
          <select
            className="tb-select"
            style={{ width: 140 }}
            value={board.prefs.layout}
            onChange={(e) => set({ layout: e.target.value as UiPreferences['layout'] })}
          >
            <option value="auto">自动适配宽度</option>
            <option value="desktop">强制电脑看板</option>
            <option value="mobile">预览手机界面</option>
          </select>
        </div>
        <div className="tb-setting-row">
          <span>减弱界面动效</span>
          <button
            type="button"
            className={`tb-switch${board.prefs.reducedMotion ? ' on' : ''}`}
            aria-checked={board.prefs.reducedMotion}
            role="switch"
            onClick={() => set({ reducedMotion: !board.prefs.reducedMotion })}
          />
        </div>
        <div className="tb-setting-row">
          <span>记忆库待发队列（{board.outbox.filter((o) => o.status !== 'sent').length}）</span>
          <div className="tb-actions">
            <button type="button" className="tb-btn tb-btn-sm" onClick={() => void board.flushOutbox()}>
              立即推送
            </button>
            <button type="button" className="tb-btn tb-btn-sm" onClick={() => void board.requeueOutbox()}>
              重排失败项
            </button>
          </div>
        </div>
        <div className="tb-setting-row">
          <span>待回收孤儿副本（{board.pendingCleanups.length}）</span>
          <button type="button" className="tb-btn tb-btn-sm" onClick={() => void board.reclaimCleanups()}>
            立即回收
          </button>
        </div>
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn tb-btn-primary" onClick={onClose}>完成</button>
      </div>
    </>
  )
}

export function SessionTimelineModal({
  runs,
  nodesById,
  focusSessionId,
  onJumpToDshSession,
  onClose,
}: {
  runs: TaskRunRecord[]
  nodesById: Record<string, HarnessNodeRecord | undefined>
  focusSessionId: string | null
  onJumpToDshSession?: (sessionId: string) => boolean
  onClose: () => void
}) {
  const ordered = focusSessionId
    ? [...runs].sort((a, b) =>
        a.sessionId === focusSessionId
          ? -1
          : b.sessionId === focusSessionId
            ? 1
            : a.createdAt - b.createdAt,
      )
    : runs
  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">AI 执行过程与真实会话</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        {ordered.length === 0 ? (
          <div className="tb-notice">当前任务尚未记录执行会话。</div>
        ) : (
          <div className="tb-sess-timeline">
            {ordered.map((run) => (
              <div key={run.id} className={`tb-sess-step${run.status === 'accepted' ? ' is-ok' : ''}`}>
                <div className="tb-sess-step-head">
                  <span>
                    {nodesById[run.nodeId]?.displayName ?? run.nodeId} · {run.role} (v{run.specVersion})
                  </span>
                  <span className="tb-sess-step-tag">
                    {run.status} · {formatShortTime(run.createdAt)}
                  </span>
                </div>
                <div className="tb-sess-meta-path tb-row-between">
                  <span>会话 ID：{run.sessionId}</span>
                  {onJumpToDshSession ? (
                    <button
                      type="button"
                      className="tb-btn tb-btn-sm tb-btn-ghost"
                      onClick={() => {
                        if (onJumpToDshSession(run.sessionId)) onClose()
                      }}
                    >
                      打开真实 DSH 会话 ›
                    </button>
                  ) : null}
                </div>
                {run.summary ? <div className="tb-sess-step-txt">{run.summary}</div> : null}
                {run.artifactHash ? (
                  <pre className="tb-sess-step-code">产物指纹：{run.artifactHash}</pre>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  )
}

export function ReassignModal({
  board,
  task,
  forbidNodeIds,
  onClose,
}: {
  board: UseTaskBoardState
  task: TaskRecord
  forbidNodeIds: string[]
  onClose: () => void
}) {
  const candidates = board.nodes.filter(
    (n) =>
      (n.connState === 'active_online' || n.connState === 'standby_wakeable') &&
      !forbidNodeIds.includes(n.id),
  )
  const [picked, setPicked] = useState(candidates[0]?.id ?? '')

  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">节点离线停线 · 处理方式</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div className="tb-notice tb-notice-warn">
          停线原因：{task.stoppedReason ?? '所需节点不可达'}。系统禁止静默降级替代，请明确选择：
        </div>
        {candidates.length === 0 ? (
          <div className="tb-notice">当前暂无其他符合条件的在线节点（复核步已排除开发同节点）。</div>
        ) : (
          candidates.map((n) => (
            <button
              key={n.id}
              type="button"
              className={`tb-approach${picked === n.id ? ' picked' : ''}`}
              onClick={() => setPicked(n.id)}
            >
              <strong>{n.displayName}</strong>
              <span className="tb-approach-desc">
                {CONN_META[n.connState].label} · 并发上限 {n.maxConcurrency}
              </span>
            </button>
          ))
        )}
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn" onClick={onClose}>
          保持暂停，等待恢复
        </button>
        <button
          type="button"
          className="tb-btn tb-btn-primary"
          disabled={!picked || board.connectionState !== 'connected'}
          onClick={() => {
            void board.reassignTask(task.id, picked, forbidNodeIds).then((ok) => {
              if (ok) onClose()
            })
          }}
        >
          手动改派给选中节点
        </button>
      </div>
    </>
  )
}

export function PreflightModal({
  board,
  task,
  initialMode,
  onClose,
}: {
  board: UseTaskBoardState
  task: TaskRecord
  initialMode: 'local_merge' | 'pr_open'
  onClose: () => void
}) {
  const [mode, setMode] = useState<'local_merge' | 'pr_open'>(initialMode)
  const [baseline, setBaseline] = useState<PreflightBaselineChoice | undefined>(undefined)
  const [report, setReport] = useState<PreflightCheckReport | null>(null)
  const [loading, setLoading] = useState(false)

  const showToastRef = useRef(board.showToast)
  showToastRef.current = board.showToast

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void board.api
      .runPreflight(task.id, { mode, chosenBaseline: baseline })
      .then((res) => {
        if (!cancelled) setReport(res.report)
      })
      .catch((err) => {
        if (!cancelled) showToastRef.current(err instanceof Error ? err.message : 'Pre-flight 预检失败', 'danger')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [baseline, board.api, mode, task.id])

  const canProceed =
    report &&
    (mode === 'local_merge' ? report.canLocalAutoMerge : report.canOpenPr) &&
    board.connectionState === 'connected'

  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">收工前 5 项 Pre-flight 安全检查</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div className="tb-seg">
          <button type="button" className={mode === 'pr_open' ? 'active' : ''} onClick={() => setMode('pr_open')}>
            推分支开 PR
          </button>
          <button type="button" className={mode === 'local_merge' ? 'active' : ''} onClick={() => setMode('local_merge')}>
            本地合并归档
          </button>
        </div>
        {loading || !report ? (
          <div className="tb-notice">正在执行 5 项安全预检…</div>
        ) : (
          <div>
            <div className="tb-preflight-row">
              <span>① 主工作区未提交改动</span>
              <span className={`tb-pill ${report.dirtyMainWorktree.ok ? 'tb-pill-ok' : 'tb-pill-warn'}`}>
                {report.dirtyMainWorktree.dirtyCount} 项
              </span>
            </div>
            <div className="tb-preflight-row">
              <span>② ahead / behind 基线</span>
              <span className="tb-pill">
                +{report.aheadBehind.ahead} / -{report.aheadBehind.behind}
              </span>
            </div>
            {report.aheadBehind.requiresBaselineChoice ? (
              <div className="tb-notice tb-notice-warn" style={{ marginTop: 6 }}>
                <div style={{ marginBottom: 6 }}>
                  检测到本地分支与远端基线偏离，请明确选择 PR 基线（严禁静默夹带）：
                </div>
                <div className="tb-actions">
                  <button
                    type="button"
                    className={`tb-btn tb-btn-sm${baseline === 'origin_base' ? ' tb-btn-primary' : ''}`}
                    onClick={() => setBaseline('origin_base')}
                  >
                    origin/{report.aheadBehind.baseBranch ?? 'main'}
                  </button>
                  <button
                    type="button"
                    className={`tb-btn tb-btn-sm${baseline === 'local_head' ? ' tb-btn-primary' : ''}`}
                    onClick={() => setBaseline('local_head')}
                  >
                    本地 HEAD
                  </button>
                </div>
              </div>
            ) : null}
            <div className="tb-preflight-row">
              <span>③ merge-tree 无痕冲突预演</span>
              <span className={`tb-pill ${report.mergeTree.ok ? 'tb-pill-ok' : 'tb-pill-danger'}`}>
                {report.mergeTree.hasConflicts ? '有冲突' : '无冲突'}
              </span>
            </div>
            <div className="tb-preflight-row">
              <span>④ 产物指纹与路径卫生</span>
              <span className={`tb-pill ${report.artifactHygiene.ok ? 'tb-pill-ok' : 'tb-pill-danger'}`}>
                {report.artifactHygiene.ok ? '一致' : '拦截'}
              </span>
            </div>
            <div className="tb-preflight-row">
              <span>⑤ 仓库合并互斥锁</span>
              <span className={`tb-pill ${report.mergeMutex.ok ? 'tb-pill-ok' : 'tb-pill-warn'}`}>
                {report.mergeMutex.ok ? '空闲' : '占用中'}
              </span>
            </div>
            {report.blockers.map((b, idx) => (
              <div key={idx} className="tb-notice tb-notice-danger" style={{ marginTop: 6 }}>
                {b.message}
              </div>
            ))}
            {report.rollbackTemplate ? (
              <pre className="tb-mono" style={{ marginTop: 8 }}>回滚指引：{report.rollbackTemplate}</pre>
            ) : null}
          </div>
        )}
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn" onClick={onClose}>返回</button>
        <button
          type="button"
          className="tb-btn tb-btn-primary"
          disabled={!canProceed}
          onClick={() => {
            void board.finalizeTask(task.id, mode, baseline).then((ok) => {
              if (ok) onClose()
            })
          }}
        >
          {mode === 'pr_open' ? '确认推送创建 PR' : '确认本地合并并归档'}
        </button>
      </div>
    </>
  )
}
