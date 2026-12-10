import { spawn as spawnChild } from 'node:child_process'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { createWorkbench, type WorkbenchInstance } from '@workbench/kernel'
import type { ServerToClientFrame } from '@workbench/shared'
import { createDefaultExperimentConfig } from '../src/server/types.js'

class PhaseAWsClient {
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
    const id = `pa_${++this.seq}`
    return await new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

describe('Phase A P0 E2E — Kernel Persistence + Live Vue DOM (RT-05 & RT-06)', () => {
  const workspaceRoot = resolve(__dirname, '../../..')
  let tmpDir: string
  let mockServer: HttpServer
  let mockBaseUrl: string
  let wb: WorkbenchInstance
  let ws: PhaseAWsClient

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hc-phase-a-e2e-'))
    const projectDir = join(tmpDir, 'proj')
    mkdirSync(projectDir, { recursive: true })

    mockServer = createHttpServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {}
        if (req.url === '/v1/chat/completions') {
          if ('temperature' in body || 'reasoning_effort' in body) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(
              JSON.stringify({
                error: { message: 'Unsupported parameter: temperature and reasoning_effort are not supported' },
              }),
            )
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'PHASE_A_FALLBACK_OK' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
    })

    await new Promise<void>((r) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const port = (mockServer.address() as { port: number }).port
        mockBaseUrl = `http://127.0.0.1:${port}/v1`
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

    ws = new PhaseAWsClient(wb.wsUrl, wb.launchToken)
    await ws.open()
  })

