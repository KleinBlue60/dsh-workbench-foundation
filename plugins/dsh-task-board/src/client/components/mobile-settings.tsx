import React from 'react'
import { CONN_META, isMutationBlockedOffline } from '../domain-helpers.js'
import type { ActiveModal, MobileRouteState, UiPreferences } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { IconChevronLeft, IconChevronRight, NodeGlyph } from './icons.js'

export function MobileSettingsRoot({
  board,
  onOpenSubpage,
}: {
  board: UseTaskBoardState
  onOpenSubpage: (page: NonNullable<MobileRouteState['settingsPage']>) => void
}) {
  const readyCount = board.nodes.filter(
    (n) => n.connState === 'active_online' || n.connState === 'standby_wakeable',
  ).length
  const activeProjCount = board.projects.filter((p) => p.status === 'active').length
  const pendingOutbox = board.outbox.filter((o) => o.status !== 'sent').length
  const activePreviews = board.previews.filter((p) => p.status === 'active').length

  return (
    <div className="tb-m-view anim-tab">
      <header className="tb-phone-head">
        <div className="tb-phone-head-left">
          <span className="tb-phone-title">设置</span>
        </div>
      </header>
      <div className="tb-phone-body">
        <div className="tb-wx-label"><span>协作与连接</span></div>
        <div className="tb-wx-list">
          <button type="button" className="tb-wx-row" onClick={() => onOpenSubpage('nodes')}>
            <span className="tb-wx-main">
              <span className="tb-wx-name">AI 助手与并发</span>
            </span>
            <span className="tb-wx-right">
              <span className="tb-m-setting-val">{readyCount}/{board.nodes.length}</span>
              <span className="tb-m-chev"><IconChevronRight size={14} /></span>
            </span>
          </button>
          <button type="button" className="tb-wx-row" onClick={() => onOpenSubpage('projects')}>
            <span className="tb-wx-main">
              <span className="tb-wx-name">项目管理</span>
            </span>
            <span className="tb-wx-right">
              <span className="tb-m-setting-val">{activeProjCount} 个</span>
              <span className="tb-m-chev"><IconChevronRight size={14} /></span>
            </span>
          </button>
          <button type="button" className="tb-wx-row" onClick={() => onOpenSubpage('memory')}>
            <span className="tb-wx-main">
              <span className="tb-wx-name">连接与记忆库</span>
            </span>
            <span className="tb-wx-right">
              <span className={`tb-m-setting-val${pendingOutbox > 0 ? ' is-warn' : ' is-ok'}`}>
                {pendingOutbox > 0 ? `待发 ${pendingOutbox}` : '已同步'}
              </span>
              <span className="tb-m-chev"><IconChevronRight size={14} /></span>
            </span>
          </button>
          <button type="button" className="tb-wx-row" onClick={() => onOpenSubpage('previews')}>
            <span className="tb-wx-main">
              <span className="tb-wx-name">预览窗口管理</span>
            </span>
            <span className="tb-wx-right">
              <span className="tb-m-setting-val">{activePreviews} 活跃</span>
              <span className="tb-m-chev"><IconChevronRight size={14} /></span>
            </span>
          </button>
        </div>

        <div className="tb-wx-label"><span>偏好设置</span></div>
        <div className="tb-wx-list">
          <button type="button" className="tb-wx-row" onClick={() => onOpenSubpage('appearance')}>
            <span className="tb-wx-main">
              <span className="tb-wx-name">外观</span>
            </span>
            <span className="tb-wx-right">
              <span className="tb-m-setting-val">
                {board.prefs.theme === 'dark' ? '深色' : board.prefs.theme === 'light' ? '浅色' : '跟随宿主'}
              </span>
              <span className="tb-m-chev"><IconChevronRight size={14} /></span>
            </span>
          </button>
          <div className="tb-wx-row">
            <span className="tb-wx-main">
              <span className="tb-wx-name">闲置时自动唤醒外部助手</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={board.prefs.wakeExternalIdle}
              className={`tb-switch${board.prefs.wakeExternalIdle ? ' on' : ''}`}
              onClick={() => board.updatePrefs({ wakeExternalIdle: !board.prefs.wakeExternalIdle })}
            />
          </div>
          <div className="tb-wx-row">
            <span className="tb-wx-main">
              <span className="tb-wx-name">默认完成方式</span>
            </span>
            <select
              className="tb-select"
              style={{ width: 120 }}
              value={board.prefs.defaultFinishMode}
              onChange={(e) =>
                board.updatePrefs({
                  defaultFinishMode: e.target.value as UiPreferences['defaultFinishMode'],
                })
              }
            >
              <option value="pr_open">开 PR</option>
              <option value="local_merge">本地合并</option>
            </select>
          </div>
          <button type="button" className="tb-wx-row" onClick={() => onOpenSubpage('advanced')}>
            <span className="tb-wx-main">
              <span className="tb-wx-name">更多高级与动效</span>
            </span>
            <span className="tb-m-chev"><IconChevronRight size={14} /></span>
          </button>
        </div>
      </div>
    </div>
  )
}

