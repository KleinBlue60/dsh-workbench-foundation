import type { IncomingMessage, ServerResponse } from 'node:http'

export const name = 'workbench-cua-mobile-view'

const DEFAULT_API_PREFIX = '/api/cua-mobile'
const DEFAULT_VIEW_PATH = '/cua-mobile'
const DEFAULT_MAX_FPS = 2
const MIN_FPS = 0.25
const MAX_FPS = 5
const DEFAULT_MAX_TRAJECTORY = 100
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])

export interface CuaSnapshotFrame {
  mimeType: string
  data: Buffer | Uint8Array | string
  width?: number
  height?: number
  windowTitle?: string
  capturedAtMs?: number
}

export interface CuaTrajectoryStep {
  id: string
  tsMs: number
  action: string
  target?: string
  status: 'ok' | 'denied' | 'error' | 'running'
  summary?: string
}

export interface DshCuaServiceLike {
  captureSnapshot?: () => Promise<CuaSnapshotFrame | null> | CuaSnapshotFrame | null
  getLatestSnapshot?: () => Promise<CuaSnapshotFrame | null> | CuaSnapshotFrame | null
  listTrajectory?: (limit?: number) => Promise<readonly CuaTrajectoryStep[]> | readonly CuaTrajectoryStep[]
  onTrajectory?: (listener: (step: CuaTrajectoryStep) => void) => () => void
}

export interface DshConnectionLike {
  admit?: (req: {
    headers: IncomingMessage['headers']
    method?: string
    url?: string
    transport?: string
    socket?: unknown
  }) => Promise<unknown> | unknown
}

export interface DshWebServerLike {
  register: (opts: {
    kind: 'prefix' | 'exact'
    path: string
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
  }) => () => void
}

export interface DshCordisContextLike {
  webServer?: DshWebServerLike
  connection?: DshConnectionLike
  cua?: DshCuaServiceLike
  appCast?: DshCuaServiceLike
  get?: (name: string) => unknown
  inject: (deps: string[], callback: (subCtx: DshCordisContextLike) => void) => void
  effect?: (factory: () => () => void) => void
}

export interface CuaMobileViewConfig {
  apiPrefix?: string
  viewPath?: string
  maxFps?: number
  maxTrajectoryItems?: number
  now?: () => number
}

interface CachedSnapshotPayload {
  seq: number
  mimeType: string
  width: number | null
  height: number | null
  windowTitle: string | null
  capturedAtMs: number
  sizeBytes: number
  dataBase64: string
}

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

function hasTokenInQuery(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const { searchParams } = new URL(rawUrl, 'http://dsh.invalid')
    for (const key of searchParams.keys()) {
      if (key.toLowerCase() === 'token') return true
    }
    return false
  } catch {
    return /[?&]token(?:=|&|$)/i.test(rawUrl)
  }
}

function isAllowedOwnerPeer(peer: unknown): boolean {
  if (typeof peer !== 'object' || peer === null || Array.isArray(peer)) {
    return false
  }
  if ('principal' in peer) {
    const principal = (peer as { principal?: unknown }).principal
    if (typeof principal !== 'object' || principal === null) return false
    return (principal as { kind?: unknown }).kind === 'owner'
  }
  const id = (peer as { id?: unknown }).id
  return typeof id === 'string' && id.trim().length > 0
}

/**
 * Fail-Closed owner admission helper for DSH 0.3.x & 0.4.x HTTP routes.
 */
