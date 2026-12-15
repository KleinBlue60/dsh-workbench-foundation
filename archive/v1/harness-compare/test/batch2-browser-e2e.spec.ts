import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import {
  createBatch2MockServer,
  type Batch2MockServer,
} from './_helpers/batch2-mock-server.js'
import { findBrowserExe, launchHeadlessCdp, TestWsClient } from './_helpers/test-harness.js'

describe('Batch 2 Regressions — Live Browser E2E (Embed Layout, Drawer, Blind Mode, Scroll & WS Resync)', () => {
  const workspaceRoot = resolve(import.meta.dirname, '../../..')
  let tmpDir: string
  let projectDir: string
  let configPath: string
  let dbPath: string
  let wb: WorkbenchInstance
  let ws: TestWsClient
  let mock: Batch2MockServer

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-b2-browser-'))
    projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'target.txt'), 'ORIGINAL_SOURCE_CONTENT\n', 'utf8')
    dbPath = join(tmpDir, 'workbench.db')

    mock = await createBatch2MockServer()

    configPath = join(tmpDir, 'workbench.yml')
    writeFileSync(
      configPath,
      yaml.dump({
        plugins: [
          {
            id: 'collab-legacy',
            package: '@workbench/plugin-collab-legacy',
            enabled: true,
            config: {
              acpAdapters: [],
              lanMemory: { endpointUrl: mock.memEndpoint, timeoutMs: 3000 },
            },
          },
          {
            id: 'harness-compare',
            package: '@workbench/plugin-harness-compare',
            enabled: true,
            config: {
              defaultEngine: 'api-harness',
              defaultIsolationMode: 'read-only',
              dshCommand: 'dsh',
              runTimeoutSec: 30,
              maxColumns: 3, // Configure maxColumns=3 to verify frontend honors bootstrap config!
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
      dbPath,
      watchServerFiles: false,
    })

    ws = new TestWsClient(wb.wsUrl, wb.launchToken, 'b2_ui')
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await mock?.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('verifies live Vue DOM in headless Chromium: <=1080px embed layout, zero double scrollbars, maxColumns=3, unblurred Experiment flush, blind A/B alignment, apply confirmation, >5MB image guard, proportional scroll, and Blob export', async () => {
    const browserExe = findBrowserExe()
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    // Pre-create a provider in the workbench DB for UI testing
    const uiProv = await ws.rpc('hc:providers.save', {
      name: 'UI E2E Provider',
      protocol: 'openai-completions',
      baseUrl: mock.baseUrl,
      authMode: 'none',
      models: [
        { id: 'md-code-model', name: 'MD Code Model' },
        { id: 'long-scroll-model', name: 'Long Scroll Model' },
        { id: 'iso-writer-model', name: 'Iso Writer Model' },
      ],
    })

    const isoDir = join(tmpDir, 'ui_iso_proj')
    mkdirSync(isoDir, { recursive: true })
    writeFileSync(join(isoDir, 'target.txt'), 'INITIAL_TARGET_TEXT\n', 'utf8')

    const uiSess = await ws.rpc('hc:sessions.create', {
      title: '浏览器全链路实测会话',
      cwd: isoDir,
      defaultEngine: 'api-harness',
      isolationMode: 'isolated-worktree',
      columns: [
        { id: 'ui_col_a', label: 'Col A', providerId: uiProv.id, modelId: 'md-code-model' },
        { id: 'ui_col_b', label: 'Col B', providerId: uiProv.id, modelId: 'iso-writer-model' },
      ],
    })

    const cdpSession = await launchHeadlessCdp({
      browserExe,
      profilePrefix: 'hc-b2-edge-',
      windowSize: '1024,768',
    })
    expect(cdpSession.pageWsUrl).toBeTruthy()
    const { sendCdp, evalJs } = cdpSession

    try {
      // Set narrow 1024x768 viewport and open in ?embed=1 mode
      await sendCdp('Page.enable')
      await sendCdp('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const OrigWS = window.WebSocket;
          const tracked = [];
          window.__HC_TEST_WS__ = tracked;
          window.WebSocket = function (...args) {
            const sock = new OrigWS(...args);
            tracked.push(sock);
            return sock;
          };
          window.WebSocket.prototype = OrigWS.prototype;
          Object.assign(window.WebSocket, OrigWS);
        })();`,
      })
      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 768,
        deviceScaleFactor: 1.25, // Fractional 125% DPI to test zero double-scrollbar rounding!
        mobile: false,
      })
      await sendCdp('Page.navigate', { url: `${wb.baseUrl}/ops?embed=1` })

      for (let i = 0; i < 40; i += 1) {
        const clicked = await evalJs<boolean>(`(() => {
          const tabs = [...document.querySelectorAll('button, a')];
          const hit = tabs.find(el => el.textContent?.includes('模型对比台'));
          if (hit) { hit.click(); return true; }
          return false;
        })()`)
        if (clicked) break
        await new Promise((r) => setTimeout(r, 150))
      }

      let mounted = false
      for (let i = 0; i < 40; i += 1) {
        mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-composer-input'))`)
        if (mounted) break
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(mounted).toBe(true)

      // Select our pre-created uiSess via History drawer so we are on deterministic session
      await evalJs(`(async () => {
        const histBtn = document.querySelector('[data-testid="hc-btn-history"]');
        histBtn?.click();
        await new Promise(r => setTimeout(r, 100));
        const item = [...document.querySelectorAll('.hc-left-drawer .hc-item')].find(el => el.textContent?.includes('浏览器全链路实测会话'));
        item?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 200))

      // 1) Layout at 1024x768 @ 125% DPI + ?embed=1:
      //    - StatsDrawer auto-collapsed
      //    - .dsh-content has overflowY === 'hidden' and NO double scrollbar
      //    - maxColumns honored as 3 from bootstrap config
      const layoutCheck = await evalJs<{
        statsOpenOnLoad: boolean
        dshOverflowY: string
        dshScrollOverflow: number
        addColTitle: string
      }>(`(() => {
        const dshContent = document.querySelector('.dsh-content');
        const addColBtn = document.querySelector('[data-testid="hc-btn-add-col"]');
        return {
          statsOpenOnLoad: Boolean(document.querySelector('.hc-stats-drawer')),
          dshOverflowY: dshContent ? getComputedStyle(dshContent).overflowY : '',
          dshScrollOverflow: dshContent ? (dshContent.scrollHeight - dshContent.clientHeight) : 0,
          addColTitle: addColBtn?.getAttribute('title') || '',
        };
      })()`)
      expect(layoutCheck.statsOpenOnLoad).toBe(false)
      expect(layoutCheck.dshOverflowY).toBe('hidden')
      expect(layoutCheck.dshScrollOverflow).toBeLessThanOrEqual(0)
      expect(layoutCheck.addColTitle).toContain('最多 3 栏')

      // 2) ExperimentControlPanel right slide-over drawer (no vertical squeeze!) + presetId preserved on no-op blur + unblurred edit flushed on Send!
      const expLayout = await evalJs<{
        drawerRole: string
        drawerAriaModal: string
        drawerWidth: number
        drawerHeight: number
        viewportHeight: number
        columnsHeightBefore: number
        columnsHeightAfter: number
        presetAfterNoopBlur: string
      }>(`(async () => {
        const columnsHeightBefore = document.querySelector('.hc-columns-grid').getBoundingClientRect().height;
        const expBtn = document.querySelector('[data-testid="hc-btn-experiment"]');
        expBtn?.click();
        await new Promise(r => setTimeout(r, 80));

        // Enable structured output switch via stable data-testid
        const structuredSwitch = document.querySelector('[data-testid="hc-switch-structured"]');
        structuredSwitch?.click();
        await new Promise(r => setTimeout(r, 120));

        // Focus & blur JSON Schema textarea WITHOUT editing -> presetId MUST stay 'generic-analysis'
        const schemaTa = document.querySelector('[data-testid="hc-textarea-json-schema"]');
        schemaTa?.dispatchEvent(new Event('focus'));
        schemaTa?.dispatchEvent(new Event('blur'));
        await new Promise(r => setTimeout(r, 120));

        const presetSelect = document.querySelector('[data-testid="hc-select-so-preset"]');
        const presetVal = presetSelect?.value || '';

        // Turn structured output back off so iso-writer-model can run tools freely
        structuredSwitch?.click();
        await new Promise(r => setTimeout(r, 80));

        const drawerEl = document.querySelector('[data-testid="hc-experiment-drawer"]');
        const drawerRect = drawerEl.getBoundingClientRect();
        const colsRect = document.querySelector('.hc-columns-grid').getBoundingClientRect();
        return {
          drawerRole: drawerEl.getAttribute('role') || '',
          drawerAriaModal: drawerEl.getAttribute('aria-modal') || '',
          drawerWidth: drawerRect.width,
          drawerHeight: drawerRect.height,
          viewportHeight: window.innerHeight,
          columnsHeightBefore,
          columnsHeightAfter: colsRect.height,
          presetAfterNoopBlur: presetVal,
        };
      })()`)
      expect(expLayout.drawerRole).toBe('dialog')
      expect(expLayout.drawerAriaModal).toBe('true')
      expect(expLayout.drawerWidth).toBeLessThanOrEqual(420)
      expect(expLayout.drawerHeight).toBeGreaterThanOrEqual(expLayout.viewportHeight - 2)
      expect(expLayout.columnsHeightAfter).toBe(expLayout.columnsHeightBefore)
      expect(expLayout.columnsHeightAfter).toBeGreaterThan(315)
      expect(expLayout.presetAfterNoopBlur).toBe('generic-analysis')

      // Type into sharedSystemPrompt WITHOUT blurring, click Temperature '0' button inside ExperimentControlPanel
      // (verifying patchFairness does NOT clobber unblurred draft!), then type prompt and click Send!
      const beforeDomSendBodies = mock.state.recordedChatBodies.length
      await evalJs(`(async () => {
        const compTa = document.querySelector('.hc-composer-input');
        compTa.value = 'Run DOM E2E turn';
        compTa.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();

        const sysTa = document.querySelector('[data-testid="hc-textarea-shared-system-prompt"]');
        sysTa.focus();
        sysTa.value = 'UNBLURRED_SHARED_SYSTEM_PROMPT_OK';
        sysTa.dispatchEvent(new Event('input', { bubbles: true }));

        // Click Temperature '0' button inside ExperimentControlPanel while sysTa is still unblurred!
        const tempZeroBtn = document.querySelector('[data-testid="hc-temp-btn-0"]');
        tempZeroBtn?.click();

        // Also edit sysTa further WITHOUT blurring and click Send directly!
        sysTa.value = 'UNBLURRED_SHARED_SYSTEM_PROMPT_OK_V2';
        sysTa.dispatchEvent(new Event('input', { bubbles: true }));
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)

      // Wait for both UI columns to finish running
      for (let i = 0; i < 60; i += 1) {
        const done = await evalJs<boolean>(`(() => {
          const badges = [...document.querySelectorAll('[data-testid="hc-col-status-badge"]')].map(el => el.getAttribute('data-status'));
          return badges.filter(s => s === 'completed').length >= 2;
        })()`)
        if (done) break
        await new Promise((r) => setTimeout(r, 100))
      }

      const domTurnBodies = mock.state.recordedChatBodies.slice(beforeDomSendBodies)
      expect(domTurnBodies.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify(domTurnBodies[0].messages)).toContain('UNBLURRED_SHARED_SYSTEM_PROMPT_OK_V2')
      expect(domTurnBodies[0].temperature).toBe(0)

      // 3) Verify live DOM Markdown inline code spans were NOT corrupted by *
      const inlineCodeHtmls = await evalJs<string[]>(`
        [...document.querySelectorAll('.hc-md-body code.hc-inline-code')].map(el => el.innerHTML)
      `)
      expect(inlineCodeHtmls).toContain('ptr *a')
      expect(inlineCodeHtmls).toContain('x * y * z')

      // 4) Proportional scroll sync across columns with different scrollHeights
      const scrollSyncRatio = await evalJs<number>(`(async () => {
        const bodies = [...document.querySelectorAll('.hc-col-body')];
        // Artificially constrain both column scroll containers and pad column 1 to be much taller than column 0
        bodies[0].style.flex = 'none';
        bodies[0].style.height = '160px';
        bodies[1].style.flex = 'none';
        bodies[1].style.height = '160px';
        const spacer = document.createElement('div');
        spacer.style.flexShrink = '0';
        spacer.style.height = '800px';
        bodies[1].appendChild(spacer);

        const max0 = bodies[0].scrollHeight - bodies[0].clientHeight;
        bodies[0].scrollTop = Math.round(max0 * 0.5);
        bodies[0].dispatchEvent(new Event('scroll'));
        await new Promise(r => setTimeout(r, 60));
        const max1 = bodies[1].scrollHeight - bodies[1].clientHeight;
        return max1 > 0 ? bodies[1].scrollTop / max1 : -1;
      })()`)
      expect(scrollSyncRatio).toBeGreaterThan(0.42)
      expect(scrollSyncRatio).toBeLessThan(0.58)

      // 5) Apply winner isolation confirmation dialog: cancel keeps source untouched, confirm applies!
      await evalJs(`(async () => {
        const statsBtn = document.querySelector('[data-testid="hc-btn-stats"]');
        statsBtn?.click();
        await new Promise(r => setTimeout(r, 80));
        const verdictTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('裁决与记忆'));
        verdictTab?.click();
        await new Promise(r => setTimeout(r, 80));
        const applyBtn = [...document.querySelectorAll('.hc-iso-row button')].find(b => b.textContent?.includes('应用') && !b.disabled);
        applyBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 100))

      const hasConfirmDialog = await evalJs<boolean>(`Boolean(document.querySelector('.hc-confirm-card'))`)
      expect(hasConfirmDialog).toBe(true)
      // File on disk MUST still be untouched before confirming!
      expect(readFileSync(join(isoDir, 'target.txt'), 'utf8')).toBe('INITIAL_TARGET_TEXT\n')

      // Click Cancel first
      await evalJs(`(() => {
        const cancelBtn = [...document.querySelectorAll('.hc-confirm-card button')].find(b => b.textContent?.trim() === '取消');
        cancelBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 80))
      expect(readFileSync(join(isoDir, 'target.txt'), 'utf8')).toBe('INITIAL_TARGET_TEXT\n')

      // Click Apply again -> Confirm!
      await evalJs(`(async () => {
        const applyBtn = [...document.querySelectorAll('.hc-iso-row button')].find(b => b.textContent?.includes('应用') && !b.disabled);
        applyBtn?.click();
        await new Promise(r => setTimeout(r, 60));
        const okBtn = document.querySelector('.hc-confirm-ok');
        okBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 250))
      expect(readFileSync(join(isoDir, 'target.txt'), 'utf8')).toBe('UPDATED_BY_WINNER_COLUMN\n')

      // 6) Blind Mode in DiffModal + single-column targeted Turn 2 ('ui_col_b' = index 1 -> MUST be '候选 B', never '候选 A'!)
      await evalJs(`(async () => {
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const blindBtn = document.querySelector('[data-testid="hc-btn-blind"]');
        blindBtn?.click();
        await new Promise(r => setTimeout(r, 120));

        // Open DiffModal from StatsDrawer and inspect option labels
        const diffBtn = [...document.querySelectorAll('.hc-diff-actions button')].find(b => b.textContent?.includes('输出文本 Diff'));
        diffBtn?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 150))
      const diffModalOptions = await evalJs<string[]>(`
        [...document.querySelectorAll('.hc-modal .hc-diff-controls select option')].map(o => o.textContent?.trim() || '')
      `)
      expect(diffModalOptions).toContain('候选 A')
      expect(diffModalOptions).toContain('候选 B')
      expect(diffModalOptions.join(' ')).not.toContain('md-code-model')
      expect(diffModalOptions.join(' ')).not.toContain('iso-writer-model')

      // Close DiffModal, target ONLY column 2 (ui_col_b), send Turn 2, and check StatsDrawer Live Telemetry label!
      await evalJs(`(async () => {
        document.querySelector('.hc-modal-head .icon-btn')?.click();
        await new Promise(r => setTimeout(r, 60));
        const targetSelect = document.querySelector('.hc-target-select');
        targetSelect.value = '${uiSess.columns[1].id}';
        targetSelect.dispatchEvent(new Event('change', { bubbles: true }));

        const compTa = document.querySelector('.hc-composer-input');
        compTa.value = 'Targeted only to second column';
        compTa.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)

      for (let i = 0; i < 40; i += 1) {
        const running = await evalJs<boolean>(`Boolean(document.querySelector('[data-testid="hc-streaming-hint"]'))`)
        if (!running && i > 3) break
        await new Promise((r) => setTimeout(r, 100))
      }

      const singleColStatLabel = await evalJs<string>(`(() => {
        const liveTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('实时统计'));
        liveTab?.click();
        return document.querySelector('.hc-stats-drawer .hc-cell-model')?.textContent?.trim() || '';
      })()`)
      // Wait for Vue tick on tab switch
      const singleColStatLabelAfterTick =
        singleColStatLabel ||
        (await evalJs<string>(
          `new Promise(r => setTimeout(() => r(document.querySelector('.hc-stats-drawer .hc-cell-model')?.textContent?.trim() || ''), 80))`,
        ))
      expect(singleColStatLabelAfterTick).toBe('候选 B')

      // Verify StatsDrawer Leaderboard tab ALSO masks real model names while blindMode is active!
      const blindLbCells = await evalJs<string[]>(`(async () => {
        const lbTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('历史排行'));
        lbTab?.click();
        await new Promise(r => setTimeout(r, 150));
        return [...document.querySelectorAll('.hc-stats-drawer .hc-cell-model')].map(el => el.textContent?.trim() || '');
      })()`)
      expect(blindLbCells.length).toBeGreaterThan(0)
      expect(blindLbCells.every((t) => t.startsWith('盲测隐藏'))).toBe(true)
      expect(blindLbCells.join(' ')).not.toContain('md-code-model')
      expect(blindLbCells.join(' ')).not.toContain('iso-writer-model')

      // 7) >5MB image guard & input.value reset + Blob <a download> export without window.open!
      const uxChecks = await evalJs<{
        windowOpenCalled: boolean
        downloadedNames: string[]
        attCountAfterOversize: number
        toastTexts: string[]
      }>(`(async () => {
        let windowOpenCalled = false;
        const downloadedNames = [];
        const origOpen = window.open;
        window.open = () => { windowOpenCalled = true; return null; };
        const origClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download) {
            downloadedNames.push(this.download);
            return;
          }
          return origClick.call(this);
        };

        try {
          // Click MD and JSON export buttons via 更多 ▾ menu
          const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
          moreBtn?.click();
          await new Promise(r => setTimeout(r, 50));
          const mdBtn = document.querySelector('[data-testid="hc-export-md"]');
          mdBtn?.click();
          await new Promise(r => setTimeout(r, 150));
          moreBtn?.click();
          await new Promise(r => setTimeout(r, 50));
          const jsonBtn = document.querySelector('[data-testid="hc-export-json"]');
          jsonBtn?.click();
          await new Promise(r => setTimeout(r, 150));

          // Open Add+ popover and dispatch a >5MB (5.5MB) image File
          const addBtn = document.querySelector('[data-testid="hc-composer-add-btn"]');
          addBtn?.click();
          await new Promise(r => setTimeout(r, 60));
          const fileInput = document.querySelector('[data-testid="hc-composer-file-input"]');
          const bigFile = new File([new Uint8Array(5.5 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(bigFile);
          Object.defineProperty(fileInput, 'files', { value: dt.files, configurable: true });
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise(r => setTimeout(r, 100));

          const attCountAfterOversize = document.querySelectorAll('.hc-att-bar .dsh-badge').length;
          const toastTexts = [...document.querySelectorAll('[class*="toast"]')].map(el => el.textContent || '');
          return { windowOpenCalled, downloadedNames, attCountAfterOversize, toastTexts };
        } finally {
          window.open = origOpen;
          HTMLAnchorElement.prototype.click = origClick;
        }
      })()`)

      expect(uxChecks.windowOpenCalled).toBe(false)
      expect(uxChecks.downloadedNames.some((n) => n.endsWith('.md'))).toBe(true)
      expect(uxChecks.downloadedNames.some((n) => n.endsWith('.json'))).toBe(true)
      expect(uxChecks.attCountAfterOversize).toBe(0)
      expect(uxChecks.toastTexts.join(' ')).toContain('5MB')

      // 8) Reveal blind mode -> rapid simultaneous updateColumn edits (no lost updates) + same-model disambiguation
      await evalJs(`(async () => {
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const blindBtn = document.querySelector('[data-testid="hc-btn-blind"]');
        blindBtn?.click();
        await new Promise(r => setTimeout(r, 120));

        // Open override panels on BOTH columns and fire two simultaneous updateColumn changes in the same tick!
        const sliderBtns = [...document.querySelectorAll('[data-testid="hc-col-override-btn"]')];
        sliderBtns[0]?.click();
        sliderBtns[1]?.click();
        await Promise.resolve();

        // Set Column B to the exact same model as Column A AND set Column A reasoningEffort='low' simultaneously!
        const modelSelects = [...document.querySelectorAll('[data-testid="hc-col-model-select"]')];
        const colBModelSelect = modelSelects[1];
        colBModelSelect.value = modelSelects[0].value;
        const ovEffortSelectA = document.querySelectorAll('[data-testid="hc-col-override-box"]')[0].querySelector('[data-testid="hc-ov-effort"]');
        ovEffortSelectA.value = 'low';

        // Fire both in the exact same synchronous turn!
        ovEffortSelectA.dispatchEvent(new Event('change', { bubbles: true }));
        colBModelSelect.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await new Promise((r) => setTimeout(r, 250))

      const afterRapidCols = await ws.rpc('hc:sessions.get', { id: uiSess.id })
      expect(afterRapidCols.session.columns[0].reasoningEffort).toBe('low')
      expect(afterRapidCols.session.columns[1].modelId).toBe('md-code-model')

      const dupColBadges = await evalJs<string[]>(`
        [...document.querySelectorAll('[data-testid="hc-col-dup-badge"]')].map(el => el.textContent?.trim() || '')
      `)
      expect(dupColBadges).toContain('栏 A')
      expect(dupColBadges).toContain('栏 B')

      // 9) Populate StatsDrawer memory draft -> column change AND session switch clear draft & targetColumnId!
      const clearedState = await evalJs<{
        draftTitleBefore: string
        draftTitleAfterColAdd: string
        draftTitleAfter: string
        targetColAfter: string
      }>(`(async () => {
        const verdictTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('裁决与记忆'));
        verdictTab?.click();
        await new Promise(r => setTimeout(r, 60));
        const genBtn = [...document.querySelectorAll('.hc-mem-commit-box button')].find(b => b.textContent?.includes('自动生成草稿'));
        genBtn?.click();
        await new Promise(r => setTimeout(r, 150));
        const titleInput = document.querySelector('.hc-mem-commit-box input.dsh-input');
        const draftTitleBefore = titleInput?.value || '';

        // Add 3rd column (up to maxColumns=3) -> must clear stale memory draft on column change!
        const addColBtn = document.querySelector('[data-testid="hc-btn-add-col"]');
        addColBtn?.click();
        await new Promise(r => setTimeout(r, 120));
        const draftTitleAfterColAdd = titleInput?.value || '';

        // Generate draft again, then click New Session -> must clear on session switch too!
        genBtn?.click();
        await new Promise(r => setTimeout(r, 150));

        const newBtn = document.querySelector('[data-testid="hc-btn-new-session"]');
        newBtn?.click();
        await new Promise(r => setTimeout(r, 200));

        const titleInputAfter = document.querySelector('.hc-mem-commit-box input.dsh-input');
        const targetSelect = document.querySelector('.hc-target-select');
        return {
          draftTitleBefore,
          draftTitleAfterColAdd,
          draftTitleAfter: titleInputAfter?.value || '',
          targetColAfter: targetSelect?.value || '',
        };
      })()`)
      expect(clearedState.draftTitleBefore.length).toBeGreaterThan(0)
      expect(clearedState.draftTitleAfterColAdd).toBe('')
      expect(clearedState.draftTitleAfter).toBe('')
      expect(clearedState.targetColAfter).toBe('')

      // 10) WS disconnect + missed turn while offline -> auto-resync active session upon reconnect!
      const currentList = await ws.rpc('hc:sessions.list')
      const activeNewSessId = currentList[0].id
      await ws.rpc('hc:sessions.update', {
        id: activeNewSessId,
        patch: {
          columns: [{ id: 'c_resync', label: 'Resync', providerId: uiProv.id, modelId: 'md-code-model' }],
        },
      })
      await new Promise((r) => setTimeout(r, 100))

      // Force-close the browser's live WebSocket
      await evalJs(`window.__HC_TEST_WS__.forEach(s => { try { s.close(); } catch {} })`)
      await new Promise((r) => setTimeout(r, 80))

      // While browser WS is disconnected, complete a turn on activeNewSessId from backend!
      const missedTurn = await ws.rpc('hc:run.send', {
        sessionId: activeNewSessId,
        prompt: 'OFFLINE_MISSED_TURN_RESYNC_OK',
      })
      await ws.waitForFrame(
        (f) =>
          f.type === 'event:push' &&
          f.event === 'hc:event' &&
          (f.payload as any)?.type === 'run:completed' &&
          (f.payload as any)?.run?.id === missedTurn.runs[0].id,
      )

      // Wait for client-sdk 1500ms reconnect + CompareArenaPage resyncAfterReconnect
      let resynced = false
      for (let i = 0; i < 35; i += 1) {
        resynced = await evalJs<boolean>(
          `document.body.innerText.includes('OFFLINE_MISSED_TURN_RESYNC_OK')`,
        )
        if (resynced) break
        await new Promise((r) => setTimeout(r, 120))
      }
      expect(resynced).toBe(true)
    } finally {
      await cdpSession.close()
    }
  }, 60000)
})
