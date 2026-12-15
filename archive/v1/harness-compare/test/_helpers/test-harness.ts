import { spawn as spawnChild } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerToClientFrame } from '@workbench/shared'

export class TestWsClient {
  private ws: WebSocket
  private seq = 0
  private prefix: string
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  public frames: ServerToClientFrame[] = []
  private frameWaiters: Array<(frame: ServerToClientFrame) => void> = []

  constructor(url: string, token: string, prefix = 'hc_test') {
    this.prefix = prefix
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.addEventListener('message', (evt) => {
      const frame = JSON.parse(String(evt.data)) as ServerToClientFrame
      this.frames.push(frame)
      for (const w of this.frameWaiters) w(frame)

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
    await new Promise<void>((resolveOpen, rejectOpen) => {
      this.ws.addEventListener('open', () => resolveOpen(), { once: true })
      this.ws.addEventListener('error', () => rejectOpen(new Error('WS error')), { once: true })
    })
  }

  async waitForFrame(
    predicate: (f: ServerToClientFrame) => boolean,
    timeoutMs = 12000,
  ): Promise<ServerToClientFrame> {
    const existing = this.frames.find(predicate)
    if (existing) return existing
    return await new Promise((resolveFrame, rejectFrame) => {
      const timer = setTimeout(() => {
        this.frameWaiters = this.frameWaiters.filter((x) => x !== onFrame)
        rejectFrame(new Error('Timed out waiting for WS frame'))
      }, timeoutMs)

      const onFrame = (f: ServerToClientFrame) => {
        if (predicate(f)) {
          clearTimeout(timer)
          this.frameWaiters = this.frameWaiters.filter((x) => x !== onFrame)
          resolveFrame(f)
        }
      }
      this.frameWaiters.push(onFrame)
    })
  }

  async rpc<T = any>(method: string, params?: unknown): Promise<T> {
    const id = `${this.prefix}_${++this.seq}`
    return await new Promise<T>((resolveRpc, rejectRpc) => {
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc })
      this.ws.send(JSON.stringify({ type: 'rpc:req', id, method, params }))
    })
  }

  close() {
    this.ws.close()
  }
}

export function findBrowserExe(): string | undefined {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ]
  return candidates.find((p) => existsSync(p))
}

export interface HeadlessCdpSession {
  pageWsUrl: string
  sendCdp: (method: string, params?: Record<string, unknown>) => Promise<any>
  evalJs: <T = any>(expression: string) => Promise<T>
  close: () => Promise<void>
}

export async function launchHeadlessCdp(options: {
  browserExe: string
  profilePrefix: string
  windowSize?: string
}): Promise<HeadlessCdpSession> {
  const userDataDir = mkdtempSync(join(tmpdir(), options.profilePrefix))
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
  ]
  if (options.windowSize) {
    args.push(`--window-size=${options.windowSize}`)
  }
  args.push('--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank')

  const proc = spawnChild(options.browserExe, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const cleanupProc = async () => {
    try {
      proc.kill()
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
    try {
      rmSync(userDataDir, { recursive: true, force: true })
    } catch {}
  }

  try {
    const wsEndpoint = await new Promise<string>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('Timed out waiting for DevTools WS')), 10000)
      let errText = ''
      proc.stderr?.on('data', (chunk) => {
        errText += String(chunk)
        const m = /DevTools listening on (ws:\/\/[^\r\n]+)/.exec(errText)
        if (m?.[1]) {
          clearTimeout(timer)
          res(m[1])
        }
      })
      proc.on('exit', (c) => {
        clearTimeout(timer)
        rej(new Error(`Browser exited early (${c})`))
      })
    })

    const dbgUrl = new URL(wsEndpoint)
    const targetsRes = await fetch(`http://${dbgUrl.host}/json/list`)
    const targets = (await targetsRes.json()) as Array<{
      type: string
      webSocketDebuggerUrl?: string
    }>
    const pageWsUrl = targets.find((t) => t.type === 'page')?.webSocketDebuggerUrl
    if (!pageWsUrl) {
      throw new Error('No DevTools page target found')
    }

    const cdp = new WebSocket(pageWsUrl)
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

    return {
      pageWsUrl,
      sendCdp,
      evalJs,
      close: async () => {
        try {
          cdp.close()
        } catch {}
        await cleanupProc()
      },
    }
  } catch (err) {
    await cleanupProc()
    throw err
  }
}
