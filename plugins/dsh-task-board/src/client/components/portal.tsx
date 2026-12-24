import React, { type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * Renders fixed drawers, modals, popovers, and drag clones into `document.body`
 * while preserving `.tb-root` CSS variable scoping & theme inheritance (zero dependency
 * on `@deepseek-ai/dsh-client-ui-primitives`).
 */
export function TbPortal({
  children,
  reducedMotion = false,
}: {
  children?: ReactNode
  reducedMotion?: boolean
}): ReactElement {
  if (typeof document === 'undefined' || !document.body) {
    return <>{children}</>
  }
  const cls = reducedMotion ? 'tb-root tb-portal-host reduced-motion' : 'tb-root tb-portal-host'
  return createPortal(<div className={cls}>{children}</div>, document.body) as ReactElement
}