  afterAll(async () => {
    ws?.close()
    await wb?.stop()
    await new Promise<void>((r) => mockServer?.close(() => r()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('persists paramAdaptations in RunMetrics and verifies RT-05 & RT-06 in live headless Chromium DOM', async () => {
    const prov = await ws.rpc('hc:providers.save', {
      name: 'Phase A E2E Prov',
      protocol: 'openai-completions',
      baseUrl: mockBaseUrl,
      authMode: 'none',
      models: [{ id: 'strict-model-x', name: 'Strict Model X' }],
    })

    const exp = createDefaultExperimentConfig()
    exp.fairness.sharedTemperature = 0.2
    exp.fairness.sharedReasoningEffort = 'high'

    const sess = await ws.rpc('hc:sessions.create', {
      title: 'PhaseA UI 回归验证',
      cwd: join(tmpDir, 'proj'),
      defaultEngine: 'api-harness',
      experiment: exp,
      columns: [
        { id: 'pa_col_a', label: 'Col A', providerId: prov.id, modelId: 'strict-model-x' },
        { id: 'pa_col_b', label: 'Col B', providerId: prov.id, modelId: 'strict-model-x' },
      ],
    })

    await ws.rpc('hc:run.send', {
      sessionId: sess.id,
      prompt: 'Check degradation persistence',
    })

    let detail: any
    for (let i = 0; i < 50; i += 1) {
      detail = await ws.rpc('hc:sessions.get', { id: sess.id })
      if (detail.runs.every((r: any) => r.status === 'completed')) break
      await new Promise((r) => setTimeout(r, 80))
    }
    expect(detail.runs[0].status).toBe('completed')
    expect(detail.runs[0].metrics.paramAdaptations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ param: 'temperature', action: 'dropped' }),
        expect.objectContaining({ param: 'reasoningEffort', action: 'dropped' }),
      ]),
    )

    const browserCandidates = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ]
    const browserExe = browserCandidates.find((p) => existsSync(p))
    const webIndexHtml = resolve(workspaceRoot, 'packages/web/dist/index.html')
    if (!browserExe || !existsSync(webIndexHtml)) return

    const userDataDir = mkdtempSync(join(tmpdir(), 'hc-pa-edge-'))
    const edgeProc = spawnChild(
      browserExe,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1366,900',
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

      await sendCdp('Page.enable')
      await sendCdp('Page.navigate', { url: `${wb.baseUrl}/plugins/harness-compare` })

      let mounted = false
      for (let i = 0; i < 40; i += 1) {
        mounted = await evalJs<boolean>(`Boolean(document.querySelector('.hc-composer-input'))`)
        if (mounted) break
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(mounted).toBe(true)

      const domReport = await evalJs<{
        colBadges: number
        turnBoxes: number
        statsBadges: number
        statsListText: string
        webDisabled: boolean
        subagentDisabled: boolean
        planningDisabled: boolean
        mcpDisabled: boolean
        webText: string
        mcpText: string
        noteText: string
        blindAdaptTextLeaksModel: boolean
        webEnabledAfterDsh: boolean
      }>(`(async () => {
        // Capture column + docked StatsDrawer adaptation disclosures before opening ExperimentControlPanel (drawer mutex)
        const statsBadges = document.querySelectorAll('[data-testid="hc-stats-param-adapt-badge"]').length;
        const statsListText = document.querySelector('[data-testid="hc-stats-param-adapt-list"]')?.textContent || '';
        const colBadges = document.querySelectorAll('[data-testid="hc-col-param-adapt-badge"]').length;
        const turnBoxes = document.querySelectorAll('[data-testid="hc-run-param-adapt-box"]').length;

        // Enable blind mode via 更多 ▾ menu and verify adaptation disclosures do not leak model/provider names
        const moreBtn = document.querySelector('[data-testid="hc-btn-more"]');
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        const blindBtn = document.querySelector('[data-testid="hc-btn-blind"]');
        blindBtn?.click();
        await new Promise(r => setTimeout(r, 120));
        const blindText =
          (document.querySelector('[data-testid="hc-run-param-adapt-box"]')?.textContent || '') +
          ' ' +
          (document.querySelector('[data-testid="hc-stats-param-adapt-list"]')?.textContent || '');
        const blindAdaptTextLeaksModel =
          blindText.includes('strict-model-x') ||
          /openai|anthropic|gemini|dsh/i.test(blindText);
        moreBtn?.click();
        await new Promise(r => setTimeout(r, 50));
        blindBtn?.click();
        await new Promise(r => setTimeout(r, 120));

        // Open ExperimentControlPanel drawer via stable data-testid
        const expBtn = document.querySelector('[data-testid="hc-btn-experiment"]');
        expBtn?.click();
        await new Promise(r => setTimeout(r, 120));

        const getBtn = (k) => document.querySelector('[data-testid="hc-experiment-drawer"] button[data-tool-key="' + k + '"]');
        const webBtn = getBtn('web');
        const subBtn = getBtn('subagent');
        const planBtn = getBtn('planning');
        const mcpBtn = getBtn('mcp');
        const note = document.querySelector('[data-testid="hc-api-tools-note"]');

        const snapshotApi = {
          colBadges,
          turnBoxes,
          statsBadges,
          statsListText,
          webDisabled: Boolean(webBtn?.disabled),
          subagentDisabled: Boolean(subBtn?.disabled),
          planningDisabled: Boolean(planBtn?.disabled),
          mcpDisabled: Boolean(mcpBtn?.disabled),
          webText: webBtn?.textContent || '',
          mcpText: mcpBtn?.textContent || '',
          noteText: note?.textContent || '',
        };

        // Switch engine dropdown inside ExperimentControlPanel drawer to dsh-headless -> web/subagent/planning become enabled
        const engineSel = document.querySelector('[data-testid="hc-select-engine"]');
        engineSel.value = 'dsh-headless';
        engineSel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 120));
        const webEnabledAfterDsh = !getBtn('web')?.disabled;

        return { ...snapshotApi, blindAdaptTextLeaksModel, webEnabledAfterDsh };
      })()`)

      expect(domReport.colBadges).toBeGreaterThanOrEqual(2)
      expect(domReport.turnBoxes).toBeGreaterThanOrEqual(2)
      expect(domReport.statsBadges).toBeGreaterThanOrEqual(2)
      expect(domReport.statsListText).toContain('temperature')
      expect(domReport.statsListText).toContain('reasoningEffort')
      expect(domReport.webDisabled).toBe(true)
      expect(domReport.subagentDisabled).toBe(true)
      expect(domReport.planningDisabled).toBe(true)
      expect(domReport.mcpDisabled).toBe(false)
      expect(domReport.webText).toContain('仅 dsh-headless 支持')
      expect(domReport.mcpText).toContain('memory_*')
      expect(domReport.noteText).toContain('memory_search')
      expect(domReport.blindAdaptTextLeaksModel).toBe(false)
      expect(domReport.webEnabledAfterDsh).toBe(true)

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
