import { createRequire as __dshCreateRequire } from 'node:module';
const require = __dshCreateRequire(import.meta.url);

// src/index.ts
var name = "workbench-cua-mobile-view";
var DEFAULT_API_PREFIX = "/api/cua-mobile";
var DEFAULT_VIEW_PATH = "/cua-mobile";
var DEFAULT_MAX_FPS = 2;
var MIN_FPS = 0.25;
var MAX_FPS = 5;
var DEFAULT_MAX_TRAJECTORY = 100;
var MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
var ALLOWED_IMAGE_MIMES = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp"]);
function writeJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(JSON.stringify(body));
}
function hasTokenInQuery(rawUrl) {
  if (!rawUrl) return false;
  try {
    const { searchParams } = new URL(rawUrl, "http://dsh.invalid");
    for (const key of searchParams.keys()) {
      if (key.toLowerCase() === "token") return true;
    }
    return false;
  } catch {
    return /[?&]token(?:=|&|$)/i.test(rawUrl);
  }
}
function isAllowedOwnerPeer(peer) {
  if (typeof peer !== "object" || peer === null || Array.isArray(peer)) {
    return false;
  }
  if ("principal" in peer) {
    const principal = peer.principal;
    if (typeof principal !== "object" || principal === null) return false;
    return principal.kind === "owner";
  }
  const id = peer.id;
  return typeof id === "string" && id.trim().length > 0;
}
async function admitCuaOwnerRequest(connection, req, res, preVerifiedPeer) {
  if (hasTokenInQuery(req.url)) {
    writeJson(res, 400, {
      ok: false,
      code: "TOKEN_IN_QUERY_FORBIDDEN",
      error: "Token in URL query string is forbidden"
    });
    return false;
  }
  if (preVerifiedPeer !== void 0) {
    if (!isAllowedOwnerPeer(preVerifiedPeer)) {
      writeJson(res, 403, { ok: false, code: "FORBIDDEN_NON_OWNER", error: "Forbidden" });
      return false;
    }
    return true;
  }
  if (typeof connection?.admit !== "function") {
    writeJson(res, 503, {
      ok: false,
      code: "ADMIT_UNAVAILABLE",
      error: "admit unavailable (fail-closed)"
    });
    return false;
  }
  let normalizedUrl;
  try {
    normalizedUrl = new URL(req.url ?? "/", "http://dsh.invalid").href;
  } catch {
    writeJson(res, 400, { ok: false, code: "INVALID_URL", error: "Invalid request URL" });
    return false;
  }
  const admission = await connection.admit({
    headers: req.headers,
    method: req.method,
    url: normalizedUrl,
    transport: "http",
    socket: req.socket
  });
  if (admission === false || admission == null || typeof admission !== "object" || "rejection" in admission && Boolean(admission.rejection)) {
    const rej = typeof admission === "object" && admission !== null ? admission.rejection : void 0;
    const status = typeof rej === "number" ? rej : 403;
    writeJson(res, status, {
      ok: false,
      code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN_NON_OWNER",
      error: status === 401 ? "Unauthorized" : "Forbidden"
    });
    return false;
  }
  if (!("peer" in admission) || !isAllowedOwnerPeer(admission.peer)) {
    writeJson(res, 403, { ok: false, code: "FORBIDDEN_NON_OWNER", error: "Forbidden" });
    return false;
  }
  return true;
}
function sanitizeText(raw, maxLen) {
  if (typeof raw !== "string") return void 0;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxLen) : void 0;
}
function normalizeStep(step) {
  return {
    id: sanitizeText(step.id, 64) ?? "step",
    tsMs: Number.isFinite(step.tsMs) ? Math.trunc(step.tsMs) : Date.now(),
    action: sanitizeText(step.action, 64) ?? "unknown",
    target: sanitizeText(step.target, 120),
    status: step.status === "ok" || step.status === "denied" || step.status === "error" || step.status === "running" ? step.status : "ok",
    summary: sanitizeText(step.summary, 240)
  };
}
function normalizeSnapshot(frame, seq, nowMs) {
  const mime = frame.mimeType.trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    return {
      ok: false,
      code: "CUA_UNSUPPORTED_MIME",
      message: `Disallowed snapshot MIME type "${mime}"`
    };
  }
  let buf;
  if (typeof frame.data === "string") {
    buf = Buffer.from(frame.data, "base64");
  } else {
    buf = Buffer.from(frame.data);
  }
  if (buf.length === 0) {
    return { ok: false, code: "CUA_EMPTY_SNAPSHOT", message: "Empty snapshot payload" };
  }
  if (buf.length > MAX_SNAPSHOT_BYTES) {
    return {
      ok: false,
      code: "CUA_SNAPSHOT_TOO_LARGE",
      message: `Snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes`
    };
  }
  return {
    ok: true,
    payload: {
      seq,
      mimeType: mime,
      width: typeof frame.width === "number" && frame.width > 0 ? Math.trunc(frame.width) : null,
      height: typeof frame.height === "number" && frame.height > 0 ? Math.trunc(frame.height) : null,
      windowTitle: sanitizeText(frame.windowTitle, 120) ?? null,
      capturedAtMs: typeof frame.capturedAtMs === "number" && Number.isFinite(frame.capturedAtMs) ? Math.trunc(frame.capturedAtMs) : nowMs,
      sizeBytes: buf.length,
      dataBase64: buf.toString("base64")
    }
  };
}
function renderMobileCuaHtml(apiPrefix, pollIntervalMs) {
  const safePrefix = apiPrefix.replace(/[^A-Za-z0-9/_-]/g, "");
  const interval = Math.max(200, Math.min(5e3, Math.trunc(pollIntervalMs)));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>CUA \u79FB\u52A8\u89C6\u56FE</title>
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
    <span>CUA \u79FB\u52A8\u89C6\u56FE</span>
    <span id="dot" class="dot"></span>
  </div>
  <button id="toggleBtn" class="primary" type="button">\u6682\u505C</button>
</header>
<main>
  <div class="bar"><span id="statusText">\u6B63\u5728\u8FDE\u63A5\u5BBF\u4E3B CUA...</span><span id="frameMeta">--</span></div>
  <div class="stage" id="stage"><div class="empty" id="placeholder">\u7B49\u5F85\u7A97\u53E3\u753B\u9762...</div><img id="shot" alt="\u684C\u9762\u7A97\u53E3\u753B\u9762" hidden /></div>
  <details id="trajBox">
    <summary>\u6267\u884C\u8F68\u8FF9 (<span id="trajCount">0</span>)</summary>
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
  toggleBtn.addEventListener('click', function(){ paused = !paused; toggleBtn.textContent = paused ? '\u6062\u590D' : '\u6682\u505C'; });
  async function tick(){
    if (paused || document.hidden) return;
    try {
      var res = await fetch(api + '/snapshot', { cache: 'no-store' });
      var data = await res.json();
      if (!res.ok || !data.ok) {
        dot.className = 'dot err';
        statusText.textContent = data.error || ('\u72B6\u6001\u5F02\u5E38 ' + res.status);
        shot.hidden = true; placeholder.hidden = false; placeholder.textContent = '\u5BBF\u4E3B CUA \u6682\u4E0D\u53EF\u7528';
      } else {
        dot.className = 'dot ok';
        statusText.textContent = data.windowTitle || '\u5B9E\u65F6\u7A97\u53E3\u753B\u9762';
        frameMeta.textContent = '#' + data.seq + ' \xB7 ' + (data.width || '?') + 'x' + (data.height || '?');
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
          left.textContent = step.action + (step.summary ? ' \u2014 ' + step.summary : '');
          var right = document.createElement('span');
          right.className = 'meta';
          right.textContent = step.status;
          li.appendChild(left); li.appendChild(right); trajList.appendChild(li);
        });
      }
    } catch (_e) {
      dot.className = 'dot err';
      statusText.textContent = '\u7F51\u7EDC\u4E2D\u65AD\uFF0C\u91CD\u8BD5\u4E2D...';
    }
  }
  tick();
  setInterval(tick, interval);
})();
</script>
</body>
</html>`;
}
function apply(ctx, config = {}) {
  const apiPrefix = (config.apiPrefix ?? DEFAULT_API_PREFIX).replace(/\/+$/, "");
  const viewPath = config.viewPath ?? DEFAULT_VIEW_PATH;
  const rawFps = config.maxFps ?? DEFAULT_MAX_FPS;
  const maxFps = Math.max(MIN_FPS, Math.min(MAX_FPS, Number.isFinite(rawFps) ? rawFps : DEFAULT_MAX_FPS));
  const minIntervalMs = Math.round(1e3 / maxFps);
  const maxTrajectoryItems = Math.max(
    1,
    Math.min(500, Math.trunc(config.maxTrajectoryItems ?? DEFAULT_MAX_TRAJECTORY))
  );
  const now = config.now ?? (() => Date.now());
  let activeCua;
  let subscribedCua;
  let unsubTrajectory;
  let frameSeq = 0;
  let cachedSnapshot;
  let lastCaptureAtMs = 0;
  const trajectoryRing = [];
  const pushTrajectory = (step) => {
    trajectoryRing.push(normalizeStep(step));
    while (trajectoryRing.length > maxTrajectoryItems) {
      trajectoryRing.shift();
    }
  };
  const detachTrajectory = (svc) => {
    if (svc !== void 0 && subscribedCua !== svc) return;
    unsubTrajectory?.();
    unsubTrajectory = void 0;
    subscribedCua = void 0;
  };
  const bindCuaService = (svc) => {
    activeCua = svc;
    if (!svc || typeof svc.onTrajectory !== "function") {
      detachTrajectory();
      return;
    }
    if (subscribedCua === svc) return;
    detachTrajectory();
    const unsub = svc.onTrajectory(pushTrajectory);
    subscribedCua = svc;
    unsubTrajectory = typeof unsub === "function" ? unsub : void 0;
  };
  const initialCua = ctx.get?.("cua") ?? ctx.cua ?? ctx.get?.("appCast") ?? ctx.appCast;
  bindCuaService(initialCua);
  ctx.effect?.(() => () => {
    detachTrajectory();
    activeCua = void 0;
  });
  ctx.inject(["cua"], (subCtx) => {
    const svc = subCtx.get?.("cua") ?? subCtx.cua;
    if (!svc) return;
    bindCuaService(svc);
    subCtx.effect?.(() => () => {
      detachTrajectory(svc);
      if (activeCua === svc) {
        activeCua = void 0;
      }
    });
  });
  ctx.inject(["webServer", "connection", "connection.authentication"], (subCtx) => {
    if (!subCtx.webServer) return;
    const resolveConn = () => {
      try {
        return subCtx.get?.("connection") ?? subCtx.connection;
      } catch {
        return void 0;
      }
    };
    const disposeStatus = subCtx.webServer.register({
      kind: "exact",
      path: `${apiPrefix}/status`,
      auth: "required",
      handler: async (req, res, peer) => {
        if (!await admitCuaOwnerRequest(resolveConn(), req, res, peer)) return;
        writeJson(res, 200, {
          ok: true,
          cuaAvailable: Boolean(activeCua),
          maxFps,
          minIntervalMs,
          frameSeq,
          trajectoryCount: trajectoryRing.length,
          updatedAtMs: cachedSnapshot?.capturedAtMs ?? null
        });
      }
    });
    const disposeSnapshot = subCtx.webServer.register({
      kind: "exact",
      path: `${apiPrefix}/snapshot`,
      auth: "required",
      handler: async (req, res, peer) => {
        if (!await admitCuaOwnerRequest(resolveConn(), req, res, peer)) return;
        const nowMs = now();
        if (cachedSnapshot && nowMs - lastCaptureAtMs < minIntervalMs) {
          writeJson(res, 200, { ok: true, cached: true, ...cachedSnapshot });
          return;
        }
        const provider = activeCua?.captureSnapshot ?? activeCua?.getLatestSnapshot;
        if (!activeCua || typeof provider !== "function") {
          writeJson(res, 503, {
            ok: false,
            code: "CUA_UNAVAILABLE",
            error: "Host dsh-cua snapshot provider is not available"
          });
          return;
        }
        const frame = await provider.call(activeCua);
        if (!frame) {
          writeJson(res, 404, {
            ok: false,
            code: "CUA_NO_FRAME",
            error: "No CUA frame captured yet"
          });
          return;
        }
        const normalized = normalizeSnapshot(frame, frameSeq + 1, nowMs);
        if (!normalized.ok) {
          writeJson(res, 415, {
            ok: false,
            code: normalized.code,
            error: normalized.message
          });
          return;
        }
        frameSeq = normalized.payload.seq;
        cachedSnapshot = normalized.payload;
        lastCaptureAtMs = nowMs;
        writeJson(res, 200, { ok: true, cached: false, ...cachedSnapshot });
      }
    });
    const disposeTrajectory = subCtx.webServer.register({
      kind: "exact",
      path: `${apiPrefix}/trajectory`,
      auth: "required",
      handler: async (req, res, peer) => {
        if (!await admitCuaOwnerRequest(resolveConn(), req, res, peer)) return;
        let limit = 50;
        try {
          const parsed = Number(new URL(req.url ?? "/", "http://dsh.invalid").searchParams.get("limit"));
          if (Number.isInteger(parsed) && parsed > 0) {
            limit = Math.min(parsed, maxTrajectoryItems);
          }
        } catch {
        }
        let items;
        if (typeof activeCua?.listTrajectory === "function") {
          const hostSteps = await activeCua.listTrajectory(limit);
          items = hostSteps.slice(-limit).map(normalizeStep);
        } else {
          items = trajectoryRing.slice(-limit);
        }
        writeJson(res, 200, { ok: true, items, total: items.length });
      }
    });
    const disposeView = subCtx.webServer.register({
      kind: "exact",
      path: viewPath,
      auth: "required",
      handler: async (req, res, peer) => {
        if (!await admitCuaOwnerRequest(resolveConn(), req, res, peer)) return;
        const html = renderMobileCuaHtml(apiPrefix, minIntervalMs);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'"
        });
        res.end(html);
      }
    });
    subCtx.effect?.(() => () => {
      disposeStatus();
      disposeSnapshot();
      disposeTrajectory();
      disposeView();
    });
  });
}
export {
  admitCuaOwnerRequest,
  apply,
  name,
  renderMobileCuaHtml
};
