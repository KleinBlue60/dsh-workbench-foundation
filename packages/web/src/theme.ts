import { ref } from 'vue'
import type { ThemeMode } from '@workbench/shared'
import type { ThemeController } from '@workbench/client-sdk'

const THEME_STORAGE_KEY = 'dsh-workbench-theme'
const CODE_FONT_KEY = 'dsh-workbench-code-font-size'

function isValidTheme(val: unknown): val is ThemeMode {
  return val === 'light' || val === 'dark' || val === 'system'
}

function isAllowedThemeOrigin(origin: string): boolean {
  if (!origin) return false
  if (origin === window.location.origin) return true
  try {
    if (document.referrer) {
      const refOrigin = new URL(document.referrer).origin
      if (refOrigin && refOrigin !== 'null' && origin === refOrigin) return true
    }
  } catch {
    // Ignore malformed referrer
  }
  try {
    const parsed = new URL(origin)
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    ) {
      return true
    }
    // Electron / DSH desktop custom schemes
    if (parsed.protocol === 'app:' || parsed.protocol === 'dsh:') {
      return true
    }
  } catch {
    return false
  }
  return false
}

export function createThemeController(): ThemeController {
  const queryTheme = new URLSearchParams(window.location.search).get('theme')
  const saved = localStorage.getItem(THEME_STORAGE_KEY)
  const initial: ThemeMode = isValidTheme(queryTheme)
    ? queryTheme
    : isValidTheme(saved)
      ? saved
      : 'system'

  const savedFont = Number(localStorage.getItem(CODE_FONT_KEY) || '12')

  const mode = ref<ThemeMode>(initial)
  const codeFontSize = ref(savedFont >= 10 && savedFont <= 18 ? savedFont : 12)

  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')

  const computeResolved = (m: ThemeMode): 'light' | 'dark' => {
    if (m === 'system') {
      return mediaQuery.matches ? 'dark' : 'light'
    }
    return m
  }

  const resolved = ref<'light' | 'dark'>(computeResolved(mode.value))

  const applyToDom = () => {
    const r = computeResolved(mode.value)
    resolved.value = r
    document.documentElement.style.colorScheme = r
    if (r === 'dark') {
      document.body.setAttribute('data-ds-dark-theme', '')
    } else {
      document.body.removeAttribute('data-ds-dark-theme')
    }
  }

  const setMode = (next: ThemeMode) => {
    mode.value = next
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // Ignore storage failures
    }
    applyToDom()
  }

  const setCodeFontSize = (size: number) => {
    const clamped = Math.min(18, Math.max(10, Math.round(size)))
    codeFontSize.value = clamped
    try {
      localStorage.setItem(CODE_FONT_KEY, String(clamped))
    } catch {
      // Ignore storage failures
    }
    document.documentElement.style.setProperty('--dsw-code-font-size', `${clamped}px`)
  }

  mediaQuery.addEventListener('change', () => {
    if (mode.value === 'system') {
      applyToDom()
    }
  })

  // RT-10: Verify event.source === window.parent and local/host origin for live DSH theme sync
  window.addEventListener('message', (event) => {
    if (window.self !== window.top && event.source !== window.parent) return
    if (!isAllowedThemeOrigin(event.origin)) return
    const data = event.data as { type?: unknown; mode?: unknown; dark?: unknown } | null
    if (!data || typeof data !== 'object') return
    if (data.type !== 'dsh-workbench:theme') return
    if (isValidTheme(data.mode)) {
      setMode(data.mode)
    } else if (typeof data.dark === 'boolean') {
      setMode(data.dark ? 'dark' : 'light')
    }
  })

  applyToDom()
  document.documentElement.style.setProperty('--dsw-code-font-size', `${codeFontSize.value}px`)

  return {
    mode,
    resolved,
    codeFontSize,
    setMode,
    setCodeFontSize,
  }
}
