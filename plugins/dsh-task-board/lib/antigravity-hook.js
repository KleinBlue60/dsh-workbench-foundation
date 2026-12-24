// src/antigravity-hook.ts
import http from "node:http";

// src/agent-bridge-auth.ts
import { timingSafeEqual, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
var AGENT_TOKEN_HEADER = "x-task-board-agent-token";
function resolveRuntimeInfoPath(dshHome) {
  const base = (dshHome ?? process.env.DSH_HOME ?? join(homedir(), ".dsh")).trim();
  return join(base, "task-board", "runtime.json");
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
  return `http://${formattedHost}:${info.port}${info.apiPrefix}`;
}

// src/antigravity-hook.ts
var NODE_ID = (process.env.TASK_BOARD_NODE_ID || "antigravity").trim();
var TIMEOUT_MS = 1200;
function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    const timer = setTimeout(() => resolve(raw), 500);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(raw);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve(raw);
    });
  });
}
function getJson(baseUrl, token, subPath) {
  return new Promise((resolve) => {
    const fullUrl = new URL(`${baseUrl}${subPath}`);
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
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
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
  const info = readRuntimeInfo(process.env.DSH_HOME);
  if (!info) {
    emitEmpty();
    return;
  }
  const baseUrl = resolveBaseUrlFromRuntime(info);
  const tasksRes = await getJson(baseUrl, info.agentToken, "/tasks");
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
