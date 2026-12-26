import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { TaskBoardApi } from '../api-client.js'
import {
  formatShortTime,
  mapSessionAvatar,
  splitMessageSummary,
} from '../domain-helpers.js'
import type {
  ConnectionState,
  HarnessNodeRecord,
  PendingSpecChangePrompt,
  QueuedOfflineMessage,
  TaskAttachmentRecord,
  TaskMessageRecord,
  TaskRecord,
} from '../types-client.js'
import { AttachmentUploader } from './attachment-uploader.js'
import { AvatarSquare, CheckSvg, IconMore } from './icons.js'

export interface ChatStreamProps {
  task: TaskRecord
  api: TaskBoardApi
  messages: TaskMessageRecord[]
  attachments?: TaskAttachmentRecord[]
  offlineMessages: QueuedOfflineMessage[]
  specPrompts: PendingSpecChangePrompt[]
  nodes: HarnessNodeRecord[]
  nodesById: Record<string, HarnessNodeRecord | undefined>
  connectionState: ConnectionState
  compact?: boolean
  onUploadAttachment?: (
    file: File,
  ) => Promise<{ attachment?: TaskAttachmentRecord; error?: string; code?: string }>
  onDeleteAttachment?: (attId: string) => Promise<boolean>
  onSend: (
    content: string,
    opts: { targetRecipients: string[]; replyToMessageId: string | null; attachments: string[] },
  ) => Promise<boolean>
  onResolveSpecPrompt: (localId: string, action: 'bump' | 'supplement') => Promise<void>
  onOpenSession: (sessionId: string | null) => void
  onCreateTaskFromText: (text: string) => void
  onToast: (text: string, tone?: 'info' | 'warn' | 'danger' | 'ok') => void
}

interface ContextMenuState {
  msg: TaskMessageRecord
  x: number
  y: number
}

