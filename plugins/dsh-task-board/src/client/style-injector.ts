import baseCss from './styles-base.css'
import desktopCss from './styles-desktop.css'
import mobileBaseCss from './styles-mobile-base.css'
import mobileTaskCss from './styles-mobile-task.css'

const STYLE_ELEMENT_ID = 'dsh-task-board-styles-v20'
let refCount = 0

export function getCombinedStyles(): string {
  return `${baseCss}\n${desktopCss}\n${mobileBaseCss}\n${mobileTaskCss}`
}

export function mountTaskBoardStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  refCount += 1
  let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ELEMENT_ID
    el.textContent = getCombinedStyles()
    document.head.appendChild(el)
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0) {
      const node = document.getElementById(STYLE_ELEMENT_ID)
      node?.parentNode?.removeChild(node)
    }
  }
}
