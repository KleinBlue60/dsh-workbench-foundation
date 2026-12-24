import React, { useEffect, useState } from 'react'
import { useTaskBoard } from '../use-task-board.js'
import { DesktopBoard } from './desktop-board.js'
import { CheckSvg } from './icons.js'
import { MobileShell } from './mobile-shell.js'
import { TbPortal } from './portal.js'

const SPARK_VECTORS: ReadonlyArray<{ dx: string; dy: string; alt?: boolean }> = [
  { dx: '0px', dy: '-44px' },
  { dx: '32px', dy: '-30px', alt: true },
  { dx: '44px', dy: '4px' },
  { dx: '28px', dy: '34px', alt: true },
  { dx: '-2px', dy: '44px' },
  { dx: '-32px', dy: '32px', alt: true },
  { dx: '-44px', dy: '-2px' },
  { dx: '-30px', dy: '-32px', alt: true },
]

export function TaskBoardApp({
  apiPrefix = '/api/task-board',
  onJumpToDshSession,
}: {
  apiPrefix?: string
  onJumpToDshSession?: (sessionId: string) => boolean
}) {
  const board = useTaskBoard(apiPrefix, onJumpToDshSession)
  const [isNarrow, setIsNarrow] = useState(
    typeof window !== 'undefined' ? window.innerWidth <= 768 : false,
  )
  const [showCelebrate, setShowCelebrate] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia('(max-width: 768px)')
    const sync = () => setIsNarrow(mq.matches)
    sync()
    mq.addEventListener?.('change', sync)
    return () => mq.removeEventListener?.('change', sync)
  }, [])

  // Theme preference sync on host body without breaking DSH native `body[data-ds-dark-theme]`
  useEffect(() => {
    if (typeof document === 'undefined') return
    if (board.prefs.theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark')
    } else if (board.prefs.theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light')
    } else {
      document.documentElement.removeAttribute('data-theme')
    }
  }, [board.prefs.theme])

  useEffect(() => {
    if (board.celebrateKey === 0) return
    setShowCelebrate(true)
    const timer = window.setTimeout(() => setShowCelebrate(false), 620)
    return () => window.clearTimeout(timer)
  }, [board.celebrateKey])

  const useMobile =
    board.prefs.layout === 'mobile' || (board.prefs.layout === 'auto' && isNarrow)

  const rootCls = [
    'tb-root',
    board.prefs.reducedMotion ? 'reduced-motion' : '',
    board.pageHidden ? 'page-hidden' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={rootCls}>
      {useMobile ? (
        <MobileShell board={board} fullBleed={isNarrow} />
      ) : (
        <DesktopBoard board={board} />
      )}

      {showCelebrate ? (
        <TbPortal reducedMotion={board.prefs.reducedMotion}>
          <div className="tb-celebrate" aria-hidden="true">
            <div className="tb-celebrate-badge">
              <CheckSvg animate={true} />
              {SPARK_VECTORS.map((s, i) => (
                <span
                  key={i}
                  className={`tb-spark${s.alt ? ' alt' : ''}`}
                  style={{ '--dx': s.dx, '--dy': s.dy }}
                />
              ))}
            </div>
          </div>
        </TbPortal>
      ) : null}

      {board.toast ? (
        <TbPortal reducedMotion={board.prefs.reducedMotion}>
          <div key={board.toast.id} className="tb-toast" role="status" aria-live="polite">
            {board.toast.text}
          </div>
        </TbPortal>
      ) : null}
    </div>
  )
}
