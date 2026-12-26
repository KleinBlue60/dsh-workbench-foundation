import React, { useState } from 'react'
import { safeExternalUrl } from '../domain-helpers.js'
import type { PreviewRegistrationDetail } from '../types-client.js'
import type { UseTaskBoardState } from '../use-task-board.js'

export interface PreviewRunnerCardProps {
  previews: PreviewRegistrationDetail[]
  board: UseTaskBoardState
  offline: boolean
}

/**
 * Safe sandbox deliverable preview & declarative `cli_or_api` runner card (NO `<iframe>`).
 */
export function PreviewRunnerCard({ previews, board, offline }: PreviewRunnerCardProps) {
  const [runnerInputs, setRunnerInputs] = useState<
    Record<string, Record<string, string | number | boolean>>
  >({})
  const [runnerOut, setRunnerOut] = useState<Record<string, string>>({})

  if (previews.length === 0) return null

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

  return (
    <div className="tb-block">
      <div className="tb-sec-label">安全沙箱预览与交付物（无热更新 · 新标签页打开）</div>
      {previews.map((pv) => {
        const access = board.api.resolvePreviewAccessUrl(pv)
        return (
          <div key={pv.id} className="tb-deliv-card">
            <div className="tb-row-between">
              <span className="tb-pill">
                {pv.kind} · {access.banner}
              </span>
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
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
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
                                [field.name]:
                                  field.type === 'number' ? Number(e.target.value) : e.target.value,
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
  )
}
