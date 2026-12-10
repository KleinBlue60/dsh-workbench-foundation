import { spawn as spawnChild } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'

class Slice2WsClient {
  private ws: WebSocket
  private seq = 0
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.addEventListener('message', (evt) => {
      const frame = JSON.parse(String(evt.data)) as ServerToClientFrame
      if (frame.type === 'rpc:res') {
        const p = this.pending.get(frame.id)
        if (p) {
          this.pending.delete(frame.id)
          if (frame.ok) p.resolve(frame.data)
          else p.reject(new Error(frame.error?.message || 'RPC error'))
        }
      }
    })
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true })
      this.ws.addEventListener('error', () => rej(new Error('WS error')), { once: true })
    })
  }

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `s2_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('UI v2 Slice 2 — 6-Entry CompareTopBar, More Popover & 780px Single-Column Drawers (RT-24/25/30)', () => {
  const workspaceRoot = resolve(__dirname, '../../..')
  let tmpDir: string
  let projDir: string
  let wb: WorkbenchInstance
  let ws: Slice2WsClient

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-ui-v2-s2-'))
    projDir = join(tmpDir, 'proj')
    mkdirSync(projDir, { recursive: true })

    const configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(
      configPath,
      yaml.dump({
        plugins: [
          {
            id: 'harness-compare',
            package: '@workbench/plugin-harness-compare',
            enabled: true,
            config: {
              defaultEngine: 'api-harness',
              defaultIsolationMode: 'read-only',
              dshCommand: 'dsh',
              runTimeoutSec: 20,
              maxColumns: 4,
              autoCleanupTempWorktrees: true,
            },
          },
        ],
      }),
      'utf8',
    )

    wb = await createWorkbench({
      host: '127.0.0.1',
      port: 0,
      mode: 'prod',
      workspaceRoot,
      configPath,
      dbPath: join(tmpDir, 'wb.db'),
      watchServerFiles: false,
    })

    ws = new Slice2WsClient(wb.wsUrl, wb.launchToken)
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('enforces 6 primary topbar entries, 更多 ▾ popover items, zero ↗ arrows, 780px single-row topbar & single-col drawers in Chromium', async () => {
    await ws.rpc('hc:sessions.create', {
      title: 'UI v2 Slice 2 顶栏回归会话',
      cwd: projDir,
      defaultEngine: 'api-harness',
      isolationMode: 'read-only',
    })

    const browserCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]
    const browserExe = browserCandidates.find((p) => existsSync(p))
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-s2-edge-'))
    const edgeProc = spawnChild(
      browserExe,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=780,900',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )

    try {
      const wsEndpoint = await new Promise<string>((res, rej) => {
        const timer = setTimeout(() => rej(new Error('DevTools WS timeout')), 10000)
        let errText = ''
        edgeProc.stderr?.on('data', (chunk) => {
          errText += String(chunk)
          const m = /DevTools listening on (ws:\/\/[^\r\n]+)/.exec(errText)
          if (m?.[1]) {
            clearTimeout(timer)
            res(m[1])
          }
        })
      })

      const dbgUrl = new URL(wsEndpoint)
      const targets = (await (await fetch(`http://${dbgUrl.host}/json/list`)).json()) as Array<{
        type: string
        webSocketDebuggerUrl?: string
      }>
      const pageWsUrl = targets.find((t) => t.type === 'page')?.webSocketDebuggerUrl
      const cdp = new WebSocket(pageWsUrl!)
      let cdpSeq = 0
      const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
      cdp.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as any
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'))
          else p.res(msg.result)
        }
      })
      await new Promise<void>((res, rej) => {
        cdp.addEventListener('open', () => res(), { once: true })
        cdp.addEventListener('error', () => rej(new Error('CDP WS error')), { once: true })
      })
      const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
        const id = ++cdpSeq
        return new Promise<any>((res, rej) => {
          pending.set(id, { res, rej })
          cdp.send(JSON.stringify({ id, method, params }))
        })
      }
      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const out = await sendCdp('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })
        if (out?.exceptionDetails) throw new Error(out.exceptionDetails.text || 'Eval exception')
        return out?.result?.value as T
      }

      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 780,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await sendCdp('Page.enable')
      await sendCdp('Page.navigate', { url: `${wb.baseUrl}/plugins/harness-compare?embed=1` })

      let mounted = false
      for (let i = 0; i < 40; i += 1) {
        mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-composer-input'))`)
        if (mounted) break
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(mounted).toBe(true)

      const s2Check = await evalJs<{
        primaryBtnIds: string[]
        blindInPopover: boolean
        providersInPopover: boolean
        hasArrowChar: boolean
        topbarHeight780: number
        topbarOverflow780: boolean
        moreExpandedBefore: string
        moreExpandedAfterClick: string
        moreVisibleAfterClick: boolean
        moreTestIds: string[]
        moreVisibleAfterEsc: boolean
        focusReturnedToMoreAfterEsc: boolean
        blindPillVisible: boolean
        primaryBtnCountInBlind: number
        tempPillVisible: boolean
        tempPersistedPillHidden: boolean
        provModalSingleColTracks: number
        provModalOverflowX: boolean
        focusReturnedToMoreAfterProvEsc: boolean
        expSingleColTracks: number
        expOverflowX: boolean
        statsVerdictOverflowX: boolean
        darkTopbarBg: string
        darkPopoverBg: string
      }>(`(async () => {
        const topbar = document.querySelector('.hc-topbar');
        const primaryBtns = [...document.querySelectorAll('.hc-topbar-left > button, .hc-topbar-right > button, .hc-more-wrap > button')];
        const primaryBtnIds = primaryBtns.map(b => b.getAttribute('data-testid') || '');

        const morePopover = document.querySelector('[data-testid="hc-more-popover"]');
        const blindEl = document.querySelector('[data-testid="hc-btn-blind"]');
        const provEl = document.querySelector('[data-testid="hc-btn-providers"]');
        const blindInPopover = Boolean(morePopover && blindEl && morePopover.contains(blindEl));
        const providersInPopover = Boolean(morePopover && provEl && morePopover.contains(provEl));
        const hasArrowChar = (topbar?.textContent || '').includes('↗');
        const topbarHeight780 = topbar ? topbar.getBoundingClientRect().height : 999;
        const topbarOverflow780 = topbar ? topbar.scrollWidth > topbar.clientWidth + 1 : true;

        // 1) 更多 ▾ popover toggle & Escape closing + focus return
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        const moreExpandedBefore = moreBtn.getAttribute('aria-expanded') || '';
        moreBtn.click();
        await new Promise(r => setTimeout(r, 50));
        const moreExpandedAfterClick = moreBtn.getAttribute('aria-expanded') || '';
        const moreVisibleAfterClick = getComputedStyle(morePopover).display !== 'none';
        const moreTestIds = [...morePopover.querySelectorAll('[data-testid]')].map(el => el.getAttribute('data-testid') || '');

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 60));
        const moreVisibleAfterEsc = getComputedStyle(morePopover).display !== 'none';
        const focusReturnedToMoreAfterEsc = document.activeElement === moreBtn;

        // 2) Blind mode toggle inside 更多 ▾ + topbar status pill (without adding a 7th button)
        moreBtn.click();
        await new Promise(r => setTimeout(r, 40));
        blindEl.click();
        await new Promise(r => setTimeout(r, 120));
        const blindPillVisible = Boolean(document.querySelector('[data-testid="hc-blind-pill"]'));
        const primaryBtnCountInBlind = document.querySelectorAll('.hc-topbar-left > button, .hc-topbar-right > button, .hc-more-wrap > button').length;
        // Turn blind mode back off
        moreBtn.click();
        await new Promise(r => setTimeout(r, 40));
        blindEl.click();
        await new Promise(r => setTimeout(r, 120));

        // 3) Temporary mode toggle via 更多 ▾ + persist via topbar badge
        moreBtn.click();
        await new Promise(r => setTimeout(r, 40));
        document.querySelector('[data-testid="hc-btn-temp-toggle"]').click();
        await new Promise(r => setTimeout(r, 150));
        const persistBtn = document.querySelector('[data-testid="hc-btn-persist-temp"]');
        const tempPillVisible = Boolean(persistBtn);
        persistBtn?.click();
        await new Promise(r => setTimeout(r, 150));
        const tempPersistedPillHidden = !document.querySelector('[data-testid="hc-btn-persist-temp"]');

        // 4) ProviderManagerModal via 更多 ▾ -> single column at 780px + Escape returns focus to 更多
        moreBtn.click();
        await new Promise(r => setTimeout(r, 40));
        provEl.click();
        await new Promise(r => setTimeout(r, 80));
        const provGrid = document.querySelector('.hc-prov-grid');
        const provModalBody = document.querySelector('[data-testid="hc-providers-modal"] .hc-modal-body');
        const provModalSingleColTracks = provGrid ? getComputedStyle(provGrid).gridTemplateColumns.trim().split(/\\s+/).length : 0;
        const provModalOverflowX = provModalBody ? provModalBody.scrollWidth > provModalBody.clientWidth + 1 : true;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 80));
        const focusReturnedToMoreAfterProvEsc = document.activeElement === moreBtn;

        // 5) Experiment drawer 780px long-form single column check + dark theme token check
        const expBtn = document.querySelector('[data-testid="hc-btn-experiment"]');
        expBtn.click();
        await new Promise(r => setTimeout(r, 60));
        const soSwitch = document.querySelector('[data-testid="hc-switch-structured"]');
        soSwitch.click();
        await new Promise(r => setTimeout(r, 80));
        const expGrid = document.querySelector('[data-testid="hc-experiment-drawer"] .hc-field-grid');
        const expBody = document.querySelector('[data-testid="hc-experiment-drawer"] .hc-exp-drawer-body');
        const expSingleColTracks = expGrid ? getComputedStyle(expGrid).gridTemplateColumns.trim().split(/\\s+/).length : 0;
        const expOverflowX = expBody ? expBody.scrollWidth > expBody.clientWidth + 1 : true;
        expBtn.click();
        await new Promise(r => setTimeout(r, 60));

        // 6) StatsDrawer 780px Verdict tab form check
        document.querySelector('[data-testid="hc-btn-stats"]').click();
        await new Promise(r => setTimeout(r, 60));
        const verdictTab = [...document.querySelectorAll('[data-testid="hc-stats-drawer"] .hc-tab')].find(b => b.textContent?.includes('裁决与记忆'));
        verdictTab?.click();
        await new Promise(r => setTimeout(r, 60));
        const statsBody = document.querySelector('[data-testid="hc-stats-drawer"] .hc-drawer-body');
        const statsVerdictOverflowX = statsBody ? statsBody.scrollWidth > statsBody.clientWidth + 1 : true;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 60));

        // 7) Dark theme token check on topbar & more popover
        document.body.setAttribute('data-ds-dark-theme', '');
        await new Promise(r => setTimeout(r, 30));
        const darkTopbarBg = getComputedStyle(topbar).backgroundColor;
        const darkPopoverBg = getComputedStyle(morePopover).backgroundColor;
        document.body.removeAttribute('data-ds-dark-theme');

        return {
          primaryBtnIds,
          blindInPopover,
          providersInPopover,
          hasArrowChar,
          topbarHeight780,
          topbarOverflow780,
          moreExpandedBefore,
          moreExpandedAfterClick,
          moreVisibleAfterClick,
          moreTestIds,
          moreVisibleAfterEsc,
          focusReturnedToMoreAfterEsc,
          blindPillVisible,
          primaryBtnCountInBlind,
          tempPillVisible,
          tempPersistedPillHidden,
          provModalSingleColTracks,
          provModalOverflowX,
          focusReturnedToMoreAfterProvEsc,
          expSingleColTracks,
          expOverflowX,
          statsVerdictOverflowX,
          darkTopbarBg,
          darkPopoverBg,
        };
      })()`)

      expect(s2Check.primaryBtnIds).toEqual([
        'hc-btn-history',
        'hc-btn-new-session',
        'hc-btn-experiment',
        'hc-btn-add-col',
        'hc-btn-stats',
        'hc-btn-more',
      ])
      expect(s2Check.blindInPopover).toBe(true)
      expect(s2Check.providersInPopover).toBe(true)
      expect(s2Check.hasArrowChar).toBe(false)
      expect(s2Check.topbarHeight780).toBeLessThanOrEqual(46)
      expect(s2Check.topbarOverflow780).toBe(false)
      expect(s2Check.moreExpandedBefore).toBe('false')
      expect(s2Check.moreExpandedAfterClick).toBe('true')
      expect(s2Check.moreVisibleAfterClick).toBe(true)
      expect(s2Check.moreTestIds).toEqual(
        expect.arrayContaining([
          'hc-btn-blind',
          'hc-btn-providers',
          'hc-btn-temp-toggle',
          'hc-btn-memory',
          'hc-btn-sync-scroll',
          'hc-select-step-filter',
          'hc-export-md',
          'hc-export-json',
        ]),
      )
      expect(s2Check.moreVisibleAfterEsc).toBe(false)
      expect(s2Check.focusReturnedToMoreAfterEsc).toBe(true)
      expect(s2Check.blindPillVisible).toBe(true)
      expect(s2Check.primaryBtnCountInBlind).toBe(6)
      expect(s2Check.tempPillVisible).toBe(true)
      expect(s2Check.tempPersistedPillHidden).toBe(true)
      expect(s2Check.provModalSingleColTracks).toBe(1)
      expect(s2Check.provModalOverflowX).toBe(false)
      expect(s2Check.focusReturnedToMoreAfterProvEsc).toBe(true)
      expect(s2Check.expSingleColTracks).toBe(1)
      expect(s2Check.expOverflowX).toBe(false)
      expect(s2Check.statsVerdictOverflowX).toBe(false)
      expect(s2Check.darkTopbarBg).toBe('rgb(15, 16, 19)')
      expect(s2Check.darkPopoverBg).toBe('rgb(26, 27, 32)')

      cdp.close()
    } finally {
      try {
        edgeProc.kill()
      } catch {}
      await new Promise((r) => setTimeout(r, 250))
      try {
        rmSync(userDataDir, { recursive: true, force: true })
      } catch {}
    }
  }, 45000)
})
