// src/antigravity-mcp.ts
import http from "node:http";
import { createInterface } from "node:readline";

// src/agent-bridge-auth.ts
import { timingSafeEqual, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync as mkdirSync2,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync as unlinkSync2,
  writeFileSync
} from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";

// src/schema.ts
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// src/types.ts
var TASK_RUN_ROLES = ["research", "implement", "review"];
var COMPLETE_RUN_OUTCOMES = ["accepted", "failed"];
function isTaskRunRole(value) {
  return typeof value === "string" && TASK_RUN_ROLES.includes(value);
}
function isCompleteRunOutcome(value) {
  return typeof value === "string" && COMPLETE_RUN_OUTCOMES.includes(value);
}
var BoardDomainError = class extends Error {
  code;
  httpStatus;
  details;
  constructor(code, message, httpStatus = 400, details) {
    super(message);
    this.name = "BoardDomainError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
};

// src/agent-bridge-auth.ts
var AGENT_TOKEN_HEADER = "x-task-board-agent-token";
function resolveRuntimeInfoPath(dshHome) {
  const base = (dshHome ?? process.env.DSH_HOME ?? join2(homedir2(), ".dsh")).trim();
  return join2(base, "task-board", "runtime.json");
}
function isLoopbackHostname(rawHost) {
  if (!rawHost) return false;
  const clean = rawHost.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost" || clean === "::ffff:127.0.0.1";
}
function assertLoopbackUrl(rawUrl, label = "TASK_BOARD_URL") {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BoardDomainError("INVALID_INPUT", `${label} is not a valid URL`, 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `${label} must use http: or https: protocol`,
      400
    );
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new BoardDomainError(
      "FORBIDDEN_NON_OWNER",
      `${label} must target a loopback address (127.0.0.1 / ::1 / localhost)`,
      403
    );
  }
  return parsed;
}
function readRuntimeInfo(dshHome) {
  const filePath = resolveRuntimeInfoPath(dshHome);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (raw.version !== 1 || typeof raw.pid !== "number" || typeof raw.host !== "string" || typeof raw.port !== "number" || raw.port <= 0 || typeof raw.apiPrefix !== "string" || typeof raw.agentToken !== "string" || raw.agentToken.length < 16) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}
