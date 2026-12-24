import React, { useEffect, useState } from 'react'
import {
  canPauseTask,
  canResumeTask,
  formatUpdatedLabel,
  getStageLabel,
  isMutationBlockedOffline,
  isTaskGateBlocked,
  safeExternalUrl,
} from '../domain-helpers.js'
import type {
  ActiveModal,
  PreviewRegistrationDetail,
  TaskAcceptanceItem,
  TaskRecord,
} from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { ChatStream } from './chat-stream.js'
import { CheckSvg, IconClose } from './icons.js'
import { TbPortal } from './portal.js'

export function DesktopDrawer({
  task,
  board,
  onClose,
  onOpenModal,
}: {
  task: TaskRecord
  board: UseTaskBoardState
  onClose: () => void
  onOpenModal: (modal: ActiveModal) => void
}) {
  const [specDraft, setSpecDraft] = useState(task.lockedSpecText ?? task.summary ?? task.title)
  const [bumpReason, setBumpReason] = useState('')
  const [showBumpBox, setShowBumpBox] = useState(false)
  const [items, setItems] = useState<TaskAcceptanceItem[]>(task.acceptanceItems)
  const [reworkNote, setReworkNote] = useState('')
  const [attachments, setAttachments] = useState<string[]>([])
  const [runnerInputs, setRunnerInputs] = useState<Record<string, Record<string, string | number | boolean>>>({})
  const [runnerOut, setRunnerOut] = useState<Record<string, string>>({})
  const [accOpen, setAccOpen] = useState<{ substeps: boolean; sessions: boolean }>({
    substeps: false,
    sessions: false,
  })

  useEffect(() => {
    setSpecDraft(task.lockedSpecText ?? task.summary ?? task.title)
    setItems(task.acceptanceItems)
    setReworkNote('')
    setAttachments([])
    setShowBumpBox(false)
    setBumpReason('')
    void board.loadTaskDetail(task.id)
  }, [task.id, task.specVersion])

  useEffect(() => {
    setItems(task.acceptanceItems)
  }, [task.acceptanceItems])

  const project = board.projectsById[task.projectId]
  const gate = board.gatesByTask[task.id]
  const gateBlocked = isTaskGateBlocked(task, board.gatesByTask)
  const offline = isMutationBlockedOffline(board.connectionState)
  const messages = board.messagesByTask[task.id] ?? []
  const runs = board.runsByTask[task.id] ?? []
  const substeps = board.substepsByTask[task.id] ?? []
  const previews = board.previews.filter((p) => p.taskId === task.id && p.status !== 'stopped')
  const offlineMsgs = board.offlineQueue.filter((q) => q.taskId === task.id)
  const specPrompts = board.specPromptsByTask[task.id] ?? []

  const hasIssueItem = items.some((i) => i.status === 'issue')
  const implSessionIds = runs.filter((r) => r.role === 'implement').map((r) => r.nodeId)
  const readyNodes = board.nodes.filter(
    (n) => n.connState === 'active_online' || n.connState === 'standby_wakeable',
  )

  const handleVerdict = async (
    verdict: 'approve_local_merge' | 'approve_pr' | 'partial_pass' | 'reject_impl' | 'reject_spec',
  ) => {
    const ok = await board.submitTestingVerdict({
      task,
      verdict,
      items,
      note: reworkNote.trim() || undefined,
      attachments,
    })
    if (ok) {
      // §5.4 Rule 5: Immediately clear rework draft after submission to avoid residue.
      setReworkNote('')
      setAttachments([])
    }
  }

  const runCli = async (preview: PreviewRegistrationDetail) => {
    if (offline) {
      board.showToast('断网中，无法运行本机工具', 'warn')
      return
    }
    const vals = runnerInputs[preview.id] ?? {}
    try {
      const res = await board.api.runCliPreview(preview.id, vals)
      const txt = [
        `exit=${res.result.exitCode ?? 'null'} · ${res.result.durationMs}ms${res.result.timedOut ? ' · 超时' : ''}`,
        res.result.stdout ? `STDOUT:\n${res.result.stdout}` : '',
        res.result.stderr ? `STDERR:\n${res.result.stderr}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      setRunnerOut((prev) => ({ ...prev, [preview.id]: txt }))
    } catch (err) {
      board.showToast(err instanceof Error ? err.message : '运行失败', 'danger')
    }
  }

  const addFileNames = (files: FileList | null) => {
    if (!files || files.length === 0) return
    const names = Array.from(files).map((f) => f.name)
    setAttachments((prev) => Array.from(new Set([...prev, ...names])))
  }

  const patchItem = (idx: number, patch: Partial<TaskAcceptanceItem>) => {
    setItems((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)))
  }

  const stageLabel = getStageLabel(task.stage)
  const isTerminal = task.stage === 'done' || task.stage === 'cancelled'
  const activeRun = [...runs].reverse().find((r) => r.status === 'running')

  const openRealPreview = async (previewId: string) => {
    if (offline) {
      board.showToast('断网中，无法打开实时预览', 'warn')
      return
    }
    try {
      const res = await board.api.issuePreviewAccess(previewId)
      const safe = safeExternalUrl(res.access.url)
      if (!safe) {
        board.showToast('预览地址无效', 'danger')
        return
      }
      window.open(safe, '_blank', 'noopener,noreferrer')
    } catch {
      board.showToast('获取安全预览令牌失败', 'danger')
    }
  }

  return (
    <TbPortal reducedMotion={board.prefs.reducedMotion}>
      <div className="tb-scrim" onClick={onClose} />
      <aside className="tb-drawer" role="dialog" aria-label={task.title}>
        <div className="tb-drawer-head">
          <div className="tb-row-between">
            <h2 className="tb-drawer-title">{task.title}</h2>
            <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose} aria-label="关闭抽屉">
              <IconClose size={15} />
            </button>
          </div>
          <div className="tb-drawer-sub">
            <span className="tb-pill">{project?.name ?? '未知项目'}</span>
            <span className={`tb-pill${task.stoppedReason ? ' tb-pill-warn' : gateBlocked ? ' tb-pill-danger' : ''}`}>
              {task.stoppedReason ? '节点离线已停线' : task.paused ? '已手动暂停' : stageLabel}
            </span>
            <span>v{task.specVersion}</span>
            <span>· {formatUpdatedLabel(task.updatedAt)}</span>
          </div>
        </div>

        <div className="tb-drawer-body">
          {/* Stopped Offline Notice */}
          {task.stoppedReason ? (
            <div className="tb-notice tb-notice-warn">
              <div style={{ marginBottom: 6 }}>
                节点离线停线：{task.stoppedReason}（禁止静默降级替代）
              </div>
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={offline}
                  onClick={() =>
                    onOpenModal({
                      kind: 'reassign',
                      task,
                      forbidNodeIds: task.stage === 'verifying' ? implSessionIds : [],
                    })
                  }
                >
                  手动改派在线节点
                </button>
              </div>
            </div>
          ) : null}

          {/* Live active DSH session banner */}
          {activeRun && !task.paused ? (
            <div className="tb-notice tb-notice-info">
              <div className="tb-row-between">
                <span>
                  <span className="tb-dot is-pulse" style={{ background: 'var(--tb-c-doing)', marginRight: 6 }} />
                  AI 正在执行（{activeRun.role === 'research' ? '摸底分析' : activeRun.role === 'implement' ? '开发实现' : '独立盲审'}中）…
                </span>
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-ghost"
                  onClick={() => onOpenModal({ kind: 'session', taskId: task.id, focusSessionId: activeRun.sessionId })}
                >
                  围观实时会话 ›
                </button>
              </div>
            </div>
          ) : null}

          {/* Manual Pause Banner (§5.4 Rule 2) */}
          {task.paused ? (
            <div className="tb-notice tb-notice-info">
              <div className="tb-row-between">
                <span>任务已暂停（保持在「{stageLabel}」），可随时继续。</span>
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={offline}
                  onClick={() => void board.resumeTask(task.id)}
                >
                  继续执行
                </button>
              </div>
            </div>
          ) : null}

          {/* §5.4 Rule 1: Gate-blocked recovery primary button (zero dead end) */}
          {gateBlocked ? (
            <div className="tb-notice tb-notice-danger">
              <div style={{ marginBottom: 6 }}>
                <strong>防作弊/机械检查拦截：</strong>
                {task.circuitBreakerReason ?? gate?.violations[0] ?? '存在未通过的验收或路径策略违规'}
              </div>
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={offline || isTerminal}
                  onClick={() => void board.transitionStage(task.id, 'developing', 'gate_rejected_rework')}
                >
                  退回重新修改
                </button>
                <button
                  type="button"
                  className="tb-btn tb-btn-sm"
                  disabled={offline}
                  onClick={() => onOpenModal({ kind: 'session', taskId: task.id })}
                >
                  查看检查记录
                </button>
              </div>
            </div>
          ) : null}

          {/* Stage-focused Single Primary Action */}
          {task.stage === 'confirm' ? (
            <div className="tb-block">
              <div className="tb-sec-label">需求确认单（确认后锁定并上报记忆库）</div>
              <textarea
                className="tb-textarea"
                value={specDraft}
                onChange={(e) => setSpecDraft(e.target.value)}
                rows={4}
              />
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  disabled={offline || !specDraft.trim()}
                  onClick={() => void board.lockSpec(task.id, specDraft.trim(), true)}
                >
                  确认需求并入队开工
                </button>
              </div>
            </div>
          ) : null}

          {task.stage === 'queued' ? (
            <div className="tb-block">
              <div className="tb-sec-label">排队等待节点领取（v{task.specVersion}）</div>
              <div className="tb-actions">
                {readyNodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className="tb-btn tb-btn-primary"
                    disabled={offline}
                    onClick={() => void board.dispatchTask(task.id, n.id, task.specVersion)}
                  >
                    派发给 {n.displayName}
                  </button>
                ))}
                {readyNodes.length === 0 ? (
                  <span className="tb-acc-summary">暂无在线节点，请先在右上角检查 AI 助手池。</span>
                ) : null}
              </div>
            </div>
          ) : null}

          {task.stage === 'developing' && !task.stoppedReason && !task.paused ? (
            <div className="tb-block">
              <div className="tb-sec-label">当前进展</div>
              <div className="tb-lead">{task.summary || 'AI 正在仓外独立 worktree 中实现需求。'}</div>
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  disabled={offline}
                  onClick={() => void board.transitionStage(task.id, 'verifying', 'submit_verify')}
                >
                  提交双关检查
                </button>
                {canPauseTask(task) ? (
                  <button
                    type="button"
                    className="tb-btn"
                    disabled={offline}
                    onClick={() => void board.pauseTask(task.id, 'manual_pause')}
                  >
                    暂停执行
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {task.stage === 'verifying' && !task.stoppedReason && !gateBlocked ? (
            <div className="tb-block">
              <div className="tb-sec-label">双关防作弊检查中</div>
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  disabled={offline}
                  onClick={() => void board.transitionStage(task.id, 'testing', 'gate_passed')}
                >
                  进入实测验收
                </button>
                <button
                  type="button"
                  className="tb-btn"
                  disabled={offline}
                  onClick={() => void board.transitionStage(task.id, 'developing', 'gate_rejected_rework')}
                >
                  退回重新修改
                </button>
                {canPauseTask(task) ? (
                  <button
                    type="button"
                    className="tb-btn"
                    disabled={offline}
                    onClick={() => void board.pauseTask(task.id, 'manual_pause')}
                  >
                    暂停执行
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Safe Preview & Declarative CLI Runner (NO <iframe>!) */}
          {previews.length > 0 ? (
            <div className="tb-block">
              <div className="tb-sec-label">安全沙箱预览与交付物（无热更新 · 新标签页打开）</div>
              {previews.map((pv) => {
                const access = board.api.resolvePreviewAccessUrl(pv)
                return (
                  <div key={pv.id} className="tb-deliv-card">
                    <div className="tb-row-between">
                      <span className="tb-pill">{pv.kind} · {access.banner}</span>
                      {pv.kind !== 'cli_or_api' ? (
                        <button
                          type="button"
                          className="tb-btn tb-btn-sm tb-btn-primary"
                          disabled={offline}
                          onClick={() => void openRealPreview(pv.id)}
                        >
                          新标签页打开预览
                        </button>
                      ) : null}
                    </div>
                    {pv.kind === 'cli_or_api' && pv.runnerSchema ? (
                      <div className="tb-block">
                        <div className="tb-runner-grid">
                          {pv.runnerSchema.fields.map((field) => {
                            const cur = runnerInputs[pv.id]?.[field.name] ?? field.defaultValue ?? ''
                            if (field.type === 'boolean') {
                              return (
                                <label key={field.name} className="tb-runner-toggle">
                                  <span>{field.label}</span>
                                  <input
                                    type="checkbox"
                                    checked={Boolean(cur)}
                                    onChange={(e) =>
                                      setRunnerInputs((prev) => ({
                                        ...prev,
                                        [pv.id]: { ...(prev[pv.id] ?? {}), [field.name]: e.target.checked },
                                      }))
                                    }
                                  />
                                </label>
                              )
                            }
                            if (field.type === 'select') {
                              return (
                                <div key={field.name}>
                                  <label className="tb-label">{field.label}</label>
                                  <select
                                    className="tb-select"
                                    value={String(cur)}
                                    onChange={(e) =>
                                      setRunnerInputs((prev) => ({
                                        ...prev,
                                        [pv.id]: { ...(prev[pv.id] ?? {}), [field.name]: e.target.value },
                                      }))
                                    }
                                  >
                                    {(field.options ?? []).map((opt) => (
                                      <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                  </select>
                                </div>
                              )
                            }
                            return (
                              <div key={field.name}>
                                <label className="tb-label">{field.label}</label>
                                <input
                                  type={field.type === 'number' ? 'number' : 'text'}
                                  className="tb-input"
                                  value={String(cur)}
                                  onChange={(e) =>
                                    setRunnerInputs((prev) => ({
                                      ...prev,
                                      [pv.id]: {
                                        ...(prev[pv.id] ?? {}),
                                        [field.name]: field.type === 'number' ? Number(e.target.value) : e.target.value,
                                      },
                                    }))
                                  }
                                />
                              </div>
                            )
                          })}
                        </div>
                        <button
                          type="button"
                          className="tb-btn tb-btn-sm tb-btn-primary"
                          disabled={offline}
                          onClick={() => void runCli(pv)}
                        >
                          运行 {pv.runnerSchema.title}
                        </button>
                        {runnerOut[pv.id] ? <pre className="tb-mono">{runnerOut[pv.id]}</pre> : null}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}

          {/* Testing Verdict Checklist (§5.4 Rule 5) */}
          {task.stage === 'testing' ? (
            <div className="tb-block">
              <div className="tb-sec-label">对照你提的要求（发现不对再标出来）</div>
              <div className="tb-checks">
                {items.map((item, idx) => (
                  <div key={item.id} className="tb-check-row">
                    <div className="tb-check-top">
                      <span className="tb-check-text">
                        {item.frozen ? '🔒 ' : ''}
                        {item.label}
                      </span>
                      <div className="tb-check-btns">
                        <button
                          type="button"
                          className={`tb-seg-btn${item.status === 'passed' ? ' is-pass' : ''}`}
                          onClick={() => patchItem(idx, { status: item.status === 'passed' ? 'pending' : 'passed' })}
                        >
                          <CheckSvg animate={item.status === 'passed'} /> 对得上
                        </button>
                        <button
                          type="button"
                          className={`tb-seg-btn${item.status === 'issue' ? ' is-fail' : ''}`}
                          onClick={() => patchItem(idx, { status: item.status === 'issue' ? 'pending' : 'issue' })}
                        >
                          有问题
                        </button>
                      </div>
                    </div>
                    {item.status === 'issue' ? (
                      <input
                        className="tb-input"
                        value={item.note ?? ''}
                        placeholder="写明哪处不对，退回时将完整带入返工上下文"
                        onChange={(e) => patchItem(idx, { note: e.target.value })}
                      />
                    ) : null}
                  </div>
                ))}
              </div>
              <textarea
                className="tb-textarea"
                value={reworkNote}
                placeholder="补充说明（可选；退回重改时会连同问题备注与截图完整写入对话流）"
                onChange={(e) => setReworkNote(e.target.value)}
              />
              <div className="tb-actions">
                <label className="tb-btn tb-btn-sm tb-btn-file">
                  添加截图附件
                  <input type="file" accept="image/*" multiple onChange={(e) => addFileNames(e.target.files)} />
                </label>
                {attachments.map((name) => (
                  <span key={name} className="tb-attach">
                    {name}{' '}
                    <button type="button" onClick={() => setAttachments((prev) => prev.filter((a) => a !== name))}>
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  disabled={offline || hasIssueItem}
                  onClick={() => onOpenModal({ kind: 'preflight', task, mode: board.prefs.defaultFinishMode })}
                >
                  满意，完成收尾
                </button>
                <button
                  type="button"
                  className="tb-btn"
                  disabled={offline}
                  onClick={() => void handleVerdict('partial_pass')}
                >
                  部分通过并继续修
                </button>
                <button
                  type="button"
                  className="tb-btn"
                  disabled={offline}
                  onClick={() => void handleVerdict('reject_impl')}
                >
                  退回重新修改
                </button>
                <button
                  type="button"
                  className="tb-btn tb-btn-danger"
                  disabled={offline}
                  onClick={() => void handleVerdict('reject_spec')}
                >
                  需求偏了（升版）
                </button>
              </div>
            </div>
          ) : null}

          {task.stage === 'pr_open' ? (
            <div className="tb-actions">
              <button
                type="button"
                className="tb-btn tb-btn-primary"
                disabled={offline}
                onClick={() => onOpenModal({ kind: 'preflight', task, mode: 'local_merge' })}
              >
                完成合并归档
              </button>
              <button
                type="button"
                className="tb-btn"
                disabled={offline}
                onClick={() => void board.transitionStage(task.id, 'developing', 'pr_review_rework')}
              >
                PR 退回修改
              </button>
            </div>
          ) : null}

          {task.stage === 'cancelled' ? (
            <div className="tb-actions">
              <button
                type="button"
                className="tb-btn tb-btn-primary"
                disabled={offline}
                onClick={() => {
                  void board
                    .createTask({
                      projectId: task.projectId,
                      title: task.title,
                      summary: task.summary,
                      deviceTestTarget: task.deviceTestTarget,
                    })
                    .then((created) => {
                      if (created) onClose()
                    })
                }}
              >
                按原需求重新发起
              </button>
            </div>
          ) : null}

          {/* Spec Bump Box (Non-confirm fencing) */}
          {showBumpBox ? (
            <div className="tb-deliv-card">
              <div className="tb-sec-label">改需求并升版（将作废旧版本在途结果）</div>
              <input
                className="tb-input"
                value={bumpReason}
                placeholder="填写需求变更原因…"
                onChange={(e) => setBumpReason(e.target.value)}
              />
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={offline || !bumpReason.trim()}
                  onClick={() => {
                    void board.bumpSpec(task.id, bumpReason.trim(), undefined, true).then((ok) => {
                      if (ok) {
                        setShowBumpBox(false)
                        setBumpReason('')
                      }
                    })
                  }}
                >
                  确认升版至 v{task.specVersion + 1}
                </button>
                <button type="button" className="tb-btn tb-btn-sm" onClick={() => setShowBumpBox(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {/* §5.4 Rule 1: Same-source Collaboration Chat Stream inside Desktop Drawer */}
          <div className="tb-block">
            <div className="tb-row-between">
              <span className="tb-sec-label">协作对话（与手机端同源 · {messages.length}）</span>
              {!isTerminal && task.stage !== 'confirm' ? (
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-ghost"
                  onClick={() => setShowBumpBox((v) => !v)}
                >
                  改需求升版
                </button>
              ) : null}
            </div>
            <ChatStream
              task={task}
              messages={messages}
              offlineMessages={offlineMsgs}
              specPrompts={specPrompts}
              nodes={board.nodes}
              nodesById={board.nodesById}
              connectionState={board.connectionState}
              compact={true}
              onSend={(content, opts) => board.sendTaskMessage(task, content, opts)}
              onResolveSpecPrompt={(localId, action) =>
                board.resolveSpecPrompt(task.id, localId, action)
              }
              onOpenSession={(sid) =>
                onOpenModal({ kind: 'session', taskId: task.id, focusSessionId: sid })
              }
              onCreateTaskFromText={(text) =>
                onOpenModal({ kind: 'create-task', defaultProjectId: task.projectId, prefillText: text })
              }
              onToast={board.showToast}
            />
          </div>

          {/* Collapsible Substeps & Sessions */}
          <div className="tb-acc-group">
            <button
              type="button"
              className="tb-acc-head"
              onClick={() => setAccOpen((p) => ({ ...p, substeps: !p.substeps }))}
            >
              <span>子步骤拆分</span>
              <span className="tb-acc-summary">{substeps.length} 项</span>
            </button>
            {accOpen.substeps ? (
              <div className="tb-acc-body">
                {substeps.length === 0 ? (
                  <span className="tb-acc-summary">单卡串行执行，无拆分并行子步骤</span>
                ) : (
                  substeps.map((s) => (
                    <div key={s.id} className={`tb-substep${s.status === 'pending' ? ' is-pending' : ''}`}>
                      <span>{s.title}</span>
                      <span className="tb-pill">{s.status}</span>
                    </div>
                  ))
                )}
              </div>
            ) : null}

            <button
              type="button"
              className="tb-acc-head"
              onClick={() => onOpenModal({ kind: 'session', taskId: task.id })}
            >
              <span>查看详细过程与真实 DSH 会话</span>
              <span className="tb-acc-summary">{runs.length} 次运行 ›</span>
            </button>
          </div>
        </div>

        <div className="tb-drawer-foot">
          <div className="tb-actions">
            {canResumeTask(task) ? (
              <button
                type="button"
                className="tb-btn tb-btn-sm tb-btn-primary"
                disabled={offline}
                onClick={() => void board.resumeTask(task.id)}
              >
                继续执行
              </button>
            ) : canPauseTask(task) ? (
              <button
                type="button"
                className="tb-btn tb-btn-sm"
                disabled={offline}
                onClick={() => void board.pauseTask(task.id, 'manual_pause')}
              >
                暂停
              </button>
            ) : null}
          </div>
          {!isTerminal ? (
            <button
              type="button"
              className="tb-btn tb-btn-sm tb-btn-danger"
              disabled={offline}
              onClick={() => onOpenModal({ kind: 'cancel-task', task })}
            >
              取消任务
            </button>
          ) : null}
        </div>
      </aside>
    </TbPortal>
  )
}
