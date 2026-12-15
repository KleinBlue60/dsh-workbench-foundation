import { spawn as spawnChild } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'

class Slice1WsClient {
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
    const id = `s1_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('UI v2 Slice 1 — Experiment Drawer, Full-Viewport Backdrop, Escape & 780px StatsDrawer (RT-24/25/28/29)', () => {
  const workspaceRoot = resolve(__dirname, '../../..')
  let tmpDir: string
  let projDirA: string
  let projDirB: string
  let wb: WorkbenchInstance
  let ws: Slice1WsClient

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-ui-v2-s1-'))
    projDirA = join(tmpDir, 'proj-a')
    projDirB = join(tmpDir, 'proj-b')
    mkdirSync(projDirA, { recursive: true })
    mkdirSync(projDirB, { recursive: true })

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

    ws = new Slice1WsClient(wb.wsUrl, wb.launchToken)
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('verifies right-slide ExperimentControlPanel drawer, v-show Escape flush, drawer mutex, 780px StatsDrawer & ARIA in Chromium', async () => {
    const sess = await ws.rpc('hc:sessions.create', {
      title: 'UI v2 Slice 1 回归会话',
      cwd: projDirA,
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

    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-s1-edge-'))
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

      const s1Check = await evalJs<{
        topbarDirectSelectCount: number
        topbarEngineOrIsoCount: number
        drawerControlsCount: number
        morePopoverInputCount: number
        statsOpenInitially: boolean
        hasCustomParallelTokens: boolean
        expExpandedBefore: string
        expExpandedAfterOpen: string
        expBackdropBlocksTopbar: boolean
        expDrawerBlocksRightTopbar: boolean
        expDrawerRole: string
        expDrawerModal: string
        expDrawerWidth: number
        expVisibleAfterEsc: boolean
        expExpandedAfterEsc: string
        statsBackdropExists780: boolean
        statsDrawerRole780: string
        statsDrawerModal780: string
        statsMutexClosedExp: boolean
        statsVisibleAfterEsc: boolean
        historyMutexClosedStats: boolean
        historyVisibleAfterEsc: boolean
        addMenuOpenAfterClick: boolean
        addMenuClosedAfterEsc: boolean
        providersOpenAfterClick: boolean
        providersClosedAfterEsc: boolean
        darkBgResolved: string
      }>(`(async () => {
        const escapedDirB = ${JSON.stringify(projDirB)};
        const pluginCss = document.querySelector('style[data-plugin-style="harness-compare"]')?.textContent || '';
        const hasCustomParallelTokens = /--(?:bg|text)-(?:canvas|surface|primary|muted)\s*:/.test(pluginCss);

        const topbarDirectSelectCount = document.querySelectorAll('.hc-topbar-left select, .hc-topbar-right > select').length;
        const topbarEngineOrIsoCount = document.querySelectorAll('.hc-topbar [data-testid="hc-select-engine"], .hc-topbar [data-testid="hc-select-isolation"], .hc-topbar [data-testid="hc-input-cwd"]').length;
        const drawerControlsCount = document.querySelectorAll('[data-testid="hc-experiment-drawer"] [data-testid="hc-select-engine"], [data-testid="hc-experiment-drawer"] [data-testid="hc-select-isolation"], [data-testid="hc-experiment-drawer"] [data-testid="hc-input-cwd"]').length;
        const morePopoverInputCount = document.querySelectorAll('[data-testid="hc-more-popover"] input').length;
        const statsOpenInitially = Boolean(document.querySelector('[data-testid="hc-stats-drawer"]'));

        // 1) Open Experiment drawer and verify full-viewport backdrop blocks topbar click-through
        const expBtn = document.querySelector('[data-testid="hc-btn-experiment"]');
        const expExpandedBefore = expBtn.getAttribute('aria-expanded') || '';
        expBtn.click();
        await new Promise(r => setTimeout(r, 80));
        const expExpandedAfterOpen = expBtn.getAttribute('aria-expanded') || '';

        const expBackdrop = document.querySelector('[data-testid="hc-exp-backdrop"]');
        const expDrawer = document.querySelector('[data-testid="hc-experiment-drawer"]');
        const histBtnEl = document.querySelector('[data-testid="hc-btn-history"]');
        const histRect = histBtnEl.getBoundingClientRect();
        const hitAtLeftTopbarBtn = document.elementFromPoint(histRect.left + histRect.width / 2, histRect.top + histRect.height / 2);
        const expBtnRect = expBtn.getBoundingClientRect();
        const hitAtRightTopbarBtn = document.elementFromPoint(expBtnRect.left + expBtnRect.width / 2, expBtnRect.top + expBtnRect.height / 2);
        const expBackdropBlocksTopbar = hitAtLeftTopbarBtn === expBackdrop;
        const expDrawerBlocksRightTopbar = Boolean(hitAtRightTopbarBtn && expBackdrop.contains(hitAtRightTopbarBtn) && !expBtn.contains(hitAtRightTopbarBtn));

        // Verify dark theme token resolution inside drawer
        document.body.setAttribute('data-ds-dark-theme', '');
        await new Promise(r => setTimeout(r, 30));
        const darkBgResolved = getComputedStyle(expDrawer).backgroundColor;
        document.body.removeAttribute('data-ds-dark-theme');

        // Edit cwd AND sharedSystemPrompt WITHOUT blurring, then press Escape!
        const cwdInput = document.querySelector('[data-testid="hc-input-cwd"]');
        cwdInput.focus();
        cwdInput.value = escapedDirB;
        cwdInput.dispatchEvent(new Event('input', { bubbles: true }));

        const sysTa = document.querySelector('[data-testid="hc-textarea-shared-system-prompt"]');
        sysTa.focus();
        sysTa.value = 'ESC_VSHOW_FLUSH_PROMPT';
        sysTa.dispatchEvent(new Event('input', { bubbles: true }));

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 120));