export async function admitCuaOwnerRequest(
  connection: DshConnectionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  preVerifiedPeer?: unknown,
): Promise<boolean> {
  if (hasTokenInQuery(req.url)) {
    writeJson(res, 400, {
      ok: false,
      code: 'TOKEN_IN_QUERY_FORBIDDEN',
      error: 'Token in URL query string is forbidden',
    })
    return false
  }

  if (preVerifiedPeer !== undefined) {
    if (!isAllowedOwnerPeer(preVerifiedPeer)) {
      writeJson(res, 403, { ok: false, code: 'FORBIDDEN_NON_OWNER', error: 'Forbidden' })
      return false
    }
    return true
  }

  if (typeof connection?.admit !== 'function') {
    writeJson(res, 503, {
      ok: false,
      code: 'ADMIT_UNAVAILABLE',
      error: 'admit unavailable (fail-closed)',
    })
    return false
  }

  let normalizedUrl: string
  try {
    normalizedUrl = new URL(req.url ?? '/', 'http://dsh.invalid').href
  } catch {
    writeJson(res, 400, { ok: false, code: 'INVALID_URL', error: 'Invalid request URL' })
    return false
  }

  const admission = await connection.admit({
    headers: req.headers,
    method: req.method,
    url: normalizedUrl,
    transport: 'http',
    socket: req.socket,
  })

  if (
    admission === false ||
    admission == null ||
    typeof admission !== 'object' ||
    ('rejection' in admission && Boolean((admission as { rejection?: unknown }).rejection))
  ) {
    const rej =
      typeof admission === 'object' && admission !== null
        ? (admission as { rejection?: unknown }).rejection
        : undefined
    const status = typeof rej === 'number' ? rej : 403
    writeJson(res, status, {
      ok: false,
      code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN_NON_OWNER',
      error: status === 401 ? 'Unauthorized' : 'Forbidden',
    })
    return false
  }

  if (!('peer' in admission) || !isAllowedOwnerPeer((admission as { peer?: unknown }).peer)) {
    writeJson(res, 403, { ok: false, code: 'FORBIDDEN_NON_OWNER', error: 'Forbidden' })
    return false
  }

  return true
}

function sanitizeText(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, maxLen) : undefined
}

function normalizeStep(step: CuaTrajectoryStep): CuaTrajectoryStep {
  return {
    id: sanitizeText(step.id, 64) ?? 'step',
    tsMs: Number.isFinite(step.tsMs) ? Math.trunc(step.tsMs) : Date.now(),
    action: sanitizeText(step.action, 64) ?? 'unknown',
    target: sanitizeText(step.target, 120),
    status:
      step.status === 'ok' ||
      step.status === 'denied' ||
      step.status === 'error' ||
      step.status === 'running'
        ? step.status
        : 'ok',
    summary: sanitizeText(step.summary, 240),
  }
}

function normalizeSnapshot(
  frame: CuaSnapshotFrame,
  seq: number,
  nowMs: number,
): { ok: true; payload: CachedSnapshotPayload } | { ok: false; code: string; message: string } {
  const mime = frame.mimeType.trim().toLowerCase()
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    return {
      ok: false,
      code: 'CUA_UNSUPPORTED_MIME',
      message: `Disallowed snapshot MIME type "${mime}"`,
    }
  }

  let buf: Buffer
  if (typeof frame.data === 'string') {
    buf = Buffer.from(frame.data, 'base64')
  } else {
    buf = Buffer.from(frame.data)
  }
  if (buf.length === 0) {
    return { ok: false, code: 'CUA_EMPTY_SNAPSHOT', message: 'Empty snapshot payload' }
  }
  if (buf.length > MAX_SNAPSHOT_BYTES) {
    return {
      ok: false,
      code: 'CUA_SNAPSHOT_TOO_LARGE',
      message: `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes`,
    }
  }

  return {
    ok: true,
    payload: {
      seq,
      mimeType: mime,
      width: typeof frame.width === 'number' && frame.width > 0 ? Math.trunc(frame.width) : null,
      height: typeof frame.height === 'number' && frame.height > 0 ? Math.trunc(frame.height) : null,
      windowTitle: sanitizeText(frame.windowTitle, 120) ?? null,
      capturedAtMs:
        typeof frame.capturedAtMs === 'number' && Number.isFinite(frame.capturedAtMs)
          ? Math.trunc(frame.capturedAtMs)
          : nowMs,
      sizeBytes: buf.length,
      dataBase64: buf.toString('base64'),
    },
  }
}

