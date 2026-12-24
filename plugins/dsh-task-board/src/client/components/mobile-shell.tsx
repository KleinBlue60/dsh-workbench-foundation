import React, { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  formatUpdatedLabel,
  getDragBlockReason,
  getStageLabel,
  getTaskRowKey,
  isDragTransitionAllowed,
  isMutationBlockedOffline,
  isTaskAbnormal,
  isTaskGateBlocked,
  isTaskWaitingHuman,
} from '../domain-helpers.js'
import type { ActiveModal, DesktopRowKey, MobileRouteState, TaskRecord } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconFolder,
  IconGrip,
  IconMonitor,
  IconPlus,
  IconSettings,
  IconTodo,
} from './icons.js'
import { MobileSettingsRoot, MobileSettingsSubpage } from './mobile-settings.js'
import { MobileTaskPage } from './mobile-task-page.js'
import { BoardModalHost } from './modals.js'
import { TbPortal } from './portal.js'

interface MobileDrag {
  task: TaskRecord
  fromRow: DesktopRowKey
  x: number
  y: number
  width: number
  hoverRow: DesktopRowKey | null
}

export function MobileShell({
  board,
  fullBleed,
}: {
  board: UseTaskBoardState
  fullBleed: boolean
}) {
  const [route, setRoute] = useState<MobileRouteState>({
    tab: 'projects',
    projectId: null,
    taskId: null,
    taskTab: 'chat',
    sessionOpen: false,
    sessionFocusId: null,
    settingsPage: null,
  })
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [modal, setModal] = useState<ActiveModal>(null)
  const [folded, setFolded] = useState<Record<string, boolean>>({
    pr_open: true,
    done: true,
    cancelled: true,
  })
  const [drag, setDrag] = useState<MobileDrag | null>(null)
  const secRefs = useRef<Record<string, HTMLElement | null>>({})

  const activeProjects = useMemo(
    () => board.projects.filter((p) => p.status === 'active'),
    [board.projects],
  )
  const validTasks = useMemo(
    // §5.4 Rule 4: Exclude orphan tasks whose project was removed/missing
    () => board.tasks.filter((t) => board.projectsById[t.projectId]?.status === 'active'),
    [board.projectsById, board.tasks],
  )
  const offline = isMutationBlockedOffline(board.connectionState)

  const todoAbnormal = useMemo(
    () =>
      validTasks.filter(
        (t) => t.stage !== 'done' && t.stage !== 'cancelled' && isTaskAbnormal(t, board.gatesByTask),
      ),
    [board.gatesByTask, validTasks],
  )
  const todoTesting = useMemo(
    () => validTasks.filter((t) => t.stage === 'testing' && !isTaskAbnormal(t, board.gatesByTask)),
    [board.gatesByTask, validTasks],
  )
  const todoConfirm = useMemo(
    () => validTasks.filter((t) => t.stage === 'confirm' && !isTaskAbnormal(t, board.gatesByTask)),
    [board.gatesByTask, validTasks],
  )
  const todoBadgeCount = todoAbnormal.length + todoTesting.length + todoConfirm.length

  const isPrimaryTab = !route.projectId && !route.taskId && !route.settingsPage
  const currentProject = route.projectId ? board.projectsById[route.projectId] ?? null : null
  const currentTask = route.taskId ? board.tasks.find((t) => t.id === route.taskId) ?? null : null

  const openTask = (task: TaskRecord, tab: 'chat' | 'work' = 'work') => {
    setRoute((r) => ({
      ...r,
      taskId: task.id,
      taskTab: tab,
      sessionOpen: false,
      sessionFocusId: null,
    }))
  }

  const toggleFold = (key: string) => {
    setFolded((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const startMobileDrag = (
    e: ReactPointerEvent<HTMLButtonElement>,
    task: TaskRecord,
    fromRow: DesktopRowKey,
  ) => {
    e.stopPropagation()
    if (offline) {
      board.showToast('断网中，暂不支持拖拽流转', 'warn')
      return
    }
    const cardEl = e.currentTarget.closest('.tb-m-task-card') as HTMLElement | null
    const rect = cardEl?.getBoundingClientRect()
    const initDrag: MobileDrag = {
      task,
      fromRow,
      x: e.clientX,
      y: e.clientY,
      width: rect?.width ?? 320,
      hoverRow: fromRow,
    }
    setDrag(initDrag)

    const onMove = (ev: PointerEvent) => {
      let hover: DesktopRowKey | null = null
      for (const rk of ['confirm', 'developing', 'verifying', 'testing'] as const) {
        const el = secRefs.current[rk]
        if (!el) continue
        const r = el.getBoundingClientRect()
        if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
          hover = rk
          break
        }
      }
      setDrag((prev) => (prev ? { ...prev, x: ev.clientX, y: ev.clientY, hoverRow: hover } : null))
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      setDrag((cur) => {
        if (!cur) return null
        if (cur.hoverRow && cur.hoverRow !== cur.fromRow) {
          if (!isDragTransitionAllowed(cur.task, cur.fromRow, cur.hoverRow)) {
            board.showToast(getDragBlockReason(cur.task, cur.fromRow, cur.hoverRow), 'warn')
            board.triggerShake(cur.task.id)
          } else if (cur.hoverRow === 'confirm') {
            void board.bumpSpec(cur.task.id, 'mobile_drag_confirm', undefined, true)
          } else if (cur.hoverRow === 'developing') {
            if (cur.fromRow === 'confirm') {
              void board.lockSpec(
                cur.task.id,
                cur.task.lockedSpecText || cur.task.summary || cur.task.title,
                true,
              )
            } else {
              void board.transitionStage(cur.task.id, 'developing', 'mobile_drag_move')
            }
          }
        }
        return null
      })
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const renderMiniTaskCard = (task: TaskRecord, targetTab: 'chat' | 'work') => {
    const isWarn = Boolean(task.stoppedReason)
    const isDanger = isTaskGateBlocked(task, board.gatesByTask)
    const projName = board.projectsById[task.projectId]?.name ?? ''
    return (
      <button
        key={task.id}
        type="button"
        className={`tb-m-mini-card${isWarn ? ' is-warn' : ''}${isDanger ? ' is-danger' : ''}`}
        onClick={() => openTask(task, targetTab)}
      >
        <div className="tb-m-mini-top">
          <span className="tb-m-mini-meta">
            <span className={`tb-dot${isWarn ? ' tb-dot-warn' : isDanger ? ' tb-dot-danger' : ''}`} />
            {isWarn ? '停线' : isDanger ? '拦截' : getStageLabel(task.stage)} · {projName}
          </span>
          <span className="tb-m-mini-right">
            {task.deviceTestTarget === 'pc_only' ? (
              <span className="tb-pill">
                <IconMonitor size={11} /> 回电脑试
              </span>
            ) : null}
            <span className="tb-m-mini-meta">{formatUpdatedLabel(task.updatedAt)}</span>
          </span>
        </div>
        <div className="tb-m-mini-title">{task.title}</div>
      </button>
    )
  }

  const renderProjectStageSection = (
    key: string,
    title: string,
    list: TaskRecord[],
    dragRowKey?: DesktopRowKey,
  ) => {
    const isFolded = Boolean(folded[key])
    const isDropTarget = drag && dragRowKey && drag.hoverRow === dragRowKey && drag.fromRow !== dragRowKey
    const allow = isDropTarget && drag && dragRowKey ? isDragTransitionAllowed(drag.task, drag.fromRow, dragRowKey) : false

    return (
      <div
        key={key}
        ref={(el) => {
          if (dragRowKey) secRefs.current[dragRowKey] = el
        }}
        className={`tb-m-sec${isDropTarget ? (allow ? ' m-drop-allow' : ' m-drop-blocked') : ''}`}
      >
        {list.length === 0 ? (
          <div className="tb-m-sec-head is-static">
            <span className="tb-m-sec-l">{title}</span>
            <span className="tb-m-sec-r">0</span>
          </div>
        ) : (
          <button type="button" className="tb-m-sec-head" onClick={() => toggleFold(key)}>
            <span className="tb-m-sec-l">
              <span className="tb-m-sec-chev"><IconChevronDown folded={isFolded} /></span>
              {title}
            </span>
            <span className="tb-m-sec-r">{list.length}</span>
          </button>
        )}
        {list.length > 0 && !isFolded ? (
          <div className="tb-m-sec-body is-cards">
            {list.map((task) => {
              const rowKey = getTaskRowKey(task)
              const isGhost = task.stage === 'queued'
              const isWarn = Boolean(task.stoppedReason)
              const isDanger = isTaskGateBlocked(task, board.gatesByTask)
              return (
                <div
                  key={task.id}
                  className={`tb-m-task-card${isGhost ? ' is-ghost' : ''}${isWarn ? ' is-stopped' : ''}${isDanger ? ' is-danger' : ''}${drag?.task.id === task.id ? ' is-origin' : ''}`}
                  data-task-id={task.id}
                >
                  {/* Whole card clickable; isolated drag grip prevents dead zones */}
                  <div className="tb-m-card-main" role="button" tabIndex={0} onClick={() => openTask(task, 'work')}>
                    <div className="tb-m-card-top">
                      <span className={`tb-m-card-stage${isWarn ? ' is-warn' : isDanger ? ' is-danger' : ''}`}>
                        {isWarn ? '停线提醒' : isDanger ? '防作弊拦截' : task.paused ? '已暂停' : getStageLabel(task.stage)}
                      </span>
                      <span className="tb-m-mini-right">
                        <span>{formatUpdatedLabel(task.updatedAt)}</span>
                        {rowKey ? (
                          <button
                            type="button"
                            className="tb-m-card-grip"
                            aria-label="拖拽调整阶段"
                            onClick={(e) => e.stopPropagation()}
                            onPointerDown={(e) => startMobileDrag(e, task, rowKey)}
                          >
                            <IconGrip size={13} />
                          </button>
                        ) : null}
                      </span>
                    </div>
                    <div className="tb-m-card-title">{task.title}</div>
                    {task.summary ? <div className="tb-m-card-sub">{task.summary}</div> : null}
                  </div>
                </div>
              )
            })}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className={fullBleed ? 'tb-m-mobile-full' : ''} style={{ height: '100%' }}>
      <div className="tb-mobile-stage">
        <div className="tb-phone">
          <div className={`tb-phone-screen${modal ? ' is-depth-back' : ''}`}>
            {/* §5.4 Rule 3: Consistent offline/reconnecting banner */}
            {board.connectionState !== 'connected' ? (
              <div className="tb-iroh-bar">
                <span className="tb-iroh-bar-msg">
                  <span
                    className={`tb-conn-dot${
                      board.connectionState === 'reconnecting' ? ' is-reconnecting' : ' is-offline'
                    }`}
                  />
                  {board.connectionState === 'offline'
                    ? '已断网：可看缓存与暂存留言，写操作已禁用'
                    : '正在重连电脑…'}
                </span>
                <button type="button" className="tb-btn tb-btn-sm" onClick={() => void board.refreshAll()}>
                  重连
                </button>
              </div>
            ) : null}

            {/* Level 3: Task Full Page */}
            {currentTask ? (
              <MobileTaskPage
                task={currentTask}
                board={board}
                activeTab={route.taskTab}
                sessionOpen={route.sessionOpen}
                sessionFocusId={route.sessionFocusId}
                onChangeTab={(tab) => setRoute((r) => ({ ...r, taskTab: tab }))}
                onBack={() => setRoute((r) => ({ ...r, taskId: null, sessionOpen: false }))}
                onOpenSession={(sid) =>
                  setRoute((r) => ({ ...r, sessionOpen: true, sessionFocusId: sid }))
                }
                onCloseSession={() => setRoute((r) => ({ ...r, sessionOpen: false }))}
                onOpenModal={setModal}
              />
            ) : route.settingsPage ? (
              <MobileSettingsSubpage
                page={route.settingsPage}
                board={board}
                onBack={() => setRoute((r) => ({ ...r, settingsPage: null }))}
                onOpenModal={setModal}
              />
            ) : currentProject ? (
              /* Level 2: Project Tasks List (NO bottom tabbar) */
              <div className="tb-m-view anim-push">
                <header className="tb-phone-head">
                  <div className="tb-phone-head-left">
                    <button
                      type="button"
                      className="tb-phone-back"
                      onClick={() => setRoute((r) => ({ ...r, projectId: null }))}
                    >
                      <IconChevronLeft size={16} />
                      项目
                    </button>
                    <span className="tb-phone-title is-sub">{currentProject.name}</span>
                  </div>
                  <div className="tb-phone-head-actions">
                    <button
                      type="button"
                      className="tb-head-plus"
                      aria-label="提新需求"
                      disabled={offline}
                      onClick={() =>
                        setModal({ kind: 'create-task', defaultProjectId: currentProject.id })
                      }
                    >
                      <IconPlus size={19} />
                    </button>
                  </div>
                </header>
                <div className="tb-phone-body">
                  {(() => {
                    const pTasks = validTasks.filter((t) => t.projectId === currentProject.id)
                    const abn = pTasks.filter(
                      (t) =>
                        t.stage !== 'done' &&
                        t.stage !== 'cancelled' &&
                        isTaskAbnormal(t, board.gatesByTask),
                    )
                    return (
                      <>
                        {abn.length > 0 ? renderProjectStageSection('abn', '异常与暂停', abn) : null}
                        {renderProjectStageSection(
                          'confirm',
                          '等你确认',
                          pTasks.filter((t) => t.stage === 'confirm' && !isTaskAbnormal(t, board.gatesByTask)),
                          'confirm',
                        )}
                        {renderProjectStageSection(
                          'developing',
                          'AI 正在做',
                          pTasks.filter(
                            (t) =>
                              (t.stage === 'queued' || t.stage === 'developing') &&
                              !isTaskAbnormal(t, board.gatesByTask),
                          ),
                          'developing',
                        )}
                        {renderProjectStageSection(
                          'verifying',
                          '自动检查中',
                          pTasks.filter((t) => t.stage === 'verifying' && !isTaskAbnormal(t, board.gatesByTask)),
                          'verifying',
                        )}
                        {renderProjectStageSection(
                          'testing',
                          '等你试用',
                          pTasks.filter((t) => t.stage === 'testing' && !isTaskAbnormal(t, board.gatesByTask)),
                          'testing',
                        )}
                      </>
                    )
                  })()}
                </div>
              </div>
            ) : route.tab === 'projects' ? (
              /* Level 1: Projects Home */
              <div className="tb-m-view anim-tab" style={{ position: 'relative' }}>
                <header className="tb-phone-head">
                  <div className="tb-phone-head-left">
                    <span className="tb-phone-title">项目</span>
                  </div>
                  <div className="tb-phone-head-actions">
                    <button
                      type="button"
                      className="tb-head-plus"
                      aria-label="添加或提需求"
                      onClick={() => setPlusMenuOpen((v) => !v)}
                    >
                      <IconPlus size={20} />
                    </button>
                  </div>
                </header>
                {plusMenuOpen ? (
                  <>
                    <div className="tb-plus-backdrop" onClick={() => setPlusMenuOpen(false)} />
                    <div className="tb-plus-menu">
                      <button
                        type="button"
                        className="tb-plus-item"
                        disabled={offline || activeProjects.length === 0}
                        onClick={() => {
                          setPlusMenuOpen(false)
                          setModal({ kind: 'create-task', defaultProjectId: activeProjects[0]?.id })
                        }}
                      >
                        提新需求
                      </button>
                      <button
                        type="button"
                        className="tb-plus-item"
                        disabled={offline}
                        onClick={() => {
                          setPlusMenuOpen(false)
                          setModal({ kind: 'add-project' })
                        }}
                      >
                        添加项目文件夹
                      </button>
                    </div>
                  </>
                ) : null}
                <div className="tb-phone-body">
                  <div className="tb-wx-label"><span>我的项目</span></div>
                  <div className="tb-m-card-stack">
                    {activeProjects.length === 0 ? (
                      <div className="tb-m-mini-card is-static">点击右上角 + 添加第一个项目</div>
                    ) : (
                      activeProjects.map((proj) => {
                        const pTasks = validTasks.filter(
                          (t) => t.projectId === proj.id && t.stage !== 'done' && t.stage !== 'cancelled',
                        )
                        const hasHuman = pTasks.some(isTaskWaitingHuman)
                        return (
                          <button
                            key={proj.id}
                            type="button"
                            className="tb-m-proj-card"
                            onClick={() => setRoute((r) => ({ ...r, projectId: proj.id }))}
                          >
                            <span className={`tb-m-proj-ico${hasHuman ? ' is-live' : ''}`}>
                              <IconFolder size={18} />
                              {pTasks.some((t) => t.stage === 'developing') ? (
                                <span className="tb-wx-av-live" />
                              ) : null}
                            </span>
                            <span className="tb-wx-main">
                              <span className="tb-wx-l1">
                                <span className="tb-wx-name">{proj.name}</span>
                                <span className="tb-m-mini-meta">{formatUpdatedLabel(proj.updatedAt)}</span>
                              </span>
                              <span className="tb-wx-desc">
                                进行中 {pTasks.length} · {proj.isGitRepo ? 'Git 隔离' : '普通目录'}
                              </span>
                            </span>
                            <span className="tb-m-chev"><IconChevronRight size={14} /></span>
                          </button>
                        )
                      })
                    )}
                  </div>

                  {(['pr_open', 'done', 'cancelled'] as const).map((st) => {
                    const list = validTasks.filter((t) => t.stage === st)
                    const isFolded = Boolean(folded[st])
                    return (
                      <div key={st} className="tb-m-sec">
                        <button type="button" className="tb-m-sec-head" onClick={() => toggleFold(st)}>
                          <span className="tb-m-sec-l">
                            <span className="tb-m-sec-chev"><IconChevronDown folded={isFolded} /></span>
                            {getStageLabel(st)}
                          </span>
                          <span className="tb-m-sec-r">{list.length}</span>
                        </button>
                        {!isFolded ? (
                          <div className="tb-m-card-stack">
                            {list.length === 0 ? (
                              <div className="tb-m-mini-card is-static">暂无任务</div>
                            ) : (
                              list.map((t) => renderMiniTaskCard(t, 'work'))
                            )}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : route.tab === 'todo' ? (
              /* Level 1: Todo Tab (pure task list, zero directory) */
              <div className="tb-m-view anim-tab">
                <header className="tb-phone-head">
                  <div className="tb-phone-head-left">
                    <span className="tb-phone-title">待办</span>
                  </div>
                  <div className="tb-phone-head-actions">
                    <button
                      type="button"
                      className="tb-head-plus"
                      aria-label="快捷提需求"
                      disabled={offline || activeProjects.length === 0}
                      onClick={() =>
                        setModal({ kind: 'create-task', defaultProjectId: activeProjects[0]?.id })
                      }
                    >
                      <IconPlus size={20} />
                    </button>
                  </div>
                </header>
                <div className="tb-phone-body">
                  {todoBadgeCount === 0 ? (
                    <div className="tb-m-empty-card" style={{ marginTop: 14 }}>
                      <span>当前没有需要你处理的任务</span>
                    </div>
                  ) : (
                    <>
                      {todoAbnormal.length > 0 ? (
                        <>
                          <div className="tb-wx-label"><span>异常与暂停 · {todoAbnormal.length}</span></div>
                          <div className="tb-m-card-stack">{todoAbnormal.map((t) => renderMiniTaskCard(t, 'work'))}</div>
                        </>
                      ) : null}
                      {todoTesting.length > 0 ? (
                        <>
                          <div className="tb-wx-label"><span>等你试用 · {todoTesting.length}</span></div>
                          <div className="tb-m-card-stack">{todoTesting.map((t) => renderMiniTaskCard(t, 'work'))}</div>
                        </>
                      ) : null}
                      {todoConfirm.length > 0 ? (
                        <>
                          <div className="tb-wx-label"><span>等你确认 · {todoConfirm.length}</span></div>
                          <div className="tb-m-card-stack">{todoConfirm.map((t) => renderMiniTaskCard(t, 'work'))}</div>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            ) : (
              <MobileSettingsRoot
                board={board}
                onOpenSubpage={(page) => setRoute((r) => ({ ...r, settingsPage: page }))}
              />
            )}
          </div>

          {/* Primary 3-tier bottom tabbar ONLY on Level 1 (Projects → Todo → Settings) */}
          {isPrimaryTab ? (
            <nav className="tb-phone-tabbar" aria-label="主导航">
              <button
                type="button"
                className={`tb-ptab${route.tab === 'projects' ? ' active' : ''}`}
                onClick={() => setRoute((r) => ({ ...r, tab: 'projects' }))}
              >
                <span className="tb-ptab-ico"><IconFolder size={17} /></span>
                <span>项目</span>
              </button>
              <button
                type="button"
                className={`tb-ptab${route.tab === 'todo' ? ' active' : ''}`}
                onClick={() => setRoute((r) => ({ ...r, tab: 'todo' }))}
              >
                {todoBadgeCount > 0 ? <span className="tb-pbadge">{todoBadgeCount}</span> : null}
                <span className="tb-ptab-ico"><IconTodo size={17} /></span>
                <span>待办</span>
              </button>
              <button
                type="button"
                className={`tb-ptab${route.tab === 'settings' ? ' active' : ''}`}
                onClick={() => setRoute((r) => ({ ...r, tab: 'settings' }))}
              >
                <span className="tb-ptab-ico"><IconSettings size={17} /></span>
                <span>设置</span>
              </button>
            </nav>
          ) : null}
        </div>
      </div>

      {drag ? (
        <TbPortal reducedMotion={board.prefs.reducedMotion}>
          <div
            className="tb-m-drag-clone tb-m-task-card"
            style={{
              width: `${drag.width}px`,
              left: 0,
              top: 0,
              padding: '12px 13px',
              transform: `translate3d(${drag.x - drag.width / 2}px, ${drag.y - 32}px, 0) scale(1.02)`,
            }}
          >
            <div className="tb-m-card-title">{drag.task.title}</div>
          </div>
        </TbPortal>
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
