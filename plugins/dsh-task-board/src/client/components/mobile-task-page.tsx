import React, { useEffect, useState } from 'react'
import {
  canPauseTask,
  canResumeTask,
  formatShortTime,
  getStageLabel,
  isMutationBlockedOffline,
  isTaskGateBlocked,
  safeExternalUrl,
} from '../domain-helpers.js'
import type { ActiveModal, TaskRecord } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { AttachmentUploader } from './attachment-uploader.js'
import { ChatStream } from './chat-stream.js'
import { IconChevronLeft, IconChevronRight, IconMore } from './icons.js'
import { TestingVerdictPanel } from './testing-verdict-panel.js'

export function MobileTaskPage({
  task,
  board,
  activeTab,
  sessionOpen,
  sessionFocusId,
  onChangeTab,
  onBack,
  onOpenSession,
  onCloseSession,
  onOpenModal,
}: {
  task: TaskRecord
  board: UseTaskBoardState
  activeTab: 'chat' | 'work'
  sessionOpen: boolean
  sessionFocusId: string | null
  onChangeTab: (tab: 'chat' | 'work') => void
  onBack: () => void
  onOpenSession: (sessionId: string | null) => void
  onCloseSession: () => void
  onOpenModal: (modal: ActiveModal) => void
}) {
  const [moreOpen, setMoreOpen] = useState(false)
  const [specDraft, setSpecDraft] = useState(task.lockedSpecText ?? task.summary ?? task.title)

  useEffect(() => {
    setSpecDraft(task.lockedSpecText ?? task.summary ?? task.title)
    void board.loadTaskDetail(task.id)
  }, [task.id, task.specVersion])

  const offline = isMutationBlockedOffline(board.connectionState)
  const messages = board.messagesByTask[task.id] ?? []
  const taskAttachments = board.attachmentsByTask[task.id] ?? []
  const runs = board.runsByTask[task.id] ?? []
  const offlineMsgs = board.offlineQueue.filter((q) => q.taskId === task.id)
  const specPrompts = board.specPromptsByTask[task.id] ?? []
  const gateBlocked = isTaskGateBlocked(task, board.gatesByTask)
  const previews = board.previews.filter((p) => p.taskId === task.id && p.status !== 'stopped')
  const isTerminal = task.stage === 'done' || task.stage === 'cancelled'
  const implNodeIds = runs.filter((r) => r.role === 'implement').map((r) => r.nodeId)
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

  if (sessionOpen) {
    const ordered = sessionFocusId
      ? [...runs].sort((a, b) =>
          a.sessionId === sessionFocusId
            ? -1
            : b.sessionId === sessionFocusId
              ? 1
              : a.createdAt - b.createdAt,
        )
      : runs
    return (
      <div className="tb-m-view anim-push">
        <header className="tb-phone-head">
          <div className="tb-phone-head-left">
            <button type="button" className="tb-phone-back" onClick={onCloseSession}>
              <IconChevronLeft size={16} />
              返回
            </button>
            <span className="tb-phone-title is-sub">AI 执行过程</span>
          </div>
        </header>
        <div className="tb-phone-body">
          <div className="tb-sess-page">
            {ordered.length === 0 ? (
              <div className="tb-m-mini-card is-static">暂无真实会话记录</div>
            ) : (
              <div className="tb-sess-timeline">
                {ordered.map((run) => (
                  <div
                    key={run.id}
                    className={`tb-sess-step${run.status === 'accepted' ? ' is-ok' : ''}`}
                  >
                    <div className="tb-sess-step-head">
                      <span>
                        {board.nodesById[run.nodeId]?.displayName ?? run.nodeId} · {run.role}
                      </span>
                      <span className="tb-sess-step-tag">{formatShortTime(run.createdAt)}</span>
                    </div>
                    <div className="tb-sess-meta-path tb-row-between">
                      <span>会话：{run.sessionId}</span>
                      {board.onJumpToDshSession ? (
                        <button
                          type="button"
                          className="tb-btn tb-btn-sm tb-btn-ghost"
                          onClick={() => board.onJumpToDshSession?.(run.sessionId)}
                        >
                          打开真实 DSH 会话 ›
                        </button>
                      ) : null}
                    </div>
                    {run.summary ? <div className="tb-sess-step-txt">{run.summary}</div> : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="tb-m-view anim-push" style={{ position: 'relative' }}>
      <header className="tb-phone-head">
        <div className="tb-phone-head-left">
          <button type="button" className="tb-phone-back" onClick={onBack}>
            <IconChevronLeft size={16} />
            返回
          </button>
          <span className="tb-phone-title is-sub">{task.title}</span>
        </div>
        <div className="tb-phone-head-actions">
          <button
            type="button"
            className="tb-head-plus"
            aria-label="更多操作"
            onClick={() => setMoreOpen((v) => !v)}
          >
            <IconMore size={18} />
          </button>
        </div>
      </header>

      {moreOpen ? (
        <>
          <div className="tb-plus-backdrop" onClick={() => setMoreOpen(false)} />
          <div className="tb-plus-menu">
            {canResumeTask(task) ? (
              <button
                type="button"
                className="tb-plus-item"
                disabled={offline}
                onClick={() => {
                  setMoreOpen(false)
                  void board.resumeTask(task.id)
                }}
              >
                继续执行
              </button>
            ) : canPauseTask(task) ? (
              <button
                type="button"
                className="tb-plus-item"
                disabled={offline}
                onClick={() => {
                  setMoreOpen(false)
                  void board.pauseTask(task.id, 'mobile_menu_pause')
                }}
              >
                暂停任务
              </button>
            ) : null}
            <button
              type="button"
              className="tb-plus-item"
              onClick={() => {
                setMoreOpen(false)
                onOpenSession(null)
              }}
            >
              查看 AI 执行过程
            </button>
            {!isTerminal ? (
              <button
                type="button"
                className="tb-plus-item"
                style={{ color: 'var(--tb-ink-danger)' }}
                disabled={offline}
                onClick={() => {
                  setMoreOpen(false)
                  onOpenModal({ kind: 'cancel-task', task })
                }}
              >
                取消/终止任务
              </button>
            ) : null}
          </div>
        </>
      ) : null}

      <div className="tb-m-task-seg-wrap">
        <div className="tb-m-task-seg">
          <button
            type="button"
            className={`tb-m-task-seg-btn${activeTab === 'chat' ? ' active' : ''}`}
            onClick={() => onChangeTab('chat')}
          >
            协作对话
            <span className="tb-m-seg-cnt">{messages.length + offlineMsgs.length}</span>
          </button>
          <button
            type="button"
            className={`tb-m-task-seg-btn${activeTab === 'work' ? ' active' : ''}`}
            onClick={() => onChangeTab('work')}
          >
            当前处理
          </button>
        </div>
      </div>

      {activeTab === 'chat' ? (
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
          onUploadAttachment={(file) => board.uploadTaskAttachment(task.id, file)}
          onDeleteAttachment={(attId) => board.deleteTaskAttachment(task.id, attId)}
          onSend={(content, opts) => board.sendTaskMessage(task, content, opts)}
          onResolveSpecPrompt={(localId, action) =>
            board.resolveSpecPrompt(task.id, localId, action)
          }
          onOpenSession={onOpenSession}
          onCreateTaskFromText={(text) =>
            onOpenModal({ kind: 'create-task', defaultProjectId: task.projectId, prefillText: text })
          }
          onToast={board.showToast}
        />
      ) : (
        <div className="tb-m-work-body">
          {task.stoppedReason ? (
            <div className="tb-m-work-card is-warn">
              <strong>节点离线已停线</strong>
              <span className="tb-m-card-sub">{task.stoppedReason}</span>
              <button
                type="button"
                className="tb-btn tb-btn-primary tb-btn-block"
                disabled={offline}
                onClick={() =>
                  onOpenModal({
                    kind: 'reassign',
                    task,
                    forbidNodeIds: task.stage === 'verifying' ? implNodeIds : [],
                  })
                }
              >
                手动改派在线节点
              </button>
            </div>
          ) : null}

          {task.paused ? (
            <div className="tb-m-work-card">
              <strong>已手动暂停（{getStageLabel(task.stage)}）</strong>
              <button
                type="button"
                className="tb-btn tb-btn-primary tb-btn-block"
                disabled={offline}
                onClick={() => void board.resumeTask(task.id)}
              >
                继续执行
              </button>
            </div>
          ) : null}

          {gateBlocked ? (
            <div className="tb-m-work-card is-danger">
              <strong>防作弊/机械检查拦截</strong>
              <span className="tb-m-card-sub">{task.circuitBreakerReason ?? '存在违规项'}</span>
              <button
                type="button"
                className="tb-btn tb-btn-primary tb-btn-block"
                disabled={offline}
                onClick={() =>
                  void board.transitionStage(task.id, 'developing', 'gate_rejected_rework')
                }
              >
                退回重新修改
              </button>
            </div>
          ) : null}

          {activeRun ? (
            <div className="tb-m-work-card">
              <div className="tb-m-work-head">
                <span>
                  <span
                    className="tb-dot is-pulse"
                    style={{ background: 'var(--tb-c-doing)', marginRight: 6 }}
                  />
                  AI 正在执行（
                  {activeRun.role === 'research'
                    ? '摸底分析'
                    : activeRun.role === 'implement'
                      ? '开发实现'
                      : '独立盲审'}
                  中）…
                </span>
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-ghost"
                  onClick={() => onOpenSession(activeRun.sessionId)}
                >
                  围观会话 ›
                </button>
              </div>
            </div>
          ) : null}

          <div className="tb-m-work-card">
            <div className="tb-m-work-head">
              <strong>{getStageLabel(task.stage)}</strong>
              <span className="tb-pill">v{task.specVersion}</span>
            </div>
            {task.deviceTestTarget === 'pc_only' ? (
              <div className="tb-notice tb-notice-info">
                此成品为电脑端专属工具/脚本，手机端仅展示摘要与核对要点，不提供试跑表单。
                <div className="tb-actions" style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    onClick={() => onChangeTab('chat')}
                  >
                    去对话留言
                  </button>
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    onClick={() => board.showToast('已标记留待回电脑实测', 'ok')}
                  >
                    留待回电脑实测
                  </button>
                </div>
              </div>
            ) : previews.length > 0 ? (
              previews.map((pv) => {
                const access = board.api.resolvePreviewAccessUrl(pv)
                return (
                  <div key={pv.id} className="tb-deliv-card">
                    <span className="tb-pill">{access.banner}</span>
                    {pv.kind !== 'cli_or_api' ? (
                      <button
                        type="button"
                        className="tb-btn tb-btn-primary tb-btn-block"
                        disabled={offline}
                        onClick={() => void openRealPreview(pv.id)}
                      >
                        打开手机安全预览
                      </button>
                    ) : null}
                  </div>
                )
              })
            ) : (
              <span className="tb-m-card-sub">{task.summary || '暂无额外交付说明'}</span>
            )}
          </div>

          {task.stage === 'confirm' ? (
            <div className="tb-m-work-card">
              <div className="tb-sec-label">需求确认单</div>
              <textarea
                className="tb-textarea"
                value={specDraft}
                onChange={(e) => setSpecDraft(e.target.value)}
              />
              <button
                type="button"
                className="tb-btn tb-btn-primary tb-btn-block"
                disabled={offline || !specDraft.trim()}
                onClick={() => void board.lockSpec(task.id, specDraft.trim(), true)}
              >
                确认需求并开工
              </button>
            </div>
          ) : null}

          {task.stage === 'testing' ? (
            <TestingVerdictPanel
              task={task}
              board={board}
              offline={offline}
              variant="mobile"
              onApprovePreflight={() =>
                onOpenModal({ kind: 'preflight', task, mode: board.prefs.defaultFinishMode })
              }
            />
          ) : null}

          {task.stage !== 'testing' ? (
            <div className="tb-m-work-card">
              <div className="tb-sec-label">任务附件（{taskAttachments.length}）</div>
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

          {task.stage === 'cancelled' ? (
            <button
              type="button"
              className="tb-btn tb-btn-primary tb-btn-block"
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
                    if (created) onBack()
                  })
              }}
            >
              按原需求重新发起
            </button>
          ) : null}

          <button type="button" className="tb-m-proc-row" onClick={() => onOpenSession(null)}>
            <span className="tb-m-proc-l">
              <span className="tb-m-proc-title">查看 AI 执行过程</span>
              <span className="tb-m-proc-sub">{runs.length} 次真实会话记录</span>
            </span>
            <IconChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  )
}