export function renderMobileCuaHtml(apiPrefix: string, pollIntervalMs: number): string {
  const safePrefix = apiPrefix.replace(/[^A-Za-z0-9/_-]/g, '')
  const interval = Math.max(200, Math.min(5000, Math.trunc(pollIntervalMs)))
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>CUA 移动视图</title>
<style>
  :root { --bg:#fafafa; --surface:#ffffff; --line:#e4e4e7; --fg:#18181b; --muted:#71717a; --accent:#2563eb; --ok:#16a34a; --err:#dc2626; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#09090b; --surface:#18181b; --line:#27272a; --fg:#f4f4f5; --muted:#a1a1aa; --accent:#3b82f6; --ok:#22c55e; --err:#ef4444; }
  }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--fg); font-size:14px; line-height:1.45; }
  header { display:flex; align-items:center; justify-content:space-between; padding:12px 16px; border-bottom:1px solid var(--line); background:var(--surface); }
  .title { font-weight:600; font-size:15px; display:flex; align-items:center; gap:8px; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--muted); display:inline-block; }
  .dot.ok { background:var(--ok); }
  .dot.err { background:var(--err); }
  main { padding:12px 16px; max-width:680px; margin:0 auto; display:flex; flex-direction:column; gap:12px; }
  .bar { display:flex; align-items:center; justify-content:space-between; gap:8px; color:var(--muted); font-size:12px; }
  button { font:inherit; padding:6px 12px; border-radius:6px; border:1px solid var(--line); background:var(--surface); color:var(--fg); cursor:pointer; }
  button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
  .stage { background:var(--surface); border:1px solid var(--line); border-radius:8px; min-height:220px; display:flex; align-items:center; justify-content:center; overflow:hidden; }
  .stage img { width:100%; height:auto; display:block; }
  .empty { padding:24px; text-align:center; color:var(--muted); }
  details { background:var(--surface); border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
  summary { cursor:pointer; font-weight:500; }
  ul { list-style:none; margin:10px 0 0; padding:0; display:flex; flex-direction:column; gap:8px; }
  li { border-top:1px solid var(--line); padding-top:8px; display:flex; justify-content:space-between; gap:8px; font-size:12px; }
  .meta { color:var(--muted); white-space:nowrap; }
</style>
</head>
<body>
<header>
  <div class="title">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"><rect x="3" y="4" width="14" height="10" rx="2"/><rect x="13" y="10" width="8" height="11" rx="2"/></svg>
    <span>CUA 移动视图</span>
    <span id="dot" class="dot"></span>
  </div>
  <button id="toggleBtn" class="primary" type="button">暂停</button>
</header>
<main>
  <div class="bar"><span id="statusText">正在连接宿主 CUA...</span><span id="frameMeta">--</span></div>
  <div class="stage" id="stage"><div class="empty" id="placeholder">等待窗口画面...</div><img id="shot" alt="桌面窗口画面" hidden /></div>
  <details id="trajBox">
    <summary>执行轨迹 (<span id="trajCount">0</span>)</summary>
    <ul id="trajList"></ul>
  </details>
</main>
<script>
(function(){
  var api = ${JSON.stringify(safePrefix)};
  var interval = ${interval};
  var paused = false;
  var dot = document.getElementById('dot');
  var statusText = document.getElementById('statusText');
  var frameMeta = document.getElementById('frameMeta');
  var shot = document.getElementById('shot');
  var placeholder = document.getElementById('placeholder');
  var trajCount = document.getElementById('trajCount');
  var trajList = document.getElementById('trajList');
  var toggleBtn = document.getElementById('toggleBtn');
  toggleBtn.addEventListener('click', function(){ paused = !paused; toggleBtn.textContent = paused ? '恢复' : '暂停'; });
  async function tick(){
    if (paused || document.hidden) return;
    try {
      var res = await fetch(api + '/snapshot', { cache: 'no-store' });
      var data = await res.json();
      if (!res.ok || !data.ok) {
        dot.className = 'dot err';
        statusText.textContent = data.error || ('状态异常 ' + res.status);
        shot.hidden = true; placeholder.hidden = false; placeholder.textContent = '宿主 CUA 暂不可用';
      } else {
        dot.className = 'dot ok';
        statusText.textContent = data.windowTitle || '实时窗口画面';
        frameMeta.textContent = '#' + data.seq + ' · ' + (data.width || '?') + 'x' + (data.height || '?');
        shot.src = 'data:' + data.mimeType + ';base64,' + data.dataBase64;
        shot.hidden = false; placeholder.hidden = true;
      }
      var tr = await fetch(api + '/trajectory?limit=30', { cache: 'no-store' });
      if (tr.ok) {
        var tb = await tr.json();
        var items = Array.isArray(tb.items) ? tb.items : [];
        trajCount.textContent = String(items.length);
        trajList.textContent = '';
        items.forEach(function(step){
          var li = document.createElement('li');
          var left = document.createElement('span');
          left.textContent = step.action + (step.summary ? ' — ' + step.summary : '');
          var right = document.createElement('span');
          right.className = 'meta';
          right.textContent = step.status;
          li.appendChild(left); li.appendChild(right); trajList.appendChild(li);
        });
      }
    } catch (_e) {
      dot.className = 'dot err';
      statusText.textContent = '网络中断，重试中...';
    }
  }
  tick();
  setInterval(tick, interval);
})();
</script>
</body>
</html>`
}

/**
 * DSH 0.3.x / 0.4.x Cordis plugin entry.
 * NEVER exports top-level `inject` — lazily injects host `webServer`, `connection`, and optional `cua`.
 */
export function apply(ctx: DshCordisContextLike, config: CuaMobileViewConfig = {}): void {
  const apiPrefix = (config.apiPrefix ?? DEFAULT_API_PREFIX).replace(/\/+$/, '')
  const viewPath = config.viewPath ?? DEFAULT_VIEW_PATH
  const rawFps = config.maxFps ?? DEFAULT_MAX_FPS
  const maxFps = Math.max(MIN_FPS, Math.min(MAX_FPS, Number.isFinite(rawFps) ? rawFps : DEFAULT_MAX_FPS))
  const minIntervalMs = Math.round(1000 / maxFps)
  const maxTrajectoryItems = Math.max(
    1,
    Math.min(500, Math.trunc(config.maxTrajectoryItems ?? DEFAULT_MAX_TRAJECTORY)),
  )
  const now = config.now ?? (() => Date.now())

  let activeCua: DshCuaServiceLike | undefined
  let subscribedCua: DshCuaServiceLike | undefined
  let unsubTrajectory: (() => void) | undefined
  let frameSeq = 0
  let cachedSnapshot: CachedSnapshotPayload | undefined
  let lastCaptureAtMs = 0
  const trajectoryRing: CuaTrajectoryStep[] = []

  const pushTrajectory = (step: CuaTrajectoryStep): void => {
    trajectoryRing.push(normalizeStep(step))
    while (trajectoryRing.length > maxTrajectoryItems) {
      trajectoryRing.shift()
    }
  }

  const detachTrajectory = (svc?: DshCuaServiceLike): void => {
    if (svc !== undefined && subscribedCua !== svc) return
    unsubTrajectory?.()
    unsubTrajectory = undefined
    subscribedCua = undefined
  }

  const bindCuaService = (svc: DshCuaServiceLike | undefined): void => {
    activeCua = svc
    if (!svc || typeof svc.onTrajectory !== 'function') {
      detachTrajectory()
      return
    }
    if (subscribedCua === svc) return
    detachTrajectory()
    const unsub = svc.onTrajectory(pushTrajectory)
    subscribedCua = svc
    unsubTrajectory = typeof unsub === 'function' ? unsub : undefined
  }

  const initialCua: DshCuaServiceLike | undefined =
    (ctx.get?.('cua') as DshCuaServiceLike | undefined) ??
    ctx.cua ??
    (ctx.get?.('appCast') as DshCuaServiceLike | undefined) ??
    ctx.appCast
  bindCuaService(initialCua)

  ctx.effect?.(() => () => {
    detachTrajectory()
    activeCua = undefined
  })

  // Optional lazy CUA host service injection (never blocks headless profiles)
  ctx.inject(['cua'], (subCtx) => {
    const svc = (subCtx.get?.('cua') as DshCuaServiceLike | undefined) ?? subCtx.cua
    if (!svc) return
    bindCuaService(svc)
    subCtx.effect?.(() => () => {
      detachTrajectory(svc)
      if (activeCua === svc) {
        activeCua = undefined
      }
    })
  })

  ctx.inject(['webServer', 'connection', 'connection.authentication'], (subCtx) => {
    if (!subCtx.webServer) return
    const resolveConn = (): DshConnectionLike | undefined => {
      try {
        return (subCtx.get?.('connection') ?? subCtx.connection) as DshConnectionLike | undefined
      } catch {
        return undefined
      }
    }

    const disposeStatus = subCtx.webServer.register({
      kind: 'exact',
      path: `${apiPrefix}/status`,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!(await admitCuaOwnerRequest(resolveConn(), req, res, peer))) return
        writeJson(res, 200, {
          ok: true,
          cuaAvailable: Boolean(activeCua),
          maxFps,
          minIntervalMs,
          frameSeq,
          trajectoryCount: trajectoryRing.length,
          updatedAtMs: cachedSnapshot?.capturedAtMs ?? null,
        })
      },
    })

    const disposeSnapshot = subCtx.webServer.register({
      kind: 'exact',
      path: `${apiPrefix}/snapshot`,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!(await admitCuaOwnerRequest(resolveConn(), req, res, peer))) return
        const nowMs = now()
        if (cachedSnapshot && nowMs - lastCaptureAtMs < minIntervalMs) {
          writeJson(res, 200, { ok: true, cached: true, ...cachedSnapshot })
          return
        }
        const provider = activeCua?.captureSnapshot ?? activeCua?.getLatestSnapshot
        if (!activeCua || typeof provider !== 'function') {
          writeJson(res, 503, {
            ok: false,
            code: 'CUA_UNAVAILABLE',
            error: 'Host dsh-cua snapshot provider is not available',
          })
          return
        }
        const frame = await provider.call(activeCua)
        if (!frame) {
          writeJson(res, 404, {
            ok: false,
            code: 'CUA_NO_FRAME',
            error: 'No CUA frame captured yet',
          })
          return
        }
        const normalized = normalizeSnapshot(frame, frameSeq + 1, nowMs)
        if (!normalized.ok) {
          writeJson(res, 415, {
            ok: false,
            code: normalized.code,
            error: normalized.message,
          })
          return
        }
        frameSeq = normalized.payload.seq
        cachedSnapshot = normalized.payload
        lastCaptureAtMs = nowMs
        writeJson(res, 200, { ok: true, cached: false, ...cachedSnapshot })
      },
    })

    const disposeTrajectory = subCtx.webServer.register({
      kind: 'exact',
      path: `${apiPrefix}/trajectory`,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!(await admitCuaOwnerRequest(resolveConn(), req, res, peer))) return
        let limit = 50
        try {
          const parsed = Number(new URL(req.url ?? '/', 'http://dsh.invalid').searchParams.get('limit'))
          if (Number.isInteger(parsed) && parsed > 0) {
            limit = Math.min(parsed, maxTrajectoryItems)
          }
        } catch {
          // Keep default limit
        }
        let items: CuaTrajectoryStep[]
        if (typeof activeCua?.listTrajectory === 'function') {
          const hostSteps = await activeCua.listTrajectory(limit)
          items = hostSteps.slice(-limit).map(normalizeStep)
        } else {
          items = trajectoryRing.slice(-limit)
        }
        writeJson(res, 200, { ok: true, items, total: items.length })
      },
    })

    const disposeView = subCtx.webServer.register({
      kind: 'exact',
      path: viewPath,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!(await admitCuaOwnerRequest(resolveConn(), req, res, peer))) return
        const html = renderMobileCuaHtml(apiPrefix, minIntervalMs)
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
        })
        res.end(html)
      },
    })

    subCtx.effect?.(() => () => {
      disposeStatus()
      disposeSnapshot()
      disposeTrajectory()
      disposeView()
    })
  })
}
