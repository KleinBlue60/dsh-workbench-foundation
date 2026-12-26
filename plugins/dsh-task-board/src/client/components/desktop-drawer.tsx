import React, { useEffect, useState } from 'react'
import {
  canPauseTask,
  canResumeTask,
  formatUpdatedLabel,
  getStageLabel,
  isMutationBlockedOffline,
  isTaskGateBlocked,
} from '../domain-helpers.js'
import type { ActiveModal, TaskRecord } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { AttachmentUploader } from './attachment-uploader.js'
import { ChatStream } from './chat-stream.js'
import { IconClose } from './icons.js'
import { TbPortal } from './portal.js'
import { PreviewRunnerCard } from './preview-runner-card.js'
import { TestingVerdictPanel } from './testing-verdict-panel.js'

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
  const [accOpen, setAccOpen] = useState<{ substeps: boolean; attachments: boolean }>({
    substeps: false,
    attachments: false,
  })

  useEffect(() => {
    setSpecDraft(task.lockedSpecText ?? task.summary ?? task.title)
    setShowBumpBox(false)
    setBumpReason('')
    void board.loadTaskDetail(task.id)
  }, [task.id, task.specVersion])

  const project = board.projectsById[task.projectId]
  const gate = board.gatesByTask[task.id]
  const gateBlocked = isTaskGateBlocked(task, board.gatesByTask)
  const offline = isMutationBlockedOffline(board.connectionState)
  const messages = board.messagesByTask[task.id] ?? []
  const runs = board.runsByTask[task.id] ?? []
  const substeps = board.substepsByTask[task.id] ?? []
  const taskAttachments = board.attachmentsByTask[task.id] ?? []
  const previews = board.previews.filter((p) => p.taskId === task.id && p.status !== 'stopped')
  const offlineMsgs = board.offlineQueue.filter((q) => q.taskId === task.id)
  const specPrompts = board.specPromptsByTask[task.id] ?? []
  const implNodeIds = runs.filter((r) => r.role === 'implement').map((r) => r.nodeId)
  const readyNodes = board.nodes.filter(
    (n) => n.connState === 'active_online' || n.connState === 'standby_wakeable',
  )
  const stageLabel = getStageLabel(task.stage)
  const isTerminal = task.stage === 'done' || task.stage === 'cancelled'
  const activeRun = [...runs].reverse().find((r) => r.status === 'running')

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
          {task.stoppedReason ? (
            <div className="tb-notice tb-notice-warn">
              <div style={{ marginBottom: 6 }}>节点离线停线：{task.stoppedReason}（禁止静默降级替代）</div>
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={offline}
                  onClick={() =>
                    onOpenModal({ kind: 'reassign', task, forbidNodeIds: task.stage === 'verifying' ? implNodeIds : [] })
                  }
                >
                  手动改派在线节点
                </button>
              </div>
            </div>
          ) : null}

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

          {task.paused ? (
            <div className="tb-notice tb-notice-info">
              <div className="tb-row-between">
                <span>任务已暂停（保持在「{stageLabel}」），可随时继续。</span>
                <button type="button" className="tb-btn tb-btn-sm tb-btn-primary" disabled={offline} onClick={() => void board.resumeTask(task.id)}>
                  继续执行
                </button>
              </div>
            </div>
          ) : null}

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
                <button type="button" className="tb-btn tb-btn-sm" disabled={offline} onClick={() => onOpenModal({ kind: 'session', taskId: task.id })}>
                  查看检查记录
                </button>
              </div>
            </div>
          ) : null}

          {task.stage === 'confirm' ? (
            <div className="tb-block">
              <div className="tb-sec-label">需求确认单（确认后锁定并上报记忆库）</div>
              <textarea className="tb-textarea" value={specDraft} onChange={(e) => setSpecDraft(e.target.value)} rows={4} />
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
                {readyNodes.length === 0 ? <span className="tb-acc-summary">暂无在线节点，请先在右上角检查 AI 助手池。</span> : null}
              </div>
            </div>
          ) : null}

          {task.stage === 'developing' && !task.stoppedReason && !task.paused ? (
            <div className="tb-block">
              <div className="tb-sec-label">当前进展</div>
              <div className="tb-lead">{task.summary || 'AI 正在仓外独立 worktree 中实现需求。'}</div>
              <div className="tb-actions">
                <button type="button" className="tb-btn tb-btn-primary" disabled={offline} onClick={() => void board.transitionStage(task.id, 'verifying', 'submit_verify')}>
                  提交双关检查
                </button>
                {canPauseTask(task) ? (
                  <button type="button" className="tb-btn" disabled={offline} onClick={() => void board.pauseTask(task.id, 'manual_pause')}>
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
                <button type="button" className="tb-btn tb-btn-primary" disabled={offline} onClick={() => void board.transitionStage(task.id, 'testing', 'gate_passed')}>
                  进入实测验收
                </button>
                <button type="button" className="tb-btn" disabled={offline} onClick={() => void board.transitionStage(task.id, 'developing', 'gate_rejected_rework')}>
                  退回重新修改
                </button>
                {canPauseTask(task) ? (
                  <button type="button" className="tb-btn" disabled={offline} onClick={() => void board.pauseTask(task.id, 'manual_pause')}>
                    暂停执行
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <PreviewRunnerCard previews={previews} board={board} offline={offline} />

          {task.stage === 'testing' ? (
            <TestingVerdictPanel
              task={task}
              board={board}
              offline={offline}
              variant="desktop"
              onApprovePreflight={() => onOpenModal({ kind: 'preflight', task, mode: board.prefs.defaultFinishMode })}
            />
          ) : null}

          {task.stage === 'pr_open' ? (
            <div className="tb-actions">
              <button type="button" className="tb-btn tb-btn-primary" disabled={offline} onClick={() => onOpenModal({ kind: 'preflight', task, mode: 'local_merge' })}>
                完成合并归档
              </button>
              <button type="button" className="tb-btn" disabled={offline} onClick={() => void board.transitionStage(task.id, 'developing', 'pr_review_rework')}>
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
                    .createTask({ projectId: task.projectId, title: task.title, summary: task.summary, deviceTestTarget: task.deviceTestTarget })
                    .then((created) => { if (created) onClose() })
                }}
              >
                按原需求重新发起
              </button>
            </div>
          ) : null}

          {showBumpBox ? (
            <div className="tb-deliv-card">
              <div className="tb-sec-label">改需求并升版（将作废旧版本在途结果）</div>
              <input className="tb-input" value={bumpReason} placeholder="填写需求变更原因…" onChange={(e) => setBumpReason(e.target.value)} />
              <div className="tb-actions">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={offline || !bumpReason.trim()}
                  onClick={() => {
                    void board.bumpSpec(task.id, bumpReason.trim(), undefined, true).then((ok) => {
                      if (ok) { setShowBumpBox(false); setBumpReason('') }
                    })
                  }}
                >
                  确认升版至 v{task.specVersion + 1}
                </button>
                <button type="button" className="tb-btn tb-btn-sm" onClick={() => setShowBumpBox(false)}>取消</button>
              </div>
            </div>
          ) : null}

          <div className="tb-block">
            <div className="tb-row-between">
              <span className="tb-sec-label">协作对话（与手机端同源 · {messages.length}）</span>
              {!isTerminal && task.stage !== 'confirm' ? (
                <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={() => setShowBumpBox((v) => !v)}>
                  改需求升版
                </button>
              ) : null}
            </div>
            <ChatStream
              task={task}
              api={board.api}
              messages={messages}
              attachments={taskAttachments}
              offlineMessages={offlineMsgs}
              specPrompts={specPrompts}
              nodes={board.nodes}
              nodesById={board.nodesById}
              connectionState={board.connectionState}
              compact={true}
              onUploadAttachment={(file) => board.uploadTaskAttachment(task.id, file)}
              onDeleteAttachment={(attId) => board.deleteTaskAttachment(task.id, attId)}
              onSend={(content, opts) => board.sendTaskMessage(task, content, opts)}
              onResolveSpecPrompt={(localId, action) => board.resolveSpecPrompt(task.id, localId, action)}
              onOpenSession={(sid) => onOpenModal({ kind: 'session', taskId: task.id, focusSessionId: sid })}
              onCreateTaskFromText={(text) => onOpenModal({ kind: 'create-task', defaultProjectId: task.projectId, prefillText: text })}
              onToast={board.showToast}
            />
          </div>

          <div className="tb-acc-group">
            <button type="button" className="tb-acc-head" onClick={() => setAccOpen((p) => ({ ...p, attachments: !p.attachments }))}>
              <span>任务真实附件库</span>
              <span className="tb-acc-summary">{taskAttachments.length} 个</span>
            </button>
            {accOpen.attachments ? (
              <div className="tb-acc-body">
                <AttachmentUploader
                  api={board.api}
                  taskId={task.id}
                  attachments={taskAttachments}
                  disabled={offline || task.stage === 'cancelled'}
                  onUploadFile={(file) => board.uploadTaskAttachment(task.id, file)}
                  onRemoveAttachment={(attId) => board.deleteTaskAttachment(task.id, attId)}
                />
              </div>
            ) : null}

            <button type="button" className="tb-acc-head" onClick={() => setAccOpen((p) => ({ ...p, substeps: !p.substeps }))}>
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

            <button type="button" className="tb-acc-head" onClick={() => onOpenModal({ kind: 'session', taskId: task.id })}>
              <span>查看详细过程与真实 DSH 会话</span>
              <span className="tb-acc-summary">{runs.length} 次运行 ›</span>
            </button>
          </div>
        </div>

        <div className="tb-drawer-foot">
          <div className="tb-actions">
            {canResumeTask(task) ? (
              <button type="button" className="tb-btn tb-btn-sm tb-btn-primary" disabled={offline} onClick={() => void board.resumeTask(task.id)}>
                继续执行
              </button>
            ) : canPauseTask(task) ? (
              <button type="button" className="tb-btn tb-btn-sm" disabled={offline} onClick={() => void board.pauseTask(task.id, 'manual_pause')}>
                暂停
              </button>
            ) : null}
          </div>
          {!isTerminal ? (
            <button type="button" className="tb-btn tb-btn-sm tb-btn-danger" disabled={offline} onClick={() => onOpenModal({ kind: 'cancel-task', task })}>
              取消任务
            </button>
          ) : null}
        </div>
      </aside>
    </TbPortal>
  )
}