export function ChatStream({
  task,
  api,
  messages,
  attachments = [],
  offlineMessages,
  specPrompts,
  nodes,
  nodesById,
  connectionState,
  compact = false,
  onUploadAttachment,
  onDeleteAttachment,
  onSend,
  onResolveSpecPrompt,
  onOpenSession,
  onCreateTaskFromText,
  onToast,
}: ChatStreamProps) {
  const [draft, setDraft] = useState('')
  const [mentionOpen, setMentionOpen] = useState(false)
  const [selectedTargets, setSelectedTargets] = useState<string[]>([])
  const [stagedAttIds, setStagedAttIds] = useState<string[]>([])
  const [showAttachTray, setShowAttachTray] = useState(false)
  const [replyTo, setReplyTo] = useState<TaskMessageRecord | null>(null)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const [multiMode, setMultiMode] = useState(false)
  const [multiSelected, setMultiSelected] = useState<Record<string, boolean>>({})
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)

  const composingRef = useRef(false)
  const longPressRef = useRef<number | null>(null)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const msgById = useMemo(() => {
    const map: Record<string, TaskMessageRecord | undefined> = {}
    for (const m of messages) map[m.id] = m
    return map
  }, [messages])

  const attById = useMemo(() => {
    const map: Record<string, TaskAttachmentRecord | undefined> = {}
    for (const a of attachments) map[a.id] = a
    return map
  }, [attachments])

  useEffect(() => {
    const el = feedRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, offlineMessages.length, specPrompts.length, task.id])

  useEffect(() => {
    setMenu(null)
    setMultiMode(false)
    setMultiSelected({})
    setReplyTo(null)
    setStagedAttIds([])
    setShowAttachTray(false)
  }, [task.id])

  const mentionCandidates = useMemo(
    () => [
      { id: 'all', name: '所有人', role: '广播给本任务全部协作节点' },
      ...nodes.map((n) => ({
        id: n.id,
        name: n.displayName,
        role: n.kind === 'dsh_local' ? '本机 DSH 会话' : '外部协作节点',
      })),
    ],
    [nodes],
  )

  const handleDraftChange = (val: string) => {
    setDraft(val)
    if (!composingRef.current && val.endsWith('@')) {
      setMentionOpen(true)
    } else if (!val.includes('@')) {
      setMentionOpen(false)
    }
  }

  const pickMention = (id: string, name: string) => {
    setSelectedTargets((prev) => (id === 'all' ? ['all'] : Array.from(new Set([...prev.filter((t) => t !== 'all'), id]))))
    setDraft((prev) => (prev.endsWith('@') ? `${prev}${name} ` : `${prev}@${name} `))
    setMentionOpen(false)
  }

  const submitDraft = async () => {
    const trimmed = draft.trim()
    if ((!trimmed && stagedAttIds.length === 0) || sending) return
    setSending(true)
    try {
      const ok = await onSend(trimmed || `[附件 ×${stagedAttIds.length}]`, {
        targetRecipients: selectedTargets,
        replyToMessageId: replyTo?.id ?? null,
        attachments: stagedAttIds,
      })
      if (ok) {
        setDraft('')
        setSelectedTargets([])
        setStagedAttIds([])
        setShowAttachTray(false)
        setReplyTo(null)
        setMentionOpen(false)
      }
    } finally {
      setSending(false)
    }
  }

  const openMenuAt = (msg: TaskMessageRecord, clientX: number, clientY: number) => {
    const hostRect = rootRef.current?.getBoundingClientRect()
    const relX = hostRect ? clientX - hostRect.left : clientX
    const relY = hostRect ? clientY - hostRect.top : clientY
    const maxW = hostRect ? Math.max(20, hostRect.width - 266) : 20
    const maxH = hostRect ? Math.max(20, hostRect.height - 138) : 20
    setMenu({
      msg,
      x: Math.max(8, Math.min(relX - 110, maxW)),
      y: Math.max(8, Math.min(relY - 12, maxH)),
    })
  }

  const speakMessage = (msg: TaskMessageRecord) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      onToast('当前浏览器不支持朗读', 'warn')
      return
    }
    if (speakingId === msg.id) {
      window.speechSynthesis.cancel()
      setSpeakingId(null)
      return
    }
    window.speechSynthesis.cancel()
    const utter = new SpeechSynthesisUtterance(msg.content)
    utter.lang = 'zh-CN'
    utter.onend = () => setSpeakingId(null)
    utter.onerror = () => setSpeakingId(null)
    setSpeakingId(msg.id)
    window.speechSynthesis.speak(utter)
  }

  const copyTextFallback = (text: string): boolean => {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    try {
      ta.select()
      return document.execCommand('copy')
    } finally {
      document.body.removeChild(ta)
    }
  }

  const copyText = async (text: string) => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
        onToast('已复制内容', 'ok')
        return
      }
      if (copyTextFallback(text)) {
        onToast('已复制内容', 'ok')
        return
      }
      onToast('复制失败，请手动选中', 'warn')
    } catch {
      try {
        if (copyTextFallback(text)) {
          onToast('已复制内容', 'ok')
          return
        }
      } catch {
        // Fall through to manual copy toast
      }
      onToast('复制失败，请手动选中', 'warn')
    }
  }

  const selectedMultiMessages = useMemo(
    () => messages.filter((m) => multiSelected[m.id]),
    [messages, multiSelected],
  )

  const renderMessageRow = (msg: TaskMessageRecord) => {
    if (msg.senderKind === 'system') {
      return (
        <div key={msg.id} className="tb-chat-sys">
          {msg.content} · {formatShortTime(msg.createdAt)}
        </div>
      )
    }
    const isMe = msg.senderKind === 'human'
    const avatar = mapSessionAvatar(msg.senderKind, msg.senderId, msg.senderSessionId, nodesById)
    const { summary, detail, isLong } = splitMessageSummary(msg.content)
    const expanded = Boolean(expandedIds[msg.id])
    const quoted = msg.replyToMessageId ? msgById[msg.replyToMessageId] : undefined
    const targetLabel =
      msg.targetRecipients.length > 0
        ? msg.targetRecipients
            .map((id) => (id === 'all' ? '@所有人' : `@${nodesById[id]?.displayName ?? id}`))
            .join(' ')
        : ''
    const isChecked = Boolean(multiSelected[msg.id])

    return (
      <div
        key={msg.id}
        className={`tb-msg-row-wrap${multiMode ? ' is-selectable' : ''}`}
        onClick={
          multiMode
            ? () => setMultiSelected((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
            : undefined
        }
      >
        {multiMode ? (
          <span className={`tb-multi-chk${isChecked ? ' checked' : ''}`}>
            {isChecked ? <CheckSvg /> : null}
          </span>
        ) : null}
        <div className={`tb-msg${isMe ? ' me' : ''}`} data-msg-id={msg.id}>
          <AvatarSquare
            info={avatar}
            clickable={!isMe}
            onClick={() => onOpenSession(msg.senderSessionId ?? null)}
          />
          <div className="tb-msg-col">
            {!isMe ? (
              <span className="tb-msg-name">
                {avatar.label}
                {msg.senderSessionId ? ` · #${msg.senderSessionId.slice(-6)}` : ''} ·{' '}
                {formatShortTime(msg.createdAt)}
              </span>
            ) : null}
            <div className="tb-bubble-wrap">
              <div
                className="tb-bubble"
                onContextMenu={(e) => {
                  e.preventDefault()
                  openMenuAt(msg, e.clientX, e.clientY)
                }}
                onPointerDown={(e) => {
                  if (e.pointerType !== 'touch' || multiMode) return
                  const cx = e.clientX
                  const cy = e.clientY
                  longPressRef.current = window.setTimeout(() => {
                    openMenuAt(msg, cx, cy)
                  }, 480)
                }}
                onPointerUp={() => {
                  if (longPressRef.current !== null) {
                    window.clearTimeout(longPressRef.current)
                    longPressRef.current = null
                  }
                }}
                onPointerCancel={() => {
                  if (longPressRef.current !== null) {
                    window.clearTimeout(longPressRef.current)
                    longPressRef.current = null
                  }
                }}
              >
                {summary ? <div className="tb-msg-sum">{summary}</div> : null}
                <div
                  className={`tb-msg-detail${isLong && !expanded ? ' clamped' : ''}`}
                  style={isLong && !expanded ? { maxHeight: '78px' } : undefined}
                >
                  {detail}
                </div>
                {msg.attachments.length > 0 ? (
                  <div className="tb-att-gallery" style={{ marginTop: 6 }}>
                    {msg.attachments.map((attRef, idx) => {
                      const rec = attById[attRef]
                      if (rec && rec.mimeType.startsWith('image/')) {
                        return (
                          <a
                            key={`${msg.id}_a_${idx}`}
                            href={api.getAttachmentUrl(task.id, rec.id, 'raw')}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tb-att-thumb-link"
                            title={rec.originalName}
                          >
                            <img
                              src={api.getAttachmentUrl(task.id, rec.id, 'thumb')}
                              alt={rec.originalName}
                              className="tb-att-thumb"
                              loading="lazy"
                            />
                          </a>
                        )
                      }
                      if (rec) {
                        return (
                          <a
                            key={`${msg.id}_a_${idx}`}
                            href={api.getAttachmentUrl(task.id, rec.id, 'raw')}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tb-attach"
                          >
                            {rec.originalName}
                          </a>
                        )
                      }
                      return (
                        <span key={`${msg.id}_a_${idx}`} className="tb-attach">
                          {attRef}
                        </span>
                      )
                    })}
                  </div>
                ) : null}
                {isLong ? (
                  <div className="tb-bubble-foot">
                    <button
                      type="button"
                      className="tb-expand-link"
                      onClick={(e) => {
                        e.stopPropagation()
                        setExpandedIds((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                      }}
                    >
                      {expanded ? '收起' : '展开全文'}
                    </button>
                  </div>
                ) : null}
              </div>
              {!multiMode ? (
                <button
                  type="button"
                  className="tb-bubble-more"
                  aria-label="消息操作"
                  onClick={(e) => {
                    e.stopPropagation()
                    openMenuAt(msg, e.clientX, e.clientY)
                  }}
                >
                  <IconMore size={13} />
                </button>
              ) : null}
            </div>
            {quoted ? (
              <div className="tb-quote-ref">
                <strong>{quoted.senderKind === 'human' ? '我' : nodesById[quoted.senderId]?.displayName ?? quoted.senderId}：</strong>
                <span>{quoted.content}</span>
              </div>
            ) : null}
            {isMe ? (
              <span className="tb-msg-route">
                {targetLabel ? `${targetLabel} · ` : ''}
                {formatShortTime(msg.createdAt)}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className={compact ? 'tb-drawer-chat tb-m-wx-menu-host' : 'tb-m-view tb-m-wx-menu-host'}
    >
      {multiMode ? (
        <div className="tb-multi-strip">
          <span>已选 {selectedMultiMessages.length} 条</span>
          <button
            type="button"
            className="tb-btn tb-btn-sm tb-btn-ghost"
            onClick={() => {
              setMultiMode(false)
              setMultiSelected({})
            }}
          >
            取消
          </button>
        </div>
      ) : null}

      <div ref={feedRef} className="tb-room-feed">
        {messages.length === 0 && offlineMessages.length === 0 ? (
          <div className="tb-chat-hint">暂无协作对话，发句话或 @协作节点 开始沟通</div>
        ) : null}
        {messages.map(renderMessageRow)}
        {offlineMessages.map((q) => (
          <div key={q.localId} className="tb-msg me">
            <AvatarSquare info={{ label: '我', glyph: '我', toneCls: 'is-me', sessionKey: 'human' }} />
            <div className="tb-msg-col">
              <div className="tb-bubble">
                <div className="tb-msg-detail">{q.content}</div>
              </div>
              <span className="tb-offline-badge">待发送 · 重连后自动发出</span>
            </div>
          </div>
        ))}
        {specPrompts.map((sp) => (
          <div
            key={sp.localId}
            className={`tb-intent-card${sp.resolved ? ' is-resolved' : ''}`}
          >
            <span>
              {sp.resolved === 'bumped'
                ? '已升版改需求并作废旧运行。'
                : sp.resolved === 'supplement'
                  ? '已按补充说明处理，继续当前执行。'
                  : '检测到你可能想修改已锁定的需求，是否作废旧版本进度并升版？'}
            </span>
            {!sp.resolved ? (
              <div className="tb-intent-card-btns">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm tb-btn-primary"
                  disabled={connectionState !== 'connected'}
                  onClick={() => void onResolveSpecPrompt(sp.localId, 'bump')}
                >
                  作废并改需求
                </button>
                <button
                  type="button"
                  className="tb-btn tb-btn-sm"
                  onClick={() => void onResolveSpecPrompt(sp.localId, 'supplement')}
                >
                  只是补充，继续做
                </button>
              </div>
            ) : null}
          </div>
        ))}
      </div>

      {menu ? (
        <>
          <div className="tb-wx-pop-backdrop" onClick={() => setMenu(null)} />
          <div className="tb-wx-pop" style={{ left: `${menu.x}px`, top: `${menu.y}px` }}>
            <button
              type="button"
              className="tb-wx-pop-btn"
              onClick={() => {
                setReplyTo(menu.msg)
                setMenu(null)
              }}
            >
              引用
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              disabled={menu.msg.senderKind === 'human'}
              onClick={() => {
                const name = nodesById[menu.msg.senderId]?.displayName ?? menu.msg.senderId
                pickMention(menu.msg.senderId, name)
                setMenu(null)
              }}
            >
              追问TA
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              disabled={menu.msg.senderKind === 'human'}
              onClick={() => {
                onOpenSession(menu.msg.senderSessionId ?? null)
                setMenu(null)
              }}
            >
              执行过程
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              onClick={() => {
                speakMessage(menu.msg)
                setMenu(null)
              }}
            >
              {speakingId === menu.msg.id ? '停止' : '朗读'}
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              onClick={() => {
                void copyText(menu.msg.content)
                setMenu(null)
              }}
            >
              复制
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              onClick={() => {
                setDraft(`转发：「${menu.msg.content.slice(0, 60)}」`)
                setMentionOpen(true)
                setMenu(null)
              }}
            >
              转给AI
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              onClick={() => {
                onCreateTaskFromText(menu.msg.content.slice(0, 120))
                setMenu(null)
              }}
            >
              建新任务
            </button>
            <button
              type="button"
              className="tb-wx-pop-btn"
              onClick={() => {
                setMultiMode(true)
                setMultiSelected({ [menu.msg.id]: true })
                setMenu(null)
              }}
            >
              多选
            </button>
          </div>
        </>
      ) : null}

      {multiMode ? (
        <div className="tb-multi-bar">
          <button
            type="button"
            className="tb-multi-act"
            disabled={selectedMultiMessages.length === 0}
            onClick={() => {
              const merged = selectedMultiMessages.map((m) => `> ${m.content}`).join('\n')
              setDraft(`请综合以下信息：\n${merged}`)
              setMultiMode(false)
              setMultiSelected({})
              setMentionOpen(true)
            }}
          >
            转发给 AI
          </button>
          <button
            type="button"
            className="tb-multi-act"
            disabled={selectedMultiMessages.length === 0}
            onClick={() => {
              onToast(`已标记 ${selectedMultiMessages.length} 条进入记忆库归档`, 'ok')
              setMultiMode(false)
              setMultiSelected({})
            }}
          >
            存进记忆库
          </button>
          <button
            type="button"
            className="tb-multi-act"
            disabled={selectedMultiMessages.length === 0}
            onClick={() => {
              onCreateTaskFromText(selectedMultiMessages.map((m) => m.content).join('\n').slice(0, 200))
              setMultiMode(false)
              setMultiSelected({})
            }}
          >
            建新任务
          </button>
        </div>
      ) : (
        <div className="tb-composer-wrap">
          {mentionOpen ? (
            <div className="tb-mention-pop">
              <div className="tb-mention-pop-title">选择要通知的协作对象</div>
              {mentionCandidates.map((cand) => (
                <button
                  key={cand.id}
                  type="button"
                  className="tb-mention-opt"
                  onClick={() => pickMention(cand.id, cand.name)}
                >
                  <span className="tb-mention-opt-main">
                    <span className="tb-mention-opt-name">@{cand.name}</span>
                    <span className="tb-mention-opt-role">{cand.role}</span>
                  </span>
                </button>
              ))}
            </div>
          ) : null}
          {replyTo ? (
            <div className="tb-quote-draft">
              <span className="tb-quote-draft-txt">
                <strong>引用：</strong>
                {replyTo.content}
              </span>
              <button
                type="button"
                className="tb-quote-draft-x"
                aria-label="取消引用"
                onClick={() => setReplyTo(null)}
              >
                ×
              </button>
            </div>
          ) : null}
          {showAttachTray || stagedAttIds.length > 0 ? (
            <AttachmentUploader
              api={api}
              taskId={task.id}
              attachments={attachments}
              selectedIds={stagedAttIds}
              compact={true}
              disabled={connectionState !== 'connected'}
              onUploadFile={
                onUploadAttachment
                  ? async (file) => {
                      const res = await onUploadAttachment(file)
                      if (res.attachment) {
                        setStagedAttIds((prev) => Array.from(new Set([...prev, res.attachment!.id])))
                      }
                      return res
                    }
                  : undefined
              }
              onRemoveAttachment={
                onDeleteAttachment
                  ? async (attId) => {
                      const removed = await onDeleteAttachment(attId)
                      if (removed) setStagedAttIds((prev) => prev.filter((id) => id !== attId))
                      return removed
                    }
                  : undefined
              }
            />
          ) : null}
          <div className={`tb-composer${draft.trim() || stagedAttIds.length > 0 ? ' has-text' : ''}`}>
            <button
              type="button"
              className="tb-icon-round"
              title="@指定协作对象"
              aria-label="@指定协作对象"
              onClick={() => setMentionOpen((v) => !v)}
            >
              @
            </button>
            <input
              type="text"
              className="tb-room-input"
              value={draft}
              placeholder={
                connectionState === 'connected'
                  ? '发消息、传图或 @指定协作节点…'
                  : '断网中：消息将暂存本地，重连后发送'
              }
              onChange={(e) => handleDraftChange(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
              onKeyDown={(e) => {
                const isComposing =
                  composingRef.current || Boolean(e.nativeEvent.isComposing) || e.key === 'Process'
                if (e.key === 'Enter' && !e.shiftKey && !isComposing) {
                  e.preventDefault()
                  void submitDraft()
                }
              }}
            />
            <button
              type="button"
              className="tb-send-round tb-comp-send"
              disabled={sending}
              onClick={() => void submitDraft()}
            >
              发送
            </button>
            {!draft.trim() && stagedAttIds.length === 0 ? (
              <button
                type="button"
                className="tb-icon-round tb-comp-plus"
                title="上传图片或文本附件"
                aria-label="上传图片或文本附件"
                onClick={() => setShowAttachTray((v) => !v)}
              >
                +
              </button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}
