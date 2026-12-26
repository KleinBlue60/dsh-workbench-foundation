// src/antigravity-hook.ts
import http from "node:http";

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

// src/antigravity-hook.ts
var NODE_ID = (process.env.TASK_BOARD_NODE_ID || "antigravity").trim();
var TIMEOUT_MS = 1200;
var MAX_RESPONSE_BYTES = 1024 * 1024;
function readStdin() {
  return new Promise((resolve2) => {
    let raw = "";
    const timer = setTimeout(() => resolve2(raw), 500);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve2(raw);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve2(raw);
    });
  });
}
function getJson(baseUrl, token, subPath) {
  return new Promise((resolve2) => {
    let fullUrl;
    try {
      fullUrl = assertLoopbackUrl(`${baseUrl}${subPath}`, "TASK_BOARD_URL");
    } catch {
      resolve2(null);
      return;
    }
    const req = http.request(
      {
        hostname: fullUrl.hostname.replace(/^\[|\]$/g, ""),
        port: fullUrl.port || 80,
        path: `${fullUrl.pathname}${fullUrl.search}`,
        method: "GET",
        timeout: TIMEOUT_MS,
        headers: { [AGENT_TOKEN_HEADER]: token }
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
            req.destroy();
            resolve2(null);
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (overflowed) return;
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            resolve2(null);
            return;
          }
          try {
            resolve2(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            resolve2(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve2(null);
    });
    req.on("error", () => resolve2(null));
    req.end();
  });
}
function emitEmpty() {
  process.stdout.write("{}\n");
}
async function main() {
  const raw = await readStdin();
  let input = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    emitEmpty();
    return;
  }
  const eventName = input.hookEventName || "";
  if (eventName === "PreInvocation" && input.invocationNum !== 0) {
    emitEmpty();
    return;
  }
  if (eventName !== "SessionStart" && eventName !== "PreInvocation") {
    emitEmpty();
    return;
  }
  const envUrl = (process.env.TASK_BOARD_URL || "").trim().replace(/\/+$/, "");
  const envToken = (process.env.TASK_BOARD_AGENT_TOKEN || "").trim();
  let baseUrl;
  let token;
  if (envUrl && envToken) {
    try {
      assertLoopbackUrl(envUrl, "TASK_BOARD_URL");
    } catch {
      emitEmpty();
      return;
    }
    baseUrl = envUrl;
    token = envToken;
  } else {
    const info = readRuntimeInfo(process.env.DSH_HOME);
    if (!info) {
      emitEmpty();
      return;
    }
    try {
      baseUrl = resolveBaseUrlFromRuntime(info);
    } catch {
      emitEmpty();
      return;
    }
    token = info.agentToken;
  }
  const tasksRes = await getJson(baseUrl, token, "/tasks");
  const tasks = Array.isArray(tasksRes?.tasks) ? tasksRes.tasks : [];
  const activeForMe = tasks.filter(
    (t) => !t.paused && (t.stage === "confirm" || t.stage === "queued" || t.stage === "developing" || t.stage === "verifying") && (t.assignedNodeId === NODE_ID || t.reviewerNodeId === NODE_ID)
  );
  if (activeForMe.length === 0) {
    emitEmpty();
    return;
  }
  const lines = activeForMe.slice(0, 5).map((t) => `- [${t.id}] (${t.stage}) ${t.title ?? ""}`).join("\n");
  const payload = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `DSH Task Board has ${activeForMe.length} active task(s) assigned to ${NODE_ID}:
${lines}
Use task_board_get_task / task_board_reply / task_board_claim_task / task_board_complete_run MCP tools when relevant.`
        }
      }
    ]
  };
  process.stdout.write(`${JSON.stringify(payload)}
`);
}
main().catch(() => {
  emitEmpty();
});
