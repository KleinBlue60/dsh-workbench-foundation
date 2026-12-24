import React, { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  BOARD_ROWS,
  filterTasksByProjectAndQuery,
  formatUpdatedLabel,
  getDragBlockReason,
  getStageLabel,
  getTaskRowKey,
  isDragTransitionAllowed,
  isTaskGateBlocked,
  isTaskWaitingHuman,
  summarizePool,
} from '../domain-helpers.js'
import type { ActiveModal, DesktopRowKey, TaskRecord } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { DesktopDrawer } from './desktop-drawer.js'
import { IconBoard, IconPlus, IconSettings } from './icons.js'
import { BoardModalHost, LegendPopover, NodesPopover } from './modals.js'
import { TbPortal } from './portal.js'

interface DragState {
  task: TaskRecord
  fromRow: DesktopRowKey
  x: number
  y: number
  width: number
  offsetX: number
  offsetY: number
  hoverRow: DesktopRowKey | null
  returning: boolean
  originRect: { left: number; top: number }
}

export function DesktopBoard({ board }: { board: UseTaskBoardState }) {
  const [selectedProjectId, setSelectedProjectId] = useState<'all' | string>('all')
  const [query, setQuery] = useState('')
  const [onlyWaitingHuman, setOnlyWaitingHuman] = useState(false)
  const [openTray, setOpenTray] = useState<null | 'pr_open' | 'done' | 'cancelled'>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [nodesOpen, setNodesOpen] = useState(false)
  const [legendOpen, setLegendOpen] = useState(false)
  const [modal, setModal] = useState<ActiveModal>(null)
  const [drag, setDrag] = useState<DragState | null>(null)

  const dragCleanupRef = useRef<(() => void) | null>(null)
  const composingRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const boardWrapRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Partial<Record<DesktopRowKey, HTMLElement | null>>>({})
  const dragMovedRef = useRef(false)
  const dragStartRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  const activeProjects = useMemo(
    () => board.projects.filter((p) => p.status === 'active'),
    [board.projects],
  )
  const pool = useMemo(() => summarizePool(board.nodes), [board.nodes])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        searchInputRef.current?.focus()
      }
      if (e.key === 'Escape') {
        setNodesOpen(false)
        setLegendOpen(false)
        if (!modal) setSelectedTaskId(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [modal])

  const filteredTasks = useMemo(() => {
    const base = filterTasksByProjectAndQuery(
      board.tasks,
      board.projectsById,
      selectedProjectId,
      query,
    )
    return onlyWaitingHuman ? base.filter(isTaskWaitingHuman) : base
  }, [board.projectsById, board.tasks, onlyWaitingHuman, query, selectedProjectId])

  const selectedTask = useMemo(
    () => (selectedTaskId ? board.tasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [board.tasks, selectedTaskId],
  )

  const trayTasks = useMemo(
    () => (openTray ? filteredTasks.filter((t) => t.stage === openTray) : []),
    [filteredTasks, openTray],
  )

  const countByStage = (stage: 'pr_open' | 'done' | 'cancelled') =>
    filteredTasks.filter((t) => t.stage === stage).length

  const findHoverRow = (clientY: number): DesktopRowKey | null => {
    for (const meta of BOARD_ROWS) {
      const el = rowRefs.current[meta.key]
      if (!el) continue
      const r = el.getBoundingClientRect()
      if (clientY >= r.top && clientY <= r.bottom) return meta.key
    }
    return null
  }

  const startCardDrag = (e: ReactPointerEvent<HTMLDivElement>, task: TaskRecord, fromRow: DesktopRowKey) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    if (board.connectionState !== 'connected') {
      // Allow click to inspect cached card when offline; block drag mutations.
      setSelectedTaskId(task.id)
      return
    }
    dragCleanupRef.current?.()
    const rect = e.currentTarget.getBoundingClientRect()
    const originOffsetX = e.clientX - rect.left
    const originOffsetY = e.clientY - rect.top
    dragMovedRef.current = false
    dragStartRef.current = { x: e.clientX, y: e.clientY }
    let latestHoverRow: DesktopRowKey | null = fromRow
    let dragStarted = false

    // Attach pointer listeners synchronously so fast clicks never miss pointerup before useEffect runs.
    const onMove = (ev: PointerEvent) => {
      if (dragStartRef.current) {
        const dist = Math.hypot(
          ev.clientX - dragStartRef.current.x,
          ev.clientY - dragStartRef.current.y,
        )
        if (dist > 6) dragMovedRef.current = true
      }
      if (!dragMovedRef.current) return
      const wrap = boardWrapRef.current
      if (wrap) {
        const r = wrap.getBoundingClientRect()
        if (ev.clientY < r.top + 52) wrap.scrollTop -= 10
        else if (ev.clientY > r.bottom - 52) wrap.scrollTop += 10
      }
      const hoverRow = findHoverRow(ev.clientY)
      latestHoverRow = hoverRow
      if (!dragStarted) {
        dragStarted = true
        setDrag({
          task,
          fromRow,
          x: ev.clientX,
          y: ev.clientY,
          width: rect.width,
          offsetX: originOffsetX,
          offsetY: originOffsetY,
          hoverRow,
          returning: false,
          originRect: { left: rect.left, top: rect.top },
        })
      } else {
        setDrag((prev) => (prev ? { ...prev, x: ev.clientX, y: ev.clientY, hoverRow } : null))
      }
    }

    const onCancel = () => {
      cleanup()
      setDrag(null)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      dragCleanupRef.current = null
    }

    const onUp = () => {
      cleanup()
      if (!dragMovedRef.current) {
        setDrag(null)
        setSelectedTaskId(task.id)
        return
      }
      const toRow = latestHoverRow
      if (!toRow || toRow === fromRow) {
        setDrag((prev) => (prev ? { ...prev, returning: true } : null))
        window.setTimeout(() => setDrag(null), 190)
        return
      }
      const allowed = isDragTransitionAllowed(task, fromRow, toRow)
      if (!allowed) {
        const reason = getDragBlockReason(task, fromRow, toRow)
        board.showToast(reason || '不支持直接跳关', 'warn')
        board.triggerShake(task.id)
        setDrag((prev) => (prev ? { ...prev, returning: true } : null))
        window.setTimeout(() => setDrag(null), 190)
        return
      }
      setDrag(null)
      if (toRow === 'confirm') {
        void board.bumpSpec(task.id, 'dragged_to_confirm', undefined, true)
      } else if (toRow === 'developing') {
        if (fromRow === 'confirm' && task.specVersion < 1) {
          void board.lockSpec(task.id, task.summary || task.title, true)
        } else {
          void board.transitionStage(task.id, 'developing', 'drag_move')
        }
      }
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const renderCardFace = (task: TaskRecord, rowKey: DesktopRowKey, isClone = false) => {
    const project = board.projectsById[task.projectId]
    const isGhost = task.stage === 'queued'
    const gateBlocked = isTaskGateBlocked(task, board.gatesByTask)
    const isStopped = Boolean(task.stoppedReason)
    const faceCls = [
      'tb-card-face',
      isGhost ? 'is-ghost' : '',
      selectedTaskId === task.id && !isClone ? 'selected' : '',
      isStopped ? 'stopped' : '',
      gateBlocked ? 'danger-edge' : '',
      drag?.task.id === task.id && !isClone ? 'is-origin' : '',
      board.justArrivedTaskId === task.id && !isClone ? 'just-arrived' : '',
      board.justShookTaskId === task.id && !isClone ? 'just-shook' : '',
      `tb-stage-${rowKey === 'verifying' ? 'verify' : rowKey}`,
    ]
      .filter(Boolean)
      .join(' ')

    const dotCls = isStopped
      ? 'tb-dot tb-dot-warn'
      : gateBlocked
        ? 'tb-dot tb-dot-danger'
        : isGhost
          ? 'tb-dot tb-dot-dev tb-dot-hollow'
          : rowKey === 'confirm'
            ? 'tb-dot tb-dot-confirm tb-dot-pulse'
            : rowKey === 'developing'
              ? 'tb-dot tb-dot-dev'
              : rowKey === 'verifying'
                ? 'tb-dot tb-dot-verify'
                : 'tb-dot tb-dot-test'

    return (
      <div className={faceCls}>
        <div className="tb-card-band">
          <span className={`tb-card-stage${isStopped ? ' is-warn' : gateBlocked ? ' is-danger' : ''}`}>
            <span className={dotCls} />
            {isStopped
              ? '节点离线停线'
              : gateBlocked
                ? '防作弊拦截'
                : task.paused
                  ? '已手动暂停'
                  : getStageLabel(task.stage)}
          </span>
          <span className="tb-card-id">v{task.specVersion}</span>
        </div>
        <div className="tb-card-body">
          <div className="tb-card-title">{task.title}</div>
          <div className="tb-card-sub">
            {task.summary || (project ? project.name : '')}
          </div>
        </div>
        <div className="tb-card-foot">
          <span>
            {project?.name ?? ''} · {formatUpdatedLabel(task.updatedAt)}
          </span>
          {(task.stage === 'developing' || task.stage === 'verifying') && !task.paused && !isStopped ? (
            <span className="tb-mini-bar">
              <i style={{ width: task.stage === 'verifying' ? '76%' : '48%' }} />
            </span>
          ) : task.deviceTestTarget === 'pc_only' ? (
            <span className="tb-pill">仅电脑</span>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="tb-desktop">
      {/* Top System Bar (Global settings & status ONLY) */}
      <header className="tb-topbar">
        <div className="tb-brand">
          <span className="tb-brand-mark">
            <IconBoard size={14} />
          </span>
          <span className="tb-brand-title">任务看板</span>
          <span
            className={`tb-conn-dot${
              board.connectionState === 'reconnecting'
                ? ' is-reconnecting'
                : board.connectionState === 'offline'
                  ? ' is-offline'
                  : ''
            }`}
            title={
              board.connectionState === 'connected'
                ? '实时事件流已连接'
                : board.connectionState === 'reconnecting'
                  ? '正在重连…'
                  : '当前离线'
            }
          />
        </div>
        <div className="tb-topbar-right">
          <button
            type="button"
            className={`tb-cap-btn${pool.hasError ? ' is-err' : pool.hasWarn ? ' is-warn' : ''}`}
            onClick={() => setNodesOpen((v) => !v)}
          >
            AI 助手 {pool.ready}/{pool.total} 在线{pool.missingLabel}
          </button>
          <button
            type="button"
            className="tb-btn tb-btn-sm"
            onClick={() => setModal({ kind: 'settings' })}
          >
            <IconSettings size={14} />
            设置
          </button>
        </div>
      </header>

      {/* Task Workspace Toolbar BELOW header */}
      <div className="tb-toolbar">
        <div className="tb-proj-tabs">
          <button
            type="button"
            className={`tb-tab${selectedProjectId === 'all' ? ' active' : ''}`}
            onClick={() => setSelectedProjectId('all')}
          >
            全部
          </button>
          {activeProjects.map((proj) => (
            <button
              key={proj.id}
              type="button"
              className={`tb-tab${selectedProjectId === proj.id ? ' active' : ''}`}
              onClick={() => setSelectedProjectId(proj.id)}
              onContextMenu={(e) => {
                e.preventDefault()
                const activeCount = board.tasks.filter(
                  (t) => t.projectId === proj.id && t.stage !== 'done' && t.stage !== 'cancelled',
                ).length
                setModal({ kind: 'remove-project', project: proj, activeCount })
              }}
              title={`${proj.rootPath}（右键移除项目绑定）`}
            >
              {proj.name}
            </button>
          ))}
          <button
            type="button"
            className="tb-chip-btn"
            disabled={board.connectionState !== 'connected'}
            onClick={() => setModal({ kind: 'add-project' })}
          >
            <IconPlus size={12} /> 添加项目
          </button>
        </div>

        <div className="tb-toolbar-right">
          <button
            type="button"
            className={`tb-chip-btn${onlyWaitingHuman ? ' active' : ''}`}
            onClick={() => setOnlyWaitingHuman((v) => !v)}
          >
            待你处理
          </button>
          <div className="tb-search-wrap">
            <input
              ref={searchInputRef}
              type="text"
              className="tb-search"
              value={query}
              placeholder="搜索 (Ctrl+K)"
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
            />
            {query ? (
              <button
                type="button"
                className="tb-search-clear"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
              >
                ×
              </button>
            ) : null}
          </div>
          <div className="tb-seg">
            <button
              type="button"
              className={board.prefs.deckMode === 'deck' ? 'active' : ''}
              onClick={() => board.updatePrefs({ deckMode: 'deck' })}
            >
              叠放
            </button>
            <button
              type="button"
              className={board.prefs.deckMode === 'flat' ? 'active' : ''}
              onClick={() => board.updatePrefs({ deckMode: 'flat' })}
            >
              平铺
            </button>
          </div>
          <button
            type="button"
            className={`tb-chip-btn${openTray === 'pr_open' ? ' active' : ''}`}
            onClick={() => setOpenTray((v) => (v === 'pr_open' ? null : 'pr_open'))}
          >
            等待合并 {countByStage('pr_open')}
          </button>
          <button
            type="button"
            className={`tb-chip-btn${openTray === 'done' ? ' active' : ''}`}
            onClick={() => setOpenTray((v) => (v === 'done' ? null : 'done'))}
          >
            已完成 {countByStage('done')}
          </button>
          <button
            type="button"
            className={`tb-chip-btn${openTray === 'cancelled' ? ' active' : ''}`}
            onClick={() => setOpenTray((v) => (v === 'cancelled' ? null : 'cancelled'))}
          >
            已取消 {countByStage('cancelled')}
          </button>
          <button
            type="button"
            className="tb-btn tb-btn-icon"
            title="图例"
            aria-label="图例"
            onClick={() => setLegendOpen((v) => !v)}
          >
            ?
          </button>
          <button
            type="button"
            className="tb-btn tb-btn-primary tb-btn-sm"
            disabled={activeProjects.length === 0 || board.connectionState !== 'connected'}
            onClick={() =>
              setModal({
                kind: 'create-task',
                defaultProjectId: selectedProjectId === 'all' ? activeProjects[0]?.id : selectedProjectId,
              })
            }
          >
            <IconPlus size={13} /> 提新需求
          </button>
        </div>
      </div>

      {board.connectionState !== 'connected' ? (
        <div className="tb-env-banner">
          <span>
            {board.connectionState === 'offline'
              ? '当前处于离线模式：仅可浏览缓存与暂存留言，修改操作已禁用。'
              : '正在重连本机 DSH 控制面…'}
          </span>
          <button type="button" className="tb-btn tb-btn-sm" onClick={() => void board.refreshAll()}>
            重试连接
          </button>
        </div>
      ) : null}

      <div
        ref={boardWrapRef}
        className={`tb-board-wrap${selectedTask ? ' depth-back' : ''}`}
      >
        {activeProjects.length === 0 && !board.loading ? (
          <section className="tb-onboard">
            <div>
              <h1>开始使用任务看板</h1>
              <p>先配置 AI 助手池与并发上限，再绑定第一个独立项目文件夹。</p>
            </div>
            <div className="tb-onboard-grid">
              <div className="tb-surface-card">
                <span className="tb-step-num">1</span>
                <strong>配置 AI 助手与同时干活数</strong>
                <span className="tb-approach-desc">
                  当前已就绪 {pool.ready}/{pool.total} 个节点；点开可查看 5 态并自定义并发上限。
                </span>
                <button type="button" className="tb-btn" onClick={() => setNodesOpen(true)}>
                  打开 AI 助手池
                </button>
              </div>
              <div className="tb-surface-card">
                <span className="tb-step-num">2</span>
                <strong>绑定第一个独立项目文件夹</strong>
                <span className="tb-approach-desc">
                  不强建总目录；每个项目独立绑定路径并自动探测 Git / 脏改动状态。
                </span>
                <button
                  type="button"
                  className="tb-btn tb-btn-primary"
                  disabled={board.connectionState !== 'connected'}
                  onClick={() => setModal({ kind: 'add-project' })}
                >
                  添加项目文件夹
                </button>
              </div>
            </div>
          </section>
        ) : (
          <>
            {openTray ? (
              <div className="tb-tray-drawer">
                <div className="tb-row-between" style={{ marginBottom: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>{getStageLabel(openTray)}（{trayTasks.length}）</strong>
                  <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={() => setOpenTray(null)}>
                    收起
                  </button>
                </div>
                {trayTasks.length === 0 ? (
                  <div className="tb-acc-summary">暂无任务</div>
                ) : (
                  <div className="tb-tray-grid">
                    {trayTasks.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="tb-tray-card"
                        onClick={() => setSelectedTaskId(t.id)}
                      >
                        <strong style={{ fontSize: 13 }}>{t.title}</strong>
                        <span className="tb-acc-summary">
                          {board.projectsById[t.projectId]?.name ?? ''} · {formatUpdatedLabel(t.updatedAt)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            <div className="tb-rows">
              {BOARD_ROWS.map((rowMeta) => {
                const rowTasks = filteredTasks.filter((t) => getTaskRowKey(t) === rowMeta.key)
                const isHover = drag?.hoverRow === rowMeta.key && drag.fromRow !== rowMeta.key
                const allowDrop =
                  isHover && drag ? isDragTransitionAllowed(drag.task, drag.fromRow, rowMeta.key) : false
                const blockReason =
                  isHover && drag && !allowDrop
                    ? getDragBlockReason(drag.task, drag.fromRow, rowMeta.key)
                    : ''

                return (
                  <section
                    key={rowMeta.key}
                    ref={(el) => {
                      rowRefs.current[rowMeta.key] = el
                    }}
                    data-row-key={rowMeta.key}
                    className={`tb-row${rowMeta.key === 'developing' || rowMeta.key === 'verifying' ? ' is-ai' : ''}${
                      isHover ? (allowDrop ? ' drop-allow' : ' drop-blocked') : ''
                    }`}
                  >
                    <div className="tb-row-head">
                      <span className="tb-row-title-line">
                        <span className={`tb-dot ${rowMeta.dotCls}`} />
                        <span className="tb-row-title">{rowMeta.label}</span>
                        <span className="tb-row-count">{rowTasks.length}</span>
                      </span>
                      <span className="tb-row-cue">
                        {isHover ? (allowDrop ? '松开流转至此阶段' : blockReason) : ''}
                      </span>
                    </div>
                    <div
                      className={`tb-deck-row${board.prefs.deckMode === 'flat' ? ' is-flat' : ' is-deck'}${
                        rowTasks.length === 0 ? ' is-empty' : ''
                      }${drag ? ' is-dragging' : ''}`}
                    >
                      {rowTasks.length === 0 ? (
                        <div className="tb-row-empty">{rowMeta.emptyHint}</div>
                      ) : (
                        rowTasks.map((task, idx) => (
                          <div
                            key={task.id}
                            className="tb-card-slot"
                            role="button"
                            tabIndex={0}
                            style={{ zIndex: idx + 1 }}
                            data-task-id={task.id}
                            onPointerDown={(e) => startCardDrag(e, task, rowMeta.key)}
                            onClick={() => {
                              if (!dragMovedRef.current) setSelectedTaskId(task.id)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                setSelectedTaskId(task.id)
                              }
                            }}
                          >
                            {renderCardFace(task, rowMeta.key)}
                          </div>
                        ))
                      )}
                    </div>
                  </section>
                )
              })}
            </div>
          </>
        )}
      </div>

      {/* Floating drag clone inside portal (outside depth-back transform!) */}
      {drag ? (
        <TbPortal reducedMotion={board.prefs.reducedMotion}>
          <div
            className={`tb-drag-clone${
              drag.hoverRow &&
              drag.hoverRow !== drag.fromRow &&
              !isDragTransitionAllowed(drag.task, drag.fromRow, drag.hoverRow)
                ? ' is-blocked'
                : ''
            }${drag.returning ? ' is-returning' : ''}`}
            style={{
              width: `${drag.width}px`,
              left: 0,
              top: 0,
              transform: drag.returning
                ? `translate3d(${drag.originRect.left}px, ${drag.originRect.top}px, 0) scale(1)`
                : `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0) scale(1.03)`,
            }}
          >
            {renderCardFace(drag.task, drag.fromRow, true)}
          </div>
        </TbPortal>
      ) : null}

      {nodesOpen ? <NodesPopover board={board} onClose={() => setNodesOpen(false)} /> : null}
      {legendOpen ? (
        <LegendPopover reducedMotion={board.prefs.reducedMotion} onClose={() => setLegendOpen(false)} />
      ) : null}
      {selectedTask ? (
        <DesktopDrawer
          task={selectedTask}
          board={board}
          onClose={() => setSelectedTaskId(null)}
          onOpenModal={(nextModal) => setModal(nextModal)}
        />
      ) : null}
      <BoardModalHost
        modal={modal}
        board={board}
        activeProjects={activeProjects}
        onClose={() => setModal(null)}
      />
    </div>
  )
}