export function MobileSettingsSubpage({
  page,
  board,
  onBack,
  onOpenModal,
}: {
  page: NonNullable<MobileRouteState['settingsPage']>
  board: UseTaskBoardState
  onBack: () => void
  onOpenModal: (modal: ActiveModal) => void
}) {
  const offline = isMutationBlockedOffline(board.connectionState)
  const titleMap: Record<NonNullable<MobileRouteState['settingsPage']>, string> = {
    nodes: 'AI 助手与并发',
    projects: '项目管理',
    memory: '连接与记忆库',
    previews: '预览窗口管理',
    appearance: '外观',
    advanced: '更多高级与动效',
  }

  return (
    <div className="tb-m-view anim-push">
      <header className="tb-phone-head">
        <div className="tb-phone-head-left">
          <button type="button" className="tb-phone-back" onClick={onBack}>
            <IconChevronLeft size={16} />
            返回
          </button>
          <span className="tb-phone-title is-sub">{titleMap[page]}</span>
        </div>
      </header>
      <div className="tb-phone-body" style={{ paddingTop: 12 }}>
        {page === 'nodes' ? (
          <div className="tb-wx-list">
            {board.nodes.length === 0 ? (
              <div className="tb-wx-row"><span className="tb-m-setting-val">暂无已登记节点</span></div>
            ) : (
              board.nodes.map((node) => (
                <div key={node.id} className="tb-m-node-wrap">
                  <div className="tb-m-node-row">
                    <div className="tb-m-node-trigger">
                      <NodeGlyph connState={node.connState} />
                      <div className="tb-wx-main">
                        <div className="tb-wx-name">{node.displayName}</div>
                        <div className="tb-wx-desc">{CONN_META[node.connState].label} · {node.loadState === 'busy' ? '忙碌' : '空闲'}</div>
                      </div>
                    </div>
                    <span className="tb-stepper">
                      <button
                        type="button"
                        disabled={offline || node.maxConcurrency <= 1}
                        onClick={() => void board.setNodeConcurrency(node.id, node.maxConcurrency - 1)}
                      >
                        −
                      </button>
                      <span>{node.maxConcurrency}</span>
                      <button
                        type="button"
                        disabled={offline}
                        onClick={() => void board.setNodeConcurrency(node.id, node.maxConcurrency + 1)}
                      >
                        +
                      </button>
                    </span>
                  </div>
                  {node.errorReason ? (
                    <div className="tb-m-node-extra">
                      <div className="tb-notice tb-notice-danger">{node.errorReason}</div>
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        ) : page === 'projects' ? (
          <div className="tb-m-card-stack">
            {board.projects
              .filter((p) => p.status === 'active')
              .map((proj) => {
                const activeCount = board.tasks.filter(
                  (t) => t.projectId === proj.id && t.stage !== 'done' && t.stage !== 'cancelled',
                ).length
                return (
                  <div key={proj.id} className="tb-m-mini-card">
                    <div className="tb-row-between">
                      <strong className="tb-m-mini-title">{proj.name}</strong>
                      <button
                        type="button"
                        className="tb-btn tb-btn-sm tb-btn-danger"
                        disabled={offline}
                        onClick={() => onOpenModal({ kind: 'remove-project', project: proj, activeCount })}
                      >
                        移除
                      </button>
                    </div>
                    <div className="tb-sess-meta-path">{proj.rootPath}</div>
                    <div className="tb-m-mini-sub">
                      <span>{proj.isGitRepo ? 'Git 隔离' : '普通文件夹'} · 活跃 {activeCount} 项</span>
                    </div>
                  </div>
                )
              })}
            <button
              type="button"
              className="tb-btn tb-btn-primary tb-btn-block"
              disabled={offline}
              onClick={() => onOpenModal({ kind: 'add-project' })}
            >
              添加独立项目文件夹
            </button>
          </div>
        ) : page === 'memory' ? (
          <div className="tb-m-card-stack">
            <div className="tb-m-mini-card">
              <div className="tb-row-between">
                <strong>实时连接状态</strong>
                <span className="tb-pill">{board.connectionState}</span>
              </div>
              <div className="tb-m-mini-sub">最新事件游标 #{board.latestEventId}</div>
            </div>
            <div className="tb-m-mini-card">
              <div className="tb-row-between">
                <strong>记忆库待发 Outbox</strong>
                <span>{board.outbox.filter((o) => o.status !== 'sent').length} 条</span>
              </div>
              <div className="tb-actions">
                <button type="button" className="tb-btn tb-btn-sm tb-btn-primary" disabled={offline} onClick={() => void board.flushOutbox()}>
                  立即推送
                </button>
                <button type="button" className="tb-btn tb-btn-sm" disabled={offline} onClick={() => void board.requeueOutbox()}>
                  重排失败项
                </button>
              </div>
            </div>
          </div>
        ) : page === 'previews' ? (
          <div className="tb-m-card-stack">
            {board.previews.length === 0 ? (
              <div className="tb-m-mini-card is-static">暂无登记的预览窗口</div>
            ) : (
              board.previews.map((pv) => (
                <div key={pv.id} className="tb-m-mini-card">
                  <div className="tb-row-between">
                    <strong>{pv.kind} · v{pv.round}</strong>
                    <span className="tb-pill">{pv.status}</span>
                  </div>
                  <div className="tb-actions">
                    <button
                      type="button"
                      className="tb-btn tb-btn-sm"
                      disabled={offline || pv.status !== 'active'}
                      onClick={() => void board.togglePreviewSleepOrStop(pv.id, 'sleep')}
                    >
                      休眠
                    </button>
                    <button
                      type="button"
                      className="tb-btn tb-btn-sm tb-btn-danger"
                      disabled={offline || pv.status === 'stopped'}
                      onClick={() => void board.togglePreviewSleepOrStop(pv.id, 'stop')}
                    >
                      停止
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        ) : page === 'appearance' ? (
          <div className="tb-m-card-stack">
            {(['auto', 'light', 'dark'] as const).map((t) => (
              <button
                key={t}
                type="button"
                className={`tb-m-pref-row${board.prefs.theme === t ? ' picked' : ''}`}
                onClick={() => board.updatePrefs({ theme: t })}
              >
                <span>{t === 'auto' ? '跟随宿主主题' : t === 'light' ? '浅色模式' : '深色模式'}</span>
                {board.prefs.theme === t ? <span className="tb-m-pref-check">✓</span> : null}
              </button>
            ))}
          </div>
        ) : (
          <div className="tb-wx-list">
            <div className="tb-wx-row">
              <span className="tb-wx-main"><span className="tb-wx-name">减弱界面动效</span></span>
              <button
                type="button"
                role="switch"
                aria-checked={board.prefs.reducedMotion}
                className={`tb-switch${board.prefs.reducedMotion ? ' on' : ''}`}
                onClick={() => board.updatePrefs({ reducedMotion: !board.prefs.reducedMotion })}
              />
            </div>
            <div className="tb-wx-row">
              <span className="tb-wx-main"><span className="tb-wx-name">预览环境开启实时模型调用</span></span>
              <button
                type="button"
                role="switch"
                aria-checked={board.prefs.previewLiveModel}
                className={`tb-switch${board.prefs.previewLiveModel ? ' on' : ''}`}
                onClick={() => board.updatePrefs({ previewLiveModel: !board.prefs.previewLiveModel })}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
