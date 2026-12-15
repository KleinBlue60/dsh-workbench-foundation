window.__ModuleLoader__.load({
  id: '@workbench/dsh-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'workbench-dsh-bridge'
    const PANEL_ID = 'workbench'
    const STEP_CHAIN_TAB_ID = 'workbench.step-chain'
    const STATUS_PATH = '/workbench-bridge/status'
    const RESTART_PATH = '/workbench-bridge/restart'
    const SLOTS_PREFIX = '/workbench-bridge/slots/'
    const FALLBACK_FRAME = 'http://127.0.0.1:3090/'
    const AVATAR_SWATCHES = ['#2B5B84', '#C15F3C', '#5A5D66', '#2F6F4E', '#6D4C9F']

    const DICTIONARIES = {
      zh: {
        nav: '工作台基座', title: '工作台基座', settingsNav: '多端协作', stepChainTitle: '工作台接力',
        connecting: '正在连接工作台基座…', starting: '正在启动工作台基座…', failed: '无法连接到工作台基座',
        retry: '重试', restart: '重启基座', online: '已连接', offline: '基座重连中',
        hint: '请确认基座已构建（pnpm build）且 3090 端口可用；下方是最近的启动日志。',
        timeout: '等待工作台基座超时。', relay: '接力', tighten: '收紧为只读', elevate: '提权',
        confirmGrant: '确认提权', cancel: '取消', stepChainBtn: '步骤链 ▾', viewSteps: '查看步骤 ›',
        startRun: '开始执行', running: '运行中…', done: '已完成', error: '失败', expand: '展开全文',
        collapse: '收起', clamped: '已钳制', mergePending: '待合并审阅', mergeApprove: '确认合并',
        mergeReject: '拒绝合并', addStep: '+ 添加步骤', openCompare: '打开对比台 ↗',
        followupPlaceholder: '向该隔离会话单独追问…', send: '发送', scanHarnesses: '自动扫描本机执行端',
        settingsDesc: '自动扫描本机可用执行端，每端仅配置启用态、全局默认权限与头像标识。',
        permLabel: '全局默认权限', avatarLabel: '头像色', enabledOn: '已启用', enabledOff: '未启用',
      },
      en: {
        nav: 'Workbench base', title: 'Workbench base', settingsNav: 'Multi-Harness', stepChainTitle: 'Workbench Relay',
        connecting: 'Connecting to the workbench base…', starting: 'Starting the workbench base…',
        failed: 'Cannot reach the workbench base', retry: 'Retry', restart: 'Restart base',
        online: 'Connected', offline: 'Reconnecting base',
        hint: 'Make sure the base is built (pnpm build) and port 3090 is free; recent startup output is below.',
        timeout: 'Timed out waiting for the workbench base.', relay: 'Relay', tighten: 'Tighten readonly',
        elevate: 'Elevate', confirmGrant: 'Confirm grant', cancel: 'Cancel', stepChainBtn: 'Steps ▾',
        viewSteps: 'View steps ›', startRun: 'Start run', running: 'Running…', done: 'Done', error: 'Failed',
        expand: 'Expand', collapse: 'Collapse', clamped: 'Clamped', mergePending: 'Merge review',
        mergeApprove: 'Merge', mergeReject: 'Reject', addStep: '+ Add step', openCompare: 'Open compare ↗',
        followupPlaceholder: 'Follow up in this isolated session…', send: 'Send',
        scanHarnesses: 'Scan local harnesses',
        settingsDesc: 'Auto-scan local harnesses. Configure only enabled state, default permission, and avatar.',
        permLabel: 'Default permission', avatarLabel: 'Avatar', enabledOn: 'Enabled', enabledOff: 'Disabled',
      },
    }

    const STYLES = [
      '.wb-bridge-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-canvas));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}',
      '.wb-bridge-bar{display:flex;align-items:center;gap:8px;height:36px;padding:0 10px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-surface))}',
      '.wb-bridge-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}.wb-bridge-dot{width:6px;height:6px;flex:none;border-radius:9999px;background:var(--dsw-alias-state-idle-primary,var(--dsw-alias-text-muted))}',
      '.wb-bridge-dot[data-tone="ok"]{background:var(--dsw-alias-state-success-primary,var(--dsw-alias-success))}.wb-bridge-dot[data-tone="warn"]{background:var(--dsw-alias-state-warn-primary,var(--dsw-alias-warn))}.wb-bridge-dot[data-tone="error"]{background:var(--dsw-alias-state-error-primary,var(--dsw-alias-danger))}',
      '.wb-bridge-status{font-size:11px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary))}.wb-bridge-spacer{flex:1 1 auto}',
      '.wb-bridge-btn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;font:inherit;font-size:12px;line-height:1;color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary));background:transparent;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));border-radius:6px;cursor:pointer}.wb-bridge-btn:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-hover));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}',
      '.wb-bridge-btn[data-primary="true"]{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-accent-solid));color:var(--dsw-alias-label-on-color,var(--dsw-alias-accent-solid-text));border-color:transparent}.wb-bridge-btn[data-primary="true"]:hover{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-accent-solid-hover))}.wb-bridge-btn[data-ghost="true"]{border-color:transparent;padding:0 6px}.wb-bridge-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.wb-bridge-frame{flex:1 1 auto;width:100%;height:100%;min-height:0;display:block;border:0;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-canvas))}.wb-bridge-state{flex:1 1 auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center}',
      '.wb-bridge-spinner{width:14px;height:14px;border-radius:9999px;border:1.5px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-strong));border-top-color:var(--dsw-alias-brand-primary,var(--dsw-alias-brand));animation:wb-bridge-spin .9s linear infinite}@keyframes wb-bridge-spin{to{transform:rotate(360deg)}}',
      '.wb-bridge-headline{font-size:13px;font-weight:600}.wb-bridge-hint{max-width:560px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary))}',
      '.wb-bridge-logs{width:100%;max-width:640px;max-height:160px;margin:0;padding:8px 10px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;text-align:left;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary));background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-elevated));border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));border-radius:6px}',
      '.wb-bridge-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}.wb-slot-dock{display:flex;flex-direction:column;gap:6px;padding:6px 10px;margin:0 0 6px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary));font-size:12.5px}',
      '.wb-slot-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.wb-slot-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums;font-size:11px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary))}',
      '.wb-slot-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:9999px;font-size:11px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-elevated));color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary))}.wb-slot-pill[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-warn));border-color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-warn))}.wb-slot-pill[data-tone="ok"]{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-success))}.wb-slot-pill[data-tone="error"]{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-danger))}',
      '.wb-slot-tail{display:flex;flex-direction:column;gap:8px;margin-top:8px}.wb-slot-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}',
      '.wb-slot-avatar{width:22px;height:22px;border-radius:9999px;border:0;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;color:var(--dsw-alias-label-on-color,var(--dsw-alias-accent-solid-text));cursor:pointer;flex:none}',
      '.wb-slot-preview{margin:0;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--dsw-alias-text-secondary));white-space:pre-wrap;word-break:break-word}.wb-slot-preview[data-collapsed="true"]{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.wb-slot-pane{display:flex;flex-direction:column;height:100%;min-height:0;padding:12px;gap:10px;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-canvas));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}.wb-slot-scroll{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px}',
      '.wb-slot-overlay-backdrop{position:fixed;inset:0;z-index:80;display:flex;justify-content:flex-end;background:var(--dsw-alias-bg-mask-1,var(--dsw-alias-bg-hover))}.wb-slot-drawer{width:min(420px,92vw);height:100%;display:flex;flex-direction:column;gap:10px;padding:14px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary));border-left:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle))}',
      '.wb-slot-input{flex:1 1 auto;min-width:0;height:28px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-subtle));background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-surface));color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary));font:inherit;font-size:12.5px}',
      '.wb-slot-settings{display:flex;flex-direction:column;gap:12px;padding:4px 0;color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}.wb-slot-setting-card{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:10px;border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1))}',
      '.wb-slot-swatch{width:16px;height:16px;border-radius:9999px;border:2px solid transparent;cursor:pointer;padding:0}.wb-slot-swatch[data-active="true"]{border-color:var(--dsw-alias-label-primary,var(--dsw-alias-text-primary))}',
    ].join('')

    const Styles = () => h('style', { 'data-dsh-workbench-bridge': '' }, STYLES)
    const row = (extra, ...kids) => h('div', { className: 'wb-slot-row', ...(extra || {}) }, ...kids)
    const mono = (text) => h('span', { className: 'wb-slot-mono' }, text)
    const spacer = () => h('span', { className: 'wb-bridge-spacer' })
    const pill = (text, tone) => h('span', { className: 'wb-slot-pill', ...(tone ? { 'data-tone': tone } : {}) }, text)
    const btn = (label, onClick, opts) =>
      h('button', { type: 'button', className: 'wb-bridge-btn', onClick, ...(opts || {}) }, label)
    const safeDispose = (off) => (typeof off === 'function' ? off : () => off?.dispose?.())

    function Glyph({ size = 16, active = false }) {
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true,
          style: { display: 'block', color: active ? 'var(--dsw-alias-brand-primary)' : 'currentColor' } },
        h('rect', { x: 5.2, y: 8.2, width: 25.6, height: 19.6, rx: 4, stroke: 'currentColor', strokeWidth: 2.1 }),
        h('path', { d: 'M13.2 8.6v18.8', stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round' }),
        h('circle', { cx: 9.2, cy: 13.2, r: 1.35, fill: 'currentColor' }),
        h('circle', { cx: 9.2, cy: 18, r: 1.35, fill: 'currentColor' }),
        h('path', { d: 'M17.4 14.4h8.4M17.4 19h6', stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round' }),
      )
    }

    function HarnessAvatar({ harness, onClick, title }) {
      const label = String(harness?.displayName || harness?.harnessId || '?').slice(0, 1).toUpperCase()
      return h('button', {
        type: 'button',
        className: 'wb-slot-avatar',
        title: title || harness?.displayName || harness?.harnessId,
        style: { background: harness?.avatarColor || 'var(--dsw-alias-button-primary-fill)' },
        onClick,
      }, label)
    }

    function createThemeStore(ctx) {
      const listeners = new Set()
      const read = () => {
        try { return ctx.theme.getTheme().active.colorScheme === 'dark' } catch { return false }
      }
      const store = {
        dark: read(),
        getSnapshot: () => store.dark,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        connect() {
          store.dark = read()
          const off = ctx.on('theme/change', () => {
            const next = read()
            if (next === store.dark) return
            store.dark = next
            for (const fn of [...listeners]) fn()
          })
          return safeDispose(off)
        },
      }
      return store
    }

    function useStoreValue(store, select) {
      const [val, setVal] = useState(() => select(store.getSnapshot()))
      useEffect(() => {
        const sync = () => setVal(select(store.getSnapshot()))
        sync()
        return store.subscribe(sync)
      }, [store])
      return val
    }

    function createSlotsStore() {
      const listeners = new Set()
      let reconnectTimer = null, streamAbort = null, streamGen = 0, retries = 0, disposed = false
      let hostStatusOff = null, wakeOff = null, sidebarRightSvc = null, layoutSvc = null
      const snapshot = {
        offline: false, loading: false, error: '', stepChainOpen: false,
        activeFlowId: null, drawerSessionId: null, targetRoutePath: '', hostSessionStatuses: new Map(),
        data: {
          hostBridgeConnected: false,
          /** @type {Array<Record<string, any>>} */ sessions: [],
          /** @type {Array<Record<string, any>>} */ flows: [],
          /** @type {Array<Record<string, any>>} */ approvals: [],
          /** @type {Array<Record<string, any>>} */ mergeReviews: [],
          /** @type {Array<Record<string, any>>} */ harnesses: [],
          compare: { componentId: 'comp-compare', available: false, path: '/plugins/harness-compare', embedPath: '/plugins/harness-compare?embed=1' },
        },
      }
      const emit = () => { for (const fn of [...listeners]) { try { fn() } catch {} } }
      const applySnapshot = (body) => {
        if (disposed || !body || typeof body !== 'object') return
        snapshot.offline = false; snapshot.error = ''
        snapshot.data = {
          hostBridgeConnected: Boolean(body.hostBridgeConnected),
          sessions: Array.isArray(body.sessions) ? body.sessions : [],
          flows: Array.isArray(body.flows) ? body.flows : [],
          approvals: Array.isArray(body.approvals) ? body.approvals : [],
          mergeReviews: Array.isArray(body.mergeReviews) ? body.mergeReviews : [],
          harnesses: Array.isArray(body.harnesses) ? body.harnesses : [],
          compare: body.compare || snapshot.data.compare,
        }
        emit()
      }
      const fetchState = async () => {
        if (disposed || typeof fetch !== 'function') return
        try {
          const res = await fetch(`${SLOTS_PREFIX}state`, { headers: { accept: 'application/json', 'X-Workbench-Bridge': '1' }, cache: 'no-store', credentials: 'same-origin' })
          if (!res.ok) { snapshot.offline = true; emit(); return }
          applySnapshot(await res.json())
        } catch { if (!disposed) { snapshot.offline = true; emit() } }
      }
      const postAction = async (subpath, payload) => {
        if (typeof fetch !== 'function') return { ok: false, error: 'fetch unavailable' }
        snapshot.loading = true; emit()
        try {
          const res = await fetch(`${SLOTS_PREFIX}${subpath}`, {
            method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'X-Workbench-Bridge': '1' },
            cache: 'no-store', credentials: 'same-origin', body: JSON.stringify(payload || {}),
          })
          const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
          snapshot.error = !res.ok || body.ok === false ? (body.error || `HTTP ${res.status}`) : ''
          await fetchState()
          return body
        } catch (err) {
          snapshot.error = String(err?.message || err)
          return { ok: false, error: snapshot.error }
        } finally { snapshot.loading = false; emit() }
      }
      const scheduleReconnect = (gen) => {
        if (disposed || gen !== streamGen) return
        if (reconnectTimer) clearTimeout(reconnectTimer)
        const delayMs = Math.min(8000, 500 * Math.pow(2, Math.min(retries++, 4)))
        reconnectTimer = setTimeout(() => { reconnectTimer = null; void connectStream() }, delayMs)
      }
      const processSseBuffer = (buf) => {
        const blocks = buf.split(/\r?\n\r?\n/)
        const rest = blocks.pop() || ''
        for (const block of blocks) {
          let eventName = 'message'; const dataLines = []
          for (const line of block.split(/\r?\n/)) {
            if (!line || line[0] === ':') continue
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
          }
          if (!dataLines.length) continue
          if (eventName === 'state' || eventName === 'message') {
            try { applySnapshot(JSON.parse(dataLines.join('\n'))) } catch {}
          }
        }
        return rest
      }
      const connectStream = async () => {
        if (disposed || typeof fetch !== 'function') return
        const gen = ++streamGen
        try { streamAbort?.abort() } catch {}
        const ac = typeof AbortController === 'function' ? new AbortController() : null
        streamAbort = ac
        try {
          const res = await fetch(`${SLOTS_PREFIX}events`, {
            headers: { accept: 'text/event-stream', 'X-Workbench-Bridge': '1' },
            cache: 'no-store', credentials: 'same-origin', ...(ac ? { signal: ac.signal } : {}),
          })
          if (disposed || gen !== streamGen) return
          if (!res.ok) { snapshot.offline = true; emit(); scheduleReconnect(gen); return }
          retries = 0
          if (!res.body || typeof res.body.getReader !== 'function') {
            try { applySnapshot(await res.json()) } catch {}
            scheduleReconnect(gen); return
          }
          const reader = res.body.getReader()
          const decoder = typeof TextDecoder === 'function' ? new TextDecoder() : null
          let sseBuf = ''
          while (!disposed && gen === streamGen) {
            const { value, done } = await reader.read()
            if (done) break
            const chunk = decoder ? decoder.decode(value, { stream: true }) : String.fromCharCode(...value)
            sseBuf = processSseBuffer(sseBuf + chunk)
          }
          if (!disposed && gen === streamGen) { snapshot.offline = true; emit(); scheduleReconnect(gen) }
        } catch {
          if (!disposed && gen === streamGen && !ac?.signal?.aborted) { snapshot.offline = true; emit(); scheduleReconnect(gen) }
        }
      }
      const reconnect = (force = false) => {
        if (disposed || (!force && !snapshot.offline && !reconnectTimer)) return
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
        retries = 0
        void connectStream()
      }
      return {
        getSnapshot: () => snapshot,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        start() {
          const onWake = () => { if (typeof document === 'undefined' || document.visibilityState !== 'hidden') reconnect(false) }
          window?.addEventListener?.('online', onWake)
          if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onWake)
          wakeOff = () => {
            window?.removeEventListener?.('online', onWake)
            if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onWake)
          }
          void connectStream()
        },
        dispose() {
          disposed = true; streamGen += 1
          if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
          try { streamAbort?.abort() } catch {}
          wakeOff?.(); hostStatusOff?.(); listeners.clear()
        },
        reconnect,
        bindSessionStatus(statusSource) {
          hostStatusOff?.(); hostStatusOff = null
          if (!statusSource || typeof statusSource.getSnapshot !== 'function') return
          const sync = () => { try { const cur = statusSource.getSnapshot(); snapshot.hostSessionStatuses = cur instanceof Map ? cur : new Map(); emit() } catch {} }
          sync()
          if (typeof statusSource.subscribe === 'function') hostStatusOff = statusSource.subscribe(sync)
        },
        setSidebarRight(svc) { sidebarRightSvc = svc || null },
        setLayout(svc) { layoutSvc = svc || null },
        hasNativeSidebarRight: () => Boolean(sidebarRightSvc && typeof sidebarRightSvc.openTab === 'function'),
        openStepChain(flowId, sessionId) {
          if (flowId) snapshot.activeFlowId = flowId
          snapshot.stepChainOpen = true; emit()
          if (sidebarRightSvc?.openTab) { try { sidebarRightSvc.openTab(STEP_CHAIN_TAB_ID, { params: { sessionId, flowId: snapshot.activeFlowId } }) } catch {} }
          if (snapshot.offline) void fetchState()
        },
        closeStepChain() { snapshot.stepChainOpen = false; emit() },
        openSessionDrawer(sessionId) { snapshot.drawerSessionId = sessionId || null; emit(); if (sessionId && snapshot.offline) void fetchState() },
        closeSessionDrawer() { snapshot.drawerSessionId = null; emit() },
        openCompareView() {
          const path = snapshot.data.compare?.path || '/plugins/harness-compare'
          snapshot.targetRoutePath = path; emit()
          if (typeof layoutSvc?.selectPanel === 'function') { try { layoutSvc.selectPanel(PANEL_ID); return } catch {} }
          if (typeof layoutSvc?.openPanel === 'function') { try { layoutSvc.openPanel(PANEL_ID); return } catch {} }
          if (typeof window !== 'undefined' && typeof window.open === 'function') {
            window.open(`${FALLBACK_FRAME.replace(/\/$/, '')}${path}`, '_blank', 'noopener,noreferrer')
          }
        },
        refresh: fetchState,
        post: postAction,
      }
    }

    function InputDockSlot({ sessionId, t, slotsStore }) {
      const snap = useStoreValue(slotsStore, (s) => ({
        offline: s.offline,
        data: s.data,
        hostStatus: sessionId ? s.hostSessionStatuses?.get?.(sessionId) : undefined,
      }))
      const [confirmLevel, setConfirmLevel] = useState(null)

      const activeFlow = snap.data.flows.find((f) => f.status === 'running') || snap.data.flows[0]
      const activeSession =
        snap.data.sessions.find((s) => s.adapterSessionId === sessionId || s.managedSessionId === sessionId) ||
        snap.data.sessions[0]
      const pendingApprovals = snap.data.approvals.length + snap.data.mergeReviews.length
      const hostPending = snap.hostStatus?.pendingInteraction
      if (!activeFlow && !activeSession && !pendingApprovals && !hostPending) return null

      const currentPerm = activeSession?.effectivePermission || 'ask'
      const nextElevate = currentPerm === 'readonly' ? 'ask' : 'auto'
      const completedSteps = activeFlow ? activeFlow.steps.filter((s) => s.status === 'completed').length : 0
      const targetSid = activeSession?.managedSessionId || sessionId || 'dsh-active'
      const targetHarness = activeSession?.harnessId || 'dsh'

      const sendPerm = (level) => {
        setConfirmLevel(null)
        void slotsStore.post('permission/grant', { sessionId: targetSid, harnessId: targetHarness, level, grantedByHuman: true })
      }

      return h(
        'div',
        { className: 'wb-slot-dock', 'data-slot': 'conversation.input.dock' },
        h(Styles),
        row(null,
          h('span', { className: 'wb-bridge-dot', 'data-tone': snap.offline || pendingApprovals ? 'warn' : 'ok' }),
          mono(snap.offline
            ? t('offline')
            : activeFlow
              ? `${t('relay')}: ${completedSteps}/${activeFlow.steps.length} · ${targetHarness} · ${currentPerm}`
              : `${targetHarness} · ${currentPerm}`),
          pendingApprovals > 0 || hostPending ? pill(`${t('mergePending')} (${pendingApprovals || 1})`, 'warn') : null,
          spacer(),
          !snap.offline && currentPerm !== 'readonly' ? btn(t('tighten'), () => sendPerm('readonly')) : null,
          !snap.offline && currentPerm !== 'auto' ? btn(`${t('elevate')} ${nextElevate}`, () => setConfirmLevel(nextElevate)) : null,
          btn(t('stepChainBtn'), () => slotsStore.openStepChain(activeFlow?.flowId, sessionId)),
        ),
        confirmLevel
          ? row({ 'data-grant-confirm': 'true' },
              pill(`⚠ ${targetHarness} → ${confirmLevel}`, 'warn'),
              spacer(),
              btn(t('cancel'), () => setConfirmLevel(null)),
              btn(t('confirmGrant'), () => sendPerm(confirmLevel), { 'data-primary': 'true' }),
            )
          : null,
      )
    }

    function TurnTailSlot({ sessionId, turn, t, slotsStore }) {
      const data = useStoreValue(slotsStore, (s) => s.data)
      const [expanded, setExpanded] = useState({})
      const flow = data.flows.find((f) => {
        if (f.dshSessionId && sessionId && f.dshSessionId !== sessionId) return false
        if (f.dshTurn !== undefined && turn !== undefined && f.dshTurn !== turn) return false
        return true
      })
      if (!flow || !Array.isArray(flow.steps) || flow.steps.length === 0) return null

      const harnessMap = new Map(data.harnesses.map((x) => [x.harnessId, x]))
      const stepIndexById = new Map(flow.steps.map((s) => [s.stepId, s.index]))

      return h(
        'div',
        { className: 'wb-slot-tail', 'data-slot': 'conversation.chat.turnTail' },
        h(Styles),
        h('div', { className: 'wb-slot-card', 'data-card': 'step-summary' },
          row(null,
            h('span', { className: 'wb-bridge-title' }, `${flow.name} · ${flow.steps.length} 步`),
            mono(flow.steps.map((s) => s.title).join(' → ')),
            spacer(),
            btn(t('viewSteps'), () => slotsStore.openStepChain(flow.flowId, sessionId), { 'data-ghost': 'true' }),
            flow.status === 'draft'
              ? btn(t('startRun'), () => void slotsStore.post('flow/run', { flowId: flow.flowId }), { 'data-primary': 'true' })
              : pill(flow.status === 'running' ? t('running') : flow.status === 'completed' ? t('done') : t('error'),
                  flow.status === 'failed' ? 'error' : flow.status === 'completed' ? 'ok' : 'warn'),
          ),
        ),
        ...flow.steps.filter((s) => s.status !== 'pending').map((step) => {
          const harness = harnessMap.get(step.harnessId) || { harnessId: step.harnessId, displayName: step.harnessId }
          const isOpen = Boolean(expanded[step.stepId])
          const relayFrom = step.handoffFromStepIds?.length
            ? step.handoffFromStepIds.map((id) => `第${stepIndexById.get(id) || id}步`).join('+')
            : step.index >= 2 ? `第${step.index - 1}步` : ''
          return h('div', { key: step.stepId, className: 'wb-slot-card', 'data-step-bubble': step.stepId },
            row(null,
              h(HarnessAvatar, { harness, onClick: () => slotsStore.openSessionDrawer(step.sessionId || step.stepId) }),
              h('span', { className: 'wb-bridge-title' }, harness.displayName),
              pill(`${step.branchName || step.isolation} · ${step.effectivePermission}`),
              step.clamped ? pill(t('clamped'), 'warn') : null,
              step.mergeReviewId ? pill(t('mergePending'), 'warn') : null,
              spacer(),
              relayFrom ? mono(`↪ 接力自 ${relayFrom}`) : null,
              step.durationMs !== undefined ? mono(`${(step.durationMs / 1000).toFixed(1)}s`) : null,
            ),
            step.outputPreview || step.outputText || step.error
              ? h('p', { className: 'wb-slot-preview', 'data-collapsed': isOpen ? 'false' : 'true' },
                  step.error || (isOpen ? step.outputText || step.outputPreview : step.outputPreview || step.outputText))
              : null,
            step.outputText && step.outputText.length > 140
              ? row(null, btn(isOpen ? t('collapse') : t('expand'),
                  () => setExpanded((prev) => ({ ...prev, [step.stepId]: !isOpen })), { 'data-ghost': 'true' }))
              : null,
          )
        }),
      )
    }

    function StepChainPanel({ t, slotsStore, onClose }) {
      const snap = useStoreValue(slotsStore, (s) => ({ data: s.data, activeFlowId: s.activeFlowId }))
      const [adding, setAdding] = useState(false)
      const [newTitle, setNewTitle] = useState('')
      const [newHarness, setNewHarness] = useState('claude')
      const [newInstruction, setNewInstruction] = useState('')

      const flow = snap.data.flows.find((f) => f.flowId === snap.activeFlowId) || snap.data.flows[0]
      const harnessMap = new Map(snap.data.harnesses.map((x) => [x.harnessId, x]))

      const submitStep = async () => {
        const title = newTitle.trim() || `步骤 ${(flow?.steps?.length || 0) + 1}`
        const prevSteps = (flow?.steps || []).map((s) => ({
          stepId: s.stepId, title: s.title, harnessId: s.harnessId, instruction: s.instruction,
          permission: s.requestedPermission, isolation: s.isolation,
          ...(s.handoffFromStepIds?.length ? { handoffFromStepIds: s.handoffFromStepIds } : {}),
        }))
        const prevId = prevSteps.length ? prevSteps[prevSteps.length - 1].stepId : undefined
        await slotsStore.post('flow/draft', {
          flowId: flow?.flowId,
          name: flow?.name || t('stepChainTitle'),
          steps: [...prevSteps, {
            stepId: `step_${prevSteps.length + 1}`,
            title,
            harnessId: newHarness,
            instruction: newInstruction.trim() || title,
            permission: newHarness === 'dsh' ? 'readonly' : 'ask',
            isolation: newHarness === 'dsh' ? 'readonly-session' : 'git-worktree',
            ...(prevId ? { handoffFromStepIds: [prevId] } : {}),
          }],
        })
        setNewTitle(''); setNewInstruction(''); setAdding(false)
      }

      return h(
        'div',
        { className: 'wb-slot-pane', 'data-component': 'comp-step-chain' },
        h(Styles),
        row(null, h('span', { className: 'wb-bridge-title' }, flow?.name || t('stepChainTitle')), spacer(), onClose ? btn('╳', onClose) : null),
        h('div', { className: 'wb-slot-scroll' },
          ...(flow?.steps || []).map((step) => {
            const harness = harnessMap.get(step.harnessId) || { harnessId: step.harnessId, displayName: step.harnessId }
            return h('div', { key: step.stepId, className: 'wb-slot-card' },
              row(null,
                mono(`#${step.index}`),
                h(HarnessAvatar, { harness, onClick: () => slotsStore.openSessionDrawer(step.sessionId || step.stepId) }),
                h('span', { className: 'wb-bridge-title' }, `${harness.displayName} · ${step.title}`),
                spacer(),
                pill(step.effectivePermission, step.clamped ? 'warn' : undefined),
              ),
              row(null,
                step.handoffFromStepIds?.length ? mono(`↪ ${step.handoffFromStepIds.join(',')}`) : null,
                mono(step.status),
                spacer(),
                step.sessionId ? btn('详情', () => slotsStore.openSessionDrawer(step.sessionId), { 'data-ghost': 'true' }) : null,
              ),
            )
          }),
          adding
            ? h('div', { className: 'wb-slot-card' },
                h('input', { className: 'wb-slot-input', placeholder: '步骤名称', value: newTitle, onChange: (e) => setNewTitle(e.target.value) }),
                h('select', { className: 'wb-slot-input', value: newHarness, onChange: (e) => setNewHarness(e.target.value) },
                  ...snap.data.harnesses.map((item) => h('option', { key: item.harnessId, value: item.harnessId }, item.displayName))),
                h('input', { className: 'wb-slot-input', placeholder: '任务指令', value: newInstruction, onChange: (e) => setNewInstruction(e.target.value) }),
                row(null, btn(t('cancel'), () => setAdding(false)), btn(t('addStep'), submitStep, { 'data-primary': 'true' })),
              )
            : null,
        ),
        row(null,
          btn(t('addStep'), () => setAdding((v) => !v)),
          flow?.status === 'draft' ? btn(t('startRun'), () => void slotsStore.post('flow/run', { flowId: flow.flowId }), { 'data-primary': 'true' }) : null,
          spacer(),
          snap.data.compare?.available ? btn(t('openCompare'), () => slotsStore.openCompareView()) : null,
        ),
      )
    }

    function OverlayDrawersSlot({ t, slotsStore }) {
      const snap = useStoreValue(slotsStore, (s) => ({
        data: s.data,
        drawerSessionId: s.drawerSessionId,
        stepChainOpen: s.stepChainOpen,
      }))
      const [followup, setFollowup] = useState('')
      const showFallbackStepChain = snap.stepChainOpen && !slotsStore.hasNativeSidebarRight()
      const showSessionDrawer = Boolean(snap.drawerSessionId)

      useEffect(() => {
        if (!showSessionDrawer && !showFallbackStepChain) return
        const onKey = (ev) => {
          if (ev.key !== 'Escape') return
          if (showSessionDrawer) slotsStore.closeSessionDrawer()
          else if (showFallbackStepChain) slotsStore.closeStepChain()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [showSessionDrawer, showFallbackStepChain, slotsStore])

      if (!showSessionDrawer && !showFallbackStepChain) return null

      if (showSessionDrawer) {
        const session = snap.data.sessions.find((s) => s.managedSessionId === snap.drawerSessionId)
        const harness = snap.data.harnesses.find((x) => x.harnessId === session?.harnessId) || {
          harnessId: session?.harnessId || 'unknown',
          displayName: session?.harnessId || snap.drawerSessionId,
        }
        const mergeTicket = snap.data.mergeReviews.find((m) => m.managedSessionId === snap.drawerSessionId)
        const sendFollowup = async () => {
          const text = followup.trim()
          if (!text || !session) return
          setFollowup('')
          await slotsStore.post('session/followup', { sessionId: session.managedSessionId, text })
        }

        return h('div', {
          className: 'wb-slot-overlay-backdrop', role: 'dialog', 'aria-modal': 'true',
          'data-component': 'comp-session-drawer',
          onClick: (e) => { if (e.target === e.currentTarget) slotsStore.closeSessionDrawer() },
        },
          h(Styles),
          h('div', { className: 'wb-slot-drawer' },
            row(null,
              h(HarnessAvatar, { harness }),
              h('span', { className: 'wb-bridge-title' }, `${harness.displayName}${session?.branchName ? ` · ${session.branchName}` : ''}`),
              spacer(),
              btn(t('collapse'), () => slotsStore.closeSessionDrawer()),
            ),
            row(null, pill(session?.effectivePermission || 'ask'), session?.effectiveCwd ? mono(session.effectiveCwd) : null),
            h('pre', { className: 'wb-bridge-logs', style: { flex: '1 1 auto', maxHeight: 'none' } }, session?.streamText || '暂无隔离流输出'),
            mergeTicket
              ? row(null,
                  pill(`${t('mergePending')} (${mergeTicket.changes?.length || 0})`, 'warn'),
                  spacer(),
                  btn(t('mergeReject'), () => void slotsStore.post('merge/decide', { reviewId: mergeTicket.reviewId, decision: 'reject' })),
                  btn(t('mergeApprove'), () => void slotsStore.post('merge/decide', { reviewId: mergeTicket.reviewId, decision: 'merge' }), { 'data-primary': 'true' }),
                )
              : null,
            row(null,
              h('input', {
                className: 'wb-slot-input', placeholder: t('followupPlaceholder'), value: followup,
                onChange: (e) => setFollowup(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) void sendFollowup() },
              }),
              btn(t('send'), sendFollowup, { 'data-primary': 'true' }),
            ),
          ),
        )
      }

      return h('div', {
        className: 'wb-slot-overlay-backdrop', role: 'dialog', 'aria-modal': 'true',
        onClick: (e) => { if (e.target === e.currentTarget) slotsStore.closeStepChain() },
      }, h('div', { className: 'wb-slot-drawer' }, h(StepChainPanel, { t, slotsStore, onClose: () => slotsStore.closeStepChain() })))
    }

    function SettingsSectionSlot({ t, slotsStore }) {
      const snap = useStoreValue(slotsStore, (s) => ({ offline: s.offline, loading: s.loading, harnesses: s.data.harnesses }))
      useEffect(() => { if (slotsStore.getSnapshot().offline) void slotsStore.refresh() }, [slotsStore])
      return h('div', { className: 'wb-slot-settings', 'data-slot': 'settings.section' },
        h(Styles),
        row(null, h('span', { className: 'wb-bridge-headline' }, t('settingsNav')), spacer(),
          btn(t('scanHarnesses'), () => void slotsStore.post('settings/scan', {}), { disabled: snap.offline || snap.loading })),
        h('span', { className: 'wb-bridge-hint' }, snap.offline ? t('offline') : t('settingsDesc')),
        ...snap.harnesses.map((item) =>
          h('div', { key: item.harnessId, className: 'wb-slot-setting-card', 'data-harness': item.harnessId },
            row(null, h(HarnessAvatar, { harness: item }), h('span', { className: 'wb-bridge-title' }, `${item.displayName} (${item.harnessId})`),
              pill(item.detail, item.detected ? 'ok' : undefined), spacer(),
              btn(item.enabled ? t('enabledOn') : t('enabledOff'),
                () => void slotsStore.post('settings/harnesses', { harnessId: item.harnessId, enabled: !item.enabled }), { disabled: snap.offline })),
            row(null, mono(t('permLabel')),
              h('select', { className: 'wb-slot-input', style: { flex: '0 0 130px' }, disabled: snap.offline, value: item.defaultPermission,
                onChange: (e) => void slotsStore.post('settings/harnesses', { harnessId: item.harnessId, defaultPermission: e.target.value }) },
                h('option', { value: 'readonly' }, 'readonly'), h('option', { value: 'ask' }, 'ask'), h('option', { value: 'auto' }, 'auto')),
              spacer(), mono(t('avatarLabel')),
              ...AVATAR_SWATCHES.map((color) => h('button', {
                key: color, type: 'button', className: 'wb-slot-swatch', 'data-active': item.avatarColor === color ? 'true' : 'false',
                style: { background: color }, disabled: snap.offline, title: color,
                onClick: () => void slotsStore.post('settings/harnesses', { harnessId: item.harnessId, avatarColor: color }),
              }))),
          )),
      )
    }

    function WorkbenchPanel({ t, store, slotsStore }) {
      const dark = useStoreValue(store, (v) => v)
      const targetRoutePath = useStoreValue(slotsStore, (s) => s.targetRoutePath)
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

      useEffect(() => {
        let cancelled = false, timer = null, tries = 0, sawReady = false, lastPid = null
        setPhase('probing'); setError('')
        const schedule = (delay) => { if (!cancelled) timer = setTimeout(poll, delay) }
        const poll = async () => {
          tries += 1
          try {
            const response = await fetch(STATUS_PATH, { headers: { accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin' })
            if (!response.ok) throw new Error(`status ${response.status}`)
            const value = await response.json()
            if (cancelled) return
            setInfo(value)
            if (value.phase === 'restarting' || restartingRef.current || (sawReady && (value.phase === 'spawning' || value.phase === 'probing'))) {
              setPhase('starting'); schedule(700); return
            }
            if (value.running && value.frameUrl) {
              const pidChanged = Boolean(value.pid && lastPid && value.pid !== lastPid)
              if (pidChanged) {
                themeForLoad.current = darkRef.current ? 'dark' : 'light'
                setReloadKey((c) => c + 1)
              }
              if (!sawReady || pidChanged) slotsStore.reconnect(pidChanged)
              lastPid = value.pid ?? lastPid; sawReady = true; setError(''); setPhase('ready'); schedule(8000); return
            }
            if (value.mode === 'blocked') {
              setError(value.error || t('failed')); setPhase('error'); return
            }
            if (sawReady || value.phase === 'error' || value.mode === 'crashed') {
              setError(value.error || t('failed')); setPhase('error'); schedule(4000); return
            }
            setPhase(tries > 4 ? 'starting' : 'probing')
          } catch {
            if (cancelled) return
            if (sawReady || restartingRef.current) { schedule(restartingRef.current ? 700 : 8000); return }
            if (tries >= 3) { setInfo({ running: true, frameUrl: FALLBACK_FRAME, themeSync: false, logs: [] }); sawReady = true; setPhase('ready'); return }
            setPhase('probing')
          }
          if (!sawReady && tries >= 40) { setError(t('timeout')); setPhase('error'); schedule(4000); return }
          schedule(sawReady ? 8000 : 700)
        }
        poll()
        return () => { cancelled = true; if (timer) clearTimeout(timer) }
      }, [attempt, t])

      const frameUrl = info?.frameUrl || FALLBACK_FRAME
      const frameOrigin = useMemo(() => {
        try { return new URL(frameUrl).origin } catch { return new URL(FALLBACK_FRAME).origin }
      }, [frameUrl])
      const src = useMemo(() => {
        if (phase !== 'ready') return null
        try {
          const url = new URL(targetRoutePath || '/', frameUrl)
          url.searchParams.set('theme', themeForLoad.current)
          url.searchParams.set('embed', '1')
          if (reloadKey > 0) url.searchParams.set('reload', String(reloadKey))
          return url.toString()
        } catch { return frameUrl }
      }, [phase, frameUrl, reloadKey, targetRoutePath])

      const postTheme = useCallback(() => {
        const win = frameRef.current?.contentWindow
        if (!win) return
        try { win.postMessage({ type: 'dsh-workbench:theme', mode: dark ? 'dark' : 'light', dark }, frameOrigin) } catch {}
      }, [dark, frameOrigin])

      useEffect(() => { postTheme() }, [postTheme, src])

      const restart = useCallback(async () => {
        if (restartingRef.current) return
        restartingRef.current = true; setPhase('starting'); setError('')
        try {
          await fetch(RESTART_PATH, { method: 'POST', headers: { 'X-Workbench-Bridge': '1' }, cache: 'no-store', credentials: 'same-origin' })
        } catch {} finally {
          restartingRef.current = false
          themeForLoad.current = darkRef.current ? 'dark' : 'light'
          setReloadKey((c) => c + 1); setAttempt((v) => v + 1)
          slotsStore.reconnect(true)
        }
      }, [])

      useEffect(() => {
        const onMessage = (event) => {
          const frameWin = frameRef.current?.contentWindow
          if (!frameWin || event.source !== frameWin || event.origin !== frameOrigin) return
          if (event?.data?.type === 'dsh-workbench:restart') void restart()
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
      }, [restart, frameOrigin])

      const tone = phase === 'ready' ? 'ok' : phase === 'error' ? 'error' : 'warn'
      const progressText = info?.phase === 'spawning' || info?.phase === 'restarting' || phase === 'starting' ? t('starting') : t('connecting')
      const statusText = phase === 'ready' ? t('online') : phase === 'error' ? t('offline') : progressText

      return h('div', { className: 'wb-bridge-root' },
        h(Styles),
        phase !== 'ready' ? h('div', { className: 'wb-bridge-bar' },
          h(Glyph, { size: 15, active: true }), h('span', { className: 'wb-bridge-title' }, t('title')),
          h('span', { className: 'wb-bridge-dot', 'data-tone': tone }), h('span', { className: 'wb-bridge-status' }, statusText)) : null,
        phase === 'ready'
          ? h('iframe', {
              ref: frameRef, className: 'wb-bridge-frame', src, title: t('title'), onLoad: postTheme,
              allow: 'clipboard-read; clipboard-write; fullscreen', style: { colorScheme: dark ? 'dark' : 'light' },
            })
          : h('div', { className: 'wb-bridge-state' },
              phase === 'error' ? null : h('span', { className: 'wb-bridge-spinner', 'aria-hidden': true }),
              h('span', { className: 'wb-bridge-headline' }, phase === 'error' ? t('failed') : progressText),
              phase === 'error' && error ? h('span', { className: 'wb-bridge-hint' }, error) : null,
              phase === 'error' ? h('span', { className: 'wb-bridge-hint' }, t('hint')) : null,
              phase === 'error' && (info?.logs || []).length ? h('pre', { className: 'wb-bridge-logs' }, info.logs.slice(-12).join('\n')) : null,
              phase === 'error' ? h('div', { className: 'wb-bridge-actions' }, btn(t('retry'), () => setAttempt((v) => v + 1)), btn(t('restart'), restart)) : null),
      )
    }

    return {
      inject: ['slots', 'theme', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'workbench-dsh-bridge: dictionaries')
        const t = ctx.locale.bind(NS)
        const themeStore = createThemeStore(ctx)
        const slotsStore = createSlotsStore()
        ctx.effect(() => themeStore.connect(), 'workbench-dsh-bridge: theme channel')
        ctx.effect(() => { slotsStore.start(); return () => slotsStore.dispose() }, 'workbench-dsh-bridge: slots store')

        // Forward-compatible DSH v0.2.3+ explicit ['uiSession', 'uiSession.sessionStatus'] injection
        if (typeof ctx.inject === 'function') {
          ctx.inject(['uiSession', 'uiSession.sessionStatus'], (scoped) => {
            slotsStore.bindSessionStatus(scoped['uiSession.sessionStatus'] || scoped.uiSession?.sessionStatus)
            return () => slotsStore.bindSessionStatus(null)
          })
          // Fallback for DSH v0.2.2-rc.5 where sessionStatus lives on uiSession
          ctx.inject(['uiSession'], (scoped) => {
            if (scoped?.uiSession?.sessionStatus) slotsStore.bindSessionStatus(scoped.uiSession.sessionStatus)
          })
          ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scoped) => {
            slotsStore.setSidebarRight(scoped.sidebarRight)
            const offType = scoped.sidebarRightTabs?.register?.({ id: STEP_CHAIN_TAB_ID, kind: STEP_CHAIN_TAB_ID, title: () => t('stepChainTitle') })
            return () => { slotsStore.setSidebarRight(null); safeDispose(offType)() }
          })
          ctx.inject(['layout'], (scoped) => {
            slotsStore.setLayout(scoped.layout)
            return () => slotsStore.setLayout(null)
          })
        }

        // Standalone view (`comp-compare` / future 2D canvas) + 4 Native DSH React Slots
        const reg = (slotName, descriptor, render) =>
          ctx.slots.inject(slotName, () => safeDispose(ctx.slots.register({ name: slotName, locale: NS, ...descriptor }, render)))
        const slotDefs = [
          ['sidebar.panellist', { id: PANEL_ID, order: 30, label: () => t('nav') }, (o = {}) => h(Glyph, { size: o.size ?? 16, active: Boolean(o.active) })],
          ['main', { key: PANEL_ID, inject: () => ({ t, store: themeStore, slotsStore }) }, (p) => h(WorkbenchPanel, p)],
          ['conversation.input.dock', { id: 'workbench-relay-dock', order: 30, inject: (sessionId) => ({ sessionId, t, slotsStore }) }, (p) => h(InputDockSlot, p)],
          ['conversation.chat.turnTail', { id: 'workbench-turn-tail', order: 25, inject: (sessionId) => ({ sessionId, t, slotsStore }) }, (p) => h(TurnTailSlot, p)],
          ['sidebar.right.pane.tab', { key: STEP_CHAIN_TAB_ID, inject: () => ({ t, slotsStore }) }, (p) => h(StepChainPanel, p)],
          ['sidebar.right.pane.tab.title', { key: STEP_CHAIN_TAB_ID }, () => h('span', null, t('stepChainTitle'))],
          ['shell.overlay', { id: 'workbench-overlay-drawers', inject: () => ({ t, slotsStore }) }, (p) => h(OverlayDrawersSlot, p)],
          ['settings.section', { id: 'workbench-harnesses', order: 35, label: () => t('settingsNav'), inject: () => ({ t, slotsStore }) }, (p) => h(SettingsSectionSlot, p)],
        ]
        for (const [slotName, descriptor, render] of slotDefs) reg(slotName, descriptor, render)
      },
    }
  },
})
