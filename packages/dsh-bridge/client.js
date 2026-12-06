window.__ModuleLoader__.load({
  id: '@workbench/dsh-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'workbench-dsh-bridge'
    /** Sidebar entry id and `main` panel key: one id, two seats. */
    const PANEL_ID = 'workbench'
    const STATUS_PATH = '/workbench-bridge/status'
    const RESTART_PATH = '/workbench-bridge/restart'
    const FALLBACK_FRAME = 'http://127.0.0.1:3090/'

    const DICTIONARIES = {
      zh: {
        nav: '工作台基座',
        title: '工作台基座',
        connecting: '正在连接工作台基座…',
        starting: '正在启动工作台基座…',
        failed: '无法连接到工作台基座',
        retry: '重试',
        restart: '重启基座',
        reload: '重新加载',
        openExternal: '在新标签页打开',
        online: '已连接',
        offline: '未连接',
        hint: '请确认基座已构建（pnpm build）且 3090 端口可用；下方是最近的启动日志。',
        timeout: '等待工作台基座超时。',
      },
      en: {
        nav: 'Workbench base',
        title: 'Workbench base',
        connecting: 'Connecting to the workbench base…',
        starting: 'Starting the workbench base…',
        failed: 'Cannot reach the workbench base',
        retry: 'Retry',
        restart: 'Restart base',
        reload: 'Reload',
        openExternal: 'Open in a new tab',
        online: 'Connected',
        offline: 'Disconnected',
        hint: 'Make sure the base is built (pnpm build) and port 3090 is free; recent startup output is below.',
        timeout: 'Timed out waiting for the workbench base.',
      },
    }

    const STYLES = [
      '.wb-bridge-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
      '.wb-bridge-bar{display:flex;align-items:center;gap:8px;height:36px;padding:0 10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}',
      '.wb-bridge-title{font-size:12px;font-weight:600;letter-spacing:.01em;color:var(--dsw-alias-label-primary)}',
      '.wb-bridge-dot{width:6px;height:6px;flex:none;border-radius:999px;background:var(--dsw-alias-state-idle-primary)}',
      '.wb-bridge-dot[data-tone="ok"]{background:var(--dsw-alias-state-success-primary)}',
      '.wb-bridge-dot[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary)}',
      '.wb-bridge-dot[data-tone="error"]{background:var(--dsw-alias-state-error-primary)}',
      '.wb-bridge-status{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.wb-bridge-spacer{flex:1 1 auto}',
      '.wb-bridge-button{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;font:inherit;font-size:12px;line-height:1;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;cursor:pointer}',
      '.wb-bridge-button:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);color:var(--dsw-alias-label-primary)}',
      '.wb-bridge-button:active{background:color-mix(in srgb, var(--dsw-alias-label-primary) 11%, transparent)}',
      '.wb-bridge-frame{flex:1 1 auto;width:100%;height:100%;min-height:0;display:block;border:0;background:var(--dsw-alias-bg-base)}',
      '.wb-bridge-state{flex:1 1 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center}',
      '.wb-bridge-spinner{width:14px;height:14px;border-radius:999px;border:1.5px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:wb-bridge-spin .9s linear infinite}',
      '@keyframes wb-bridge-spin{to{transform:rotate(360deg)}}',
      '@media (prefers-reduced-motion: reduce){.wb-bridge-spinner{animation-duration:2.6s}}',
      '.wb-bridge-headline{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.wb-bridge-hint{max-width:560px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.wb-bridge-logs{width:100%;max-width:640px;max-height:160px;margin:0;padding:8px 10px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;text-align:left;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px}',
      '.wb-bridge-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}',
    ].join('')

    function Styles() {
      return h('style', { 'data-dsh-workbench-bridge': '' }, STYLES)
    }

    function Glyph({ size = 16, active = false }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 36 36',
          fill: 'none',
          'aria-hidden': true,
          style: {
            display: 'block',
            color: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor',
          },
        },
        h('rect', {
          x: 5.2,
          y: 8.2,
          width: 25.6,
          height: 19.6,
          rx: 4,
          stroke: 'currentColor',
          strokeWidth: 2.1,
        }),
        h('path', {
          d: 'M13.2 8.6v18.8',
          stroke: 'currentColor',
          strokeWidth: 2.1,
          strokeLinecap: 'round',
        }),
        h('circle', { cx: 9.2, cy: 13.2, r: 1.35, fill: 'currentColor' }),
        h('circle', { cx: 9.2, cy: 18, r: 1.35, fill: 'currentColor' }),
        h('path', {
          d: 'M17.4 14.4h8.4M17.4 19h6',
          stroke: 'currentColor',
          strokeWidth: 2.1,
          strokeLinecap: 'round',
        }),
      )
    }

    function createThemeStore(ctx) {
      const listeners = new Set()
      const read = () => {
        try {
          return ctx.theme.getTheme().active.colorScheme === 'dark'
        } catch {
          return false
        }
      }
      const store = {
        dark: read(),
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        connect() {
          store.dark = read()
          const off = ctx.on('theme/change', () => {
            const next = read()
            if (next === store.dark) return
            store.dark = next
            for (const listener of [...listeners]) listener()
          })
          return () => {
            if (typeof off === 'function') off()
            else if (off && typeof off.dispose === 'function') off.dispose()
          }
        },
      }
      return store
    }

    function useThemeDark(store) {
      const [dark, setDark] = useState(store.dark)
      useEffect(() => {
        const sync = () => setDark(store.dark)
        sync()
        return store.subscribe(sync)
      }, [store])
      return dark
    }

    function WorkbenchPanel({ t, store }) {
      const dark = useThemeDark(store)
      const [attempt, setAttempt] = useState(0)
      const [reloadKey, setReloadKey] = useState(0)
      const [phase, setPhase] = useState('probing')
      const [info, setInfo] = useState(null)
      const [error, setError] = useState('')
      const frameRef = useRef(null)
      const darkRef = useRef(dark)
      darkRef.current = dark
      const themeForLoad = useRef(dark ? 'dark' : 'light')
      const restartingRef = useRef(false)

      // The base answers on its own origin; read the Host's status document until it
      // reports a running base, a definite failure, or we give up polling. Once it is
      // ready the loop keeps watching at a lower rate, so a base that dies after the
      // first frame is reported in the panel instead of leaving a dead iframe.
      useEffect(() => {
        let cancelled = false
        let timer = null
        let tries = 0
        let sawReady = false
        let lastPid = null
        setPhase('probing')
        setError('')

        const schedule = (delay) => {
          if (cancelled) return
          timer = setTimeout(poll, delay)
        }

        const poll = async () => {
          tries += 1
          try {
            const response = await fetch(STATUS_PATH, {
              headers: { accept: 'application/json' },
              cache: 'no-store',
              credentials: 'same-origin',
            })
            if (!response.ok) throw new Error(`status ${response.status}`)
            const value = await response.json()
            if (cancelled) return
            setInfo(value)
            if (value.phase === 'restarting' || restartingRef.current) {
              setPhase('starting')
              schedule(700)
              return
            }
            if (value.running && value.frameUrl) {
              if (value.pid && lastPid && value.pid !== lastPid) {
                themeForLoad.current = darkRef.current ? 'dark' : 'light'
                setReloadKey((current) => current + 1)
              }
              lastPid = value.pid ?? lastPid
              sawReady = true
              setPhase('ready')
              schedule(8000)
              return
            }
            if (sawReady || value.phase === 'error' || value.mode === 'blocked' || value.mode === 'crashed') {
              setError(value.error || t('failed'))
              setPhase('error')
              return
            }
            setPhase(tries > 4 ? 'starting' : 'probing')
          } catch (cause) {
            if (cancelled) return
            if (sawReady || restartingRef.current) {
              // A status read that fails while the frame is up (or restarting) is not a crash;
              // keep watching instead of blanking a working panel.
              schedule(restartingRef.current ? 700 : 8000)
              return
            }
            if (tries >= 3) {
              // No status route (an older Host, or the route failed): frame the base
              // directly rather than refusing to show anything.
              setInfo({ running: true, frameUrl: FALLBACK_FRAME, themeSync: false, logs: [] })
              sawReady = true
              setPhase('ready')
              return
            }
            setPhase('probing')
            void cause
          }
          if (!sawReady && tries >= 30) {
            setError(t('timeout'))
            setPhase('error')
            return
          }
          schedule(sawReady ? 8000 : 700)
        }

        poll()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [attempt, t])

      const frameUrl = info?.frameUrl || FALLBACK_FRAME
      const frameOrigin = useMemo(() => {
        try {
          return new URL(frameUrl).origin
        } catch {
          return new URL(FALLBACK_FRAME).origin
        }
      }, [frameUrl])
      const src = useMemo(() => {
        if (phase !== 'ready') return null
        try {
          const url = new URL(frameUrl)
          url.searchParams.set('theme', themeForLoad.current)
          url.searchParams.set('embed', '1')
          if (reloadKey > 0) url.searchParams.set('reload', String(reloadKey))
          return url.toString()
        } catch {
          return frameUrl
        }
      }, [phase, frameUrl, reloadKey])

      const postTheme = useCallback(() => {
        const win = frameRef.current && frameRef.current.contentWindow
        if (!win) return
        try {
          // RT-10: Send postMessage to explicit frame origin, never '*'
          win.postMessage(
            { type: 'dsh-workbench:theme', mode: dark ? 'dark' : 'light', dark },
            frameOrigin,
          )
        } catch {}
      }, [dark, frameOrigin])

      useEffect(() => {
        postTheme()
      }, [postTheme, src])

      const restart = useCallback(async () => {
        if (restartingRef.current) return
        restartingRef.current = true
        setPhase('starting')
        setError('')
        try {
          // RT-01: Send custom CSRF guard header required by /workbench-bridge/restart
          await fetch(RESTART_PATH, {
            method: 'POST',
            headers: { 'X-Workbench-Bridge': '1' },
            cache: 'no-store',
            credentials: 'same-origin',
          })
        } catch {} finally {
          restartingRef.current = false
          themeForLoad.current = darkRef.current ? 'dark' : 'light'
          setReloadKey((current) => current + 1)
          setAttempt((value) => value + 1)
        }
      }, [])

      useEffect(() => {
        const onMessage = (event) => {
          const frameWin = frameRef.current && frameRef.current.contentWindow
          // RT-10: Validate both event.source AND event.origin against expected frame origin
          if (!frameWin || event.source !== frameWin || event.origin !== frameOrigin) return
          const data = event && event.data
          if (!data || typeof data !== 'object') return
          if (data.type === 'dsh-workbench:restart') {
            void restart()
          }
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
      }, [restart, frameOrigin])

      const tone = phase === 'ready' ? 'ok' : phase === 'error' ? 'error' : 'warn'
      // One wording for both seats of the same state, so the chip and the headline
      // never disagree about whether the base is starting or merely being reached.
      const progressText =
        info?.phase === 'spawning' || info?.phase === 'restarting' || phase === 'starting'
          ? t('starting')
          : t('connecting')
      const statusText =
        phase === 'ready' ? t('online') : phase === 'error' ? t('offline') : progressText

      return h(
        'div',
        { className: 'wb-bridge-root' },
        h(Styles),
        phase !== 'ready'
          ? h(
              'div',
              { className: 'wb-bridge-bar' },
              h(Glyph, { size: 15, active: true }),
              h('span', { className: 'wb-bridge-title' }, t('title')),
              h('span', { className: 'wb-bridge-dot', 'data-tone': tone }),
              h('span', { className: 'wb-bridge-status' }, statusText),
              h('span', { className: 'wb-bridge-spacer' }),
            )
          : null,
        phase === 'ready'
          ? h('iframe', {
              ref: frameRef,
              className: 'wb-bridge-frame',
              src,
              title: t('title'),
              onLoad: postTheme,
              allow: 'clipboard-read; clipboard-write; fullscreen',
              style: { colorScheme: dark ? 'dark' : 'light' },
            })
          : h(
              'div',
              { className: 'wb-bridge-state' },
              phase === 'error'
                ? null
                : h('span', { className: 'wb-bridge-spinner', 'aria-hidden': true }),
              h(
                'span',
                { className: 'wb-bridge-headline' },
                phase === 'error' ? t('failed') : progressText,
              ),
              phase === 'error' && error
                ? h('span', { className: 'wb-bridge-hint' }, error)
                : null,
              phase === 'error' ? h('span', { className: 'wb-bridge-hint' }, t('hint')) : null,
              phase === 'error'
                ? (info?.logs || []).length
                  ? h('pre', { className: 'wb-bridge-logs' }, info.logs.slice(-12).join('\n'))
                  : null
                : null,
              h(
                'div',
                { className: 'wb-bridge-actions' },
                phase === 'error'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'wb-bridge-button',
                        onClick: () => setAttempt((value) => value + 1),
                      },
                      t('retry'),
                    )
                  : null,
                phase === 'error'
                  ? h(
                      'button',
                      { type: 'button', className: 'wb-bridge-button', onClick: restart },
                      t('restart'),
                    )
                  : null,
              ),
            ),
      )
    }

    return {
      inject: ['slots', 'theme', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'workbench-dsh-bridge: dictionaries')
        const t = ctx.locale.bind(NS)
        const store = createThemeStore(ctx)
        ctx.effect(() => store.connect(), 'workbench-dsh-bridge: theme channel')

        // One id fills two seats: the sidebar entry owns the button, and `main`
        // receives the matching key when that entry is selected.
        ctx.slots.inject('sidebar.panellist', () => {
          const off = ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              label: () => t('nav'),
              locale: NS,
            },
            (owner = {}) => h(Glyph, { size: owner.size ?? 16, active: Boolean(owner.active) }),
          )
          return typeof off === 'function' ? off : () => {}
        })

        ctx.slots.inject('main', () => {
          const off = ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
              inject: () => ({ t, store }),
            },
            (props) => h(WorkbenchPanel, props),
          )
          return typeof off === 'function' ? off : () => {}
        })
      },
    }
  },
})
