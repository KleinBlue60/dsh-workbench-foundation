import React, { useState } from 'react'
import type { TaskBoardApi } from '../api-client.js'
import type { TaskAttachmentRecord } from '../types-client.js'

const MAX_CLIENT_FILE_BYTES = 10 * 1024 * 1024

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function IconClip() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 7.2 7.4 13.3a3.2 3.2 0 0 1-4.5-4.5L9.3 2.4a2.1 2.1 0 1 1 3 3L6.1 11.6a1 1 0 0 1-1.5-1.5l5.4-5.4" />
    </svg>
  )
}

function IconCamera() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 5.2A1.5 1.5 0 0 1 3.7 3.7h1.4l1-1.4h3.8l1 1.4h1.4a1.5 1.5 0 0 1 1.5 1.5v6.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5V5.2Z" />
      <circle cx="8" cy="8.4" r="2.3" />
    </svg>
  )
}

export interface AttachmentUploaderProps {
  api: TaskBoardApi
  taskId?: string
  attachments?: TaskAttachmentRecord[]
  selectedIds?: string[]
  pendingFiles?: File[]
  disabled?: boolean
  compact?: boolean
  showCamera?: boolean
  onUploadFile?: (
    file: File,
  ) => Promise<{ attachment?: TaskAttachmentRecord; error?: string; code?: string }>
  onRemoveAttachment?: (attId: string) => Promise<boolean> | void
  onPendingFilesChange?: (next: File[]) => void
}

/**
 * Real streaming binary attachment uploader + thumbnail gallery.
 * - Uses `<input type="file" accept="image/*" capture="environment">` for LAN HTTP mobile camera compatibility.
 * - Displays structured inline server errors (e.g. `ATTACHMENT_MIME_MISMATCH`, `ATTACHMENT_TOO_LARGE`, `ATTACHMENT_QUOTA_EXCEEDED`).
 * - Supports both live task uploads (`taskId` set) and pre-creation local File staging (`pendingFiles` mode).
 */
export function AttachmentUploader({
  api,
  taskId,
  attachments = [],
  selectedIds,
  pendingFiles = [],
  disabled = false,
  compact = false,
  showCamera = true,
  onUploadFile,
  onRemoveAttachment,
  onPendingFilesChange,
}: AttachmentUploaderProps) {
  const [uploadingName, setUploadingName] = useState<string | null>(null)
  const [inlineError, setInlineError] = useState<string | null>(null)

  const visibleAttachments = selectedIds
    ? attachments.filter((a) => selectedIds.includes(a.id))
    : attachments

  const handleFiles = async (fileList: FileList | null, inputEl: HTMLInputElement) => {
    if (!fileList || fileList.length === 0) return
    const files = Array.from(fileList)
    inputEl.value = ''
    setInlineError(null)

    if (!taskId && onPendingFilesChange) {
      const accepted: File[] = []
      for (const f of files) {
        if (f.size > MAX_CLIENT_FILE_BYTES) {
          setInlineError(`ATTACHMENT_TOO_LARGE: 「${f.name}」超过 10 MiB 上限`)
          continue
        }
        accepted.push(f)
      }
      if (accepted.length > 0) {
        onPendingFilesChange([...pendingFiles, ...accepted].slice(0, 20))
      }
      return
    }

    if (!onUploadFile) return
    for (const file of files) {
      if (file.size > MAX_CLIENT_FILE_BYTES) {
        setInlineError(`ATTACHMENT_TOO_LARGE: 「${file.name}」超过 10 MiB 上限`)
        continue
      }
      setUploadingName(file.name)
      const res = await onUploadFile(file)
      if (res.error) {
        setInlineError(res.code ? `${res.code}: ${res.error}` : res.error)
      }
    }
    setUploadingName(null)
  }

  return (
    <div className={`tb-att-uploader${compact ? ' is-compact' : ''}`}>
      <div className="tb-att-bar">
        <label className={`tb-btn tb-btn-sm tb-btn-file${disabled || uploadingName ? ' is-disabled' : ''}`}>
          <IconClip />
          <span>{uploadingName ? `上传中 ${uploadingName.slice(0, 14)}…` : compact ? '附件' : '上传图片/文本'}</span>
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,text/plain,.txt,.log,.md"
            multiple
            disabled={disabled || Boolean(uploadingName)}
            onChange={(e) => void handleFiles(e.target.files, e.currentTarget)}
          />
        </label>
        {showCamera ? (
          <label className={`tb-btn tb-btn-sm tb-btn-file${disabled || uploadingName ? ' is-disabled' : ''}`}>
            <IconCamera />
            <span>拍照</span>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              disabled={disabled || Boolean(uploadingName)}
              onChange={(e) => void handleFiles(e.target.files, e.currentTarget)}
            />
          </label>
        ) : null}
      </div>

      {inlineError ? (
        <div className="tb-att-err" role="alert">
          <span>{inlineError}</span>
          <button
            type="button"
            className="tb-att-err-x"
            aria-label="关闭错误提示"
            onClick={() => setInlineError(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      {taskId && visibleAttachments.length > 0 ? (
        <div className="tb-att-gallery">
          {visibleAttachments.map((att) => {
            const isImage = att.mimeType.startsWith('image/')
            const thumbUrl = api.getAttachmentUrl(taskId, att.id, 'thumb')
            const rawUrl = api.getAttachmentUrl(taskId, att.id, 'raw')
            return (
              <div key={att.id} className="tb-att-item">
                {isImage ? (
                  <a
                    href={rawUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tb-att-thumb-link"
                    title={`${att.originalName} (${formatBytes(att.sizeBytes)})`}
                  >
                    <img src={thumbUrl} alt={att.originalName} className="tb-att-thumb" loading="lazy" />
                  </a>
                ) : (
                  <a
                    href={rawUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tb-att-file-link"
                    title={att.originalName}
                  >
                    <span className="tb-att-file-name">{att.originalName}</span>
                    <span className="tb-att-file-sz">{formatBytes(att.sizeBytes)}</span>
                  </a>
                )}
                {onRemoveAttachment && att.state === 'staged' ? (
                  <button
                    type="button"
                    className="tb-att-rm"
                    aria-label={`移除 ${att.originalName}`}
                    onClick={() => void onRemoveAttachment(att.id)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      {!taskId && pendingFiles.length > 0 ? (
        <div className="tb-file-chips">
          {pendingFiles.map((file, idx) => (
            <span key={`${file.name}_${file.size}_${idx}`} className="tb-attach">
              {file.name} ({formatBytes(file.size)}){' '}
              {onPendingFilesChange ? (
                <button
                  type="button"
                  onClick={() => onPendingFilesChange(pendingFiles.filter((_, i) => i !== idx))}
                >
                  ×
                </button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
