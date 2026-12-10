import { spawn as spawnChild } from 'node:child_process'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'

class C2UiWsClient {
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
    const id = `c2ui_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) throw new Error(`Expected 6-digit hex color, got: ${hex}`)
  const rgb = [0, 2, 4].map((idx) => {
    const c = parseInt(m[1]!.slice(idx, idx + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe('Phase C C2 UI Regressions — RT-19 UI, RT-20, RT-21, RT-22 UI, RT-34 & RT-37', () => {
  const workspaceRoot = resolve(__dirname, '../../..')
  let tmpDir: string
  let projDir: string
  let mockSrv: HttpServer
  let mockBaseUrl: string
  let wb: WorkbenchInstance
  let ws: C2UiWsClient
  let isoWriteDone = false

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-c2-ui-'))
    projDir = join(tmpDir, 'proj')
    mkdirSync(projDir, { recursive: true })
    writeFileSync(join(projDir, 'seed.txt'), 'SEED_CONTENT\n', 'utf8')
    writeFileSync(join(projDir, 'big-2mb.bin'), Buffer.alloc(2 * 1024 * 1024 + 4096, 0x41))

    mockSrv = createHttpServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {}
        if (req.url === '/v1/chat/completions') {
          const model = String(body.model || '')
          const msgs = Array.isArray(body.messages) ? body.messages : []
          const hasToolResult = msgs.some((m: any) => m.role === 'tool')
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })

          if (model === 'writer-b' && !hasToolResult && !isoWriteDone) {
            isoWriteDone = true
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_w1',
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'col_b_result.txt',
                              content: 'WRITTEN_BY_COL_B\n',
                            }),
                          },
                        },
                        {
                          index: 1,
                          id: 'call_w2',
                          type: 'function',
                          function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                              path: 'big-2mb.bin',
                              content: 'B'.repeat(2 * 1024 * 1024 + 4096),
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            )
          } else {
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: `OK:${model}` } }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              })}\n\n`,
            )
          }
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((r) => {
      mockSrv.listen(0, '127.0.0.1', () => {
        const addr = mockSrv.address() as { port: number }
        mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`
        r()
      })
    })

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
              defaultIsolationMode: 'isolated-worktree',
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
      dbPath: join(tmpDir, 'workbench.db'),
      watchServerFiles: false,
    })
    ws = new C2UiWsClient(wb.wsUrl, wb.launchToken)
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await new Promise<void>((r) => mockSrv?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('RT-37: verifies light and dark --dsw-alias-text-muted tokens achieve WCAG AA >= 4.5:1 across all surfaces', () => {
    const tokensCss = readFileSync(resolve(workspaceRoot, 'packages/web/src/styles/tokens.css'), 'utf8')
    const [lightSection, darkSection] = tokensCss.split('body[data-ds-dark-theme]')
    expect(lightSection).toBeTruthy()
    expect(darkSection).toBeTruthy()

    const pick = (section: string, varName: string) => {
      const m = new RegExp(`${varName}:\\s*(#[0-9a-fA-F]{6})`).exec(section)
      expect(m?.[1], `Missing ${varName}`).toBeTruthy()
      return m![1]!
    }

    const lightMuted = pick(lightSection!, '--dsw-alias-text-muted')
    const lightTermMuted = pick(lightSection!, '--dsw-alias-text-terminal-muted')
    for (const bgVar of ['--dsw-alias-bg-canvas', '--dsw-alias-bg-sidebar', '--dsw-alias-bg-surface', '--dsw-alias-bg-elevated']) {
      expect(contrastRatio(lightMuted, pick(lightSection!, bgVar))).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrastRatio(lightTermMuted, pick(lightSection!, '--dsw-alias-bg-terminal'))).toBeGreaterThanOrEqual(4.5)

    const darkMuted = pick(darkSection!, '--dsw-alias-text-muted')
    const darkTermMuted = pick(darkSection!, '--dsw-alias-text-terminal-muted')
    for (const bgVar of ['--dsw-alias-bg-canvas', '--dsw-alias-bg-sidebar', '--dsw-alias-bg-surface', '--dsw-alias-bg-elevated']) {
      expect(contrastRatio(darkMuted, pick(darkSection!, bgVar))).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrastRatio(darkTermMuted, pick(darkSection!, '--dsw-alias-bg-terminal'))).toBeGreaterThanOrEqual(4.5)
  })

  it('RT-19/20/21/22/34: verifies blind override lock, per-col diff preservation after single-col follow-up, >2MB warnings & leaderboard IME guard in Chromium', async () => {
    const browserCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]
    const browserExe = browserCandidates.find((p) => existsSync(p))
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    const prov = await ws.rpc('hc:providers.save', {
      name: 'C2 UI Mock',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [
        { id: 'reader-a', name: 'Reader A' },
        { id: 'writer-b', name: 'Writer B' },
      ],
    })

    const sess = await ws.rpc('hc:sessions.create', {
      title: 'C2 UI 联调会话',
      cwd: projDir,
      defaultEngine: 'api-harness',
      isolationMode: 'isolated-worktree',
      columns: [
        { id: 'col_a', label: 'Col A', providerId: prov.id, modelId: 'reader-a' },
        { id: 'col_b', label: 'Col B', providerId: prov.id, modelId: 'writer-b' },
      ],
    })

    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-c2-edge-'))
    const edgeProc = spawnChild(
      browserExe,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,820',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )

    try {
      const wsEndpoint = await new Promise<string>((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for DevTools WS')), 10000)
        let errText = ''
        edgeProc.stderr?.on('data', (chunk) => {
          errText += String(chunk)
          const m = /DevTools listening on (ws:\/\/[^\r\n]+)/.exec(errText)
          if (m?.[1]) {
            clearTimeout(timer)
            res(m[1])
          }
        })
        edgeProc.on('exit', (c) => {
          clearTimeout(timer)
          rej(new Error(`Browser exited early (${c})`))
        })
      })

      const dbgUrl = new URL(wsEndpoint)
      const targets = (await (await fetch(`http://${dbgUrl.host}/json/list`)).json()) as Array<{
        type: string
        webSocketDebuggerUrl?: string
      }>
      const pageWsUrl = targets.find((t) => t.type === 'page')?.webSocketDebuggerUrl
      expect(pageWsUrl).toBeTruthy()

      const cdp = new WebSocket(pageWsUrl!)
      let cdpSeq = 0
      const cdpPending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
      cdp.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as any
        if (typeof msg.id === 'number' && cdpPending.has(msg.id)) {
          const p = cdpPending.get(msg.id)!
          cdpPending.delete(msg.id)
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
          cdpPending.set(id, { res, rej })
          cdp.send(JSON.stringify({ id, method, params }))
        })
      }
      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const out = await sendCdp('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })
        if (out?.exceptionDetails) {
          throw new Error(out.exceptionDetails.text || 'Eval exception')
        }
        return out?.result?.value as T
      }

      await sendCdp('Page.enable')
      await sendCdp('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__HC_SENT_RPCS__ = [];
          const origSend = WebSocket.prototype.send;
          WebSocket.prototype.send = function (data) {
            try {
              const parsed = JSON.parse(String(data));
              if (parsed?.type === 'rpc:req') window.__HC_SENT_RPCS__.push(parsed.method);
            } catch {}
            return origSend.apply(this, arguments);
          };
        })();`,
      })
      await sendCdp('Page.navigate', { url: `${wb.baseUrl}/plugins/harness-compare` })

      let mounted = false
      for (let i = 0; i < 45; i += 1) {
        mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-composer-input'))`)
        if (mounted) break
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(mounted).toBe(true)

      // Select our C2 session from History drawer
      await evalJs(`(async () => {
        document.querySelector('[data-testid="hc-btn-history"]')?.click();
        await new Promise(r => setTimeout(r, 100));
        const item = [...document.querySelectorAll('.hc-left-drawer .hc-item')].find(el => el.textContent?.includes('C2 UI 联调会话'));
        item?.click();
      })()`)
      await new Promise((r) => setTimeout(r, 200))

      // 1) RT-19 UI: Verify ExperimentControlPanel checkboxes & tools-off disablement
      const rt19Ui = await evalJs<{
        wsCheckedInit: boolean
        rtCheckedInit: boolean
        disabledWhenToolsOff: boolean
      }>(`(async () => {
        document.querySelector('[data-testid="hc-btn-experiment"]')?.click();
        await new Promise(r => setTimeout(r, 80));
        const wsChk = document.querySelector('[data-testid="hc-check-workspace-instructions"]');
        const rtChk = document.querySelector('[data-testid="hc-check-runtime-context"]');
        const wsCheckedInit = Boolean(wsChk?.checked);
        const rtCheckedInit = Boolean(rtChk?.checked);
        document.querySelector('[data-testid="hc-switch-tools"]')?.click();
        await new Promise(r => setTimeout(r, 60));
        const disabledWhenToolsOff = Boolean(wsChk?.disabled && rtChk?.disabled);
        // Re-enable tools & close drawer
        document.querySelector('[data-testid="hc-switch-tools"]')?.click();
        await new Promise(r => setTimeout(r, 60));
        document.querySelector('[data-testid="hc-exp-close"]')?.click();
        return { wsCheckedInit, rtCheckedInit, disabledWhenToolsOff };
      })()`)
      expect(rt19Ui.wsCheckedInit).toBe(true)
      expect(rt19Ui.rtCheckedInit).toBe(true)
      expect(rt19Ui.disabledWhenToolsOff).toBe(true)

      // 2) RT-20: Open override box, enable blindMode -> override box must close & flush & button disabled!
      const rt20Check = await evalJs<{
        openedBeforeBlind: boolean
        closedOnBlind: boolean
        disabledInBlind: boolean
        stillClosedAfterClickInBlind: boolean
      }>(`(async () => {
        const col0 = document.querySelector('[data-testid="hc-col-0"]');
        const ovBtn = col0.querySelector('[data-testid="hc-col-override-btn"]');
        ovBtn.click();
        await new Promise(r => setTimeout(r, 60));
        const openedBeforeBlind = Boolean(col0.querySelector('[data-testid="hc-col-override-box"]'));

        // Toggle blind mode ON
        document.querySelector('[data-testid="hc-btn-more"]')?.click();
        await new Promise(r => setTimeout(r, 40));
        document.querySelector('[data-testid="hc-btn-blind"]')?.click();
        await new Promise(r => setTimeout(r, 120));

        const closedOnBlind = !col0.querySelector('[data-testid="hc-col-override-box"]');
        const disabledInBlind = Boolean(ovBtn.disabled);
        ovBtn.click();
        await new Promise(r => setTimeout(r, 50));
        const stillClosedAfterClickInBlind = !col0.querySelector('[data-testid="hc-col-override-box"]');

        // Reveal blind mode so we can inspect normal UI next
        document.querySelector('[data-testid="hc-btn-more"]')?.click();
        await new Promise(r => setTimeout(r, 40));
        document.querySelector('[data-testid="hc-btn-blind"]')?.click();
        await new Promise(r => setTimeout(r, 100));
        return { openedBeforeBlind, closedOnBlind, disabledInBlind, stillClosedAfterClickInBlind };
      })()`)
      expect(rt20Check).toEqual({
        openedBeforeBlind: true,
        closedOnBlind: true,
        disabledInBlind: true,
        stillClosedAfterClickInBlind: true,
      })

      // 3) RT-21 & RT-22 UI: Run Turn 1 (both cols, col_b edits col_b_result.txt + big-2mb.bin),
      //    then Turn 2 targeting ONLY col_a!
      await evalJs(`(async () => {
        const ta = document.querySelector('.hc-composer-input');
        ta.value = 'Turn 1 both columns';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)

      for (let i = 0; i < 60; i += 1) {
        const done = await evalJs<boolean>(`(() => {
          const badges = [...document.querySelectorAll('[data-testid="hc-col-status-badge"]')].map(el => el.getAttribute('data-status'));
          return badges.filter(s => s === 'completed').length === 2;
        })()`)
        if (done) break
        await new Promise((r) => setTimeout(r, 100))
      }

      // Send Turn 2 targeting ONLY col_a
      await evalJs(`(async () => {
        const targetSelect = document.querySelector('.hc-target-select');
        targetSelect.value = '${sess.columns[0].id}';
        targetSelect.dispatchEvent(new Event('change', { bubbles: true }));
        const ta = document.querySelector('.hc-composer-input');
        ta.value = 'Turn 2 only col_a';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        const sendBtn = [...document.querySelectorAll('.hc-composer-foot button')].find(b => b.textContent?.includes('并发评测'));
        sendBtn.click();
      })()`)
      await new Promise((r) => setTimeout(r, 350))

      // Open StatsDrawer -> 裁决与记忆: col_b MUST still appear with 2 file changes and enabled Apply!
      const rt21Checks = await evalJs<{
        colBRowText: string
        colBApplyDisabled: boolean
        diffModalHasColBSelected: boolean
        diffModalLargeWarnVisible: boolean
        confirmText: string
        confirmLargeWarnVisible: boolean
      }>(`(async () => {
        if (!document.querySelector('[data-testid="hc-stats-drawer"]')) {
          document.querySelector('[data-testid="hc-btn-stats"]')?.click();
          await new Promise(r => setTimeout(r, 80));
        }
        const verdictTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('裁决与记忆'));
        verdictTab?.click();
        await new Promise(r => setTimeout(r, 80));

        const colBRow = document.querySelector('[data-testid="hc-iso-row-col_b"]');
        const colBApplyBtn = document.querySelector('[data-testid="hc-iso-apply-col_b"]');
        const colBDiffBtn = document.querySelector('[data-testid="hc-iso-diff-col_b"]');
        const colBRowText = colBRow?.textContent || '';
        const colBApplyDisabled = Boolean(colBApplyBtn?.disabled);

        // Open DiffModal on col_b -> verify col_b selected & >2MB warning visible
        colBDiffBtn?.click();
        await new Promise(r => setTimeout(r, 200));
        const wsSelect = document.querySelector('[data-testid="hc-diff-ws-col-select"]');
        const diffModalHasColBSelected = wsSelect?.value === 'col_b';
        const diffModalLargeWarnVisible = Boolean(document.querySelector('[data-testid="hc-diff-large-file-warning"]'));

        // Close DiffModal, click Apply on col_b, wait for confirm card & >2MB warning, then confirm!
        document.querySelector('[data-testid="hc-diff-close"]')?.click();
        await new Promise(r => setTimeout(r, 80));
        colBApplyBtn?.click();
        await new Promise(r => setTimeout(r, 150));
        const confirmText = document.querySelector('[data-testid="hc-confirm-modal"]')?.textContent || '';
        const confirmLargeWarnVisible = Boolean(document.querySelector('[data-testid="hc-confirm-large-warning"]'));
        document.querySelector('[data-testid="hc-confirm-ok"]')?.click();
        await new Promise(r => setTimeout(r, 250));
        return {
          colBRowText,
          colBApplyDisabled,
          diffModalHasColBSelected,
          diffModalLargeWarnVisible,
          confirmText,
          confirmLargeWarnVisible,
        };
      })()`)

      expect(rt21Checks.colBRowText).toContain('2 文件改动')
      expect(rt21Checks.colBApplyDisabled).toBe(false)
      expect(rt21Checks.diffModalHasColBSelected).toBe(true)
      expect(rt21Checks.diffModalLargeWarnVisible).toBe(true)
      expect(rt21Checks.confirmText).toContain('2 个文件变更')
      expect(rt21Checks.confirmLargeWarnVisible).toBe(true)
      expect(readFileSync(join(projDir, 'col_b_result.txt'), 'utf8')).toBe('WRITTEN_BY_COL_B\n')

      // 4) RT-34: StatsDrawer Leaderboard tag input Chinese IME Enter guard
      const rt34Check = await evalJs<{
        rpcsDuringImeEnter: number
        rpcsAfterRealEnter: number
      }>(`(async () => {
        const lbTab = [...document.querySelectorAll('.hc-stats-drawer .hc-tab')].find(b => b.textContent?.includes('历史排行'));
        lbTab?.click();
        await new Promise(r => setTimeout(r, 120));

        const tagInput = document.querySelector('[data-testid="hc-leaderboard-tag-input"]');
        tagInput.focus();
        tagInput.value = '中文筛选';
        tagInput.dispatchEvent(new Event('input', { bubbles: true }));

        const countBefore = window.__HC_SENT_RPCS__.filter(m => m === 'hc:stats.leaderboard').length;
        tagInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 80));
        const rpcsDuringImeEnter = window.__HC_SENT_RPCS__.filter(m => m === 'hc:stats.leaderboard').length - countBefore;

        tagInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, isComposing: false, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 80));
        const rpcsAfterRealEnter = window.__HC_SENT_RPCS__.filter(m => m === 'hc:stats.leaderboard').length - countBefore;
        return { rpcsDuringImeEnter, rpcsAfterRealEnter };
      })()`)
      expect(rt34Check.rpcsDuringImeEnter).toBe(0)
      expect(rt34Check.rpcsAfterRealEnter).toBe(1)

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
