import { spawn as spawnChild } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'

class Slice3WsClient {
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
    const id = `s3_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('UI v2 Slice 3 — Minimalist Column Header, Collapsed Tool Capsule, 780px Flex Scroll & Override Escape (RT-24/25/28/29)', () => {
  const workspaceRoot = resolve(__dirname, '../../..')
  let tmpDir: string
  let projDir: string
  let mockServer: Server
  let mockBaseUrl: string
  let wb: WorkbenchInstance
  let ws: Slice3WsClient

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-ui-v2-s3-'))
    projDir = join(tmpDir, 'proj')
    mkdirSync(projDir, { recursive: true })
    writeFileSync(join(projDir, 'sample.txt'), 'SAMPLE_CONTENT_OK\n', 'utf8')

    mockServer = createServer((req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const model = String(body.model || '')

          if (model === 'error-model') {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Simulated provider error' } }))
            return
          }

          if (model === 'slow-abort-model') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Streaming started...' } }] })}\n\n`)
            const t = setTimeout(() => {
              res.write('data: [DONE]\n\n')
              res.end()
            }, 8000)
            req.on('close', () => clearTimeout(t))
            return
          }

          if (model === 'tool-capsule-model') {
            const hasToolRes = (body.messages || []).some((m: any) => m.role === 'tool')
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            if (!hasToolRes && Array.isArray(body.tools) && body.tools.length > 0) {
              res.write(
                `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_read_sample',
                            type: 'function',
                            function: {
                              name: 'read_file',
                              arguments: JSON.stringify({ path: 'sample.txt' }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                })}\n\n`,
              )
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'tool_calls' }],
                  usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
                })}\n\n`,
              )
            } else {
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: { content: 'Verified sample.txt content successfully.' } }],
                })}\n\n`,
              )
              res.write(
                `data: ${JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
                })}\n\n`,
              )
            }
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'Plain answer without tool calls.' } }],
            })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((res) => mockServer.listen(0, '127.0.0.1', () => res()))
    const addr = mockServer.address() as { port: number }
    mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`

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

    ws = new Slice3WsClient(wb.wsUrl, wb.launchToken)
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await new Promise<void>((res) => mockServer?.close(() => res()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('verifies 1-line CompareColumn header, collapsed hc-tool-capsule, 780px 4-col flex scroll & Override Escape flush in Chromium', async () => {
    const prov = await ws.rpc('hc:providers.save', {
      name: 'Slice3 Mock',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [
        { id: 'tool-capsule-model', name: 'Tool Capsule Model' },
        { id: 'plain-model', name: 'Plain Model' },
        { id: 'error-model', name: 'Error Model' },
        { id: 'slow-abort-model', name: 'Slow Abort Model' },
      ],
    })

    const sess = await ws.rpc('hc:sessions.create', {
      title: 'UI v2 Slice 3 极简栏头与工具胶囊',
      cwd: projDir,
      defaultEngine: 'api-harness',
      isolationMode: 'read-only',
      columns: [
        { id: 's3_col_a', label: 'Col A', providerId: prov.id, modelId: 'tool-capsule-model' },
        { id: 's3_col_b', label: 'Col B', providerId: prov.id, modelId: 'plain-model' },
      ],
    })

    const browserCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]
    const browserExe = browserCandidates.find((p) => existsSync(p))
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-s3-edge-'))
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

      // 1) Initial 780px header & 2-col layout + send turn for tool capsule
      const initialCheck = await evalJs<{
        oldColMetaCount: number
        hasCustomParallelTokens: boolean
        colCount: number
        colHeaderHeights: number[]
        colHeaderOverflows: boolean[]
        idleStatuses: string[]
      }>(`(() => {
        const pluginCss = document.querySelector('style[data-plugin-style="harness-compare"]')?.textContent || '';
        const hasCustomParallelTokens = /--(?:bg|text)-(?:canvas|surface|primary|muted)\\s*:/.test(pluginCss);
        const headers = [...document.querySelectorAll('.hc-col-header')];
        return {
          oldColMetaCount: document.querySelectorAll('.hc-col-meta').length,
          hasCustomParallelTokens,
          colCount: document.querySelectorAll('[data-testid^="hc-col-0"], [data-testid^="hc-col-1"]').length,
          colHeaderHeights: headers.map(h => h.getBoundingClientRect().height),
          colHeaderOverflows: headers.map(h => h.scrollWidth > h.clientWidth + 1),
          idleStatuses: [...document.querySelectorAll('[data-testid="hc-col-status-badge"]')].map(b => b.textContent?.trim() || ''),
        };
      })()`)

      expect(initialCheck.oldColMetaCount).toBe(0)
      expect(initialCheck.hasCustomParallelTokens).toBe(false)
      expect(initialCheck.colCount).toBe(2)
      expect(initialCheck.colHeaderHeights.every((h) => h <= 44)).toBe(true)
      expect(initialCheck.colHeaderOverflows.every((o) => o === false)).toBe(true)
      expect(initialCheck.idleStatuses).toEqual(['待命', '待命'])

      // Send a turn to trigger read_file tool call in col 0 and plain answer in col 1
      await evalJs(`(async () => {
        const compTa = document.querySelector('.hc-composer-input');
        compTa.value = 'Check sample.txt with tools';
        compTa.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)

      for (let i = 0; i < 60; i += 1) {
        const done = await evalJs<boolean>(`(() => {
          const statuses = [...document.querySelectorAll('[data-testid="hc-col-status-badge"]')].map(b => b.getAttribute('data-status'));
          return statuses.length === 2 && statuses.every(s => s === 'completed');
        })()`)
        if (done) break
        await new Promise((r) => setTimeout(r, 100))
      }

      // 2) Verify collapsed 1-line hc-tool-capsule + expand/collapse + stepFilter + status metrics + dark theme tokens
      const capsuleCheck = await evalJs<{
        col0StatusText: string
        capsuleCount: number
        col0HasCapsule: boolean
        col1HasCapsule: boolean
        defaultExpandedAttr: string
        defaultAriaExpanded: string
        defaultBodyExists: boolean
        capsuleHeadHeight: number
        capsuleText: string
        expandedBodyExists: boolean
        expandedBodyText: string
        collapsedAgainBodyExists: boolean
        hiddenOnOutputOnly: boolean
        restoredOnAll: boolean
        darkColHeaderBg: string
        darkCapsuleBg: string
      }>(`(async () => {
        const col0 = document.querySelector('[data-testid="hc-col-0"]');
        const col1 = document.querySelector('[data-testid="hc-col-1"]');
        const col0StatusText = col0.querySelector('[data-testid="hc-col-status-badge"]').textContent?.trim() || '';
        const capsules = document.querySelectorAll('[data-testid="hc-tool-capsule"]');
        const cap = col0.querySelector('[data-testid="hc-tool-capsule"]');
        const toggle = cap.querySelector('[data-testid="hc-tool-capsule-toggle"]');

        const defaultExpandedAttr = cap.getAttribute('data-expanded') || '';
        const defaultAriaExpanded = toggle.getAttribute('aria-expanded') || '';
        const defaultBodyExists = Boolean(cap.querySelector('[data-testid="hc-tool-capsule-body"]'));
        const capsuleHeadHeight = toggle.getBoundingClientRect().height;
        const capsuleText = toggle.textContent?.trim() || '';

        toggle.click();
        await new Promise(r => setTimeout(r, 50));
        const expandedBody = cap.querySelector('[data-testid="hc-tool-capsule-body"]');
        const expandedBodyExists = Boolean(expandedBody);
        const expandedBodyText = expandedBody?.textContent || '';

        toggle.click();
        await new Promise(r => setTimeout(r, 50));
        const collapsedAgainBodyExists = Boolean(cap.querySelector('[data-testid="hc-tool-capsule-body"]'));

        // Toggle stepFilter -> output-only hides capsule, all restores it
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn.click();
        await new Promise(r => setTimeout(r, 40));
        const stepSel = document.querySelector('[data-testid="hc-select-step-filter"]');
        stepSel.value = 'output-only';
        stepSel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
        const hiddenOnOutputOnly = !col0.querySelector('[data-testid="hc-tool-capsule"]');

        stepSel.value = 'all';
        stepSel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
        const restoredOnAll = Boolean(col0.querySelector('[data-testid="hc-tool-capsule"]'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 40));

        // Dark theme check
        document.body.setAttribute('data-ds-dark-theme', '');
        await new Promise(r => setTimeout(r, 30));
        const darkColHeaderBg = getComputedStyle(col0.querySelector('.hc-col-header')).backgroundColor;
        const darkCapsuleBg = getComputedStyle(col0.querySelector('[data-testid="hc-tool-capsule"]')).backgroundColor;
        document.body.removeAttribute('data-ds-dark-theme');

        return {
          col0StatusText,
          capsuleCount: capsules.length,
          col0HasCapsule: Boolean(cap),
          col1HasCapsule: Boolean(col1.querySelector('[data-testid="hc-tool-capsule"]')),
          defaultExpandedAttr,
          defaultAriaExpanded,
          defaultBodyExists,
          capsuleHeadHeight,
          capsuleText,
          expandedBodyExists,
          expandedBodyText,
          collapsedAgainBodyExists,
          hiddenOnOutputOnly,
          restoredOnAll,
          darkColHeaderBg,
          darkCapsuleBg,
        };
      })()`)

      expect(capsuleCheck.col0StatusText).toContain('tok')
      expect(capsuleCheck.col0StatusText).toContain('s')
      expect(capsuleCheck.capsuleCount).toBe(1)
      expect(capsuleCheck.col0HasCapsule).toBe(true)
      expect(capsuleCheck.col1HasCapsule).toBe(false)
      expect(capsuleCheck.defaultExpandedAttr).toBe('false')
      expect(capsuleCheck.defaultAriaExpanded).toBe('false')
      expect(capsuleCheck.defaultBodyExists).toBe(false)
      expect(capsuleCheck.capsuleHeadHeight).toBeLessThanOrEqual(38)
      expect(capsuleCheck.capsuleText).toContain('1 步工具调用')
      expect(capsuleCheck.capsuleText).toContain('展开详情')
      expect(capsuleCheck.expandedBodyExists).toBe(true)
      expect(capsuleCheck.expandedBodyText).toContain('read_file')
      expect(capsuleCheck.expandedBodyText).toContain('sample.txt')
      expect(capsuleCheck.expandedBodyText).toContain('SAMPLE_CONTENT_OK')
      expect(capsuleCheck.collapsedAgainBodyExists).toBe(false)
      expect(capsuleCheck.hiddenOnOutputOnly).toBe(true)
      expect(capsuleCheck.restoredOnAll).toBe(true)
      expect(capsuleCheck.darkColHeaderBg).toBe('rgb(26, 27, 32)')
      expect(capsuleCheck.darkCapsuleBg).toBe('rgb(34, 35, 42)')

      // 3) 780px 4-column horizontal flex scroll (no wrap, no overlap, 1-line header) + Override Escape flush
      const layoutAndEscCheck = await evalJs<{
        gridFlexWrap: string
        gridScrollOverflow4Cols: boolean
        gridScrolledLeft: number
        colTops4: number[]
        colWidths4: number[]
        anyColOverlap4: boolean
        headerHeights4: number[]
        headerOverflow4: boolean[]
        gridOverlapsComposer: boolean
        expClosedFirst: boolean
        overrideStillOpenAfterFirstEsc: boolean
        overrideClosedAfterSecondEsc: boolean
        focusReturnedToOverrideBtn: boolean
        blindBadges: string[]
      }>(`(async () => {
        // Make col 1 duplicate of col 0 first to test dup badge in 1-line header too
        const selects = [...document.querySelectorAll('[data-testid="hc-col-model-select"]')];
        selects[1].value = selects[0].value;
        selects[1].dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 80));

        // Add 3rd and 4th columns at 780px
        const addBtn = document.querySelector('[data-testid="hc-btn-add-col"]');
        addBtn.click();
        await new Promise(r => setTimeout(r, 100));
        addBtn.click();
        await new Promise(r => setTimeout(r, 120));

        const grid = document.querySelector('.hc-columns-grid');
        const cols = [0, 1, 2, 3].map(i => document.querySelector('[data-testid="hc-col-' + i + '"]'));
        const rects = cols.map(c => c.getBoundingClientRect());
        let anyColOverlap4 = false;
        for (let i = 0; i < rects.length - 1; i += 1) {
          if (rects[i].right > rects[i + 1].left + 1) anyColOverlap4 = true;
        }
        const headers = cols.map(c => c.querySelector('.hc-col-header'));
        const gridRect = grid.getBoundingClientRect();
        grid.scrollLeft = 360;
        const gridScrolledLeft = grid.scrollLeft;
        grid.scrollLeft = 0;
        const compRect = document.querySelector('.hc-composer-float').getBoundingClientRect();

        // Blind mode check on header
        document.querySelector('[data-testid="hc-btn-more"]').click();
        await new Promise(r => setTimeout(r, 40));
        document.querySelector('[data-testid="hc-btn-blind"]').click();
        await new Promise(r => setTimeout(r, 80));
        const blindBadges = [...document.querySelectorAll('[data-testid="hc-col-blind-badge"]')].map(b => b.textContent?.trim() || '');
        document.querySelector('[data-testid="hc-btn-more"]').click();
        await new Promise(r => setTimeout(r, 40));
        document.querySelector('[data-testid="hc-btn-blind"]').click();
        await new Promise(r => setTimeout(r, 80));

        // Open col 0 override box, then open Experiment drawer -> 1st Escape closes drawer, 2nd Escape flushes & closes override box
        const ovBtn0 = cols[0].querySelector('[data-testid="hc-col-override-btn"]');
        ovBtn0.click();
        await new Promise(r => setTimeout(r, 50));

        const expBtn = document.querySelector('[data-testid="hc-btn-experiment"]');
        expBtn.click();
        await new Promise(r => setTimeout(r, 60));

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 80));
        const expClosedFirst = getComputedStyle(document.querySelector('[data-testid="hc-exp-backdrop"]')).display === 'none';
        const overrideStillOpenAfterFirstEsc = Boolean(cols[0].querySelector('[data-testid="hc-col-override-box"]'));

        const ovSysTa = cols[0].querySelector('[data-testid="hc-ov-system-prompt"]');
        ovSysTa.focus();
        ovSysTa.value = 'COL_ESC_FLUSH_PROMPT';
        ovSysTa.dispatchEvent(new Event('input', { bubbles: true }));

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 120));
        const overrideClosedAfterSecondEsc = !cols[0].querySelector('[data-testid="hc-col-override-box"]');
        const focusReturnedToOverrideBtn = document.activeElement === ovBtn0;

        return {
          gridFlexWrap: getComputedStyle(grid).flexWrap,
          gridScrollOverflow4Cols: grid.scrollWidth > grid.clientWidth + 1,
          gridScrolledLeft,
          colTops4: rects.map(r => Math.round(r.top)),
          colWidths4: rects.map(r => Math.round(r.width)),
          anyColOverlap4,
          headerHeights4: headers.map(h => h.getBoundingClientRect().height),
          headerOverflow4: headers.map(h => h.scrollWidth > h.clientWidth + 1),
          gridOverlapsComposer: gridRect.bottom > compRect.top + 1,
          expClosedFirst,
          overrideStillOpenAfterFirstEsc,
          overrideClosedAfterSecondEsc,
          focusReturnedToOverrideBtn,
          blindBadges,
        };
      })()`)

      expect(layoutAndEscCheck.gridFlexWrap).toBe('nowrap')
      expect(layoutAndEscCheck.gridScrollOverflow4Cols).toBe(true)
      expect(layoutAndEscCheck.gridScrolledLeft).toBeGreaterThan(200)
      expect(layoutAndEscCheck.colTops4.every((t) => Math.abs(t - layoutAndEscCheck.colTops4[0]!) <= 1)).toBe(true)
      expect(layoutAndEscCheck.colWidths4.every((w) => w >= 339)).toBe(true)
      expect(layoutAndEscCheck.anyColOverlap4).toBe(false)
      expect(layoutAndEscCheck.headerHeights4.every((h) => h <= 44)).toBe(true)
      expect(layoutAndEscCheck.headerOverflow4.every((o) => o === false)).toBe(true)
      expect(layoutAndEscCheck.gridOverlapsComposer).toBe(false)
      expect(layoutAndEscCheck.expClosedFirst).toBe(true)
      expect(layoutAndEscCheck.overrideStillOpenAfterFirstEsc).toBe(true)
      expect(layoutAndEscCheck.overrideClosedAfterSecondEsc).toBe(true)
      expect(layoutAndEscCheck.focusReturnedToOverrideBtn).toBe(true)
      expect(layoutAndEscCheck.blindBadges).toEqual(['盲测候选 A', '盲测候选 B', '盲测候选 C', '盲测候选 D'])

      // Verify Escape flushed column systemPrompt to backend!
      const updated = await ws.rpc('hc:sessions.get', { id: sess.id })
      expect(updated.session.columns[0].systemPrompt).toBe('COL_ESC_FLUSH_PROMPT')

      // 4) Verify hc-col-abort and hc-col-retry controls in live DOM
      const abortRetryCheck = await evalJs<{
        sawAbortBtn: boolean
        sawRetryBtns: number
      }>(`(async () => {
        // Reduce to 2 columns and set col 0 = error-model, col 1 = slow-abort-model
        for (let k = 0; k < 2; k += 1) {
          const rmBtns = document.querySelectorAll('[data-testid="hc-col-remove-btn"]');
          rmBtns[rmBtns.length - 1]?.click();
          await new Promise(r => setTimeout(r, 80));
        }
        const selects = [...document.querySelectorAll('[data-testid="hc-col-model-select"]')];
        selects[0].value = '${prov.id}::error-model';
        selects[0].dispatchEvent(new Event('change', { bubbles: true }));
        selects[1].value = '${prov.id}::slow-abort-model';
        selects[1].dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 80));

        const compTa = document.querySelector('.hc-composer-input');
        compTa.value = 'Trigger error and abort';
        compTa.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();

        let sawAbortBtn = false;
        for (let i = 0; i < 30; i += 1) {
          const abortBtn = document.querySelector('[data-testid="hc-col-1"] [data-testid="hc-col-abort"]');
          if (abortBtn) {
            sawAbortBtn = true;
            abortBtn.click();
            break;
          }
          await new Promise(r => setTimeout(r, 80));
        }
        await new Promise(r => setTimeout(r, 200));
        const sawRetryBtns = document.querySelectorAll('[data-testid="hc-col-retry"]').length;
        return { sawAbortBtn, sawRetryBtns };
      })()`)

      expect(abortRetryCheck.sawAbortBtn).toBe(true)
      expect(abortRetryCheck.sawRetryBtns).toBeGreaterThanOrEqual(2)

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
  }, 60000)
})
