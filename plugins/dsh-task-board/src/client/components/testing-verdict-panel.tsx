import React, { useEffect, useState } from 'react'
import type { TaskAcceptanceItem, TaskRecord } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { AttachmentUploader } from './attachment-uploader.js'
import { CheckSvg } from './icons.js'

export interface TestingVerdictPanelProps {
  task: TaskRecord
  board: UseTaskBoardState
  offline: boolean
  variant: 'desktop' | 'mobile'
  onApprovePreflight: () => void
}

/**
 * Shared human testing acceptance checklist & real attachment verdict panel
 * used across Desktop Drawer and Mobile Task Page.
 */
export function TestingVerdictPanel({
  task,
  board,
  offline,
  variant,
  onApprovePreflight,
}: TestingVerdictPanelProps) {
  const [items, setItems] = useState<TaskAcceptanceItem[]>(task.acceptanceItems)
  const [reworkNote, setReworkNote] = useState('')
  const [stagedAttIds, setStagedAttIds] = useState<string[]>([])

  useEffect(() => {
    setItems(task.acceptanceItems)
    setReworkNote('')
    setStagedAttIds([])
  }, [task.id, task.specVersion])

  useEffect(() => {
    setItems(task.acceptanceItems)
  }, [task.acceptanceItems])

  const hasIssueItem = items.some((i) => i.status === 'issue')
  const taskAttachments = board.attachmentsByTask[task.id] ?? []

  const patchItem = (idx: number, patch: Partial<TaskAcceptanceItem>) => {
    setItems((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)))
  }

  const handleVerdict = async (
    verdict: 'approve_local_merge' | 'approve_pr' | 'partial_pass' | 'reject_impl' | 'reject_spec',
  ) => {
    const ok = await board.submitTestingVerdict({
      task,
      verdict,
      items,
      note: reworkNote.trim() || undefined,
      attachments: stagedAttIds,
    })
    if (ok) {
      setReworkNote('')
      setStagedAttIds([])
    }
  }

  const isMobile = variant === 'mobile'

  return (
    <div className={isMobile ? 'tb-m-work-card' : 'tb-block'}>
      <div className="tb-sec-label">对照你提的要求（发现不对再标出来）</div>
      <div className="tb-checks">
        {items.map((item, idx) => (
          <div key={item.id} className="tb-check-row">
            <div className="tb-check-top">
              <span className="tb-check-text">
                {item.frozen ? '[必保] ' : ''}
                {item.label}
              </span>
              <div className="tb-check-btns">
                <button
                  type="button"
                  className={`tb-seg-btn${item.status === 'passed' ? ' is-pass' : ''}`}
                  onClick={() =>
                    patchItem(idx, { status: item.status === 'passed' ? 'pending' : 'passed' })
                  }
                >
                  <CheckSvg animate={item.status === 'passed'} />
                  {isMobile ? null : ' 对得上'}
                </button>
                <button
                  type="button"
                  className={`tb-seg-btn${item.status === 'issue' ? ' is-fail' : ''}`}
                  onClick={() =>
                    patchItem(idx, { status: item.status === 'issue' ? 'pending' : 'issue' })
                  }
                >
                  {isMobile ? '不对' : '有问题'}
                </button>
              </div>
            </div>
            {item.status === 'issue' ? (
              <input
                className="tb-input"
                value={item.note ?? ''}
                placeholder={isMobile ? '备注问题细节…' : '写明哪处不对，退回时将完整带入返工上下文'}
                onChange={(e) => patchItem(idx, { note: e.target.value })}
              />
            ) : null}
          </div>
        ))}
      </div>
      <textarea
        className="tb-textarea"
        value={reworkNote}
        placeholder={
          isMobile
            ? '补充文字（退回时全量带入对话流）'
            : '补充说明（可选；退回重改时会连同问题备注与真实附件写入对话流）'
        }
        onChange={(e) => setReworkNote(e.target.value)}
      />
      <AttachmentUploader
        api={board.api}
        taskId={task.id}
        attachments={taskAttachments}
        selectedIds={stagedAttIds}
        disabled={offline}
        showCamera={true}
        onUploadFile={async (file) => {
          const res = await board.uploadTaskAttachment(task.id, file)
          if (res.attachment) {
            setStagedAttIds((prev) => Array.from(new Set([...prev, res.attachment!.id])))
          }
          return res
        }}
        onRemoveAttachment={async (attId) => {
          const removed = await board.deleteTaskAttachment(task.id, attId)
          if (removed) setStagedAttIds((prev) => prev.filter((id) => id !== attId))
          return removed
        }}
      />
      {isMobile ? (
        <>
          <button
            type="button"
            className="tb-btn tb-btn-primary tb-btn-block"
            disabled={offline || hasIssueItem}
            onClick={onApprovePreflight}
          >
            满意，完成
          </button>
          <button
            type="button"
            className="tb-btn tb-btn-block"
            disabled={offline}
            onClick={() => void handleVerdict('reject_impl')}
          >
            退回重新修改
          </button>
        </>
      ) : (
        <div className="tb-actions">
          <button
            type="button"
            className="tb-btn tb-btn-primary"
            disabled={offline || hasIssueItem}
            onClick={onApprovePreflight}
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
      )}
    </div>
  )
}