function resolveBaseUrlFromRuntime(info) {
  const host = info.host === "::" || info.host === "0.0.0.0" || !info.host ? "127.0.0.1" : info.host;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${formattedHost}:${info.port}${info.apiPrefix}`;
  assertLoopbackUrl(url, "runtime.json");
  return url;
}

// src/antigravity-mcp.ts
var NODE_ID = (process.env.TASK_BOARD_NODE_ID || "antigravity").trim();
var NODE_NAME = (process.env.TASK_BOARD_NODE_NAME || "Antigravity (\u53CD\u91CD\u529B)").trim();
var DEFAULT_CAPS = ["code_edit", "explore", "test_run", "cross_model_review", "image_gen"];
var DEFAULT_MAX_CONCURRENCY = Math.max(1, Number.parseInt(process.env.TASK_BOARD_MAX_CONCURRENCY || "2", 10) || 2);
var HEARTBEAT_INTERVAL_MS = 15e3;
var RETRY_REGISTER_MS = 5e3;
var MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
function resolveEndpoint() {
  const envUrl = (process.env.TASK_BOARD_URL || "").trim().replace(/\/+$/, "");
  const envToken = (process.env.TASK_BOARD_AGENT_TOKEN || "").trim();
  if (envUrl && envToken) {
    try {
      assertLoopbackUrl(envUrl, "TASK_BOARD_URL");
    } catch {
      return null;
    }
    return { baseUrl: envUrl, token: envToken };
  }
  const info = readRuntimeInfo(process.env.DSH_HOME);
  if (!info) return null;
  try {
    return {
      baseUrl: resolveBaseUrlFromRuntime(info),
      token: info.agentToken
    };
  } catch {
    return null;
  }
}
function requestJson(endpoint, method, subPath, body, timeoutMs = 15e3) {
  return new Promise((resolve2, reject) => {
    let fullUrl;
    try {
      fullUrl = assertLoopbackUrl(`${endpoint.baseUrl}${subPath}`, "TASK_BOARD_URL");
    } catch (err) {
      reject(err);
      return;
    }
    const payload = body !== void 0 ? JSON.stringify(body) : void 0;
    const req = http.request(
      {
        hostname: fullUrl.hostname.replace(/^\[|\]$/g, ""),
        port: fullUrl.port || 80,
        path: `${fullUrl.pathname}${fullUrl.search}`,
        method,
        timeout: timeoutMs,
        headers: {
          [AGENT_TOKEN_HEADER]: endpoint.token,
          ...payload !== void 0 ? {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload))
          } : {}
        }
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on("data", (c) => {
          totalBytes += c.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            overflowed = true;
            res.destroy();
            req.destroy(new Error(`Task board response exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (overflowed) return;
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const data = text ? JSON.parse(text) : {};
            resolve2({ status: res.statusCode ?? 0, data });
          } catch {
            resolve2({ status: res.statusCode ?? 0, data: { ok: false, raw: text } });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Task board request timed out (${method} ${subPath})`));
    });
    req.on("error", reject);
    if (payload !== void 0) req.write(payload);
    req.end();
  });
}
async function registerOnline(endpoint) {
  try {
    const res = await requestJson(endpoint, "POST", "/nodes", {
      id: NODE_ID,
      displayName: NODE_NAME,
      kind: "external_agent",
      connState: "active_online",
      loadState: "idle",
      declaredCapabilities: DEFAULT_CAPS,
      verifiedCapabilities: DEFAULT_CAPS,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      errorReason: null,
      lastHeartbeatAt: Date.now()
    }, 5e3);
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}
async function sendHeartbeat(endpoint, connState) {
  try {
    const res = await requestJson(
      endpoint,
      "POST",
      `/nodes/${encodeURIComponent(NODE_ID)}/heartbeat`,
      { connState, loadState: "idle" },
      3e3
    );
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}
var TOOL_DEFINITIONS = [
  {
    name: "task_board_status",
    description: "Inspect the local DSH Task Board health, online harness nodes (including Antigravity), projects, and active task counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "task_board_list_tasks",
    description: "List tasks from the local DSH Task Board with optional projectId and stage filters.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        stage: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "task_board_get_task",
    description: "Fetch full task details, collaboration messages, and recorded runs from the local DSH Task Board.",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false
    }
  },
  {
    name: "task_board_wait_events",
    description: "Zero-polling long-poll wait for new DSH Task Board events after afterEventId (up to 25s).",
    inputSchema: {
      type: "object",
      properties: {
        afterEventId: { type: "number" },
        timeoutMs: { type: "number" },
        projectId: { type: "string" },
        taskId: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "task_board_reply",
    description: "Post a reply message into a Task Board task chat stream attributed to this Antigravity node.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        content: { type: "string" },
        senderSessionId: { type: "string" }
      },
      required: ["taskId", "content"],
      additionalProperties: false
    }
  },
  {
    name: "task_board_claim_task",
    description: "Claim a queued task and register an active run for this Antigravity node.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        expectedSpecVersion: { type: "number" },
        role: { type: "string", enum: [...TASK_RUN_ROLES] },
        sessionId: { type: "string" }
      },
      required: ["taskId", "expectedSpecVersion", "sessionId"],
      additionalProperties: false
    }
  },
  {
    name: "task_board_complete_run",
    description: "Complete a previously registered Task Board run with outcome and summary.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        runId: { type: "string" },
        submittedSpecVersion: { type: "number" },
        outcome: { type: "string", enum: [...COMPLETE_RUN_OUTCOMES] },
        summary: { type: "string" },
        artifactHash: { type: "string" }
      },
      required: ["taskId", "runId", "submittedSpecVersion", "outcome"],
      additionalProperties: false
    }
  }
];
async function callTool(name, args) {
  const endpoint = resolveEndpoint();
  if (!endpoint) {
    return {
      ok: false,
      error: "DSH Task Board is not running (runtime.json not found). Start `dsh web` first."
    };
  }
  await ensureOnline(endpoint);
  switch (name) {
    case "task_board_status": {
      const [h, n, p, t] = await Promise.all([
        requestJson(endpoint, "GET", "/health"),
        requestJson(endpoint, "GET", "/nodes"),
        requestJson(endpoint, "GET", "/projects"),
        requestJson(endpoint, "GET", "/tasks")
      ]);
      return {
        health: h.data,
        nodes: n.data.nodes ?? [],
        projects: p.data.projects ?? [],
        taskCount: Array.isArray(t.data.tasks) ? t.data.tasks.length : 0
      };
    }
    case "task_board_list_tasks": {
      const qs = new URLSearchParams();
      if (typeof args.projectId === "string" && args.projectId) qs.set("projectId", args.projectId);
      if (typeof args.stage === "string" && args.stage) qs.set("stage", args.stage);
      const q = qs.toString();
      const res = await requestJson(endpoint, "GET", `/tasks${q ? `?${q}` : ""}`);
      return res.data;
    }
    case "task_board_get_task": {
      const taskId = String(args.taskId ?? "");
      const res = await requestJson(endpoint, "GET", `/tasks/${encodeURIComponent(taskId)}`);
      return res.data;
    }
    case "task_board_wait_events": {
      const qs = new URLSearchParams();
      if (typeof args.afterEventId === "number") qs.set("afterEventId", String(args.afterEventId));
      const rawTo = typeof args.timeoutMs === "number" ? args.timeoutMs : 2e4;
      const safeTo = Math.max(200, Math.min(rawTo, 25e3));
      qs.set("timeoutMs", String(safeTo));
      if (typeof args.projectId === "string" && args.projectId) qs.set("projectId", args.projectId);
      if (typeof args.taskId === "string" && args.taskId) qs.set("taskId", args.taskId);
      const res = await requestJson(endpoint, "GET", `/events/wait?${qs.toString()}`, void 0, safeTo + 5e3);
      return res.data;
    }
    case "task_board_reply": {
      const taskId = String(args.taskId ?? "");
      const content = String(args.content ?? "");
      const res = await requestJson(endpoint, "POST", `/tasks/${encodeURIComponent(taskId)}/messages`, {
        senderKind: "ai",
        senderId: NODE_ID,
        senderSessionId: typeof args.senderSessionId === "string" && args.senderSessionId ? args.senderSessionId : `agy_${NODE_ID}`,
        content
      });
      return res.data;
    }
    case "task_board_claim_task": {
      const taskId = String(args.taskId ?? "");
      const expectedSpecVersion = Number(args.expectedSpecVersion);
      const rawRole = args.role === void 0 ? "implement" : args.role;
      if (!isTaskRunRole(rawRole)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          error: `Invalid run role "${String(rawRole)}". Allowed values: ${TASK_RUN_ROLES.join(", ")}`
        };
      }
      const sessionId = String(args.sessionId ?? "");
      const claim = await requestJson(endpoint, "POST", `/tasks/${encodeURIComponent(taskId)}/claim`, {
        nodeId: NODE_ID,
        expectedSpecVersion
      });
      if (claim.status < 200 || claim.status >= 300) return claim.data;
      const run = await requestJson(endpoint, "POST", `/tasks/${encodeURIComponent(taskId)}/runs`, {
        specVersion: expectedSpecVersion,
        role: rawRole,
        nodeId: NODE_ID,
        sessionId
      });
      if (run.status < 200 || run.status >= 300) return run.data;
      return { ok: true, task: claim.data.task, run: run.data.run };
    }
    case "task_board_complete_run": {
      const taskId = String(args.taskId ?? "");
      const runId = String(args.runId ?? "");
      const rawOutcome = args.outcome === void 0 ? "accepted" : args.outcome;
      if (!isCompleteRunOutcome(rawOutcome)) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          error: `Invalid run outcome "${String(rawOutcome)}". Allowed values: ${COMPLETE_RUN_OUTCOMES.join(", ")}`
        };
      }
      const res = await requestJson(
        endpoint,
        "POST",
        `/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/complete`,
        {
          submittedSpecVersion: Number(args.submittedSpecVersion),
          outcome: rawOutcome,
          ...typeof args.summary === "string" ? { summary: args.summary } : {},
          ...typeof args.artifactHash === "string" ? { artifactHash: args.artifactHash } : {}
        }
      );
      return res.data;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
var activeEndpoint = null;
var registered = false;
var hbTimer = null;
var shuttingDown = false;
async function ensureOnline(endpoint) {
  if (activeEndpoint && activeEndpoint.baseUrl === endpoint.baseUrl && activeEndpoint.token === endpoint.token && registered) {
    return;
  }
  activeEndpoint = endpoint;
  registered = await registerOnline(endpoint);
}
async function maintainConnection() {
  if (shuttingDown) return;
  const endpoint = resolveEndpoint();
  if (!endpoint) {
    registered = false;
    activeEndpoint = null;
    return;
  }
  if (!registered || !activeEndpoint || activeEndpoint.token !== endpoint.token || activeEndpoint.baseUrl !== endpoint.baseUrl) {
    activeEndpoint = endpoint;
    registered = await registerOnline(endpoint);
    return;
  }
  const ok = await sendHeartbeat(endpoint, "active_online");
  if (!ok) {
    registered = await registerOnline(endpoint);
  }
}
function writeJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}
`);
}
async function handleRpcLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = msg.id;
  const method = msg.method;
  if (!method) return;
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "initialize") {
    const clientProto = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-03-26";
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: clientProto,
        capabilities: { tools: {} },
        serverInfo: { name: "dsh-task-board", version: "0.1.0" }
      }
    });
    return;
  }
  if (method === "ping") {
    writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOL_DEFINITIONS }
    });
    return;
  }
  if (method === "tools/call") {
    const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
    const toolArgs = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
    try {
      const output = await callTool(toolName, toolArgs);
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }]
        }
      });
    } catch (err) {
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }]
        }
      });
    }
    return;
  }
  if (id !== void 0) {
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  }
}
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (hbTimer) {
    clearInterval(hbTimer);
    hbTimer = null;
  }
  if (activeEndpoint && registered) {
    await sendHeartbeat(activeEndpoint, "offline_pending");
  }
  process.exit(0);
}
function main() {
  void maintainConnection();
  hbTimer = setInterval(() => {
    void maintainConnection();
  }, registered ? HEARTBEAT_INTERVAL_MS : RETRY_REGISTER_MS);
  hbTimer.unref?.();
  let lastState = false;
  const paceTimer = setInterval(() => {
    if (shuttingDown || lastState === registered) return;
    lastState = registered;
    if (hbTimer) clearInterval(hbTimer);
    hbTimer = setInterval(() => {
      void maintainConnection();
    }, registered ? HEARTBEAT_INTERVAL_MS : RETRY_REGISTER_MS);
    hbTimer.unref?.();
  }, 1e3);
  paceTimer.unref?.();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    void handleRpcLine(line);
  });
  rl.on("close", () => {
    void shutdown();
  });
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}
main();