        const expVisibleAfterEsc = getComputedStyle(expBackdrop).display !== 'none';
        const expExpandedAfterEsc = expBtn.getAttribute('aria-expanded') || '';

        // 2) Re-open Experiment drawer, then open StatsDrawer -> mutex must close Experiment drawer!
        expBtn.click();
        await new Promise(r => setTimeout(r, 60));
        const statsBtn = document.querySelector('[data-testid="hc-btn-stats"]');
        statsBtn.click();
        await new Promise(r => setTimeout(r, 80));

        const statsMutexClosedExp = getComputedStyle(expBackdrop).display === 'none';
        const statsBackdrop = document.querySelector('[data-testid="hc-stats-backdrop"]');
        const statsDrawer = document.querySelector('[data-testid="hc-stats-drawer"]');

        // Open History drawer while StatsDrawer is open -> mutex must close StatsDrawer!
        const histBtn = document.querySelector('[data-testid="hc-btn-history"]');
        histBtn.click();
        await new Promise(r => setTimeout(r, 80));
        const historyMutexClosedStats = !document.querySelector('[data-testid="hc-stats-drawer"]');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 80));
        const historyVisibleAfterEsc = Boolean(document.querySelector('[data-testid="hc-history-drawer"]'));

        // Re-open StatsDrawer and close via Escape
        statsBtn.click();
        await new Promise(r => setTimeout(r, 80));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 80));
        const statsVisibleAfterEsc = Boolean(document.querySelector('[data-testid="hc-stats-drawer"]'));

        // 3) Add+ popover & Provider modal Escape closing
        const addBtn = document.querySelector('[data-testid="hc-composer-add-btn"]');
        addBtn.click();
        await new Promise(r => setTimeout(r, 50));
        const addMenuOpenAfterClick = Boolean(document.querySelector('[data-testid="hc-add-popover"]'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 50));
        const addMenuClosedAfterEsc = !document.querySelector('[data-testid="hc-add-popover"]');

        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn.click();
        await new Promise(r => setTimeout(r, 50));
        const provBtn = document.querySelector('[data-testid="hc-btn-providers"]');
        provBtn.click();
        await new Promise(r => setTimeout(r, 60));
        const providersOpenAfterClick = Boolean(document.querySelector('[data-testid="hc-providers-modal"]'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 60));
        const providersClosedAfterEsc = !document.querySelector('[data-testid="hc-providers-modal"]');

        return {
          topbarDirectSelectCount,
          topbarEngineOrIsoCount,
          drawerControlsCount,
          morePopoverInputCount,
          statsOpenInitially,
          hasCustomParallelTokens,
          expExpandedBefore,
          expExpandedAfterOpen,
          expBackdropBlocksTopbar,
          expDrawerBlocksRightTopbar,
          expDrawerRole: expDrawer.getAttribute('role') || '',
          expDrawerModal: expDrawer.getAttribute('aria-modal') || '',
          expDrawerWidth: expDrawer.getBoundingClientRect().width,
          expVisibleAfterEsc,
          expExpandedAfterEsc,
          statsBackdropExists780: Boolean(statsBackdrop),
          statsDrawerRole780: statsDrawer?.getAttribute('role') || '',
          statsDrawerModal780: statsDrawer?.getAttribute('aria-modal') || '',
          statsMutexClosedExp,
          statsVisibleAfterEsc,
          historyMutexClosedStats,
          historyVisibleAfterEsc,
          addMenuOpenAfterClick,
          addMenuClosedAfterEsc,
          providersOpenAfterClick,
          providersClosedAfterEsc,
          darkBgResolved,
        };
      })()`)

      expect(s1Check.topbarDirectSelectCount).toBe(0)
      expect(s1Check.topbarEngineOrIsoCount).toBe(0)
      expect(s1Check.drawerControlsCount).toBe(3)
      expect(s1Check.morePopoverInputCount).toBe(0)
      expect(s1Check.statsOpenInitially).toBe(false)
      expect(s1Check.hasCustomParallelTokens).toBe(false)
      expect(s1Check.expExpandedBefore).toBe('false')
      expect(s1Check.expExpandedAfterOpen).toBe('true')
      expect(s1Check.expBackdropBlocksTopbar).toBe(true)
      expect(s1Check.expDrawerBlocksRightTopbar).toBe(true)
      expect(s1Check.expDrawerRole).toBe('dialog')
      expect(s1Check.expDrawerModal).toBe('true')
      expect(s1Check.expDrawerWidth).toBeLessThanOrEqual(420)
      expect(s1Check.expVisibleAfterEsc).toBe(false)
      expect(s1Check.expExpandedAfterEsc).toBe('false')
      expect(s1Check.statsBackdropExists780).toBe(true)
      expect(s1Check.statsDrawerRole780).toBe('dialog')
      expect(s1Check.statsDrawerModal780).toBe('true')
      expect(s1Check.statsMutexClosedExp).toBe(true)
      expect(s1Check.statsVisibleAfterEsc).toBe(false)
      expect(s1Check.historyMutexClosedStats).toBe(true)
      expect(s1Check.historyVisibleAfterEsc).toBe(false)
      expect(s1Check.addMenuOpenAfterClick).toBe(true)
      expect(s1Check.addMenuClosedAfterEsc).toBe(true)
      expect(s1Check.providersOpenAfterClick).toBe(true)
      expect(s1Check.providersClosedAfterEsc).toBe(true)
      expect(s1Check.darkBgResolved).toBe('rgb(20, 20, 23)')

      // Verify Escape flushPendingEdits() under v-show persisted BOTH cwd and sharedSystemPrompt to backend!
      const updated = await ws.rpc('hc:sessions.get', { id: sess.id })
      expect(updated.session.cwd).toBe(projDirB)
      expect(updated.session.experiment.fairness.sharedSystemPrompt).toBe('ESC_VSHOW_FLUSH_PROMPT')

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
