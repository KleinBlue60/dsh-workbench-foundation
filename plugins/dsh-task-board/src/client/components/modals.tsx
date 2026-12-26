import React, { useState } from 'react'
import { CONN_META, getStageLabel } from '../domain-helpers.js'
import type {
  ActiveModal,
  DeviceTestTarget,
  ProjectDirectoryProbe,
  ProjectRecord,
  TaskRecord,
} from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'
import { AttachmentUploader } from './attachment-uploader.js'
import { IconClose, NodeGlyph } from './icons.js'
import { PreflightModal, ReassignModal, SessionTimelineModal, SettingsModal } from './modals-ops.js'
import { TbPortal } from './portal.js'

export function NodesPopover({
  board,
  onClose,
}: {
  board: UseTaskBoardState
  onClose: () => void
}) {
  return (
    <TbPortal reducedMotion={board.prefs.reducedMotion}>
      <div className="tb-pop-backdrop" onClick={onClose} />
      <div className="tb-popover" role="dialog" aria-label="AI 助手池与并发上限">
        <div className="tb-row-between">
          <strong style={{ fontSize: 13.5 }}>AI 助手池与并发上限</strong>
          <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
            <IconClose size={14} />
          </button>
        </div>
        {board.nodes.length === 0 ? (
          <div className="tb-notice">尚未登记协作节点，请先通过 MCP / API 注册节点。</div>
        ) : (
          board.nodes.map((node) => {
            const meta = CONN_META[node.connState]
            return (
              <div key={node.id} className="tb-node-item">
                <div className="tb-row-between">
                  <span className="tb-node-name">
                    <NodeGlyph connState={node.connState} />
                    <span>{node.displayName}</span>
                    <span className={`tb-pill ${meta.pillCls}`}>{meta.label}</span>
                  </span>
                  <span className="tb-stepper">
                    <button
                      type="button"
                      disabled={node.maxConcurrency <= 1 || board.connectionState !== 'connected'}
                      onClick={() => void board.setNodeConcurrency(node.id, node.maxConcurrency - 1)}
                    >
                      −
                    </button>
                    <span>{node.maxConcurrency}</span>
                    <button
                      type="button"
                      disabled={board.connectionState !== 'connected'}
                      onClick={() => void board.setNodeConcurrency(node.id, node.maxConcurrency + 1)}
                    >
                      +
                    </button>
                  </span>
                </div>
                {node.errorReason ? (
                  <div className="tb-notice tb-notice-danger">{node.errorReason}</div>
                ) : null}
                <div className="tb-tags">
                  {node.verifiedCapabilities.map((c) => (
                    <span key={`v_${c}`} className="tb-pill tb-pill-ok">✓ {c}</span>
                  ))}
                  {node.declaredCapabilities
                    .filter((c) => !node.verifiedCapabilities.includes(c))
                    .map((c) => (
                      <span key={`d_${c}`} className="tb-pill">{c}</span>
                    ))}
                </div>
                <div className="tb-node-foot">
                  <span>{node.loadState === 'busy' ? '忙碌中' : '空闲'}</span>
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    disabled={board.connectionState !== 'connected'}
                    onClick={() => void board.probeNode(node.id)}
                  >
                    检测
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </TbPortal>
  )
}

export function LegendPopover({
  reducedMotion,
  onClose,
}: {
  reducedMotion: boolean
  onClose: () => void
}) {
  return (
    <TbPortal reducedMotion={reducedMotion}>
      <div className="tb-pop-backdrop" onClick={onClose} />
      <div className="tb-popover tb-legend-pop" role="dialog" aria-label="图例说明">
        <div className="tb-row-between">
          <strong style={{ fontSize: 13 }}>图例说明</strong>
          <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
            <IconClose size={14} />
          </button>
        </div>
        <div className="tb-node-foot"><span className="tb-dot tb-dot-confirm" /> 等你确认需求</div>
        <div className="tb-node-foot"><span className="tb-dot tb-dot-dev" /> AI 正在实现（空心环 = 排队）</div>
        <div className="tb-node-foot"><span className="tb-dot tb-dot-verify" /> 自动机械检查与盲审</div>
        <div className="tb-node-foot"><span className="tb-dot tb-dot-test" /> 等你实测验收</div>
        <div className="tb-node-foot"><span className="tb-dot tb-dot-warn" /> 节点离线已停线</div>
        <div className="tb-node-foot"><span className="tb-dot tb-dot-danger" /> 防作弊检查拦截</div>
      </div>
    </TbPortal>
  )
}

export function BoardModalHost({
  modal,
  board,
  activeProjects,
  onClose,
}: {
  modal: ActiveModal
  board: UseTaskBoardState
  activeProjects: ProjectRecord[]
  onClose: () => void
}) {
  if (!modal) return null
  return (
    <TbPortal reducedMotion={board.prefs.reducedMotion}>
      <div className="tb-modal-wrap" onClick={onClose}>
        <div
          className={`tb-modal${modal.kind === 'session' || modal.kind === 'preflight' ? ' tb-modal-lg' : ''}`}
          role="dialog"
          aria-modal={true}
          onClick={(e) => e.stopPropagation()}
        >
          {modal.kind === 'create-task' ? (
            <CreateTaskModal
              board={board}
              projects={activeProjects}
              defaultProjectId={modal.defaultProjectId}
              prefillText={modal.prefillText}
              onClose={onClose}
            />
          ) : modal.kind === 'add-project' ? (
            <AddProjectModal board={board} onClose={onClose} />
          ) : modal.kind === 'remove-project' ? (
            <RemoveProjectModal
              board={board}
              project={modal.project}
              activeCount={modal.activeCount}
              onClose={onClose}
            />
          ) : modal.kind === 'cancel-task' ? (
            <CancelTaskModal board={board} task={modal.task} onClose={onClose} />
          ) : modal.kind === 'settings' ? (
            <SettingsModal board={board} onClose={onClose} />
          ) : modal.kind === 'session' ? (
            <SessionTimelineModal
              runs={board.runsByTask[modal.taskId] ?? []}
              nodesById={board.nodesById}
              focusSessionId={modal.focusSessionId ?? null}
              onJumpToDshSession={board.onJumpToDshSession}
              onClose={onClose}
            />
          ) : modal.kind === 'reassign' ? (
            <ReassignModal
              board={board}
              task={modal.task}
              forbidNodeIds={modal.forbidNodeIds}
              onClose={onClose}
            />
          ) : modal.kind === 'preflight' ? (
            <PreflightModal
              board={board}
              task={modal.task}
              initialMode={modal.mode}
              onClose={onClose}
            />
          ) : null}
        </div>
      </div>
    </TbPortal>
  )
}

function CreateTaskModal({
  board,
  projects,
  defaultProjectId,
  prefillText,
  onClose,
}: {
  board: UseTaskBoardState
  projects: ProjectRecord[]
  defaultProjectId?: string
  prefillText?: string
  onClose: () => void
}) {
  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? '')
  const [title, setTitle] = useState(prefillText ?? '')
  const [summary, setSummary] = useState('')
  const [deviceTarget, setDeviceTarget] = useState<DeviceTestTarget>('both')
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const [submitting, setSubmitting] = useState(false)

  const submit = async () => {
    if (!projectId || !title.trim()) return
    setSubmitting(true)
    const created = await board.createTask({
      projectId,
      title: title.trim(),
      summary: summary.trim(),
      deviceTestTarget: deviceTarget,
    })
    if (created && pendingFiles.length > 0) {
      for (const file of pendingFiles) {
        await board.uploadTaskAttachment(created.id, file)
      }
    }
    setSubmitting(false)
    if (created) onClose()
  }

  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">提新需求</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div>
          <label className="tb-label">所属项目</label>
          <select className="tb-select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="tb-label">一句话想法</label>
          <input
            className="tb-input"
            value={title}
            placeholder="例如：支持任务卡片导出归档报告"
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div>
          <label className="tb-label">补充背景（可选）</label>
          <textarea
            className="tb-textarea"
            value={summary}
            placeholder="不用一次写全，AI 会先查现状再给出 2–3 种可行做法"
            onChange={(e) => setSummary(e.target.value)}
          />
        </div>
        <div>
          <label className="tb-label">实测设备范围</label>
          <select
            className="tb-select"
            value={deviceTarget}
            onChange={(e) => setDeviceTarget(e.target.value as DeviceTestTarget)}
          >
            <option value="both">电脑与手机均可实测</option>
            <option value="pc_only">仅限电脑实测</option>
            <option value="mobile_only">仅限手机实测</option>
          </select>
        </div>
        <div>
          <label className="tb-label">初始参考图/文本附件（可选）</label>
          <AttachmentUploader
            api={board.api}
            pendingFiles={pendingFiles}
            disabled={submitting || board.connectionState !== 'connected'}
            onPendingFilesChange={setPendingFiles}
          />
        </div>
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="tb-btn tb-btn-primary"
          disabled={submitting || !projectId || !title.trim() || board.connectionState !== 'connected'}
          onClick={() => void submit()}
        >
          创建并开始摸底
        </button>
      </div>
    </>
  )
}

function AddProjectModal({
  board,
  onClose,
}: {
  board: UseTaskBoardState
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [rootPath, setRootPath] = useState('')
  const [createIfMissing, setCreateIfMissing] = useState(false)
  const [probe, setProbe] = useState<ProjectDirectoryProbe | null>(null)
  const [probing, setProbing] = useState(false)

  const doProbe = async () => {
    if (!rootPath.trim()) return
    setProbing(true)
    try {
      const res = await board.api.probeProject(rootPath.trim(), false)
      setProbe(res.probe)
    } catch (err) {
      board.showToast(err instanceof Error ? err.message : '探测目录失败', 'danger')
    } finally {
      setProbing(false)
    }
  }

  const submit = async () => {
    if (!name.trim() || !rootPath.trim()) return
    const p = await board.bindProject({
      name: name.trim(),
      rootPath: rootPath.trim(),
      createIfMissing,
    })
    if (p) onClose()
  }

  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">绑定独立项目文件夹</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div>
          <label className="tb-label">项目名称</label>
          <input className="tb-input" value={name} placeholder="例如：记忆项目" onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="tb-label">本地目录绝对路径</label>
          <div className="tb-actions">
            <input
              className="tb-input"
              style={{ flex: '1 1 auto' }}
              value={rootPath}
              placeholder="D:\项目文件\antigravity\记忆"
              onChange={(e) => setRootPath(e.target.value)}
            />
            <button type="button" className="tb-btn" disabled={probing || !rootPath.trim()} onClick={() => void doProbe()}>
              {probing ? '探测中' : '探测'}
            </button>
          </div>
        </div>
        <label className="tb-node-foot" style={{ cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={createIfMissing}
            onChange={(e) => setCreateIfMissing(e.target.checked)}
          />
          <span>目录不存在时自动创建独立文件夹</span>
        </label>
        {probe ? (
          <div className={`tb-notice${probe.isGitRepo ? ' tb-notice-info' : ' tb-notice-warn'}`}>
            {probe.isolationBanner}
            {probe.dirtyCount > 0 ? ` · 主工作区有 ${probe.dirtyCount} 个未提交改动` : ''}
          </div>
        ) : null}
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="tb-btn tb-btn-primary"
          disabled={!name.trim() || !rootPath.trim() || board.connectionState !== 'connected'}
          onClick={() => void submit()}
        >
          绑定项目
        </button>
      </div>
    </>
  )
}

function RemoveProjectModal({
  board,
  project,
  activeCount,
  onClose,
}: {
  board: UseTaskBoardState
  project: ProjectRecord
  activeCount: number
  onClose: () => void
}) {
  const [confirmCascade, setConfirmCascade] = useState(false)
  const submit = async () => {
    const ok = await board.removeProject(project.id, activeCount > 0 ? 'cancel_active' : undefined)
    if (ok) onClose()
  }
  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">移除项目绑定</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div className="tb-lead">确认移除「{project.name}」（不会删除本地文件夹）？</div>
        {activeCount > 0 ? (
          <>
            <div className="tb-notice tb-notice-warn">
              该项目仍有 {activeCount} 项活跃任务。为防止孤儿任务落入其他项目，必须确认连带移入「已取消」后才可移除。
            </div>
            <label className="tb-node-foot" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={confirmCascade}
                onChange={(e) => setConfirmCascade(e.target.checked)}
              />
              <span>我确认将这 {activeCount} 项活跃任务连带移入「已取消」</span>
            </label>
          </>
        ) : null}
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn" onClick={onClose}>取消</button>
        <button
          type="button"
          className="tb-btn tb-btn-danger"
          disabled={(activeCount > 0 && !confirmCascade) || board.connectionState !== 'connected'}
          onClick={() => void submit()}
        >
          确认移除
        </button>
      </div>
    </>
  )
}

function CancelTaskModal({
  board,
  task,
  onClose,
}: {
  board: UseTaskBoardState
  task: TaskRecord
  onClose: () => void
}) {
  const [reason, setReason] = useState('')
  const submit = async () => {
    const ok = await board.cancelTask(task.id, reason.trim() || undefined)
    if (ok) onClose()
  }
  return (
    <>
      <div className="tb-modal-head">
        <h3 className="tb-modal-title">取消并归档任务</h3>
        <button type="button" className="tb-btn tb-btn-sm tb-btn-ghost" onClick={onClose}>
          <IconClose size={14} />
        </button>
      </div>
      <div className="tb-modal-body">
        <div className="tb-notice tb-notice-warn">
          将「{task.title}」（{getStageLabel(task.stage)}）移入「项目 → 已取消」。主项目目录不会被改动，后续支持按原需求重新发起。
        </div>
        <div>
          <label className="tb-label">取消原因（可选）</label>
          <input className="tb-input" value={reason} placeholder="例如：需求优先级调整" onChange={(e) => setReason(e.target.value)} />
        </div>
      </div>
      <div className="tb-modal-foot">
        <button type="button" className="tb-btn" onClick={onClose}>先不取消</button>
        <button
          type="button"
          className="tb-btn tb-btn-danger"
          disabled={board.connectionState !== 'connected'}
          onClick={() => void submit()}
        >
          确认取消
        </button>
      </div>
    </>
  )
}
