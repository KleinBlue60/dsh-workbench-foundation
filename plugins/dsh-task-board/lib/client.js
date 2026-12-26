window.__ModuleLoader__.load({
  id: "@workbench/dsh-task-board",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.ts
var index_exports = {};
__export(index_exports, {
  TaskBoardApp: () => TaskBoardApp,
  apply: () => apply,
  name: () => name
});
module.exports = __toCommonJS(index_exports);
var import_react17 = __toESM(require("react"), 1);

// src/client/components/icons.tsx
var import_react = __toESM(require("react"), 1);

// src/client/domain-helpers.ts
var BOARD_ROWS = [
  {
    key: "confirm",
    label: "\u7B49\u4F60\u786E\u8BA4",
    dotCls: "tb-dot-confirm",
    pillCls: "tb-pill-confirm",
    avCls: "is-confirm",
    emptyHint: "\u6682\u65E0\u5F85\u786E\u8BA4\u9700\u6C42"
  },
  {
    key: "developing",
    label: "AI \u6B63\u5728\u505A",
    dotCls: "tb-dot-dev",
    pillCls: "tb-pill-dev",
    avCls: "is-dev",
    emptyHint: "\u62D6\u5165\u786E\u8BA4\u540E\u7684\u9700\u6C42\u5F00\u59CB\u6267\u884C"
  },
  {
    key: "verifying",
    label: "\u81EA\u52A8\u68C0\u67E5\u4E2D",
    dotCls: "tb-dot-verify",
    pillCls: "tb-pill-verify",
    avCls: "is-verify",
    emptyHint: "AI \u5B8C\u5DE5\u540E\u81EA\u52A8\u8FDB\u5165\u53CC\u5173\u68C0\u67E5"
  },
  {
    key: "testing",
    label: "\u7B49\u4F60\u8BD5\u7528",
    dotCls: "tb-dot-test",
    pillCls: "tb-pill-test",
    avCls: "is-test",
    emptyHint: "\u68C0\u67E5\u901A\u8FC7\u540E\u5728\u6B64\u5B9E\u6D4B\u9A8C\u6536"
  }
];
var CONN_META = {
  active_online: { label: "\u5728\u7EBF", glyph: "\u25CF", glyphCls: "is-active", pillCls: "tb-pill-test" },
  standby_wakeable: { label: "\u5F85\u547D\u79D2\u5524", glyph: "\u25D0", glyphCls: "is-standby", pillCls: "tb-pill-dev" },
  offline_pending: { label: "\u672A\u8FDE\u63A5", glyph: "\u25CB", glyphCls: "is-off", pillCls: "" },
  error: { label: "\u5F02\u5E38", glyph: "!", glyphCls: "is-error", pillCls: "tb-pill-danger" },
  unavailable: { label: "\u672A\u5B89\u88C5", glyph: "\u2013", glyphCls: "is-off", pillCls: "" }
};
function getStageLabel(stage) {
  switch (stage) {
    case "confirm":
      return "\u7B49\u4F60\u786E\u8BA4";
    case "queued":
      return "\u6392\u961F\u5F85\u9886\u53D6";
    case "developing":
      return "AI \u6B63\u5728\u505A";
    case "verifying":
      return "\u81EA\u52A8\u68C0\u67E5\u4E2D";
    case "testing":
      return "\u7B49\u4F60\u8BD5\u7528";
    case "pr_open":
      return "\u7B49\u5F85\u5408\u5E76";
    case "done":
      return "\u5DF2\u5B8C\u6210";
    case "cancelled":
      return "\u5DF2\u53D6\u6D88";
  }
}
function getTaskRowKey(task) {
  if (task.stage === "confirm") return "confirm";
  if (task.stage === "queued" || task.stage === "developing") return "developing";
  if (task.stage === "verifying") return "verifying";
  if (task.stage === "testing") return "testing";
  return null;
}
function canPauseTask(task) {
  return (task.stage === "developing" || task.stage === "verifying") && Boolean(task.claimedByNodeId) && !task.stoppedReason && !task.paused;
}
function canResumeTask(task) {
  return task.paused && !task.stoppedReason;
}
function isMutationBlockedOffline(conn) {
  return conn !== "connected";
}
var PAUSE_NEGATION_RE = /(?:先别|不要|别|不用|不必|切勿|千万别|do\s+not|don't|dont)\s*(?:暂停|停下|停止|pause|stop)/i;
var PAUSE_POSITIVE_RE = /(?:^|[\s，,。!！?？;；])(?:暂停|先暂停|停一下|停下来|先停下|pause|hold\s+on)(?:$|[\s，,。!！?？;；]|吧|一下|任务|当前)/i;
function detectClientPauseIntent(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (PAUSE_NEGATION_RE.test(trimmed)) return false;
  return PAUSE_POSITIVE_RE.test(trimmed);
}
var SPEC_CHANGE_RE = /(?:改需求|需求改|换成|改成|重构为|另外加个|推翻|重做|change\s+spec|revise\s+spec)/i;
var SPEC_NEGATION_RE = /(?:不用改需求|别改需求|不是改需求|只是补充)/i;
function detectSpecChangeIntent(text, task) {
  if (task.stage === "confirm" || task.stage === "done" || task.stage === "cancelled") return false;
  const trimmed = text.trim();
  if (!trimmed || SPEC_NEGATION_RE.test(trimmed)) return false;
  return SPEC_CHANGE_RE.test(trimmed);
}
function isTaskGateBlocked(task, gatesByTask) {
  if (task.circuitBreakerReason) return true;
  const gate = gatesByTask[task.id];
  return Boolean(gate && !gate.passed);
}
function isTaskAbnormal(task, gatesByTask) {
  return Boolean(task.stoppedReason || task.paused || isTaskGateBlocked(task, gatesByTask));
}
function isTaskWaitingHuman(task) {
  return task.stage === "confirm" || task.stage === "testing";
}
function isDragTransitionAllowed(task, from, to) {
  if (from === to) return true;
  if (task.stoppedReason) return false;
  const key = `${from}->${to}`;
  return key === "confirm->developing" || key === "testing->developing" || key === "developing->confirm" || key === "verifying->confirm" || key === "testing->confirm";
}
function getDragBlockReason(task, from, to) {
  if (from === to) return "";
  if (task.stoppedReason) return "\u8282\u70B9\u79BB\u7EBF\u5DF2\u505C\u7EBF\uFF0C\u9700\u5148\u5904\u7406\u505C\u7EBF";
  if (from === "confirm" && (to === "verifying" || to === "testing")) {
    return "\u9700\u5148\u786E\u8BA4\u5F00\u5DE5\u5E76\u901A\u8FC7\u81EA\u52A8\u68C0\u67E5";
  }
  if (from === "developing" && (to === "verifying" || to === "testing")) {
    return "\u9700\u5148\u5B8C\u6210\u5F00\u53D1\u5E76\u901A\u8FC7\u81EA\u52A8\u6D4B\u8BD5";
  }
  if (from === "verifying" && to === "testing") {
    return "\u9700\u7B49\u5F85\u72EC\u7ACB\u76F2\u5BA1\u590D\u6838\u901A\u8FC7";
  }
  return "\u4E0D\u652F\u6301\u76F4\u63A5\u8DF3\u81F3\u8BE5\u9636\u6BB5";
}
var SESSION_TONE_POOL = [
  "is-dsh",
  "is-ag",
  "is-cl"
];
function hashString(input) {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) {
    h = h * 31 + input.charCodeAt(i) >>> 0;
  }
  return h;
}
function mapSessionAvatar(senderKind, senderId, senderSessionId, nodesById) {
  if (senderKind === "human") {
    return { label: "\u6211", glyph: "\u6211", toneCls: "is-me", sessionKey: "human" };
  }
  if (senderKind === "system") {
    return { label: "\u7CFB\u7EDF", glyph: "\u7CFB", toneCls: "is-sys", sessionKey: "system" };
  }
  const node = nodesById[senderId];
  const displayName = node?.displayName ?? senderId;
  const sessionKey = (senderSessionId ?? "").trim() || senderId;
  const lowId = senderId.toLowerCase();
  const toneCls = lowId.includes("ag") || lowId.includes("antigravity") ? "is-ag" : lowId.includes("cl") || lowId.includes("claude") ? "is-cl" : lowId.includes("dsh") ? "is-dsh" : SESSION_TONE_POOL[hashString(sessionKey) % SESSION_TONE_POOL.length] ?? "is-dsh";
  const clean = displayName.replace(/^本机\s*/i, "").trim();
  const glyph = clean.slice(0, 1).toUpperCase() || "A";
  return {
    label: displayName,
    glyph,
    toneCls,
    sessionKey
  };
}
function formatShortTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
function formatUpdatedLabel(ts, now = Date.now()) {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1e3));
  if (diffSec < 60) return "\u521A\u521A";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}\u5206\u524D`;
  const nowDate = new Date(now);
  const d = new Date(ts);
  if (nowDate.getFullYear() === d.getFullYear() && nowDate.getMonth() === d.getMonth() && nowDate.getDate() === d.getDate()) {
    return formatShortTime(ts);
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
function filterTasksByProjectAndQuery(tasks, projectsById, selectedProjectId, query) {
  const q = query.trim().toLowerCase();
  return tasks.filter((task) => {
    const project = projectsById[task.projectId];
    if (!project || project.status !== "active") return false;
    if (selectedProjectId !== "all" && task.projectId !== selectedProjectId) return false;
    if (!q) return true;
    return task.title.toLowerCase().includes(q) || task.summary.toLowerCase().includes(q) || task.id.toLowerCase().includes(q) || project.name.toLowerCase().includes(q);
  });
}
function summarizePool(nodes) {
  const ready = nodes.filter(
    (n) => n.connState === "active_online" || n.connState === "standby_wakeable"
  ).length;
  const hasError = nodes.some((n) => n.connState === "error");
  const hasWarn = ready < nodes.length && !hasError;
  const hasVision = nodes.some(
    (n) => (n.connState === "active_online" || n.connState === "standby_wakeable") && [...n.verifiedCapabilities, ...n.declaredCapabilities].some(
      (c) => /多模态|生图|vision|image/i.test(c)
    )
  );
  return {
    ready,
    total: nodes.length,
    hasError,
    hasWarn: hasWarn || nodes.length > 0 && !hasVision,
    missingLabel: nodes.length > 0 && !hasVision ? " \xB7 \u7F3A\u751F\u56FE" : ""
  };
}
function splitMessageSummary(content) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length <= 1 && content.length <= 120) {
    return { summary: "", detail: content, isLong: false };
  }
  const summary = (lines[0] ?? "").trim();
  const detail = lines.slice(1).join("\n").trim();
  if (!detail) {
    return { summary: "", detail: summary, isLong: summary.length > 160 };
  }
  const isLong = detail.split("\n").length > 4 || detail.length > 220;
  return { summary, detail, isLong };
}
function safeExternalUrl(raw) {
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

// src/client/components/icons.tsx
function IconPlus({ size = 16 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M12 5v14M5 12h14" }));
}
function IconBoard({ size = 18 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("rect", { x: "3", y: "4", width: "18", height: "16", rx: "3" }), /* @__PURE__ */ import_react.default.createElement("path", { d: "M9 4v16M15 4v10M3 10h6M15 14h6" }));
}
function IconFolder({ size = 17 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }));
}
function IconTodo({ size = 18 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.85", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("circle", { cx: "12", cy: "12", r: "9" }), /* @__PURE__ */ import_react.default.createElement("path", { d: "M8.5 12.2l2.4 2.4 4.8-5" }));
}
function IconSettings({ size = 18 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("circle", { cx: "12", cy: "12", r: "3" }), /* @__PURE__ */ import_react.default.createElement("path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" }));
}
function IconChevronRight({ size = 14 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M6 3.5L10.5 8 6 12.5" }));
}
function IconChevronLeft({ size = 18 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M10 3.5L5.5 8 10 12.5" }));
}
function IconChevronDown({ folded = false }) {
  return /* @__PURE__ */ import_react.default.createElement(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "2",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      style: {
        transform: folded ? "rotate(-90deg)" : "rotate(0deg)",
        transition: "transform .16s"
      }
    },
    /* @__PURE__ */ import_react.default.createElement("path", { d: "M4 6l4 4 4-4" })
  );
}
function IconMore({ size = 16 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "currentColor" }, /* @__PURE__ */ import_react.default.createElement("circle", { cx: "5", cy: "12", r: "2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "12", cy: "12", r: "2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "19", cy: "12", r: "2" }));
}
function IconGrip({ size = 14 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "currentColor" }, /* @__PURE__ */ import_react.default.createElement("circle", { cx: "5.5", cy: "3.5", r: "1.2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "10.5", cy: "3.5", r: "1.2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "5.5", cy: "8", r: "1.2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "10.5", cy: "8", r: "1.2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "5.5", cy: "12.5", r: "1.2" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "10.5", cy: "12.5", r: "1.2" }));
}
function IconMonitor({ size = 12 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.9", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react.default.createElement("rect", { x: "2", y: "4", width: "20", height: "13", rx: "2" }), /* @__PURE__ */ import_react.default.createElement("path", { d: "M8 21h8M12 17v4" }));
}
function IconClose({ size = 16 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "2", strokeLinecap: "round" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M6 6l12 12M18 6L6 18" }));
}
function CheckSvg({ animate = false }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { className: animate ? "tb-chk animate" : "tb-chk", viewBox: "0 0 16 16" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M3.2 8.4l3.1 3.1 6.5-6.6" }));
}
function NodeGlyph({ connState }) {
  const meta = CONN_META[connState];
  return /* @__PURE__ */ import_react.default.createElement("span", { className: `tb-node-glyph ${meta.glyphCls}`, title: meta.label, "aria-label": meta.label }, meta.glyph);
}
function AvatarSquare({
  info,
  clickable = false,
  onClick,
  title
}) {
  if (clickable && onClick) {
    return /* @__PURE__ */ import_react.default.createElement(
      "button",
      {
        type: "button",
        className: `tb-wx-chat-av is-clickable ${info.toneCls}`,
        onClick,
        title: title ?? `\u67E5\u770B ${info.label} \u6267\u884C\u8FC7\u7A0B`,
        "aria-label": `\u67E5\u770B ${info.label} \u6267\u884C\u8FC7\u7A0B`
      },
      info.glyph
    );
  }
  return /* @__PURE__ */ import_react.default.createElement("span", { className: `tb-wx-chat-av ${info.toneCls}`, title: title ?? info.label }, info.glyph);
}

// src/client/components/task-board-app.tsx
var import_react16 = __toESM(require("react"), 1);

// src/client/use-task-board.ts
var import_react3 = require("react");

// src/client/api-client.ts
var DEFAULT_PREFIX = "/api/task-board";
var CACHE_KEY = "tb_cache_v1";
var OFFLINE_QUEUE_KEY = "tb_offline_queue_v1";
var PREFS_KEY = "tb_prefs_v1";
var CLIENT_SESSION_KEY = "tb_client_session_v1";
var ApiClientError = class extends Error {
  status;
  code;
  details;
  constructor(message, status, code, details) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
};
var DEFAULT_PREFS = {
  theme: "auto",
  layout: "auto",
  reducedMotion: false,
  wakeExternalIdle: true,
  defaultFinishMode: "pr_open",
  previewLiveModel: false,
  deckMode: "deck"
};
function safeStorageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function safeStorageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
  }
}
function loadPreferences() {
  const raw = safeStorageGet(PREFS_KEY);
  if (!raw) return { ...DEFAULT_PREFS };
  try {
    const parsed = JSON.parse(raw);
    return {
      theme: parsed.theme === "light" || parsed.theme === "dark" ? parsed.theme : "auto",
      layout: parsed.layout === "desktop" || parsed.layout === "mobile" ? parsed.layout : "auto",
      reducedMotion: Boolean(parsed.reducedMotion),
      wakeExternalIdle: parsed.wakeExternalIdle !== false,
      defaultFinishMode: parsed.defaultFinishMode === "local_merge" ? "local_merge" : "pr_open",
      previewLiveModel: Boolean(parsed.previewLiveModel),
      deckMode: parsed.deckMode === "flat" ? "flat" : "deck"
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}
function savePreferences(prefs) {
  safeStorageSet(PREFS_KEY, JSON.stringify(prefs));
}
function loadBoardCache() {
  const raw = safeStorageGet(CACHE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.tasks) || !Array.isArray(parsed.projects)) return null;
    return {
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : Date.now(),
      latestEventId: typeof parsed.latestEventId === "number" ? parsed.latestEventId : 0,
      nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
      projects: parsed.projects,
      tasks: parsed.tasks,
      previews: Array.isArray(parsed.previews) ? parsed.previews : [],
      messagesByTask: parsed.messagesByTask ?? {},
      runsByTask: parsed.runsByTask ?? {}
    };
  } catch {
    return null;
  }
}
function saveBoardCache(cache) {
  safeStorageSet(CACHE_KEY, JSON.stringify(cache));
}
function loadOfflineQueue() {
  const raw = safeStorageGet(OFFLINE_QUEUE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function saveOfflineQueue(queue) {
  safeStorageSet(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
}
function getOrCreateClientSessionId() {
  const existing = safeStorageGet(CLIENT_SESSION_KEY);
  if (existing) return existing;
  const next = `ui_${Math.random().toString(36).slice(2, 10)}`;
  safeStorageSet(CLIENT_SESSION_KEY, next);
  return next;
}
async function requestJson(prefix, path, init = {}) {
  const headers = {
    Accept: "application/json",
    ...init.headers
  };
  if (init.body !== void 0 && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(`${prefix}${path}`, {
    ...init,
    credentials: "same-origin",
    headers
  });
  const text = await resp.text();
  let parsed = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!resp.ok || parsed.ok === false) {
    const msg = typeof parsed.error === "string" && parsed.error ? parsed.error : `\u8BF7\u6C42\u5931\u8D25 (${resp.status})`;
    throw new ApiClientError(
      msg,
      resp.status,
      typeof parsed.code === "string" ? parsed.code : void 0,
      parsed.details && typeof parsed.details === "object" ? parsed.details : void 0
    );
  }
  return parsed;
}
function createTaskBoardApi(apiPrefix = DEFAULT_PREFIX) {
  const p = apiPrefix.endsWith("/") ? apiPrefix.slice(0, -1) : apiPrefix;
  return {
    prefix: p,
    health: () => requestJson(
      p,
      "/health"
    ),
    listNodes: () => requestJson(p, "/nodes"),
    upsertNode: (input) => requestJson(p, "/nodes", {
      method: "POST",
      body: JSON.stringify(input)
    }),
    updateNodeHeartbeat: (nodeId, maxConcurrency) => requestJson(
      p,
      `/nodes/${encodeURIComponent(nodeId)}/heartbeat`,
      {
        method: "POST",
        body: JSON.stringify({ maxConcurrency })
      }
    ),
    probeNode: (nodeId) => requestJson(
      p,
      `/nodes/${encodeURIComponent(nodeId)}/probe`,
      { method: "POST", body: "{}" }
    ),
    listProjects: () => requestJson(p, "/projects"),
    probeProject: (rootPath, createIfMissing = false) => requestJson(p, "/projects/probe", {
      method: "POST",
      body: JSON.stringify({ rootPath, createIfMissing })
    }),
    bindProject: (input) => requestJson(
      p,
      "/projects/bind",
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    ),
    removeProject: (projectId, cascadeAction) => {
      const qs = cascadeAction ? `?cascadeAction=${encodeURIComponent(cascadeAction)}` : "";
      return requestJson(
        p,
        `/projects/${encodeURIComponent(projectId)}${qs}`,
        { method: "DELETE" }
      );
    },
    listTasks: () => requestJson(p, "/tasks"),
    getTaskDetail: (taskId) => requestJson(p, `/tasks/${encodeURIComponent(taskId)}`),
    listSubsteps: (taskId) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/substeps`
    ),
    createTask: (input) => requestJson(p, "/tasks", {
      method: "POST",
      body: JSON.stringify(input)
    }),
    lockSpec: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/lock-spec`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    bumpSpec: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/bump-spec`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    dispatchTask: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/dispatch`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    transitionStage: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/stage`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    pauseTask: (taskId, reason) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/pause`,
      { method: "POST", body: JSON.stringify({ reason }) }
    ),
    resumeTask: (taskId) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/resume`,
      { method: "POST", body: "{}" }
    ),
    reassignTask: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/reassign`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    cancelTask: (taskId, reason) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/cancel`,
      { method: "POST", body: JSON.stringify({ reason }) }
    ),
    appendMessage: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/messages`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    listAttachments: (taskId) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/attachments`
    ),
    uploadAttachment: async (taskId, file) => {
      const resp = await fetch(`${p}/tasks/${encodeURIComponent(taskId)}/attachments`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
          "X-File-Name": encodeURIComponent(file.name || "attachment"),
          "X-File-Mime": file.type || "application/octet-stream"
        },
        body: file
      });
      const text = await resp.text();
      let parsed = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error: text };
        }
      }
      if (!resp.ok || parsed.ok === false) {
        const msg = typeof parsed.error === "string" && parsed.error ? parsed.error : `\u4E0A\u4F20\u5931\u8D25 (${resp.status})`;
        throw new ApiClientError(
          msg,
          resp.status,
          typeof parsed.code === "string" ? parsed.code : void 0,
          parsed.details && typeof parsed.details === "object" ? parsed.details : void 0
        );
      }
      return parsed;
    },
    deleteAttachment: (taskId, attId) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attId)}`,
      { method: "DELETE" }
    ),
    getAttachmentUrl: (taskId, attId, variant = "raw") => `${p}/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attId)}?variant=${variant}`,
    evaluateGate: (taskId, input = {}) => requestJson(p, `/tasks/${encodeURIComponent(taskId)}/gate/evaluate`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
    submitTestingVerdict: (taskId, input) => requestJson(p, `/tasks/${encodeURIComponent(taskId)}/testing/verdict`, {
      method: "POST",
      body: JSON.stringify(input)
    }),
    runPreflight: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/preflight`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    finalizeTask: (taskId, input) => requestJson(
      p,
      `/tasks/${encodeURIComponent(taskId)}/finalize`,
      { method: "POST", body: JSON.stringify(input) }
    ),
    listPreviews: () => requestJson(p, "/previews"),
    sleepPreview: (previewId) => requestJson(p, `/previews/${encodeURIComponent(previewId)}/sleep`, {
      method: "POST",
      body: JSON.stringify({ reason: "manual_ui_sleep" })
    }),
    stopPreview: (previewId) => requestJson(p, `/previews/${encodeURIComponent(previewId)}/stop`, {
      method: "POST",
      body: JSON.stringify({ reason: "manual_ui_stop" })
    }),
    runCliPreview: (previewId, input) => requestJson(p, `/previews/${encodeURIComponent(previewId)}/run`, {
      method: "POST",
      body: JSON.stringify({ input })
    }),
    listOutbox: () => requestJson(p, "/outbox"),
    flushOutbox: () => requestJson(p, "/outbox/flush", {
      method: "POST",
      body: "{}"
    }),
    requeueOutbox: (id) => requestJson(p, "/outbox/requeue", {
      method: "POST",
      body: JSON.stringify(id === void 0 ? {} : { id })
    }),
    listPendingCleanups: () => requestJson(p, "/cleanups/pending"),
    reclaimCleanups: () => requestJson(p, "/cleanups/reclaim", {
      method: "POST",
      body: "{}"
    }),
    pollEvents: (afterEventId) => requestJson(
      p,
      `/events/poll?afterEventId=${encodeURIComponent(String(afterEventId))}&limit=200`
    ),
    issuePreviewAccess: (previewId) => requestJson(
      p,
      `/previews/${encodeURIComponent(previewId)}/access`,
      { method: "POST", body: "{}" }
    ),
    resolvePreviewAccessUrl: (preview) => ({
      previewId: preview.id,
      kind: preview.kind,
      sandboxPath: `${p}/preview-sandbox/${preview.id}/`,
      url: `${p}/preview-sandbox/${preview.id}/`,
      desktopSubdomainUrl: null,
      openTarget: "_blank",
      rel: "noopener noreferrer",
      hmrEnabled: false,
      round: preview.round,
      artifactHashShort: (preview.artifactHash ?? "dev").slice(0, 6),
      banner: `v${preview.round} \xB7 ${(preview.artifactHash ?? "dev").slice(0, 6)} \xB7 \u65E0\u70ED\u66F4\u65B0`,
      deviceTestTarget: preview.deviceTestTarget
    })
  };
}

// src/client/sse-leader.ts
function resolveDefaultEnv() {
  const nav = typeof navigator !== "undefined" ? navigator : void 0;
  const hasWebLocks = typeof nav?.locks?.request === "function";
  return {
    hasWebLocks,
    requestLock: (name2, options, callback) => {
      if (!nav?.locks?.request) return Promise.resolve();
      return nav.locks.request(name2, options, callback);
    },
    createBroadcastChannel: (name2) => {
      if (typeof BroadcastChannel === "undefined") return null;
      try {
        return new BroadcastChannel(name2);
      } catch {
        return null;
      }
    },
    createEventSource: (url) => new EventSource(url),
    isOnline: () => typeof navigator !== "undefined" ? navigator.onLine !== false : true,
    isDocumentHidden: () => typeof document !== "undefined" ? Boolean(document.hidden) : false,
    addWindowListener: (type, handler) => {
      if (typeof window !== "undefined") window.addEventListener(type, handler);
    },
    removeWindowListener: (type, handler) => {
      if (typeof window !== "undefined") window.removeEventListener(type, handler);
    },
    addDocumentListener: (type, handler) => {
      if (typeof document !== "undefined") document.addEventListener(type, handler);
    },
    removeDocumentListener: (type, handler) => {
      if (typeof document !== "undefined") document.removeEventListener(type, handler);
    },
    now: () => Date.now(),
    random: () => Math.random(),
    tabId: `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  };
}
function createSseLeaderController(options) {
  const defaults = resolveDefaultEnv();
  const env = {
    ...defaults,
    ...options.env ?? {}
  };
  const heartbeatIntervalMs = Math.max(200, options.heartbeatIntervalMs ?? 3e3);
  const leaseTimeoutMs = Math.max(heartbeatIntervalMs * 2, options.leaseTimeoutMs ?? 7e3);
  const channelName = `dsh-task-board-sse-v1:${options.apiPrefix}`;
  const lockName = `dsh-task-board-sse-leader:${options.apiPrefix}`;
  const tabId = env.tabId;
  let channel = env.createBroadcastChannel(channelName);
  const mode = channel ? env.hasWebLocks ? "web_locks" : "broadcast_lease" : "direct_fallback";
  let started = false;
  let stopped = false;
  let leader = false;
  let source = null;
  let retryTimer = null;
  let hbTimer = null;
  let electionTimer = null;
  let backoffMs = 1200;
  let lockAbort = null;
  let releaseLockHold = null;
  let lastLeaderHbAt = 0;
  const clearTimers = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (hbTimer !== null) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
    if (electionTimer !== null) {
      clearTimeout(electionTimer);
      electionTimer = null;
    }
  };
  const closeSource = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (source) {
      try {
        source.close();
      } catch {
      }
      source = null;
    }
  };
  const broadcast = (msg) => {
    if (!channel || stopped) return;
    try {
      channel.postMessage(msg);
    } catch {
    }
  };
  const emitState = (state) => {
    options.onStateChange(state);
    if (leader) {
      broadcast({ type: "sse-state", fromTabId: tabId, state });
    }
  };
  const openSseAsLeader = () => {
    if (stopped || !leader) return;
    if (mode === "direct_fallback" && env.isDocumentHidden()) {
      closeSource();
      return;
    }
    closeSource();
    if (!env.isOnline()) {
      emitState("offline");
      return;
    }
    const cursor = options.getCursor();
    const url = `${options.apiPrefix}/events?afterEventId=${encodeURIComponent(String(cursor))}`;
    let es;
    try {
      es = env.createEventSource(url);
    } catch {
      emitState("reconnecting");
      return;
    }
    source = es;
    es.onopen = () => {
      if (stopped || source !== es) return;
      backoffMs = 1200;
      emitState("connected");
      options.onLeaderConnected?.();
    };
    const onMsg = (e) => {
      if (stopped || source !== es) return;
      try {
        const parsed = JSON.parse(String(e.data));
        if (parsed && typeof parsed.eventId === "number") {
          options.onEvent(parsed);
          broadcast({ type: "sse-event", fromTabId: tabId, event: parsed });
        }
      } catch {
      }
    };
    es.onmessage = onMsg;
    for (const evType of options.eventTypes) {
      es.addEventListener(evType, onMsg);
    }
    es.addEventListener("resync_required", () => {
      if (stopped || source !== es) return;
      options.onResyncRequired();
      broadcast({ type: "sse-resync", fromTabId: tabId });
    });
    es.onerror = () => {
      if (source !== es) return;
      closeSource();
      if (stopped || !leader) return;
      emitState(env.isOnline() ? "reconnecting" : "offline");
      const delay = backoffMs;
      backoffMs = Math.min(Math.round(backoffMs * 1.8), 15e3);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!stopped && leader) openSseAsLeader();
      }, delay);
    };
  };
  const scheduleLeaseElection = (delayMs) => {
    if (stopped || mode !== "broadcast_lease") return;
    if (electionTimer !== null) clearTimeout(electionTimer);
    electionTimer = setTimeout(() => {
      electionTimer = null;
      if (stopped || leader || mode !== "broadcast_lease") return;
      const elapsed = env.now() - lastLeaderHbAt;
      if (lastLeaderHbAt === 0 || elapsed >= leaseTimeoutMs) {
        becomeBroadcastLeader();
      } else {
        scheduleLeaseElection(Math.max(50, leaseTimeoutMs - elapsed + Math.floor(env.random() * 400)));
      }
    }, delayMs);
  };
  const resignBroadcastLeader = () => {
    if (electionTimer !== null) {
      clearTimeout(electionTimer);
      electionTimer = null;
    }
    if (!leader) return;
    leader = false;
    lastLeaderHbAt = 0;
    if (hbTimer !== null) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
    closeSource();
    broadcast({ type: "leader-resign", tabId });
  };
  const becomeBroadcastLeader = () => {
    if (stopped || leader) return;
    leader = true;
    lastLeaderHbAt = env.now();
    broadcast({ type: "leader-hb", tabId, ts: lastLeaderHbAt });
    if (hbTimer !== null) clearInterval(hbTimer);
    hbTimer = setInterval(() => {
      if (stopped || !leader) return;
      const nowTs = env.now();
      lastLeaderHbAt = nowTs;
      broadcast({ type: "leader-hb", tabId, ts: nowTs });
    }, heartbeatIntervalMs);
    openSseAsLeader();
  };
  const releaseWebLockLeadership = () => {
    if (lockAbort) {
      try {
        lockAbort.abort();
      } catch {
      }
      lockAbort = null;
    }
    if (releaseLockHold) {
      const done = releaseLockHold;
      releaseLockHold = null;
      done();
    }
    leader = false;
    closeSource();
  };
  const acquireWebLock = () => {
    if (stopped || mode !== "web_locks") return;
    const ac = new AbortController();
    lockAbort = ac;
    void env.requestLock(lockName, { signal: ac.signal }, () => {
      if (stopped || ac.signal.aborted) return Promise.resolve();
      leader = true;
      openSseAsLeader();
      return new Promise((resolveHold) => {
        releaseLockHold = resolveHold;
        ac.signal.addEventListener(
          "abort",
          () => {
            leader = false;
            closeSource();
            if (releaseLockHold === resolveHold) releaseLockHold = null;
            resolveHold();
          },
          { once: true }
        );
      });
    }).catch(() => {
    });
  };
  const handleChannelMessage = (ev) => {
    if (stopped) return;
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (msg.type === "sse-event" && msg.fromTabId !== tabId && msg.event) {
      options.onEvent(msg.event);
      return;
    }
    if (msg.type === "sse-resync" && msg.fromTabId !== tabId) {
      options.onResyncRequired();
      return;
    }
    if (msg.type === "sse-state" && msg.fromTabId !== tabId && msg.state) {
      if (!leader) options.onStateChange(msg.state);
      return;
    }
    if (mode !== "broadcast_lease") return;
    if (msg.type === "leader-query" && msg.tabId !== tabId) {
      if (leader) {
        const nowTs = env.now();
        lastLeaderHbAt = nowTs;
        broadcast({ type: "leader-hb", tabId, ts: nowTs });
      }
      return;
    }
    if (msg.type === "leader-hb" && typeof msg.tabId === "string" && msg.tabId !== tabId) {
      lastLeaderHbAt = env.now();
      if (leader && msg.tabId < tabId) {
        leader = false;
        if (hbTimer !== null) {
          clearInterval(hbTimer);
          hbTimer = null;
        }
        closeSource();
      }
      if (!leader) {
        scheduleLeaseElection(leaseTimeoutMs + Math.floor(env.random() * 600));
      }
      return;
    }
    if (msg.type === "leader-resign" && msg.tabId !== tabId && !leader) {
      lastLeaderHbAt = 0;
      scheduleLeaseElection(Math.floor(env.random() * 40));
    }
  };
  const onPageHideOrFreeze = () => {
    if (mode === "web_locks") {
      releaseWebLockLeadership();
    } else if (mode === "broadcast_lease") {
      resignBroadcastLeader();
    } else {
      closeSource();
    }
  };
  const resumeBroadcastLeaseIfNeeded = () => {
    if (stopped || mode !== "broadcast_lease" || env.isDocumentHidden() || leader) return;
    const initialJitter = Math.min(500, Math.max(80, Math.floor(heartbeatIntervalMs / 6)));
    scheduleLeaseElection(initialJitter + Math.floor(env.random() * 200));
    broadcast({ type: "leader-query", tabId });
  };
  const onVisibilityChange = () => {
    if (stopped) return;
    if (mode === "direct_fallback") {
      if (env.isDocumentHidden()) closeSource();
      else openSseAsLeader();
    } else if (mode === "web_locks" && !env.isDocumentHidden() && !leader && !lockAbort) {
      acquireWebLock();
    } else if (mode === "broadcast_lease" && !env.isDocumentHidden() && !leader) {
      resumeBroadcastLeaseIfNeeded();
    }
  };
  const onPageShow = () => {
    if (stopped) return;
    if (mode === "direct_fallback") {
      if (!env.isDocumentHidden() && !source) openSseAsLeader();
    } else if (mode === "web_locks" && !env.isDocumentHidden() && !leader && !lockAbort) {
      acquireWebLock();
    } else if (mode === "broadcast_lease" && !env.isDocumentHidden() && !leader) {
      resumeBroadcastLeaseIfNeeded();
    }
  };
  const onOnline = () => {
    if (stopped) return;
    if (leader) {
      emitState("reconnecting");
      openSseAsLeader();
    }
  };
  const onOffline = () => {
    if (stopped) return;
    closeSource();
    emitState("offline");
  };
  return {
    mode,
    tabId,
    isLeader: () => leader,
    start() {
      if (started || stopped) return;
      started = true;
      if (channel) {
        channel.onmessage = handleChannelMessage;
      }
      env.addWindowListener("pagehide", onPageHideOrFreeze);
      env.addWindowListener("pageshow", onPageShow);
      env.addWindowListener("beforeunload", onPageHideOrFreeze);
      env.addDocumentListener("freeze", onPageHideOrFreeze);
      env.addDocumentListener("visibilitychange", onVisibilityChange);
      env.addWindowListener("online", onOnline);
      env.addWindowListener("offline", onOffline);
      if (mode === "web_locks") {
        acquireWebLock();
      } else if (mode === "broadcast_lease") {
        const initialJitter = Math.min(500, Math.max(80, Math.floor(heartbeatIntervalMs / 6)));
        scheduleLeaseElection(initialJitter + Math.floor(env.random() * 200));
        broadcast({ type: "leader-query", tabId });
      } else {
        leader = true;
        if (!env.isDocumentHidden()) {
          openSseAsLeader();
        }
      }
    },
    reconnect() {
      if (stopped) return;
      if (leader) {
        backoffMs = 1200;
        openSseAsLeader();
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      env.removeWindowListener("pagehide", onPageHideOrFreeze);
      env.removeWindowListener("pageshow", onPageShow);
      env.removeWindowListener("beforeunload", onPageHideOrFreeze);
      env.removeDocumentListener("freeze", onPageHideOrFreeze);
      env.removeDocumentListener("visibilitychange", onVisibilityChange);
      env.removeWindowListener("online", onOnline);
      env.removeWindowListener("offline", onOffline);
      if (mode === "web_locks") {
        releaseWebLockLeadership();
      } else if (mode === "broadcast_lease") {
        resignBroadcastLeader();
      } else {
        leader = false;
        closeSource();
      }
      clearTimers();
      if (channel) {
        channel.onmessage = null;
        try {
          channel.close();
        } catch {
        }
        channel = null;
      }
    }
  };
}

// src/client/use-task-board-actions.ts
var import_react2 = require("react");
function useTaskBoardActions(d) {
  const { api, clientSessionId, connectionState, showToast, reportError } = d;
  const guardOnline = (0, import_react2.useCallback)(() => {
    if (isMutationBlockedOffline(connectionState)) {
      showToast("\u5F53\u524D\u65AD\u7F51/\u91CD\u8FDE\u4E2D\uFF0C\u5DF2\u963B\u6B62\u4FEE\u6539\u64CD\u4F5C\uFF08\u53EF\u6682\u5B58\u7559\u8A00\uFF09", "warn");
      return false;
    }
    return true;
  }, [connectionState, showToast]);
  const createTask = (0, import_react2.useCallback)(
    async (input) => {
      if (!guardOnline()) return null;
      try {
        const res = await api.createTask(input);
        d.setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);
        d.triggerArrive(res.task.id);
        showToast("\u5DF2\u521B\u5EFA\u4EFB\u52A1\uFF0C\u7B49\u5F85 AI \u6478\u5E95\u786E\u8BA4", "ok");
        return res.task;
      } catch (err) {
        reportError(err, "\u521B\u5EFA\u4EFB\u52A1\u5931\u8D25");
        return null;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const bindProject = (0, import_react2.useCallback)(
    async (input) => {
      if (!guardOnline()) return null;
      try {
        const res = await api.bindProject(input);
        d.setProjects((prev) => [res.project, ...prev.filter((p) => p.id !== res.project.id)]);
        showToast(`\u5DF2\u7ED1\u5B9A\u9879\u76EE\u300C${res.project.name}\u300D`, "ok");
        return res.project;
      } catch (err) {
        reportError(err, "\u7ED1\u5B9A\u9879\u76EE\u5931\u8D25");
        return null;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const removeProject = (0, import_react2.useCallback)(
    async (projectId, cascadeAction) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.removeProject(projectId, cascadeAction);
        d.setProjects((prev) => prev.map((p) => p.id === projectId ? res.project : p));
        if (res.cancelledTaskIds.length > 0) {
          const cancelled = new Set(res.cancelledTaskIds);
          d.setTasks(
            (prev) => prev.map((t) => cancelled.has(t.id) ? { ...t, stage: "cancelled" } : t)
          );
        }
        showToast(
          res.cancelledTaskIds.length > 0 ? `\u5DF2\u79FB\u9664\u9879\u76EE\u5E76\u79FB\u5165 ${res.cancelledTaskIds.length} \u9879\u4EFB\u52A1\u81F3\u5DF2\u53D6\u6D88` : "\u5DF2\u79FB\u9664\u9879\u76EE\u7ED1\u5B9A",
          "ok"
        );
        return true;
      } catch (err) {
        reportError(err, "\u79FB\u9664\u9879\u76EE\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const lockSpec = (0, import_react2.useCallback)(
    async (taskId, specText, autoQueue) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.lockSpec(taskId, { specText, autoQueue });
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        d.triggerArrive(taskId);
        showToast(`\u5DF2\u9501\u5B9A\u9700\u6C42 v${res.task.specVersion}${autoQueue ? " \u5E76\u5165\u961F\u5F00\u5DE5" : ""}`, "ok");
        return true;
      } catch (err) {
        reportError(err, "\u9501\u5B9A\u9700\u6C42\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const bumpSpec = (0, import_react2.useCallback)(
    async (taskId, reason, newSpecText, returnToConfirm) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.bumpSpec(taskId, { reason, newSpecText, returnToConfirm });
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        d.triggerArrive(taskId);
        showToast(
          `\u5DF2\u5347\u7248\u81F3 v${res.task.specVersion}${res.fencedRunIds.length > 0 ? `\uFF0C\u5DF2\u4F5C\u5E9F ${res.fencedRunIds.length} \u4E2A\u65E7\u8FD0\u884C` : ""}`,
          "ok"
        );
        return true;
      } catch (err) {
        reportError(err, "\u6539\u9700\u6C42\u5347\u7248\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const dispatchTask = (0, import_react2.useCallback)(
    async (taskId, nodeId, expectedSpecVersion) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.dispatchTask(taskId, { nodeId, expectedSpecVersion });
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        d.triggerArrive(taskId);
        showToast("\u5DF2\u6D3E\u53D1\u6267\u884C", "ok");
        return true;
      } catch (err) {
        reportError(err, "\u6D3E\u53D1\u5931\u8D25");
        d.triggerShake(taskId);
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const transitionStage = (0, import_react2.useCallback)(
    async (taskId, toStage, reason) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.transitionStage(taskId, { toStage, reason });
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        if (toStage === "developing") {
          d.setGatesByTask((prev) => prev[taskId] ? { ...prev, [taskId]: void 0 } : prev);
        }
        d.triggerArrive(taskId);
        showToast(
          toStage === "developing" && reason === "gate_rejected_rework" ? "\u5DF2\u9000\u56DE\u91CD\u65B0\u4FEE\u6539" : "\u72B6\u6001\u5DF2\u66F4\u65B0",
          "ok"
        );
        return true;
      } catch (err) {
        reportError(err, "\u72B6\u6001\u6D41\u8F6C\u5931\u8D25");
        d.triggerShake(taskId);
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const pauseTask = (0, import_react2.useCallback)(
    async (taskId, reason) => {
      if (!guardOnline()) return false;
      const target = d.tasks.find((t) => t.id === taskId);
      if (!target || !canPauseTask(target)) {
        showToast("\u4EC5\u8FDB\u884C\u4E2D\u4E14\u5DF2\u9886\u8D70\u7684\u4EFB\u52A1\u53EF\u6682\u505C", "warn");
        return false;
      }
      try {
        const res = await api.pauseTask(taskId, reason);
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        showToast("\u5DF2\u6682\u505C\u6267\u884C\uFF0C\u968F\u65F6\u53EF\u70B9\u300C\u7EE7\u7EED\u6267\u884C\u300D\u6062\u590D", "ok");
        return true;
      } catch (err) {
        reportError(err, "\u6682\u505C\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const resumeTask = (0, import_react2.useCallback)(
    async (taskId) => {
      if (!guardOnline()) return false;
      const target = d.tasks.find((t) => t.id === taskId);
      if (!target || !canResumeTask(target)) {
        showToast("\u5F53\u524D\u4EFB\u52A1\u4E0D\u5728\u53EF\u6062\u590D\u6682\u505C\u72B6\u6001", "warn");
        return false;
      }
      try {
        const res = await api.resumeTask(taskId);
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        d.triggerArrive(taskId);
        showToast("\u5DF2\u7EE7\u7EED\u6267\u884C", "ok");
        return true;
      } catch (err) {
        reportError(err, "\u6062\u590D\u6267\u884C\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const reassignTask = (0, import_react2.useCallback)(
    async (taskId, newNodeId, forbidNodeIds) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.reassignTask(taskId, { newNodeId, forbidNodeIds });
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        d.triggerArrive(taskId);
        showToast("\u5DF2\u624B\u52A8\u6539\u6D3E\u8282\u70B9\u5E76\u6062\u590D", "ok");
        return true;
      } catch (err) {
        reportError(err, "\u6539\u6D3E\u8282\u70B9\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const cancelTask = (0, import_react2.useCallback)(
    async (taskId, reason) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.cancelTask(taskId, reason);
        d.setTasks((prev) => prev.map((t) => t.id === taskId ? res.task : t));
        showToast("\u5DF2\u53D6\u6D88\u5E76\u5F52\u6863\u81F3\u300C\u5DF2\u53D6\u6D88\u300D", "ok");
        return true;
      } catch (err) {
        reportError(err, "\u53D6\u6D88\u4EFB\u52A1\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const sendTaskMessage = (0, import_react2.useCallback)(
    async (task, content, opts) => {
      const clean = content.trim();
      if (!clean) return false;
      if (isMutationBlockedOffline(connectionState)) {
        const queued = {
          localId: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          content: clean,
          targetRecipients: opts?.targetRecipients ?? [],
          replyToMessageId: opts?.replyToMessageId ?? null,
          attachments: opts?.attachments ?? [],
          createdAt: Date.now()
        };
        d.setOfflineQueue((prev) => [...prev, queued]);
        showToast("\u65AD\u7F51\u5DF2\u6682\u5B58\u672C\u5730\u7559\u8A00\uFF0C\u91CD\u8FDE\u540E\u81EA\u52A8\u53D1\u9001", "warn");
        return true;
      }
      try {
        const res = await api.appendMessage(task.id, {
          senderKind: "human",
          senderId: "owner",
          senderSessionId: clientSessionId,
          targetRecipients: opts?.targetRecipients ?? [],
          replyToMessageId: opts?.replyToMessageId ?? null,
          content: clean,
          attachments: opts?.attachments ?? []
        });
        d.setMessagesByTask((prev) => {
          const cur = prev[task.id] ?? [];
          if (cur.some((m) => m.id === res.message.id)) return prev;
          return { ...prev, [task.id]: [...cur, res.message] };
        });
        if (detectClientPauseIntent(clean)) {
          if (canPauseTask(task)) {
            await pauseTask(task.id, "chat_pause_intent");
          } else {
            showToast("\u4EC5\u8FDB\u884C\u4E2D\u4E14\u5DF2\u9886\u8D70\u7684\u4EFB\u52A1\u53EF\u6682\u505C", "info");
          }
        } else if (detectSpecChangeIntent(clean, task)) {
          const prompt = {
            localId: `sp_${Date.now()}`,
            taskId: task.id,
            originalText: clean,
            createdAt: Date.now()
          };
          d.setSpecPromptsByTask((prev) => ({
            ...prev,
            [task.id]: [...prev[task.id] ?? [], prompt]
          }));
        }
        return true;
      } catch (err) {
        reportError(err, "\u53D1\u9001\u6D88\u606F\u5931\u8D25");
        return false;
      }
    },
    [api, clientSessionId, connectionState, d, pauseTask, reportError, showToast]
  );
  const resolveSpecPrompt = (0, import_react2.useCallback)(
    async (taskId, localId, action) => {
      const target = (d.specPromptsByTask[taskId] ?? []).find((p) => p.localId === localId);
      if (!target) return;
      if (action === "bump") {
        const ok = await bumpSpec(taskId, target.originalText, target.originalText, true);
        if (!ok) return;
      }
      d.setSpecPromptsByTask((prev) => ({
        ...prev,
        [taskId]: (prev[taskId] ?? []).map(
          (p) => p.localId === localId ? { ...p, resolved: action === "bump" ? "bumped" : "supplement" } : p
        )
      }));
    },
    [bumpSpec, d]
  );
  const submitTestingVerdict = (0, import_react2.useCallback)(
    async (input) => {
      if (!guardOnline()) return false;
      const isMobileViewport = typeof window !== "undefined" && window.innerWidth <= 768;
      const viewport = typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}` : "unknown";
      try {
        const res = await api.submitTestingVerdict(input.task.id, {
          verdict: input.verdict,
          items: input.items,
          note: input.note,
          attachments: input.attachments,
          device: isMobileViewport ? "mobile" : "pc",
          viewport
        });
        await d.loadTaskDetail(input.task.id);
        if (input.verdict === "approve_local_merge" || input.verdict === "approve_pr") {
          d.triggerCelebrate();
          showToast("\u9A8C\u6536\u5DF2\u901A\u8FC7\uFF0C\u53EF\u8FDB\u884C Pre-flight \u6536\u5C3E", "ok");
        } else {
          showToast(
            res.verdict === "reject_spec" ? `\u5DF2\u9000\u56DE\u91CD\u5B9A\u9700\u6C42 v${res.specVersion}\uFF0C\u53CD\u9988\u5DF2\u5199\u5165\u5BF9\u8BDD\u6D41` : "\u5DF2\u9000\u56DE\u91CD\u6539\uFF0C\u95EE\u9898\u5907\u6CE8\u4E0E\u9644\u4EF6\u5DF2\u5B8C\u6574\u5199\u5165\u5BF9\u8BDD\u6D41",
            "ok"
          );
        }
        return true;
      } catch (err) {
        reportError(err, "\u63D0\u4EA4\u5B9E\u6D4B\u7ED3\u8BBA\u5931\u8D25");
        d.triggerShake(input.task.id);
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const finalizeTask = (0, import_react2.useCallback)(
    async (taskId, mode, chosenBaseline) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.finalizeTask(taskId, { mode, chosenBaseline });
        await d.refreshAll();
        await d.refreshAux();
        if (mode !== "cancelled") d.triggerCelebrate();
        showToast(
          mode === "pr_open" ? "\u5DF2\u5F52\u6863 \xB7 \u5DF2\u521B\u5EFA PR \u5E76\u4FDD\u7559\u526F\u672C" : mode === "local_merge" ? `\u5DF2\u5F52\u6863 \xB7 \u5DF2\u5408\u5E76${res.rollbackCommand ? "\uFF08\u542B\u56DE\u6EDA\u547D\u4EE4\uFF09" : ""}` : "\u5DF2\u53D6\u6D88\u5E76\u6E05\u7406",
          "ok"
        );
        return true;
      } catch (err) {
        reportError(err, "\u6536\u5C3E\u5F52\u6863\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const setNodeConcurrency = (0, import_react2.useCallback)(
    async (nodeId, nextValue) => {
      if (!guardOnline()) return false;
      const clamped = Math.max(1, Math.min(64, Math.round(nextValue)));
      try {
        const res = await api.updateNodeHeartbeat(nodeId, clamped);
        d.setNodes((prev) => prev.map((n) => n.id === nodeId ? res.node : n));
        return true;
      } catch (err) {
        reportError(err, "\u66F4\u65B0\u5E76\u53D1\u4E0A\u9650\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError]
  );
  const probeNode = (0, import_react2.useCallback)(
    async (nodeId) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.probeNode(nodeId);
        d.setNodes((prev) => prev.map((n) => n.id === nodeId ? res.node : n));
        showToast(`\u5DF2\u5237\u65B0\u300C${res.node.displayName}\u300D\u72B6\u6001`, "ok");
        return true;
      } catch (err) {
        reportError(err, "\u68C0\u6D4B\u8282\u70B9\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const togglePreviewSleepOrStop = (0, import_react2.useCallback)(
    async (previewId, action) => {
      if (!guardOnline()) return false;
      try {
        if (action === "sleep") await api.sleepPreview(previewId);
        else await api.stopPreview(previewId);
        await d.refreshAux();
        showToast(action === "sleep" ? "\u9884\u89C8\u5DF2\u4F11\u7720" : "\u9884\u89C8\u8FDB\u7A0B\u6811\u5DF2\u505C\u6B62", "ok");
        return true;
      } catch (err) {
        reportError(err, "\u64CD\u4F5C\u9884\u89C8\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const flushOutbox = (0, import_react2.useCallback)(async () => {
    if (!guardOnline()) return false;
    try {
      const res = await api.flushOutbox();
      await d.refreshAux();
      showToast(`\u8BB0\u5FC6\u5E93\u63A8\u9001\u5B8C\u6210\uFF1A\u6210\u529F ${res.report.sent} / \u5931\u8D25 ${res.report.failed}`, "ok");
      return true;
    } catch (err) {
      reportError(err, "\u63A8\u9001\u8BB0\u5FC6\u5E93\u5931\u8D25");
      return false;
    }
  }, [api, d, guardOnline, reportError, showToast]);
  const requeueOutbox = (0, import_react2.useCallback)(
    async (id) => {
      if (!guardOnline()) return false;
      try {
        const res = await api.requeueOutbox(id);
        await d.refreshAux();
        showToast(`\u5DF2\u91CD\u6392 ${res.requeued} \u6761\u8BB0\u5FC6\u5E93\u5F52\u6863`, "ok");
        return true;
      } catch (err) {
        reportError(err, "\u91CD\u6392\u8BB0\u5FC6\u5E93\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError, showToast]
  );
  const reclaimCleanups = (0, import_react2.useCallback)(async () => {
    if (!guardOnline()) return false;
    try {
      const res = await api.reclaimCleanups();
      await d.refreshAux();
      const suffix = res.stillPendingIds.length > 0 ? `\uFF0C\u4ECD\u6709 ${res.stillPendingIds.length} \u4E2A\u5F85\u6E05\u7406` : "";
      showToast(`\u5DF2\u56DE\u6536 ${res.reclaimedIds.length} \u4E2A\u6B8B\u7559\u526F\u672C${suffix}`, "ok");
      return true;
    } catch (err) {
      reportError(err, "\u56DE\u6536\u6B8B\u7559\u5931\u8D25");
      return false;
    }
  }, [api, d, guardOnline, reportError, showToast]);
  const uploadTaskAttachment = (0, import_react2.useCallback)(
    async (taskId, file) => {
      if (!guardOnline()) return { error: "\u5F53\u524D\u65AD\u7F51\uFF0C\u65E0\u6CD5\u4E0A\u4F20\u9644\u4EF6", code: "OFFLINE" };
      try {
        const res = await api.uploadAttachment(taskId, file);
        d.setAttachmentsByTask((prev) => {
          const cur = prev[taskId] ?? [];
          if (cur.some((a) => a.id === res.attachment.id)) return prev;
          return { ...prev, [taskId]: [...cur, res.attachment] };
        });
        return { attachment: res.attachment };
      } catch (err) {
        const msg = err instanceof ApiClientError ? err.message : "\u9644\u4EF6\u4E0A\u4F20\u5931\u8D25";
        const code = err instanceof ApiClientError ? err.code : void 0;
        showToast(code ? `${code}: ${msg}` : msg, "danger");
        return { error: msg, code };
      }
    },
    [api, d, guardOnline, showToast]
  );
  const deleteTaskAttachment = (0, import_react2.useCallback)(
    async (taskId, attId) => {
      if (!guardOnline()) return false;
      try {
        await api.deleteAttachment(taskId, attId);
        d.setAttachmentsByTask((prev) => ({
          ...prev,
          [taskId]: (prev[taskId] ?? []).filter((a) => a.id !== attId)
        }));
        return true;
      } catch (err) {
        reportError(err, "\u5220\u9664\u9644\u4EF6\u5931\u8D25");
        return false;
      }
    },
    [api, d, guardOnline, reportError]
  );
  return {
    createTask,
    bindProject,
    removeProject,
    lockSpec,
    bumpSpec,
    dispatchTask,
    transitionStage,
    pauseTask,
    resumeTask,
    reassignTask,
    cancelTask,
    sendTaskMessage,
    uploadTaskAttachment,
    deleteTaskAttachment,
    resolveSpecPrompt,
    submitTestingVerdict,
    finalizeTask,
    setNodeConcurrency,
    probeNode,
    togglePreviewSleepOrStop,
    flushOutbox,
    requeueOutbox,
    reclaimCleanups
  };
}

// src/client/use-task-board.ts
var BOARD_SSE_EVENT_TYPE_MAP = {
  "node.upserted": true,
  "node.heartbeat_timed_out": true,
  "project.created": true,
  "project.removed": true,
  "task.created": true,
  "task.spec_locked": true,
  "task.spec_bumped": true,
  "task.claimed": true,
  "task.stage_changed": true,
  "task.paused": true,
  "task.resumed": true,
  "task.stopped_offline": true,
  "task.reassigned": true,
  "task.cancelled": true,
  "task.message_added": true,
  "task.attachment_added": true,
  "task.attachment_deleted": true,
  "task.run_registered": true,
  "task.run_completed": true,
  "task.run_rejected_stale_spec": true,
  "task.substep_created": true,
  "task.substep_integrated": true,
  "task.substep_stale": true,
  "task.worktree_created": true,
  "task.gate_evaluated": true,
  "task.circuit_breaker_tripped": true,
  "preview.registered": true,
  "preview.slept": true,
  "preview.stopped": true,
  "preview.orphan_reclaimed": true,
  "task.testing_verdict": true,
  "task.signoff_recorded": true,
  "task.preflight_checked": true,
  "task.finalized": true,
  "task.cleanup_pending": true,
  "merge_queue.updated": true,
  "outbox.enqueued": true,
  "outbox.sent": true,
  "outbox.failed": true
};
var BOARD_SSE_EVENT_TYPES = Object.keys(BOARD_SSE_EVENT_TYPE_MAP);
var SAVE_CACHE_DEBOUNCE_MS = 500;
var DETAIL_FETCH_DEBOUNCE_MS = 120;
function upsertById(list, item, prepend = false) {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (idx < 0) return prepend ? [item, ...list] : [...list, item];
  const next = [...list];
  next[idx] = item;
  return next;
}
function useTaskBoard(apiPrefix = "/api/task-board", onJumpToDshSession) {
  const api = (0, import_react3.useMemo)(() => createTaskBoardApi(apiPrefix), [apiPrefix]);
  const clientSessionId = (0, import_react3.useMemo)(() => getOrCreateClientSessionId(), []);
  const initialCache = (0, import_react3.useMemo)(() => loadBoardCache(), []);
  const [loading, setLoading] = (0, import_react3.useState)(!initialCache);
  const [connectionState, setConnectionState] = (0, import_react3.useState)(
    typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "reconnecting"
  );
  const [pageHidden, setPageHidden] = (0, import_react3.useState)(
    typeof document !== "undefined" ? document.hidden : false
  );
  const [nodes, setNodes] = (0, import_react3.useState)(initialCache?.nodes ?? []);
  const [projects, setProjects] = (0, import_react3.useState)(initialCache?.projects ?? []);
  const [tasks, setTasks] = (0, import_react3.useState)(initialCache?.tasks ?? []);
  const [previews, setPreviews] = (0, import_react3.useState)(initialCache?.previews ?? []);
  const [outbox, setOutbox] = (0, import_react3.useState)([]);
  const [pendingCleanups, setPendingCleanups] = (0, import_react3.useState)([]);
  const [messagesByTask, setMessagesByTask] = (0, import_react3.useState)(
    initialCache?.messagesByTask ?? {}
  );
  const [attachmentsByTask, setAttachmentsByTask] = (0, import_react3.useState)({});
  const [runsByTask, setRunsByTask] = (0, import_react3.useState)(
    initialCache?.runsByTask ?? {}
  );
  const [substepsByTask, setSubstepsByTask] = (0, import_react3.useState)({});
  const [gatesByTask, setGatesByTask] = (0, import_react3.useState)({});
  const [offlineQueue, setOfflineQueue] = (0, import_react3.useState)(() => loadOfflineQueue());
  const [specPromptsByTask, setSpecPromptsByTask] = (0, import_react3.useState)({});
  const [prefs, setPrefs] = (0, import_react3.useState)(() => loadPreferences());
  const [toast, setToast] = (0, import_react3.useState)(null);
  const [celebrateKey, setCelebrateKey] = (0, import_react3.useState)(0);
  const [justArrivedTaskId, setJustArrivedTaskId] = (0, import_react3.useState)(null);
  const [justShookTaskId, setJustShookTaskId] = (0, import_react3.useState)(null);
  const [latestEventId, setLatestEventId] = (0, import_react3.useState)(initialCache?.latestEventId ?? 0);
  const latestEventIdRef = (0, import_react3.useRef)(latestEventId);
  const toastTimerRef = (0, import_react3.useRef)(null);
  const animTimerRef = (0, import_react3.useRef)(null);
  const shakeTimerRef = (0, import_react3.useRef)(null);
  const cacheSaveTimerRef = (0, import_react3.useRef)(null);
  const pendingDetailTimersRef = (0, import_react3.useRef)(/* @__PURE__ */ new Map());
  const auxRefreshTimerRef = (0, import_react3.useRef)(null);
  const flushingQueueRef = (0, import_react3.useRef)(false);
  const offlineQueueRef = (0, import_react3.useRef)(offlineQueue);
  offlineQueueRef.current = offlineQueue;
  latestEventIdRef.current = latestEventId;
  const advanceCursor = (0, import_react3.useCallback)((eventId) => {
    if (!Number.isFinite(eventId) || eventId <= 0) return;
    if (eventId > latestEventIdRef.current) {
      latestEventIdRef.current = eventId;
    }
    setLatestEventId((prev) => eventId > prev ? eventId : prev);
  }, []);
  const showToast = (0, import_react3.useCallback)((text, tone = "info") => {
    setToast({ id: Date.now(), text, tone });
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2800);
  }, []);
  const triggerCelebrate = (0, import_react3.useCallback)(() => setCelebrateKey((k) => k + 1), []);
  const triggerArrive = (0, import_react3.useCallback)((taskId) => {
    setJustArrivedTaskId(taskId);
    if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    animTimerRef.current = window.setTimeout(() => setJustArrivedTaskId(null), 520);
  }, []);
  const triggerShake = (0, import_react3.useCallback)((taskId) => {
    setJustShookTaskId(taskId);
    if (shakeTimerRef.current !== null) window.clearTimeout(shakeTimerRef.current);
    shakeTimerRef.current = window.setTimeout(() => setJustShookTaskId(null), 340);
  }, []);
  const updatePrefs = (0, import_react3.useCallback)((patch) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      savePreferences(next);
      return next;
    });
  }, []);
  const nodesById = (0, import_react3.useMemo)(() => {
    const map = {};
    for (const n of nodes) map[n.id] = n;
    return map;
  }, [nodes]);
  const projectsById = (0, import_react3.useMemo)(() => {
    const map = {};
    for (const p of projects) map[p.id] = p;
    return map;
  }, [projects]);
  (0, import_react3.useEffect)(() => {
    if (cacheSaveTimerRef.current !== null) {
      window.clearTimeout(cacheSaveTimerRef.current);
    }
    const snapshot = {
      savedAt: Date.now(),
      latestEventId,
      nodes,
      projects,
      tasks,
      previews,
      messagesByTask,
      runsByTask
    };
    cacheSaveTimerRef.current = window.setTimeout(() => {
      cacheSaveTimerRef.current = null;
      saveBoardCache(snapshot);
    }, SAVE_CACHE_DEBOUNCE_MS);
  }, [latestEventId, nodes, projects, tasks, previews, messagesByTask, runsByTask]);
  (0, import_react3.useEffect)(() => {
    saveOfflineQueue(offlineQueue);
  }, [offlineQueue]);
  (0, import_react3.useEffect)(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setPageHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  (0, import_react3.useEffect)(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
      if (shakeTimerRef.current !== null) window.clearTimeout(shakeTimerRef.current);
      if (cacheSaveTimerRef.current !== null) window.clearTimeout(cacheSaveTimerRef.current);
      if (auxRefreshTimerRef.current !== null) window.clearTimeout(auxRefreshTimerRef.current);
      for (const timer of pendingDetailTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      pendingDetailTimersRef.current.clear();
    };
  }, []);
  const reportError = (0, import_react3.useCallback)(
    (err, fallback) => {
      showToast(err instanceof ApiClientError ? err.message : fallback, "danger");
    },
    [showToast]
  );
  const refreshAux = (0, import_react3.useCallback)(async () => {
    try {
      const [obRes, clRes, pvRes] = await Promise.all([
        api.listOutbox(),
        api.listPendingCleanups(),
        api.listPreviews()
      ]);
      setOutbox(obRes.items);
      setPendingCleanups(clRes.items);
      setPreviews(pvRes.previews);
    } catch {
    }
  }, [api]);
  const scheduleAuxRefresh = (0, import_react3.useCallback)(() => {
    if (auxRefreshTimerRef.current !== null) return;
    auxRefreshTimerRef.current = window.setTimeout(() => {
      auxRefreshTimerRef.current = null;
      void refreshAux();
    }, DETAIL_FETCH_DEBOUNCE_MS);
  }, [refreshAux]);
  const loadTaskDetail = (0, import_react3.useCallback)(
    async (taskId) => {
      try {
        const [detail, subRes] = await Promise.all([
          api.getTaskDetail(taskId),
          api.listSubsteps(taskId).catch(() => ({ ok: true, substeps: [] }))
        ]);
        setTasks((prev) => upsertById(prev, detail.task, true));
        setMessagesByTask((prev) => ({ ...prev, [taskId]: detail.messages }));
        setRunsByTask((prev) => ({ ...prev, [taskId]: detail.runs }));
        if (Array.isArray(detail.attachments)) {
          setAttachmentsByTask((prev) => ({ ...prev, [taskId]: detail.attachments }));
        }
        setSubstepsByTask((prev) => ({ ...prev, [taskId]: subRes.substeps }));
      } catch {
      }
    },
    [api]
  );
  const scheduleTaskDetailLoad = (0, import_react3.useCallback)(
    (taskId) => {
      if (pendingDetailTimersRef.current.has(taskId)) return;
      const timer = window.setTimeout(() => {
        pendingDetailTimersRef.current.delete(taskId);
        void loadTaskDetail(taskId);
      }, DETAIL_FETCH_DEBOUNCE_MS);
      pendingDetailTimersRef.current.set(taskId, timer);
    },
    [loadTaskDetail]
  );
  const applyEvent = (0, import_react3.useCallback)(
    (ev) => {
      advanceCursor(ev.eventId);
      if (ev.type === "task.gate_evaluated" && ev.taskId) {
        const p = ev.payload;
        const passed = Boolean(p.passed);
        setGatesByTask((prev) => ({
          ...prev,
          [ev.taskId]: {
            passed,
            pathPolicyStatus: p.pathPolicyStatus === "blocked" || p.pathPolicyStatus === "needs_human_ack" ? p.pathPolicyStatus : "passed",
            violationCount: typeof p.violationCount === "number" ? p.violationCount : 0,
            artifactHash: typeof p.artifactHash === "string" ? p.artifactHash : null,
            violations: Array.isArray(p.violations) ? p.violations.map(String) : [],
            updatedAt: ev.createdAt
          }
        }));
        if (!passed) triggerShake(ev.taskId);
        return;
      }
      if (ev.type === "task.message_added" && ev.taskId && ev.payload.message) {
        const incoming = ev.payload.message;
        setMessagesByTask((prev) => {
          const cur = prev[ev.taskId] ?? [];
          if (cur.some((m) => m.id === incoming.id)) return prev;
          return { ...prev, [ev.taskId]: [...cur, incoming] };
        });
        return;
      }
      if (ev.type === "task.attachment_added" && ev.taskId && ev.payload.attachment) {
        const att = ev.payload.attachment;
        setAttachmentsByTask((prev) => ({
          ...prev,
          [ev.taskId]: upsertById(prev[ev.taskId] ?? [], att)
        }));
        return;
      }
      if (ev.type === "task.attachment_deleted" && ev.taskId) {
        const removedId = typeof ev.payload.attachmentId === "string" ? ev.payload.attachmentId : null;
        setAttachmentsByTask((prev) => ({
          ...prev,
          [ev.taskId]: removedId ? (prev[ev.taskId] ?? []).filter((a) => a.id !== removedId) : []
        }));
        return;
      }
      if (ev.type === "node.upserted" && ev.payload.node) {
        const node = ev.payload.node;
        setNodes((prev) => upsertById(prev, node));
        return;
      }
      if ((ev.type === "project.created" || ev.type === "project.removed") && ev.payload.project) {
        const project = ev.payload.project;
        setProjects((prev) => upsertById(prev, project, true));
        if (ev.type === "project.removed" && Array.isArray(ev.payload.cancelledTaskIds)) {
          const cancelledSet = new Set(ev.payload.cancelledTaskIds.map(String));
          if (cancelledSet.size > 0) {
            setTasks(
              (prev) => prev.map(
                (t) => cancelledSet.has(t.id) ? { ...t, stage: "cancelled", paused: false, pausedAt: null, claimedByNodeId: null } : t
              )
            );
          }
        }
        return;
      }
      if (ev.payload.task && typeof ev.payload.task === "object") {
        const taskSnap = ev.payload.task;
        setTasks((prev) => upsertById(prev, taskSnap, true));
        if (ev.type === "task.stage_changed" && ev.payload.toStage === "developing") {
          setGatesByTask((prev) => ({ ...prev, [taskSnap.id]: void 0 }));
        }
        if (ev.type === "task.stopped_offline") triggerShake(taskSnap.id);
        return;
      }
      if ((ev.type === "task.run_registered" || ev.type === "task.run_completed" || ev.type === "task.run_rejected_stale_spec") && ev.taskId) {
        if (ev.payload.run && typeof ev.payload.run === "object") {
          const runSnap = ev.payload.run;
          setRunsByTask((prev) => ({
            ...prev,
            [ev.taskId]: upsertById(prev[ev.taskId] ?? [], runSnap)
          }));
        } else {
          scheduleTaskDetailLoad(ev.taskId);
        }
        return;
      }
      if (ev.type === "task.substep_created" && ev.taskId && ev.payload.substep) {
        const subSnap = ev.payload.substep;
        setSubstepsByTask((prev) => ({
          ...prev,
          [ev.taskId]: upsertById(prev[ev.taskId] ?? [], subSnap)
        }));
        return;
      }
      if ((ev.type === "task.substep_integrated" || ev.type === "task.substep_stale") && ev.taskId) {
        scheduleTaskDetailLoad(ev.taskId);
        return;
      }
      if (ev.type === "preview.registered" || ev.type === "preview.slept" || ev.type === "preview.stopped" || ev.type === "preview.orphan_reclaimed") {
        if (ev.payload.preview && typeof ev.payload.preview === "object") {
          const pvSnap = ev.payload.preview;
          setPreviews((prev) => upsertById(prev, pvSnap, true));
        } else {
          scheduleAuxRefresh();
        }
        return;
      }
      if (ev.type === "outbox.enqueued" || ev.type === "outbox.sent" || ev.type === "outbox.failed" || ev.type === "task.cleanup_pending" || ev.type === "task.finalized") {
        scheduleAuxRefresh();
        if (ev.taskId && ev.type === "task.finalized") {
          scheduleTaskDetailLoad(ev.taskId);
        }
        return;
      }
      if (ev.type === "task.preflight_checked" || ev.type === "merge_queue.updated") return;
      if (ev.type === "task.stopped_offline" && ev.taskId) triggerShake(ev.taskId);
      if (ev.taskId) {
        scheduleTaskDetailLoad(ev.taskId);
      }
    },
    [advanceCursor, scheduleAuxRefresh, scheduleTaskDetailLoad, triggerShake]
  );
  const syncDelta = (0, import_react3.useCallback)(async () => {
    try {
      let cursor = latestEventIdRef.current;
      for (let page = 0; page < 10; page += 1) {
        const res = await api.pollEvents(cursor);
        if (res.events.length === 0) break;
        for (const ev of res.events) {
          applyEvent(ev);
          if (ev.eventId > cursor) cursor = ev.eventId;
        }
        if (res.events.length < 200) break;
      }
    } catch {
    }
  }, [api, applyEvent]);
  const refreshAll = (0, import_react3.useCallback)(async () => {
    try {
      const startCursor = latestEventIdRef.current;
      const [nRes, pRes, tRes, pvRes, firstEvRes] = await Promise.all([
        api.listNodes(),
        api.listProjects(),
        api.listTasks(),
        api.listPreviews(),
        api.pollEvents(startCursor).catch(() => null)
      ]);
      setNodes(nRes.nodes);
      setProjects(pRes.projects);
      setTasks(tRes.tasks);
      setPreviews(pvRes.previews);
      if (firstEvRes) {
        const nextGates = {};
        let maxProcessedId = startCursor;
        let serverLatestId = firstEvRes.latestEventId;
        const consumeEvents = (events) => {
          let advanced = false;
          for (const ev of events) {
            if (ev.eventId > maxProcessedId) {
              maxProcessedId = ev.eventId;
              advanced = true;
            }
            if (ev.type === "task.gate_evaluated" && ev.taskId) {
              const p = ev.payload;
              nextGates[ev.taskId] = {
                passed: Boolean(p.passed),
                pathPolicyStatus: p.pathPolicyStatus === "blocked" || p.pathPolicyStatus === "needs_human_ack" ? p.pathPolicyStatus : "passed",
                violationCount: typeof p.violationCount === "number" ? p.violationCount : 0,
                artifactHash: typeof p.artifactHash === "string" ? p.artifactHash : null,
                violations: Array.isArray(p.violations) ? p.violations.map(String) : [],
                updatedAt: ev.createdAt
              };
            } else if (ev.type === "task.stage_changed" && ev.taskId && ev.payload.toStage === "developing") {
              nextGates[ev.taskId] = void 0;
            }
          }
          return advanced;
        };
        let lastPageLen = firstEvRes.events.length;
        let progressed = consumeEvents(firstEvRes.events);
        for (let page = 1; page < 250 && progressed && lastPageLen >= 200 && maxProcessedId < serverLatestId; page += 1) {
          const nextPage = await api.pollEvents(maxProcessedId).catch(() => null);
          if (!nextPage) break;
          if (nextPage.latestEventId > serverLatestId) {
            serverLatestId = nextPage.latestEventId;
          }
          lastPageLen = nextPage.events.length;
          if (lastPageLen === 0) break;
          progressed = consumeEvents(nextPage.events);
        }
        setGatesByTask((prev) => ({ ...prev, ...nextGates }));
        if (maxProcessedId > startCursor) {
          advanceCursor(maxProcessedId);
        }
      }
      setConnectionState("connected");
      setLoading(false);
    } catch {
      setConnectionState(
        typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "reconnecting"
      );
      setLoading(false);
    }
  }, [advanceCursor, api]);
  const flushOfflineQueue = (0, import_react3.useCallback)(async () => {
    if (flushingQueueRef.current) return;
    const items = offlineQueueRef.current;
    if (items.length === 0) return;
    flushingQueueRef.current = true;
    try {
      const remaining = [];
      let sentCount = 0;
      for (const item of items) {
        try {
          const res = await api.appendMessage(item.taskId, {
            senderKind: "human",
            senderId: "owner",
            senderSessionId: clientSessionId,
            targetRecipients: item.targetRecipients,
            replyToMessageId: item.replyToMessageId,
            content: item.content,
            attachments: item.attachments
          });
          sentCount += 1;
          setMessagesByTask((prev) => {
            const cur = prev[item.taskId] ?? [];
            if (cur.some((m) => m.id === res.message.id)) return prev;
            return { ...prev, [item.taskId]: [...cur, res.message] };
          });
        } catch {
          remaining.push(item);
        }
      }
      setOfflineQueue(remaining);
      if (sentCount > 0) showToast(`\u5DF2\u81EA\u52A8\u8865\u53D1 ${sentCount} \u6761\u79BB\u7EBF\u6682\u5B58\u7559\u8A00`, "ok");
    } finally {
      flushingQueueRef.current = false;
    }
  }, [api, clientSessionId, showToast]);
  (0, import_react3.useEffect)(() => {
    let disposed = false;
    const leaderCtrl = createSseLeaderController({
      apiPrefix: api.prefix,
      eventTypes: BOARD_SSE_EVENT_TYPES,
      getCursor: () => latestEventIdRef.current,
      onEvent: (ev) => {
        if (!disposed) applyEvent(ev);
      },
      onResyncRequired: () => {
        if (!disposed) void refreshAll();
      },
      onStateChange: (state) => {
        if (!disposed) setConnectionState(state);
      },
      onLeaderConnected: () => {
        if (disposed) return;
        void syncDelta();
        void flushOfflineQueue();
      }
    });
    void refreshAll().then(() => {
      if (!disposed) leaderCtrl.start();
      return refreshAux();
    });
    const onOnline = () => {
      if (disposed) return;
      setConnectionState("reconnecting");
      void syncDelta().then(() => {
        leaderCtrl.reconnect();
        return flushOfflineQueue();
      });
    };
    window.addEventListener("online", onOnline);
    return () => {
      disposed = true;
      leaderCtrl.stop();
      window.removeEventListener("online", onOnline);
    };
  }, [api.prefix, applyEvent, flushOfflineQueue, refreshAll, refreshAux, syncDelta]);
  const actions = useTaskBoardActions({
    api,
    clientSessionId,
    connectionState,
    tasks,
    specPromptsByTask,
    setNodes,
    setProjects,
    setTasks,
    setMessagesByTask,
    setAttachmentsByTask,
    setGatesByTask,
    setOfflineQueue,
    setSpecPromptsByTask,
    showToast,
    reportError,
    triggerCelebrate,
    triggerArrive,
    triggerShake,
    refreshAll,
    refreshAux,
    loadTaskDetail
  });
  return {
    ...actions,
    api,
    onJumpToDshSession,
    loading,
    connectionState,
    pageHidden,
    nodes,
    nodesById,
    projects,
    projectsById,
    tasks,
    previews,
    outbox,
    pendingCleanups,
    messagesByTask,
    attachmentsByTask,
    runsByTask,
    substepsByTask,
    gatesByTask,
    offlineQueue,
    specPromptsByTask,
    prefs,
    toast,
    celebrateKey,
    justArrivedTaskId,
    justShookTaskId,
    latestEventId,
    updatePrefs,
    showToast,
    triggerCelebrate,
    triggerShake,
    refreshAll,
    refreshAux,
    loadTaskDetail,
    flushOfflineQueue
  };
}

// src/client/components/desktop-board.tsx
var import_react12 = __toESM(require("react"), 1);

// src/client/components/desktop-drawer.tsx
var import_react9 = __toESM(require("react"), 1);

// src/client/components/attachment-uploader.tsx
var import_react4 = __toESM(require("react"), 1);
var MAX_CLIENT_FILE_BYTES = 10 * 1024 * 1024;
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function IconClip() {
  return /* @__PURE__ */ import_react4.default.createElement("svg", { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, /* @__PURE__ */ import_react4.default.createElement("path", { d: "M13.5 7.2 7.4 13.3a3.2 3.2 0 0 1-4.5-4.5L9.3 2.4a2.1 2.1 0 1 1 3 3L6.1 11.6a1 1 0 0 1-1.5-1.5l5.4-5.4" }));
}
function IconCamera() {
  return /* @__PURE__ */ import_react4.default.createElement("svg", { width: "13", height: "13", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, /* @__PURE__ */ import_react4.default.createElement("path", { d: "M2.2 5.2A1.5 1.5 0 0 1 3.7 3.7h1.4l1-1.4h3.8l1 1.4h1.4a1.5 1.5 0 0 1 1.5 1.5v6.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5V5.2Z" }), /* @__PURE__ */ import_react4.default.createElement("circle", { cx: "8", cy: "8.4", r: "2.3" }));
}
function AttachmentUploader({
  api,
  taskId,
  attachments = [],
  selectedIds,
  pendingFiles = [],
  disabled = false,
  compact = false,
  showCamera = true,
  onUploadFile,
  onRemoveAttachment,
  onPendingFilesChange
}) {
  const [uploadingName, setUploadingName] = (0, import_react4.useState)(null);
  const [inlineError, setInlineError] = (0, import_react4.useState)(null);
  const visibleAttachments = selectedIds ? attachments.filter((a) => selectedIds.includes(a.id)) : attachments;
  const handleFiles = async (fileList, inputEl) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    inputEl.value = "";
    setInlineError(null);
    if (!taskId && onPendingFilesChange) {
      const accepted = [];
      for (const f of files) {
        if (f.size > MAX_CLIENT_FILE_BYTES) {
          setInlineError(`ATTACHMENT_TOO_LARGE: \u300C${f.name}\u300D\u8D85\u8FC7 10 MiB \u4E0A\u9650`);
          continue;
        }
        accepted.push(f);
      }
      if (accepted.length > 0) {
        onPendingFilesChange([...pendingFiles, ...accepted].slice(0, 20));
      }
      return;
    }
    if (!onUploadFile) return;
    for (const file of files) {
      if (file.size > MAX_CLIENT_FILE_BYTES) {
        setInlineError(`ATTACHMENT_TOO_LARGE: \u300C${file.name}\u300D\u8D85\u8FC7 10 MiB \u4E0A\u9650`);
        continue;
      }
      setUploadingName(file.name);
      const res = await onUploadFile(file);
      if (res.error) {
        setInlineError(res.code ? `${res.code}: ${res.error}` : res.error);
      }
    }
    setUploadingName(null);
  };
  return /* @__PURE__ */ import_react4.default.createElement("div", { className: `tb-att-uploader${compact ? " is-compact" : ""}` }, /* @__PURE__ */ import_react4.default.createElement("div", { className: "tb-att-bar" }, /* @__PURE__ */ import_react4.default.createElement("label", { className: `tb-btn tb-btn-sm tb-btn-file${disabled || uploadingName ? " is-disabled" : ""}` }, /* @__PURE__ */ import_react4.default.createElement(IconClip, null), /* @__PURE__ */ import_react4.default.createElement("span", null, uploadingName ? `\u4E0A\u4F20\u4E2D ${uploadingName.slice(0, 14)}\u2026` : compact ? "\u9644\u4EF6" : "\u4E0A\u4F20\u56FE\u7247/\u6587\u672C"), /* @__PURE__ */ import_react4.default.createElement(
    "input",
    {
      type: "file",
      accept: "image/png,image/jpeg,image/webp,image/gif,text/plain,.txt,.log,.md",
      multiple: true,
      disabled: disabled || Boolean(uploadingName),
      onChange: (e) => void handleFiles(e.target.files, e.currentTarget)
    }
  )), showCamera ? /* @__PURE__ */ import_react4.default.createElement("label", { className: `tb-btn tb-btn-sm tb-btn-file${disabled || uploadingName ? " is-disabled" : ""}` }, /* @__PURE__ */ import_react4.default.createElement(IconCamera, null), /* @__PURE__ */ import_react4.default.createElement("span", null, "\u62CD\u7167"), /* @__PURE__ */ import_react4.default.createElement(
    "input",
    {
      type: "file",
      accept: "image/*",
      capture: "environment",
      disabled: disabled || Boolean(uploadingName),
      onChange: (e) => void handleFiles(e.target.files, e.currentTarget)
    }
  )) : null), inlineError ? /* @__PURE__ */ import_react4.default.createElement("div", { className: "tb-att-err", role: "alert" }, /* @__PURE__ */ import_react4.default.createElement("span", null, inlineError), /* @__PURE__ */ import_react4.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-att-err-x",
      "aria-label": "\u5173\u95ED\u9519\u8BEF\u63D0\u793A",
      onClick: () => setInlineError(null)
    },
    "\xD7"
  )) : null, taskId && visibleAttachments.length > 0 ? /* @__PURE__ */ import_react4.default.createElement("div", { className: "tb-att-gallery" }, visibleAttachments.map((att) => {
    const isImage = att.mimeType.startsWith("image/");
    const thumbUrl = api.getAttachmentUrl(taskId, att.id, "thumb");
    const rawUrl = api.getAttachmentUrl(taskId, att.id, "raw");
    return /* @__PURE__ */ import_react4.default.createElement("div", { key: att.id, className: "tb-att-item" }, isImage ? /* @__PURE__ */ import_react4.default.createElement(
      "a",
      {
        href: rawUrl,
        target: "_blank",
        rel: "noopener noreferrer",
        className: "tb-att-thumb-link",
        title: `${att.originalName} (${formatBytes(att.sizeBytes)})`
      },
      /* @__PURE__ */ import_react4.default.createElement("img", { src: thumbUrl, alt: att.originalName, className: "tb-att-thumb", loading: "lazy" })
    ) : /* @__PURE__ */ import_react4.default.createElement(
      "a",
      {
        href: rawUrl,
        target: "_blank",
        rel: "noopener noreferrer",
        className: "tb-att-file-link",
        title: att.originalName
      },
      /* @__PURE__ */ import_react4.default.createElement("span", { className: "tb-att-file-name" }, att.originalName),
      /* @__PURE__ */ import_react4.default.createElement("span", { className: "tb-att-file-sz" }, formatBytes(att.sizeBytes))
    ), onRemoveAttachment && att.state === "staged" ? /* @__PURE__ */ import_react4.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-att-rm",
        "aria-label": `\u79FB\u9664 ${att.originalName}`,
        onClick: () => void onRemoveAttachment(att.id)
      },
      "\xD7"
    ) : null);
  })) : null, !taskId && pendingFiles.length > 0 ? /* @__PURE__ */ import_react4.default.createElement("div", { className: "tb-file-chips" }, pendingFiles.map((file, idx) => /* @__PURE__ */ import_react4.default.createElement("span", { key: `${file.name}_${file.size}_${idx}`, className: "tb-attach" }, file.name, " (", formatBytes(file.size), ")", " ", onPendingFilesChange ? /* @__PURE__ */ import_react4.default.createElement(
    "button",
    {
      type: "button",
      onClick: () => onPendingFilesChange(pendingFiles.filter((_, i) => i !== idx))
    },
    "\xD7"
  ) : null))) : null);
}

// src/client/components/chat-stream.tsx
var import_react5 = __toESM(require("react"), 1);
function ChatStream({
  task,
  api,
  messages,
  attachments = [],
  offlineMessages,
  specPrompts,
  nodes,
  nodesById,
  connectionState,
  compact = false,
  onUploadAttachment,
  onDeleteAttachment,
  onSend,
  onResolveSpecPrompt,
  onOpenSession,
  onCreateTaskFromText,
  onToast
}) {
  const [draft, setDraft] = (0, import_react5.useState)("");
  const [mentionOpen, setMentionOpen] = (0, import_react5.useState)(false);
  const [selectedTargets, setSelectedTargets] = (0, import_react5.useState)([]);
  const [stagedAttIds, setStagedAttIds] = (0, import_react5.useState)([]);
  const [showAttachTray, setShowAttachTray] = (0, import_react5.useState)(false);
  const [replyTo, setReplyTo] = (0, import_react5.useState)(null);
  const [expandedIds, setExpandedIds] = (0, import_react5.useState)({});
  const [menu, setMenu] = (0, import_react5.useState)(null);
  const [multiMode, setMultiMode] = (0, import_react5.useState)(false);
  const [multiSelected, setMultiSelected] = (0, import_react5.useState)({});
  const [speakingId, setSpeakingId] = (0, import_react5.useState)(null);
  const [sending, setSending] = (0, import_react5.useState)(false);
  const composingRef = (0, import_react5.useRef)(false);
  const longPressRef = (0, import_react5.useRef)(null);
  const feedRef = (0, import_react5.useRef)(null);
  const rootRef = (0, import_react5.useRef)(null);
  const msgById = (0, import_react5.useMemo)(() => {
    const map = {};
    for (const m of messages) map[m.id] = m;
    return map;
  }, [messages]);
  const attById = (0, import_react5.useMemo)(() => {
    const map = {};
    for (const a of attachments) map[a.id] = a;
    return map;
  }, [attachments]);
  (0, import_react5.useEffect)(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, offlineMessages.length, specPrompts.length, task.id]);
  (0, import_react5.useEffect)(() => {
    setMenu(null);
    setMultiMode(false);
    setMultiSelected({});
    setReplyTo(null);
    setStagedAttIds([]);
    setShowAttachTray(false);
  }, [task.id]);
  const mentionCandidates = (0, import_react5.useMemo)(
    () => [
      { id: "all", name: "\u6240\u6709\u4EBA", role: "\u5E7F\u64AD\u7ED9\u672C\u4EFB\u52A1\u5168\u90E8\u534F\u4F5C\u8282\u70B9" },
      ...nodes.map((n) => ({
        id: n.id,
        name: n.displayName,
        role: n.kind === "dsh_local" ? "\u672C\u673A DSH \u4F1A\u8BDD" : "\u5916\u90E8\u534F\u4F5C\u8282\u70B9"
      }))
    ],
    [nodes]
  );
  const handleDraftChange = (val) => {
    setDraft(val);
    if (!composingRef.current && val.endsWith("@")) {
      setMentionOpen(true);
    } else if (!val.includes("@")) {
      setMentionOpen(false);
    }
  };
  const pickMention = (id, name2) => {
    setSelectedTargets((prev) => id === "all" ? ["all"] : Array.from(/* @__PURE__ */ new Set([...prev.filter((t) => t !== "all"), id])));
    setDraft((prev) => prev.endsWith("@") ? `${prev}${name2} ` : `${prev}@${name2} `);
    setMentionOpen(false);
  };
  const submitDraft = async () => {
    const trimmed = draft.trim();
    if (!trimmed && stagedAttIds.length === 0 || sending) return;
    setSending(true);
    try {
      const ok = await onSend(trimmed || `[\u9644\u4EF6 \xD7${stagedAttIds.length}]`, {
        targetRecipients: selectedTargets,
        replyToMessageId: replyTo?.id ?? null,
        attachments: stagedAttIds
      });
      if (ok) {
        setDraft("");
        setSelectedTargets([]);
        setStagedAttIds([]);
        setShowAttachTray(false);
        setReplyTo(null);
        setMentionOpen(false);
      }
    } finally {
      setSending(false);
    }
  };
  const openMenuAt = (msg, clientX, clientY) => {
    const hostRect = rootRef.current?.getBoundingClientRect();
    const relX = hostRect ? clientX - hostRect.left : clientX;
    const relY = hostRect ? clientY - hostRect.top : clientY;
    const maxW = hostRect ? Math.max(20, hostRect.width - 266) : 20;
    const maxH = hostRect ? Math.max(20, hostRect.height - 138) : 20;
    setMenu({
      msg,
      x: Math.max(8, Math.min(relX - 110, maxW)),
      y: Math.max(8, Math.min(relY - 12, maxH))
    });
  };
  const speakMessage = (msg) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      onToast("\u5F53\u524D\u6D4F\u89C8\u5668\u4E0D\u652F\u6301\u6717\u8BFB", "warn");
      return;
    }
    if (speakingId === msg.id) {
      window.speechSynthesis.cancel();
      setSpeakingId(null);
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(msg.content);
    utter.lang = "zh-CN";
    utter.onend = () => setSpeakingId(null);
    utter.onerror = () => setSpeakingId(null);
    setSpeakingId(msg.id);
    window.speechSynthesis.speak(utter);
  };
  const copyTextFallback = (text) => {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    try {
      ta.select();
      return document.execCommand("copy");
    } finally {
      document.body.removeChild(ta);
    }
  };
  const copyText = async (text) => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        onToast("\u5DF2\u590D\u5236\u5185\u5BB9", "ok");
        return;
      }
      if (copyTextFallback(text)) {
        onToast("\u5DF2\u590D\u5236\u5185\u5BB9", "ok");
        return;
      }
      onToast("\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u9009\u4E2D", "warn");
    } catch {
      try {
        if (copyTextFallback(text)) {
          onToast("\u5DF2\u590D\u5236\u5185\u5BB9", "ok");
          return;
        }
      } catch {
      }
      onToast("\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u9009\u4E2D", "warn");
    }
  };
  const selectedMultiMessages = (0, import_react5.useMemo)(
    () => messages.filter((m) => multiSelected[m.id]),
    [messages, multiSelected]
  );
  const renderMessageRow = (msg) => {
    if (msg.senderKind === "system") {
      return /* @__PURE__ */ import_react5.default.createElement("div", { key: msg.id, className: "tb-chat-sys" }, msg.content, " \xB7 ", formatShortTime(msg.createdAt));
    }
    const isMe = msg.senderKind === "human";
    const avatar = mapSessionAvatar(msg.senderKind, msg.senderId, msg.senderSessionId, nodesById);
    const { summary, detail, isLong } = splitMessageSummary(msg.content);
    const expanded = Boolean(expandedIds[msg.id]);
    const quoted = msg.replyToMessageId ? msgById[msg.replyToMessageId] : void 0;
    const targetLabel = msg.targetRecipients.length > 0 ? msg.targetRecipients.map((id) => id === "all" ? "@\u6240\u6709\u4EBA" : `@${nodesById[id]?.displayName ?? id}`).join(" ") : "";
    const isChecked = Boolean(multiSelected[msg.id]);
    return /* @__PURE__ */ import_react5.default.createElement(
      "div",
      {
        key: msg.id,
        className: `tb-msg-row-wrap${multiMode ? " is-selectable" : ""}`,
        onClick: multiMode ? () => setMultiSelected((prev) => ({ ...prev, [msg.id]: !prev[msg.id] })) : void 0
      },
      multiMode ? /* @__PURE__ */ import_react5.default.createElement("span", { className: `tb-multi-chk${isChecked ? " checked" : ""}` }, isChecked ? /* @__PURE__ */ import_react5.default.createElement(CheckSvg, null) : null) : null,
      /* @__PURE__ */ import_react5.default.createElement("div", { className: `tb-msg${isMe ? " me" : ""}`, "data-msg-id": msg.id }, /* @__PURE__ */ import_react5.default.createElement(
        AvatarSquare,
        {
          info: avatar,
          clickable: !isMe,
          onClick: () => onOpenSession(msg.senderSessionId ?? null)
        }
      ), /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-msg-col" }, !isMe ? /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-msg-name" }, avatar.label, msg.senderSessionId ? ` \xB7 #${msg.senderSessionId.slice(-6)}` : "", " \xB7", " ", formatShortTime(msg.createdAt)) : null, /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-bubble-wrap" }, /* @__PURE__ */ import_react5.default.createElement(
        "div",
        {
          className: "tb-bubble",
          onContextMenu: (e) => {
            e.preventDefault();
            openMenuAt(msg, e.clientX, e.clientY);
          },
          onPointerDown: (e) => {
            if (e.pointerType !== "touch" || multiMode) return;
            const cx = e.clientX;
            const cy = e.clientY;
            longPressRef.current = window.setTimeout(() => {
              openMenuAt(msg, cx, cy);
            }, 480);
          },
          onPointerUp: () => {
            if (longPressRef.current !== null) {
              window.clearTimeout(longPressRef.current);
              longPressRef.current = null;
            }
          },
          onPointerCancel: () => {
            if (longPressRef.current !== null) {
              window.clearTimeout(longPressRef.current);
              longPressRef.current = null;
            }
          }
        },
        summary ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-msg-sum" }, summary) : null,
        /* @__PURE__ */ import_react5.default.createElement(
          "div",
          {
            className: `tb-msg-detail${isLong && !expanded ? " clamped" : ""}`,
            style: isLong && !expanded ? { maxHeight: "78px" } : void 0
          },
          detail
        ),
        msg.attachments.length > 0 ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-att-gallery", style: { marginTop: 6 } }, msg.attachments.map((attRef, idx) => {
          const rec = attById[attRef];
          if (rec && rec.mimeType.startsWith("image/")) {
            return /* @__PURE__ */ import_react5.default.createElement(
              "a",
              {
                key: `${msg.id}_a_${idx}`,
                href: api.getAttachmentUrl(task.id, rec.id, "raw"),
                target: "_blank",
                rel: "noopener noreferrer",
                className: "tb-att-thumb-link",
                title: rec.originalName
              },
              /* @__PURE__ */ import_react5.default.createElement(
                "img",
                {
                  src: api.getAttachmentUrl(task.id, rec.id, "thumb"),
                  alt: rec.originalName,
                  className: "tb-att-thumb",
                  loading: "lazy"
                }
              )
            );
          }
          if (rec) {
            return /* @__PURE__ */ import_react5.default.createElement(
              "a",
              {
                key: `${msg.id}_a_${idx}`,
                href: api.getAttachmentUrl(task.id, rec.id, "raw"),
                target: "_blank",
                rel: "noopener noreferrer",
                className: "tb-attach"
              },
              rec.originalName
            );
          }
          return /* @__PURE__ */ import_react5.default.createElement("span", { key: `${msg.id}_a_${idx}`, className: "tb-attach" }, attRef);
        })) : null,
        isLong ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-bubble-foot" }, /* @__PURE__ */ import_react5.default.createElement(
          "button",
          {
            type: "button",
            className: "tb-expand-link",
            onClick: (e) => {
              e.stopPropagation();
              setExpandedIds((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }));
            }
          },
          expanded ? "\u6536\u8D77" : "\u5C55\u5F00\u5168\u6587"
        )) : null
      ), !multiMode ? /* @__PURE__ */ import_react5.default.createElement(
        "button",
        {
          type: "button",
          className: "tb-bubble-more",
          "aria-label": "\u6D88\u606F\u64CD\u4F5C",
          onClick: (e) => {
            e.stopPropagation();
            openMenuAt(msg, e.clientX, e.clientY);
          }
        },
        /* @__PURE__ */ import_react5.default.createElement(IconMore, { size: 13 })
      ) : null), quoted ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-quote-ref" }, /* @__PURE__ */ import_react5.default.createElement("strong", null, quoted.senderKind === "human" ? "\u6211" : nodesById[quoted.senderId]?.displayName ?? quoted.senderId, "\uFF1A"), /* @__PURE__ */ import_react5.default.createElement("span", null, quoted.content)) : null, isMe ? /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-msg-route" }, targetLabel ? `${targetLabel} \xB7 ` : "", formatShortTime(msg.createdAt)) : null))
    );
  };
  return /* @__PURE__ */ import_react5.default.createElement(
    "div",
    {
      ref: rootRef,
      className: compact ? "tb-drawer-chat tb-m-wx-menu-host" : "tb-m-view tb-m-wx-menu-host"
    },
    multiMode ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-multi-strip" }, /* @__PURE__ */ import_react5.default.createElement("span", null, "\u5DF2\u9009 ", selectedMultiMessages.length, " \u6761"), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-sm tb-btn-ghost",
        onClick: () => {
          setMultiMode(false);
          setMultiSelected({});
        }
      },
      "\u53D6\u6D88"
    )) : null,
    /* @__PURE__ */ import_react5.default.createElement("div", { ref: feedRef, className: "tb-room-feed" }, messages.length === 0 && offlineMessages.length === 0 ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-chat-hint" }, "\u6682\u65E0\u534F\u4F5C\u5BF9\u8BDD\uFF0C\u53D1\u53E5\u8BDD\u6216 @\u534F\u4F5C\u8282\u70B9 \u5F00\u59CB\u6C9F\u901A") : null, messages.map(renderMessageRow), offlineMessages.map((q) => /* @__PURE__ */ import_react5.default.createElement("div", { key: q.localId, className: "tb-msg me" }, /* @__PURE__ */ import_react5.default.createElement(AvatarSquare, { info: { label: "\u6211", glyph: "\u6211", toneCls: "is-me", sessionKey: "human" } }), /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-msg-col" }, /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-bubble" }, /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-msg-detail" }, q.content)), /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-offline-badge" }, "\u5F85\u53D1\u9001 \xB7 \u91CD\u8FDE\u540E\u81EA\u52A8\u53D1\u51FA")))), specPrompts.map((sp) => /* @__PURE__ */ import_react5.default.createElement(
      "div",
      {
        key: sp.localId,
        className: `tb-intent-card${sp.resolved ? " is-resolved" : ""}`
      },
      /* @__PURE__ */ import_react5.default.createElement("span", null, sp.resolved === "bumped" ? "\u5DF2\u5347\u7248\u6539\u9700\u6C42\u5E76\u4F5C\u5E9F\u65E7\u8FD0\u884C\u3002" : sp.resolved === "supplement" ? "\u5DF2\u6309\u8865\u5145\u8BF4\u660E\u5904\u7406\uFF0C\u7EE7\u7EED\u5F53\u524D\u6267\u884C\u3002" : "\u68C0\u6D4B\u5230\u4F60\u53EF\u80FD\u60F3\u4FEE\u6539\u5DF2\u9501\u5B9A\u7684\u9700\u6C42\uFF0C\u662F\u5426\u4F5C\u5E9F\u65E7\u7248\u672C\u8FDB\u5EA6\u5E76\u5347\u7248\uFF1F"),
      !sp.resolved ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-intent-card-btns" }, /* @__PURE__ */ import_react5.default.createElement(
        "button",
        {
          type: "button",
          className: "tb-btn tb-btn-sm tb-btn-primary",
          disabled: connectionState !== "connected",
          onClick: () => void onResolveSpecPrompt(sp.localId, "bump")
        },
        "\u4F5C\u5E9F\u5E76\u6539\u9700\u6C42"
      ), /* @__PURE__ */ import_react5.default.createElement(
        "button",
        {
          type: "button",
          className: "tb-btn tb-btn-sm",
          onClick: () => void onResolveSpecPrompt(sp.localId, "supplement")
        },
        "\u53EA\u662F\u8865\u5145\uFF0C\u7EE7\u7EED\u505A"
      )) : null
    ))),
    menu ? /* @__PURE__ */ import_react5.default.createElement(import_react5.default.Fragment, null, /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-wx-pop-backdrop", onClick: () => setMenu(null) }), /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-wx-pop", style: { left: `${menu.x}px`, top: `${menu.y}px` } }, /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        onClick: () => {
          setReplyTo(menu.msg);
          setMenu(null);
        }
      },
      "\u5F15\u7528"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        disabled: menu.msg.senderKind === "human",
        onClick: () => {
          const name2 = nodesById[menu.msg.senderId]?.displayName ?? menu.msg.senderId;
          pickMention(menu.msg.senderId, name2);
          setMenu(null);
        }
      },
      "\u8FFD\u95EETA"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        disabled: menu.msg.senderKind === "human",
        onClick: () => {
          onOpenSession(menu.msg.senderSessionId ?? null);
          setMenu(null);
        }
      },
      "\u6267\u884C\u8FC7\u7A0B"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        onClick: () => {
          speakMessage(menu.msg);
          setMenu(null);
        }
      },
      speakingId === menu.msg.id ? "\u505C\u6B62" : "\u6717\u8BFB"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        onClick: () => {
          void copyText(menu.msg.content);
          setMenu(null);
        }
      },
      "\u590D\u5236"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        onClick: () => {
          setDraft(`\u8F6C\u53D1\uFF1A\u300C${menu.msg.content.slice(0, 60)}\u300D`);
          setMentionOpen(true);
          setMenu(null);
        }
      },
      "\u8F6C\u7ED9AI"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        onClick: () => {
          onCreateTaskFromText(menu.msg.content.slice(0, 120));
          setMenu(null);
        }
      },
      "\u5EFA\u65B0\u4EFB\u52A1"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-wx-pop-btn",
        onClick: () => {
          setMultiMode(true);
          setMultiSelected({ [menu.msg.id]: true });
          setMenu(null);
        }
      },
      "\u591A\u9009"
    ))) : null,
    multiMode ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-multi-bar" }, /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-multi-act",
        disabled: selectedMultiMessages.length === 0,
        onClick: () => {
          const merged = selectedMultiMessages.map((m) => `> ${m.content}`).join("\n");
          setDraft(`\u8BF7\u7EFC\u5408\u4EE5\u4E0B\u4FE1\u606F\uFF1A
${merged}`);
          setMultiMode(false);
          setMultiSelected({});
          setMentionOpen(true);
        }
      },
      "\u8F6C\u53D1\u7ED9 AI"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-multi-act",
        disabled: selectedMultiMessages.length === 0,
        onClick: () => {
          onToast(`\u5DF2\u6807\u8BB0 ${selectedMultiMessages.length} \u6761\u8FDB\u5165\u8BB0\u5FC6\u5E93\u5F52\u6863`, "ok");
          setMultiMode(false);
          setMultiSelected({});
        }
      },
      "\u5B58\u8FDB\u8BB0\u5FC6\u5E93"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-multi-act",
        disabled: selectedMultiMessages.length === 0,
        onClick: () => {
          onCreateTaskFromText(selectedMultiMessages.map((m) => m.content).join("\n").slice(0, 200));
          setMultiMode(false);
          setMultiSelected({});
        }
      },
      "\u5EFA\u65B0\u4EFB\u52A1"
    )) : /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-composer-wrap" }, mentionOpen ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-mention-pop" }, /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-mention-pop-title" }, "\u9009\u62E9\u8981\u901A\u77E5\u7684\u534F\u4F5C\u5BF9\u8C61"), mentionCandidates.map((cand) => /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        key: cand.id,
        type: "button",
        className: "tb-mention-opt",
        onClick: () => pickMention(cand.id, cand.name)
      },
      /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-mention-opt-main" }, /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-mention-opt-name" }, "@", cand.name), /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-mention-opt-role" }, cand.role))
    ))) : null, replyTo ? /* @__PURE__ */ import_react5.default.createElement("div", { className: "tb-quote-draft" }, /* @__PURE__ */ import_react5.default.createElement("span", { className: "tb-quote-draft-txt" }, /* @__PURE__ */ import_react5.default.createElement("strong", null, "\u5F15\u7528\uFF1A"), replyTo.content), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-quote-draft-x",
        "aria-label": "\u53D6\u6D88\u5F15\u7528",
        onClick: () => setReplyTo(null)
      },
      "\xD7"
    )) : null, showAttachTray || stagedAttIds.length > 0 ? /* @__PURE__ */ import_react5.default.createElement(
      AttachmentUploader,
      {
        api,
        taskId: task.id,
        attachments,
        selectedIds: stagedAttIds,
        compact: true,
        disabled: connectionState !== "connected",
        onUploadFile: onUploadAttachment ? async (file) => {
          const res = await onUploadAttachment(file);
          if (res.attachment) {
            setStagedAttIds((prev) => Array.from(/* @__PURE__ */ new Set([...prev, res.attachment.id])));
          }
          return res;
        } : void 0,
        onRemoveAttachment: onDeleteAttachment ? async (attId) => {
          const removed = await onDeleteAttachment(attId);
          if (removed) setStagedAttIds((prev) => prev.filter((id) => id !== attId));
          return removed;
        } : void 0
      }
    ) : null, /* @__PURE__ */ import_react5.default.createElement("div", { className: `tb-composer${draft.trim() || stagedAttIds.length > 0 ? " has-text" : ""}` }, /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-icon-round",
        title: "@\u6307\u5B9A\u534F\u4F5C\u5BF9\u8C61",
        "aria-label": "@\u6307\u5B9A\u534F\u4F5C\u5BF9\u8C61",
        onClick: () => setMentionOpen((v) => !v)
      },
      "@"
    ), /* @__PURE__ */ import_react5.default.createElement(
      "input",
      {
        type: "text",
        className: "tb-room-input",
        value: draft,
        placeholder: connectionState === "connected" ? "\u53D1\u6D88\u606F\u3001\u4F20\u56FE\u6216 @\u6307\u5B9A\u534F\u4F5C\u8282\u70B9\u2026" : "\u65AD\u7F51\u4E2D\uFF1A\u6D88\u606F\u5C06\u6682\u5B58\u672C\u5730\uFF0C\u91CD\u8FDE\u540E\u53D1\u9001",
        onChange: (e) => handleDraftChange(e.target.value),
        onCompositionStart: () => {
          composingRef.current = true;
        },
        onCompositionEnd: () => {
          composingRef.current = false;
        },
        onKeyDown: (e) => {
          const isComposing = composingRef.current || Boolean(e.nativeEvent.isComposing) || e.key === "Process";
          if (e.key === "Enter" && !e.shiftKey && !isComposing) {
            e.preventDefault();
            void submitDraft();
          }
        }
      }
    ), /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-send-round tb-comp-send",
        disabled: sending,
        onClick: () => void submitDraft()
      },
      "\u53D1\u9001"
    ), !draft.trim() && stagedAttIds.length === 0 ? /* @__PURE__ */ import_react5.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-icon-round tb-comp-plus",
        title: "\u4E0A\u4F20\u56FE\u7247\u6216\u6587\u672C\u9644\u4EF6",
        "aria-label": "\u4E0A\u4F20\u56FE\u7247\u6216\u6587\u672C\u9644\u4EF6",
        onClick: () => setShowAttachTray((v) => !v)
      },
      "+"
    ) : null))
  );
}

// src/client/components/portal.tsx
var import_react6 = __toESM(require("react"), 1);
var import_react_dom = require("react-dom");
function TbPortal({
  children,
  reducedMotion = false
}) {
  if (typeof document === "undefined" || !document.body) {
    return /* @__PURE__ */ import_react6.default.createElement(import_react6.default.Fragment, null, children);
  }
  const cls = reducedMotion ? "tb-root tb-portal-host reduced-motion" : "tb-root tb-portal-host";
  return (0, import_react_dom.createPortal)(/* @__PURE__ */ import_react6.default.createElement("div", { className: cls }, children), document.body);
}

// src/client/components/preview-runner-card.tsx
var import_react7 = __toESM(require("react"), 1);
function PreviewRunnerCard({ previews, board, offline }) {
  const [runnerInputs, setRunnerInputs] = (0, import_react7.useState)({});
  const [runnerOut, setRunnerOut] = (0, import_react7.useState)({});
  if (previews.length === 0) return null;
  const openRealPreview = async (previewId) => {
    if (offline) {
      board.showToast("\u65AD\u7F51\u4E2D\uFF0C\u65E0\u6CD5\u6253\u5F00\u5B9E\u65F6\u9884\u89C8", "warn");
      return;
    }
    try {
      const res = await board.api.issuePreviewAccess(previewId);
      const safe = safeExternalUrl(res.access.url);
      if (!safe) {
        board.showToast("\u9884\u89C8\u5730\u5740\u65E0\u6548", "danger");
        return;
      }
      window.open(safe, "_blank", "noopener,noreferrer");
    } catch {
      board.showToast("\u83B7\u53D6\u5B89\u5168\u9884\u89C8\u4EE4\u724C\u5931\u8D25", "danger");
    }
  };
  const runCli = async (preview) => {
    if (offline) {
      board.showToast("\u65AD\u7F51\u4E2D\uFF0C\u65E0\u6CD5\u8FD0\u884C\u672C\u673A\u5DE5\u5177", "warn");
      return;
    }
    const vals = runnerInputs[preview.id] ?? {};
    try {
      const res = await board.api.runCliPreview(preview.id, vals);
      const txt = [
        `exit=${res.result.exitCode ?? "null"} \xB7 ${res.result.durationMs}ms${res.result.timedOut ? " \xB7 \u8D85\u65F6" : ""}`,
        res.result.stdout ? `STDOUT:
${res.result.stdout}` : "",
        res.result.stderr ? `STDERR:
${res.result.stderr}` : ""
      ].filter(Boolean).join("\n");
      setRunnerOut((prev) => ({ ...prev, [preview.id]: txt }));
    } catch (err) {
      board.showToast(err instanceof Error ? err.message : "\u8FD0\u884C\u5931\u8D25", "danger");
    }
  };
  return /* @__PURE__ */ import_react7.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react7.default.createElement("div", { className: "tb-sec-label" }, "\u5B89\u5168\u6C99\u7BB1\u9884\u89C8\u4E0E\u4EA4\u4ED8\u7269\uFF08\u65E0\u70ED\u66F4\u65B0 \xB7 \u65B0\u6807\u7B7E\u9875\u6253\u5F00\uFF09"), previews.map((pv) => {
    const access = board.api.resolvePreviewAccessUrl(pv);
    return /* @__PURE__ */ import_react7.default.createElement("div", { key: pv.id, className: "tb-deliv-card" }, /* @__PURE__ */ import_react7.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react7.default.createElement("span", { className: "tb-pill" }, pv.kind, " \xB7 ", access.banner), pv.kind !== "cli_or_api" ? /* @__PURE__ */ import_react7.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-sm tb-btn-primary",
        disabled: offline,
        onClick: () => void openRealPreview(pv.id)
      },
      "\u65B0\u6807\u7B7E\u9875\u6253\u5F00\u9884\u89C8"
    ) : null), pv.kind === "cli_or_api" && pv.runnerSchema ? /* @__PURE__ */ import_react7.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react7.default.createElement("div", { className: "tb-runner-grid" }, pv.runnerSchema.fields.map((field) => {
      const cur = runnerInputs[pv.id]?.[field.name] ?? field.defaultValue ?? "";
      if (field.type === "boolean") {
        return /* @__PURE__ */ import_react7.default.createElement("label", { key: field.name, className: "tb-runner-toggle" }, /* @__PURE__ */ import_react7.default.createElement("span", null, field.label), /* @__PURE__ */ import_react7.default.createElement(
          "input",
          {
            type: "checkbox",
            checked: Boolean(cur),
            onChange: (e) => setRunnerInputs((prev) => ({
              ...prev,
              [pv.id]: { ...prev[pv.id] ?? {}, [field.name]: e.target.checked }
            }))
          }
        ));
      }
      if (field.type === "select") {
        return /* @__PURE__ */ import_react7.default.createElement("div", { key: field.name }, /* @__PURE__ */ import_react7.default.createElement("label", { className: "tb-label" }, field.label), /* @__PURE__ */ import_react7.default.createElement(
          "select",
          {
            className: "tb-select",
            value: String(cur),
            onChange: (e) => setRunnerInputs((prev) => ({
              ...prev,
              [pv.id]: { ...prev[pv.id] ?? {}, [field.name]: e.target.value }
            }))
          },
          (field.options ?? []).map((opt) => /* @__PURE__ */ import_react7.default.createElement("option", { key: opt, value: opt }, opt))
        ));
      }
      return /* @__PURE__ */ import_react7.default.createElement("div", { key: field.name }, /* @__PURE__ */ import_react7.default.createElement("label", { className: "tb-label" }, field.label), /* @__PURE__ */ import_react7.default.createElement(
        "input",
        {
          type: field.type === "number" ? "number" : "text",
          className: "tb-input",
          value: String(cur),
          onChange: (e) => setRunnerInputs((prev) => ({
            ...prev,
            [pv.id]: {
              ...prev[pv.id] ?? {},
              [field.name]: field.type === "number" ? Number(e.target.value) : e.target.value
            }
          }))
        }
      ));
    })), /* @__PURE__ */ import_react7.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-sm tb-btn-primary",
        disabled: offline,
        onClick: () => void runCli(pv)
      },
      "\u8FD0\u884C ",
      pv.runnerSchema.title
    ), runnerOut[pv.id] ? /* @__PURE__ */ import_react7.default.createElement("pre", { className: "tb-mono" }, runnerOut[pv.id]) : null) : null);
  }));
}

// src/client/components/testing-verdict-panel.tsx
var import_react8 = __toESM(require("react"), 1);
function TestingVerdictPanel({
  task,
  board,
  offline,
  variant,
  onApprovePreflight
}) {
  const [items, setItems] = (0, import_react8.useState)(task.acceptanceItems);
  const [reworkNote, setReworkNote] = (0, import_react8.useState)("");
  const [stagedAttIds, setStagedAttIds] = (0, import_react8.useState)([]);
  (0, import_react8.useEffect)(() => {
    setItems(task.acceptanceItems);
    setReworkNote("");
    setStagedAttIds([]);
  }, [task.id, task.specVersion]);
  (0, import_react8.useEffect)(() => {
    setItems(task.acceptanceItems);
  }, [task.acceptanceItems]);
  const hasIssueItem = items.some((i) => i.status === "issue");
  const taskAttachments = board.attachmentsByTask[task.id] ?? [];
  const patchItem = (idx, patch) => {
    setItems((prev) => prev.map((item, i) => i === idx ? { ...item, ...patch } : item));
  };
  const handleVerdict = async (verdict) => {
    const ok = await board.submitTestingVerdict({
      task,
      verdict,
      items,
      note: reworkNote.trim() || void 0,
      attachments: stagedAttIds
    });
    if (ok) {
      setReworkNote("");
      setStagedAttIds([]);
    }
  };
  const isMobile = variant === "mobile";
  return /* @__PURE__ */ import_react8.default.createElement("div", { className: isMobile ? "tb-m-work-card" : "tb-block" }, /* @__PURE__ */ import_react8.default.createElement("div", { className: "tb-sec-label" }, "\u5BF9\u7167\u4F60\u63D0\u7684\u8981\u6C42\uFF08\u53D1\u73B0\u4E0D\u5BF9\u518D\u6807\u51FA\u6765\uFF09"), /* @__PURE__ */ import_react8.default.createElement("div", { className: "tb-checks" }, items.map((item, idx) => /* @__PURE__ */ import_react8.default.createElement("div", { key: item.id, className: "tb-check-row" }, /* @__PURE__ */ import_react8.default.createElement("div", { className: "tb-check-top" }, /* @__PURE__ */ import_react8.default.createElement("span", { className: "tb-check-text" }, item.frozen ? "[\u5FC5\u4FDD] " : "", item.label), /* @__PURE__ */ import_react8.default.createElement("div", { className: "tb-check-btns" }, /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-seg-btn${item.status === "passed" ? " is-pass" : ""}`,
      onClick: () => patchItem(idx, { status: item.status === "passed" ? "pending" : "passed" })
    },
    /* @__PURE__ */ import_react8.default.createElement(CheckSvg, { animate: item.status === "passed" }),
    isMobile ? null : " \u5BF9\u5F97\u4E0A"
  ), /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-seg-btn${item.status === "issue" ? " is-fail" : ""}`,
      onClick: () => patchItem(idx, { status: item.status === "issue" ? "pending" : "issue" })
    },
    isMobile ? "\u4E0D\u5BF9" : "\u6709\u95EE\u9898"
  ))), item.status === "issue" ? /* @__PURE__ */ import_react8.default.createElement(
    "input",
    {
      className: "tb-input",
      value: item.note ?? "",
      placeholder: isMobile ? "\u5907\u6CE8\u95EE\u9898\u7EC6\u8282\u2026" : "\u5199\u660E\u54EA\u5904\u4E0D\u5BF9\uFF0C\u9000\u56DE\u65F6\u5C06\u5B8C\u6574\u5E26\u5165\u8FD4\u5DE5\u4E0A\u4E0B\u6587",
      onChange: (e) => patchItem(idx, { note: e.target.value })
    }
  ) : null))), /* @__PURE__ */ import_react8.default.createElement(
    "textarea",
    {
      className: "tb-textarea",
      value: reworkNote,
      placeholder: isMobile ? "\u8865\u5145\u6587\u5B57\uFF08\u9000\u56DE\u65F6\u5168\u91CF\u5E26\u5165\u5BF9\u8BDD\u6D41\uFF09" : "\u8865\u5145\u8BF4\u660E\uFF08\u53EF\u9009\uFF1B\u9000\u56DE\u91CD\u6539\u65F6\u4F1A\u8FDE\u540C\u95EE\u9898\u5907\u6CE8\u4E0E\u771F\u5B9E\u9644\u4EF6\u5199\u5165\u5BF9\u8BDD\u6D41\uFF09",
      onChange: (e) => setReworkNote(e.target.value)
    }
  ), /* @__PURE__ */ import_react8.default.createElement(
    AttachmentUploader,
    {
      api: board.api,
      taskId: task.id,
      attachments: taskAttachments,
      selectedIds: stagedAttIds,
      disabled: offline,
      showCamera: true,
      onUploadFile: async (file) => {
        const res = await board.uploadTaskAttachment(task.id, file);
        if (res.attachment) {
          setStagedAttIds((prev) => Array.from(/* @__PURE__ */ new Set([...prev, res.attachment.id])));
        }
        return res;
      },
      onRemoveAttachment: async (attId) => {
        const removed = await board.deleteTaskAttachment(task.id, attId);
        if (removed) setStagedAttIds((prev) => prev.filter((id) => id !== attId));
        return removed;
      }
    }
  ), isMobile ? /* @__PURE__ */ import_react8.default.createElement(import_react8.default.Fragment, null, /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline || hasIssueItem,
      onClick: onApprovePreflight
    },
    "\u6EE1\u610F\uFF0C\u5B8C\u6210"
  ), /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-block",
      disabled: offline,
      onClick: () => void handleVerdict("reject_impl")
    },
    "\u9000\u56DE\u91CD\u65B0\u4FEE\u6539"
  )) : /* @__PURE__ */ import_react8.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: offline || hasIssueItem,
      onClick: onApprovePreflight
    },
    "\u6EE1\u610F\uFF0C\u5B8C\u6210\u6536\u5C3E"
  ), /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn",
      disabled: offline,
      onClick: () => void handleVerdict("partial_pass")
    },
    "\u90E8\u5206\u901A\u8FC7\u5E76\u7EE7\u7EED\u4FEE"
  ), /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn",
      disabled: offline,
      onClick: () => void handleVerdict("reject_impl")
    },
    "\u9000\u56DE\u91CD\u65B0\u4FEE\u6539"
  ), /* @__PURE__ */ import_react8.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-danger",
      disabled: offline,
      onClick: () => void handleVerdict("reject_spec")
    },
    "\u9700\u6C42\u504F\u4E86\uFF08\u5347\u7248\uFF09"
  )));
}

// src/client/components/desktop-drawer.tsx
function DesktopDrawer({
  task,
  board,
  onClose,
  onOpenModal
}) {
  const [specDraft, setSpecDraft] = (0, import_react9.useState)(task.lockedSpecText ?? task.summary ?? task.title);
  const [bumpReason, setBumpReason] = (0, import_react9.useState)("");
  const [showBumpBox, setShowBumpBox] = (0, import_react9.useState)(false);
  const [accOpen, setAccOpen] = (0, import_react9.useState)({
    substeps: false,
    attachments: false
  });
  (0, import_react9.useEffect)(() => {
    setSpecDraft(task.lockedSpecText ?? task.summary ?? task.title);
    setShowBumpBox(false);
    setBumpReason("");
    void board.loadTaskDetail(task.id);
  }, [task.id, task.specVersion]);
  const project = board.projectsById[task.projectId];
  const gate = board.gatesByTask[task.id];
  const gateBlocked = isTaskGateBlocked(task, board.gatesByTask);
  const offline = isMutationBlockedOffline(board.connectionState);
  const messages = board.messagesByTask[task.id] ?? [];
  const runs = board.runsByTask[task.id] ?? [];
  const substeps = board.substepsByTask[task.id] ?? [];
  const taskAttachments = board.attachmentsByTask[task.id] ?? [];
  const previews = board.previews.filter((p) => p.taskId === task.id && p.status !== "stopped");
  const offlineMsgs = board.offlineQueue.filter((q) => q.taskId === task.id);
  const specPrompts = board.specPromptsByTask[task.id] ?? [];
  const implNodeIds = runs.filter((r) => r.role === "implement").map((r) => r.nodeId);
  const readyNodes = board.nodes.filter(
    (n) => n.connState === "active_online" || n.connState === "standby_wakeable"
  );
  const stageLabel = getStageLabel(task.stage);
  const isTerminal = task.stage === "done" || task.stage === "cancelled";
  const activeRun = [...runs].reverse().find((r) => r.status === "running");
  return /* @__PURE__ */ import_react9.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-scrim", onClick: onClose }), /* @__PURE__ */ import_react9.default.createElement("aside", { className: "tb-drawer", role: "dialog", "aria-label": task.title }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-drawer-head" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react9.default.createElement("h2", { className: "tb-drawer-title" }, task.title), /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose, "aria-label": "\u5173\u95ED\u62BD\u5C49" }, /* @__PURE__ */ import_react9.default.createElement(IconClose, { size: 15 }))), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-drawer-sub" }, /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-pill" }, project?.name ?? "\u672A\u77E5\u9879\u76EE"), /* @__PURE__ */ import_react9.default.createElement("span", { className: `tb-pill${task.stoppedReason ? " tb-pill-warn" : gateBlocked ? " tb-pill-danger" : ""}` }, task.stoppedReason ? "\u8282\u70B9\u79BB\u7EBF\u5DF2\u505C\u7EBF" : task.paused ? "\u5DF2\u624B\u52A8\u6682\u505C" : stageLabel), /* @__PURE__ */ import_react9.default.createElement("span", null, "v", task.specVersion), /* @__PURE__ */ import_react9.default.createElement("span", null, "\xB7 ", formatUpdatedLabel(task.updatedAt)))), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-drawer-body" }, task.stoppedReason ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-notice tb-notice-warn" }, /* @__PURE__ */ import_react9.default.createElement("div", { style: { marginBottom: 6 } }, "\u8282\u70B9\u79BB\u7EBF\u505C\u7EBF\uFF1A", task.stoppedReason, "\uFF08\u7981\u6B62\u9759\u9ED8\u964D\u7EA7\u66FF\u4EE3\uFF09"), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-primary",
      disabled: offline,
      onClick: () => onOpenModal({ kind: "reassign", task, forbidNodeIds: task.stage === "verifying" ? implNodeIds : [] })
    },
    "\u624B\u52A8\u6539\u6D3E\u5728\u7EBF\u8282\u70B9"
  ))) : null, activeRun && !task.paused ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-notice tb-notice-info" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react9.default.createElement("span", null, /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-dot is-pulse", style: { background: "var(--tb-c-doing)", marginRight: 6 } }), "AI \u6B63\u5728\u6267\u884C\uFF08", activeRun.role === "research" ? "\u6478\u5E95\u5206\u6790" : activeRun.role === "implement" ? "\u5F00\u53D1\u5B9E\u73B0" : "\u72EC\u7ACB\u76F2\u5BA1", "\u4E2D\uFF09\u2026"), /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-ghost",
      onClick: () => onOpenModal({ kind: "session", taskId: task.id, focusSessionId: activeRun.sessionId })
    },
    "\u56F4\u89C2\u5B9E\u65F6\u4F1A\u8BDD \u203A"
  ))) : null, task.paused ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-notice tb-notice-info" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react9.default.createElement("span", null, "\u4EFB\u52A1\u5DF2\u6682\u505C\uFF08\u4FDD\u6301\u5728\u300C", stageLabel, "\u300D\uFF09\uFF0C\u53EF\u968F\u65F6\u7EE7\u7EED\u3002"), /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-primary", disabled: offline, onClick: () => void board.resumeTask(task.id) }, "\u7EE7\u7EED\u6267\u884C"))) : null, gateBlocked ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-notice tb-notice-danger" }, /* @__PURE__ */ import_react9.default.createElement("div", { style: { marginBottom: 6 } }, /* @__PURE__ */ import_react9.default.createElement("strong", null, "\u9632\u4F5C\u5F0A/\u673A\u68B0\u68C0\u67E5\u62E6\u622A\uFF1A"), task.circuitBreakerReason ?? gate?.violations[0] ?? "\u5B58\u5728\u672A\u901A\u8FC7\u7684\u9A8C\u6536\u6216\u8DEF\u5F84\u7B56\u7565\u8FDD\u89C4"), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-primary",
      disabled: offline || isTerminal,
      onClick: () => void board.transitionStage(task.id, "developing", "gate_rejected_rework")
    },
    "\u9000\u56DE\u91CD\u65B0\u4FEE\u6539"
  ), /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", disabled: offline, onClick: () => onOpenModal({ kind: "session", taskId: task.id }) }, "\u67E5\u770B\u68C0\u67E5\u8BB0\u5F55"))) : null, task.stage === "confirm" ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-sec-label" }, "\u9700\u6C42\u786E\u8BA4\u5355\uFF08\u786E\u8BA4\u540E\u9501\u5B9A\u5E76\u4E0A\u62A5\u8BB0\u5FC6\u5E93\uFF09"), /* @__PURE__ */ import_react9.default.createElement("textarea", { className: "tb-textarea", value: specDraft, onChange: (e) => setSpecDraft(e.target.value), rows: 4 }), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: offline || !specDraft.trim(),
      onClick: () => void board.lockSpec(task.id, specDraft.trim(), true)
    },
    "\u786E\u8BA4\u9700\u6C42\u5E76\u5165\u961F\u5F00\u5DE5"
  ))) : null, task.stage === "queued" ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-sec-label" }, "\u6392\u961F\u7B49\u5F85\u8282\u70B9\u9886\u53D6\uFF08v", task.specVersion, "\uFF09"), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, readyNodes.map((n) => /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      key: n.id,
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: offline,
      onClick: () => void board.dispatchTask(task.id, n.id, task.specVersion)
    },
    "\u6D3E\u53D1\u7ED9 ",
    n.displayName
  )), readyNodes.length === 0 ? /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-acc-summary" }, "\u6682\u65E0\u5728\u7EBF\u8282\u70B9\uFF0C\u8BF7\u5148\u5728\u53F3\u4E0A\u89D2\u68C0\u67E5 AI \u52A9\u624B\u6C60\u3002") : null)) : null, task.stage === "developing" && !task.stoppedReason && !task.paused ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-sec-label" }, "\u5F53\u524D\u8FDB\u5C55"), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-lead" }, task.summary || "AI \u6B63\u5728\u4ED3\u5916\u72EC\u7ACB worktree \u4E2D\u5B9E\u73B0\u9700\u6C42\u3002"), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-primary", disabled: offline, onClick: () => void board.transitionStage(task.id, "verifying", "submit_verify") }, "\u63D0\u4EA4\u53CC\u5173\u68C0\u67E5"), canPauseTask(task) ? /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn", disabled: offline, onClick: () => void board.pauseTask(task.id, "manual_pause") }, "\u6682\u505C\u6267\u884C") : null)) : null, task.stage === "verifying" && !task.stoppedReason && !gateBlocked ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-sec-label" }, "\u53CC\u5173\u9632\u4F5C\u5F0A\u68C0\u67E5\u4E2D"), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-primary", disabled: offline, onClick: () => void board.transitionStage(task.id, "testing", "gate_passed") }, "\u8FDB\u5165\u5B9E\u6D4B\u9A8C\u6536"), /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn", disabled: offline, onClick: () => void board.transitionStage(task.id, "developing", "gate_rejected_rework") }, "\u9000\u56DE\u91CD\u65B0\u4FEE\u6539"), canPauseTask(task) ? /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn", disabled: offline, onClick: () => void board.pauseTask(task.id, "manual_pause") }, "\u6682\u505C\u6267\u884C") : null)) : null, /* @__PURE__ */ import_react9.default.createElement(PreviewRunnerCard, { previews, board, offline }), task.stage === "testing" ? /* @__PURE__ */ import_react9.default.createElement(
    TestingVerdictPanel,
    {
      task,
      board,
      offline,
      variant: "desktop",
      onApprovePreflight: () => onOpenModal({ kind: "preflight", task, mode: board.prefs.defaultFinishMode })
    }
  ) : null, task.stage === "pr_open" ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-primary", disabled: offline, onClick: () => onOpenModal({ kind: "preflight", task, mode: "local_merge" }) }, "\u5B8C\u6210\u5408\u5E76\u5F52\u6863"), /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn", disabled: offline, onClick: () => void board.transitionStage(task.id, "developing", "pr_review_rework") }, "PR \u9000\u56DE\u4FEE\u6539")) : null, task.stage === "cancelled" ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: offline,
      onClick: () => {
        void board.createTask({ projectId: task.projectId, title: task.title, summary: task.summary, deviceTestTarget: task.deviceTestTarget }).then((created) => {
          if (created) onClose();
        });
      }
    },
    "\u6309\u539F\u9700\u6C42\u91CD\u65B0\u53D1\u8D77"
  )) : null, showBumpBox ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-deliv-card" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-sec-label" }, "\u6539\u9700\u6C42\u5E76\u5347\u7248\uFF08\u5C06\u4F5C\u5E9F\u65E7\u7248\u672C\u5728\u9014\u7ED3\u679C\uFF09"), /* @__PURE__ */ import_react9.default.createElement("input", { className: "tb-input", value: bumpReason, placeholder: "\u586B\u5199\u9700\u6C42\u53D8\u66F4\u539F\u56E0\u2026", onChange: (e) => setBumpReason(e.target.value) }), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react9.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-primary",
      disabled: offline || !bumpReason.trim(),
      onClick: () => {
        void board.bumpSpec(task.id, bumpReason.trim(), void 0, true).then((ok) => {
          if (ok) {
            setShowBumpBox(false);
            setBumpReason("");
          }
        });
      }
    },
    "\u786E\u8BA4\u5347\u7248\u81F3 v",
    task.specVersion + 1
  ), /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", onClick: () => setShowBumpBox(false) }, "\u53D6\u6D88"))) : null, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-block" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-sec-label" }, "\u534F\u4F5C\u5BF9\u8BDD\uFF08\u4E0E\u624B\u673A\u7AEF\u540C\u6E90 \xB7 ", messages.length, "\uFF09"), !isTerminal && task.stage !== "confirm" ? /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: () => setShowBumpBox((v) => !v) }, "\u6539\u9700\u6C42\u5347\u7248") : null), /* @__PURE__ */ import_react9.default.createElement(
    ChatStream,
    {
      task,
      api: board.api,
      messages,
      attachments: taskAttachments,
      offlineMessages: offlineMsgs,
      specPrompts,
      nodes: board.nodes,
      nodesById: board.nodesById,
      connectionState: board.connectionState,
      compact: true,
      onUploadAttachment: (file) => board.uploadTaskAttachment(task.id, file),
      onDeleteAttachment: (attId) => board.deleteTaskAttachment(task.id, attId),
      onSend: (content, opts) => board.sendTaskMessage(task, content, opts),
      onResolveSpecPrompt: (localId, action) => board.resolveSpecPrompt(task.id, localId, action),
      onOpenSession: (sid) => onOpenModal({ kind: "session", taskId: task.id, focusSessionId: sid }),
      onCreateTaskFromText: (text) => onOpenModal({ kind: "create-task", defaultProjectId: task.projectId, prefillText: text }),
      onToast: board.showToast
    }
  )), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-acc-group" }, /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-acc-head", onClick: () => setAccOpen((p) => ({ ...p, attachments: !p.attachments })) }, /* @__PURE__ */ import_react9.default.createElement("span", null, "\u4EFB\u52A1\u771F\u5B9E\u9644\u4EF6\u5E93"), /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-acc-summary" }, taskAttachments.length, " \u4E2A")), accOpen.attachments ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-acc-body" }, /* @__PURE__ */ import_react9.default.createElement(
    AttachmentUploader,
    {
      api: board.api,
      taskId: task.id,
      attachments: taskAttachments,
      disabled: offline || task.stage === "cancelled",
      onUploadFile: (file) => board.uploadTaskAttachment(task.id, file),
      onRemoveAttachment: (attId) => board.deleteTaskAttachment(task.id, attId)
    }
  )) : null, /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-acc-head", onClick: () => setAccOpen((p) => ({ ...p, substeps: !p.substeps })) }, /* @__PURE__ */ import_react9.default.createElement("span", null, "\u5B50\u6B65\u9AA4\u62C6\u5206"), /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-acc-summary" }, substeps.length, " \u9879")), accOpen.substeps ? /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-acc-body" }, substeps.length === 0 ? /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-acc-summary" }, "\u5355\u5361\u4E32\u884C\u6267\u884C\uFF0C\u65E0\u62C6\u5206\u5E76\u884C\u5B50\u6B65\u9AA4") : substeps.map((s) => /* @__PURE__ */ import_react9.default.createElement("div", { key: s.id, className: `tb-substep${s.status === "pending" ? " is-pending" : ""}` }, /* @__PURE__ */ import_react9.default.createElement("span", null, s.title), /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-pill" }, s.status)))) : null, /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-acc-head", onClick: () => onOpenModal({ kind: "session", taskId: task.id }) }, /* @__PURE__ */ import_react9.default.createElement("span", null, "\u67E5\u770B\u8BE6\u7EC6\u8FC7\u7A0B\u4E0E\u771F\u5B9E DSH \u4F1A\u8BDD"), /* @__PURE__ */ import_react9.default.createElement("span", { className: "tb-acc-summary" }, runs.length, " \u6B21\u8FD0\u884C \u203A")))), /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-drawer-foot" }, /* @__PURE__ */ import_react9.default.createElement("div", { className: "tb-actions" }, canResumeTask(task) ? /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-primary", disabled: offline, onClick: () => void board.resumeTask(task.id) }, "\u7EE7\u7EED\u6267\u884C") : canPauseTask(task) ? /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", disabled: offline, onClick: () => void board.pauseTask(task.id, "manual_pause") }, "\u6682\u505C") : null), !isTerminal ? /* @__PURE__ */ import_react9.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-danger", disabled: offline, onClick: () => onOpenModal({ kind: "cancel-task", task }) }, "\u53D6\u6D88\u4EFB\u52A1") : null)));
}

// src/client/components/modals.tsx
var import_react11 = __toESM(require("react"), 1);

// src/client/components/modals-ops.tsx
var import_react10 = __toESM(require("react"), 1);
function SettingsModal({
  board,
  onClose
}) {
  const set = (patch) => board.updatePrefs(patch);
  return /* @__PURE__ */ import_react10.default.createElement(import_react10.default.Fragment, null, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react10.default.createElement("h3", { className: "tb-modal-title" }, "\u504F\u597D\u4E0E\u8FD0\u7EF4"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react10.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-setting-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u5916\u89C2\u4E3B\u9898"), /* @__PURE__ */ import_react10.default.createElement(
    "select",
    {
      className: "tb-select",
      style: { width: 140 },
      value: board.prefs.theme,
      onChange: (e) => set({ theme: e.target.value })
    },
    /* @__PURE__ */ import_react10.default.createElement("option", { value: "auto" }, "\u8DDF\u968F\u5BBF\u4E3B"),
    /* @__PURE__ */ import_react10.default.createElement("option", { value: "light" }, "\u6D45\u8272"),
    /* @__PURE__ */ import_react10.default.createElement("option", { value: "dark" }, "\u6DF1\u8272")
  )), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-setting-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u754C\u9762\u5F62\u6001"), /* @__PURE__ */ import_react10.default.createElement(
    "select",
    {
      className: "tb-select",
      style: { width: 140 },
      value: board.prefs.layout,
      onChange: (e) => set({ layout: e.target.value })
    },
    /* @__PURE__ */ import_react10.default.createElement("option", { value: "auto" }, "\u81EA\u52A8\u9002\u914D\u5BBD\u5EA6"),
    /* @__PURE__ */ import_react10.default.createElement("option", { value: "desktop" }, "\u5F3A\u5236\u7535\u8111\u770B\u677F"),
    /* @__PURE__ */ import_react10.default.createElement("option", { value: "mobile" }, "\u9884\u89C8\u624B\u673A\u754C\u9762")
  )), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-setting-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u51CF\u5F31\u754C\u9762\u52A8\u6548"), /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-switch${board.prefs.reducedMotion ? " on" : ""}`,
      "aria-checked": board.prefs.reducedMotion,
      role: "switch",
      onClick: () => set({ reducedMotion: !board.prefs.reducedMotion })
    }
  )), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-setting-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u8BB0\u5FC6\u5E93\u5F85\u53D1\u961F\u5217\uFF08", board.outbox.filter((o) => o.status !== "sent").length, "\uFF09"), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", onClick: () => void board.flushOutbox() }, "\u7ACB\u5373\u63A8\u9001"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", onClick: () => void board.requeueOutbox() }, "\u91CD\u6392\u5931\u8D25\u9879"))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-setting-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u5F85\u56DE\u6536\u5B64\u513F\u526F\u672C\uFF08", board.pendingCleanups.length, "\uFF09"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", onClick: () => void board.reclaimCleanups() }, "\u7ACB\u5373\u56DE\u6536"))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-primary", onClick: onClose }, "\u5B8C\u6210")));
}
function SessionTimelineModal({
  runs,
  nodesById,
  focusSessionId,
  onJumpToDshSession,
  onClose
}) {
  const ordered = focusSessionId ? [...runs].sort(
    (a, b) => a.sessionId === focusSessionId ? -1 : b.sessionId === focusSessionId ? 1 : a.createdAt - b.createdAt
  ) : runs;
  return /* @__PURE__ */ import_react10.default.createElement(import_react10.default.Fragment, null, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react10.default.createElement("h3", { className: "tb-modal-title" }, "AI \u6267\u884C\u8FC7\u7A0B\u4E0E\u771F\u5B9E\u4F1A\u8BDD"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react10.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-body" }, ordered.length === 0 ? /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-notice" }, "\u5F53\u524D\u4EFB\u52A1\u5C1A\u672A\u8BB0\u5F55\u6267\u884C\u4F1A\u8BDD\u3002") : /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-sess-timeline" }, ordered.map((run) => /* @__PURE__ */ import_react10.default.createElement("div", { key: run.id, className: `tb-sess-step${run.status === "accepted" ? " is-ok" : ""}` }, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-sess-step-head" }, /* @__PURE__ */ import_react10.default.createElement("span", null, nodesById[run.nodeId]?.displayName ?? run.nodeId, " \xB7 ", run.role, " (v", run.specVersion, ")"), /* @__PURE__ */ import_react10.default.createElement("span", { className: "tb-sess-step-tag" }, run.status, " \xB7 ", formatShortTime(run.createdAt))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-sess-meta-path tb-row-between" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u4F1A\u8BDD ID\uFF1A", run.sessionId), onJumpToDshSession ? /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-ghost",
      onClick: () => {
        if (onJumpToDshSession(run.sessionId)) onClose();
      }
    },
    "\u6253\u5F00\u771F\u5B9E DSH \u4F1A\u8BDD \u203A"
  ) : null), run.summary ? /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-sess-step-txt" }, run.summary) : null, run.artifactHash ? /* @__PURE__ */ import_react10.default.createElement("pre", { className: "tb-sess-step-code" }, "\u4EA7\u7269\u6307\u7EB9\uFF1A", run.artifactHash) : null)))));
}
function ReassignModal({
  board,
  task,
  forbidNodeIds,
  onClose
}) {
  const candidates = board.nodes.filter(
    (n) => (n.connState === "active_online" || n.connState === "standby_wakeable") && !forbidNodeIds.includes(n.id)
  );
  const [picked, setPicked] = (0, import_react10.useState)(candidates[0]?.id ?? "");
  return /* @__PURE__ */ import_react10.default.createElement(import_react10.default.Fragment, null, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react10.default.createElement("h3", { className: "tb-modal-title" }, "\u8282\u70B9\u79BB\u7EBF\u505C\u7EBF \xB7 \u5904\u7406\u65B9\u5F0F"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react10.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-notice tb-notice-warn" }, "\u505C\u7EBF\u539F\u56E0\uFF1A", task.stoppedReason ?? "\u6240\u9700\u8282\u70B9\u4E0D\u53EF\u8FBE", "\u3002\u7CFB\u7EDF\u7981\u6B62\u9759\u9ED8\u964D\u7EA7\u66FF\u4EE3\uFF0C\u8BF7\u660E\u786E\u9009\u62E9\uFF1A"), candidates.length === 0 ? /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-notice" }, "\u5F53\u524D\u6682\u65E0\u5176\u4ED6\u7B26\u5408\u6761\u4EF6\u7684\u5728\u7EBF\u8282\u70B9\uFF08\u590D\u6838\u6B65\u5DF2\u6392\u9664\u5F00\u53D1\u540C\u8282\u70B9\uFF09\u3002") : candidates.map((n) => /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      key: n.id,
      type: "button",
      className: `tb-approach${picked === n.id ? " picked" : ""}`,
      onClick: () => setPicked(n.id)
    },
    /* @__PURE__ */ import_react10.default.createElement("strong", null, n.displayName),
    /* @__PURE__ */ import_react10.default.createElement("span", { className: "tb-approach-desc" }, CONN_META[n.connState].label, " \xB7 \u5E76\u53D1\u4E0A\u9650 ", n.maxConcurrency)
  ))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn", onClick: onClose }, "\u4FDD\u6301\u6682\u505C\uFF0C\u7B49\u5F85\u6062\u590D"), /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: !picked || board.connectionState !== "connected",
      onClick: () => {
        void board.reassignTask(task.id, picked, forbidNodeIds).then((ok) => {
          if (ok) onClose();
        });
      }
    },
    "\u624B\u52A8\u6539\u6D3E\u7ED9\u9009\u4E2D\u8282\u70B9"
  )));
}
function PreflightModal({
  board,
  task,
  initialMode,
  onClose
}) {
  const [mode, setMode] = (0, import_react10.useState)(initialMode);
  const [baseline, setBaseline] = (0, import_react10.useState)(void 0);
  const [report, setReport] = (0, import_react10.useState)(null);
  const [loading, setLoading] = (0, import_react10.useState)(false);
  const showToastRef = (0, import_react10.useRef)(board.showToast);
  showToastRef.current = board.showToast;
  (0, import_react10.useEffect)(() => {
    let cancelled = false;
    setLoading(true);
    void board.api.runPreflight(task.id, { mode, chosenBaseline: baseline }).then((res) => {
      if (!cancelled) setReport(res.report);
    }).catch((err) => {
      if (!cancelled) showToastRef.current(err instanceof Error ? err.message : "Pre-flight \u9884\u68C0\u5931\u8D25", "danger");
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [baseline, board.api, mode, task.id]);
  const canProceed = report && (mode === "local_merge" ? report.canLocalAutoMerge : report.canOpenPr) && board.connectionState === "connected";
  return /* @__PURE__ */ import_react10.default.createElement(import_react10.default.Fragment, null, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react10.default.createElement("h3", { className: "tb-modal-title" }, "\u6536\u5DE5\u524D 5 \u9879 Pre-flight \u5B89\u5168\u68C0\u67E5"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react10.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-seg" }, /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: mode === "pr_open" ? "active" : "", onClick: () => setMode("pr_open") }, "\u63A8\u5206\u652F\u5F00 PR"), /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: mode === "local_merge" ? "active" : "", onClick: () => setMode("local_merge") }, "\u672C\u5730\u5408\u5E76\u5F52\u6863")), loading || !report ? /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-notice" }, "\u6B63\u5728\u6267\u884C 5 \u9879\u5B89\u5168\u9884\u68C0\u2026") : /* @__PURE__ */ import_react10.default.createElement("div", null, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-preflight-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u2460 \u4E3B\u5DE5\u4F5C\u533A\u672A\u63D0\u4EA4\u6539\u52A8"), /* @__PURE__ */ import_react10.default.createElement("span", { className: `tb-pill ${report.dirtyMainWorktree.ok ? "tb-pill-ok" : "tb-pill-warn"}` }, report.dirtyMainWorktree.dirtyCount, " \u9879")), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-preflight-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u2461 ahead / behind \u57FA\u7EBF"), /* @__PURE__ */ import_react10.default.createElement("span", { className: "tb-pill" }, "+", report.aheadBehind.ahead, " / -", report.aheadBehind.behind)), report.aheadBehind.requiresBaselineChoice ? /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-notice tb-notice-warn", style: { marginTop: 6 } }, /* @__PURE__ */ import_react10.default.createElement("div", { style: { marginBottom: 6 } }, "\u68C0\u6D4B\u5230\u672C\u5730\u5206\u652F\u4E0E\u8FDC\u7AEF\u57FA\u7EBF\u504F\u79BB\uFF0C\u8BF7\u660E\u786E\u9009\u62E9 PR \u57FA\u7EBF\uFF08\u4E25\u7981\u9759\u9ED8\u5939\u5E26\uFF09\uFF1A"), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-btn tb-btn-sm${baseline === "origin_base" ? " tb-btn-primary" : ""}`,
      onClick: () => setBaseline("origin_base")
    },
    "origin/",
    report.aheadBehind.baseBranch ?? "main"
  ), /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-btn tb-btn-sm${baseline === "local_head" ? " tb-btn-primary" : ""}`,
      onClick: () => setBaseline("local_head")
    },
    "\u672C\u5730 HEAD"
  ))) : null, /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-preflight-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u2462 merge-tree \u65E0\u75D5\u51B2\u7A81\u9884\u6F14"), /* @__PURE__ */ import_react10.default.createElement("span", { className: `tb-pill ${report.mergeTree.ok ? "tb-pill-ok" : "tb-pill-danger"}` }, report.mergeTree.hasConflicts ? "\u6709\u51B2\u7A81" : "\u65E0\u51B2\u7A81")), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-preflight-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u2463 \u4EA7\u7269\u6307\u7EB9\u4E0E\u8DEF\u5F84\u536B\u751F"), /* @__PURE__ */ import_react10.default.createElement("span", { className: `tb-pill ${report.artifactHygiene.ok ? "tb-pill-ok" : "tb-pill-danger"}` }, report.artifactHygiene.ok ? "\u4E00\u81F4" : "\u62E6\u622A")), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-preflight-row" }, /* @__PURE__ */ import_react10.default.createElement("span", null, "\u2464 \u4ED3\u5E93\u5408\u5E76\u4E92\u65A5\u9501"), /* @__PURE__ */ import_react10.default.createElement("span", { className: `tb-pill ${report.mergeMutex.ok ? "tb-pill-ok" : "tb-pill-warn"}` }, report.mergeMutex.ok ? "\u7A7A\u95F2" : "\u5360\u7528\u4E2D")), report.blockers.map((b, idx) => /* @__PURE__ */ import_react10.default.createElement("div", { key: idx, className: "tb-notice tb-notice-danger", style: { marginTop: 6 } }, b.message)), report.rollbackTemplate ? /* @__PURE__ */ import_react10.default.createElement("pre", { className: "tb-mono", style: { marginTop: 8 } }, "\u56DE\u6EDA\u6307\u5F15\uFF1A", report.rollbackTemplate) : null)), /* @__PURE__ */ import_react10.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react10.default.createElement("button", { type: "button", className: "tb-btn", onClick: onClose }, "\u8FD4\u56DE"), /* @__PURE__ */ import_react10.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: !canProceed,
      onClick: () => {
        void board.finalizeTask(task.id, mode, baseline).then((ok) => {
          if (ok) onClose();
        });
      }
    },
    mode === "pr_open" ? "\u786E\u8BA4\u63A8\u9001\u521B\u5EFA PR" : "\u786E\u8BA4\u672C\u5730\u5408\u5E76\u5E76\u5F52\u6863"
  )));
}

// src/client/components/modals.tsx
function NodesPopover({
  board,
  onClose
}) {
  return /* @__PURE__ */ import_react11.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-pop-backdrop", onClick: onClose }), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-popover", role: "dialog", "aria-label": "AI \u52A9\u624B\u6C60\u4E0E\u5E76\u53D1\u4E0A\u9650" }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react11.default.createElement("strong", { style: { fontSize: 13.5 } }, "AI \u52A9\u624B\u6C60\u4E0E\u5E76\u53D1\u4E0A\u9650"), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(IconClose, { size: 14 }))), board.nodes.length === 0 ? /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-notice" }, "\u5C1A\u672A\u767B\u8BB0\u534F\u4F5C\u8282\u70B9\uFF0C\u8BF7\u5148\u901A\u8FC7 MCP / API \u6CE8\u518C\u8282\u70B9\u3002") : board.nodes.map((node) => {
    const meta = CONN_META[node.connState];
    return /* @__PURE__ */ import_react11.default.createElement("div", { key: node.id, className: "tb-node-item" }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-node-name" }, /* @__PURE__ */ import_react11.default.createElement(NodeGlyph, { connState: node.connState }), /* @__PURE__ */ import_react11.default.createElement("span", null, node.displayName), /* @__PURE__ */ import_react11.default.createElement("span", { className: `tb-pill ${meta.pillCls}` }, meta.label)), /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-stepper" }, /* @__PURE__ */ import_react11.default.createElement(
      "button",
      {
        type: "button",
        disabled: node.maxConcurrency <= 1 || board.connectionState !== "connected",
        onClick: () => void board.setNodeConcurrency(node.id, node.maxConcurrency - 1)
      },
      "\u2212"
    ), /* @__PURE__ */ import_react11.default.createElement("span", null, node.maxConcurrency), /* @__PURE__ */ import_react11.default.createElement(
      "button",
      {
        type: "button",
        disabled: board.connectionState !== "connected",
        onClick: () => void board.setNodeConcurrency(node.id, node.maxConcurrency + 1)
      },
      "+"
    ))), node.errorReason ? /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-notice tb-notice-danger" }, node.errorReason) : null, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-tags" }, node.verifiedCapabilities.map((c) => /* @__PURE__ */ import_react11.default.createElement("span", { key: `v_${c}`, className: "tb-pill tb-pill-ok" }, "\u2713 ", c)), node.declaredCapabilities.filter((c) => !node.verifiedCapabilities.includes(c)).map((c) => /* @__PURE__ */ import_react11.default.createElement("span", { key: `d_${c}`, className: "tb-pill" }, c))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", null, node.loadState === "busy" ? "\u5FD9\u788C\u4E2D" : "\u7A7A\u95F2"), /* @__PURE__ */ import_react11.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-sm",
        disabled: board.connectionState !== "connected",
        onClick: () => void board.probeNode(node.id)
      },
      "\u68C0\u6D4B"
    )));
  })));
}
function LegendPopover({
  reducedMotion,
  onClose
}) {
  return /* @__PURE__ */ import_react11.default.createElement(TbPortal, { reducedMotion }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-pop-backdrop", onClick: onClose }), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-popover tb-legend-pop", role: "dialog", "aria-label": "\u56FE\u4F8B\u8BF4\u660E" }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react11.default.createElement("strong", { style: { fontSize: 13 } }, "\u56FE\u4F8B\u8BF4\u660E"), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-dot tb-dot-confirm" }), " \u7B49\u4F60\u786E\u8BA4\u9700\u6C42"), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-dot tb-dot-dev" }), " AI \u6B63\u5728\u5B9E\u73B0\uFF08\u7A7A\u5FC3\u73AF = \u6392\u961F\uFF09"), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-dot tb-dot-verify" }), " \u81EA\u52A8\u673A\u68B0\u68C0\u67E5\u4E0E\u76F2\u5BA1"), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-dot tb-dot-test" }), " \u7B49\u4F60\u5B9E\u6D4B\u9A8C\u6536"), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-dot tb-dot-warn" }), " \u8282\u70B9\u79BB\u7EBF\u5DF2\u505C\u7EBF"), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-node-foot" }, /* @__PURE__ */ import_react11.default.createElement("span", { className: "tb-dot tb-dot-danger" }), " \u9632\u4F5C\u5F0A\u68C0\u67E5\u62E6\u622A")));
}
function BoardModalHost({
  modal,
  board,
  activeProjects,
  onClose
}) {
  if (!modal) return null;
  return /* @__PURE__ */ import_react11.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-wrap", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(
    "div",
    {
      className: `tb-modal${modal.kind === "session" || modal.kind === "preflight" ? " tb-modal-lg" : ""}`,
      role: "dialog",
      "aria-modal": true,
      onClick: (e) => e.stopPropagation()
    },
    modal.kind === "create-task" ? /* @__PURE__ */ import_react11.default.createElement(
      CreateTaskModal,
      {
        board,
        projects: activeProjects,
        defaultProjectId: modal.defaultProjectId,
        prefillText: modal.prefillText,
        onClose
      }
    ) : modal.kind === "add-project" ? /* @__PURE__ */ import_react11.default.createElement(AddProjectModal, { board, onClose }) : modal.kind === "remove-project" ? /* @__PURE__ */ import_react11.default.createElement(
      RemoveProjectModal,
      {
        board,
        project: modal.project,
        activeCount: modal.activeCount,
        onClose
      }
    ) : modal.kind === "cancel-task" ? /* @__PURE__ */ import_react11.default.createElement(CancelTaskModal, { board, task: modal.task, onClose }) : modal.kind === "settings" ? /* @__PURE__ */ import_react11.default.createElement(SettingsModal, { board, onClose }) : modal.kind === "session" ? /* @__PURE__ */ import_react11.default.createElement(
      SessionTimelineModal,
      {
        runs: board.runsByTask[modal.taskId] ?? [],
        nodesById: board.nodesById,
        focusSessionId: modal.focusSessionId ?? null,
        onJumpToDshSession: board.onJumpToDshSession,
        onClose
      }
    ) : modal.kind === "reassign" ? /* @__PURE__ */ import_react11.default.createElement(
      ReassignModal,
      {
        board,
        task: modal.task,
        forbidNodeIds: modal.forbidNodeIds,
        onClose
      }
    ) : modal.kind === "preflight" ? /* @__PURE__ */ import_react11.default.createElement(
      PreflightModal,
      {
        board,
        task: modal.task,
        initialMode: modal.mode,
        onClose
      }
    ) : null
  )));
}
function CreateTaskModal({
  board,
  projects,
  defaultProjectId,
  prefillText,
  onClose
}) {
  const [projectId, setProjectId] = (0, import_react11.useState)(defaultProjectId ?? projects[0]?.id ?? "");
  const [title, setTitle] = (0, import_react11.useState)(prefillText ?? "");
  const [summary, setSummary] = (0, import_react11.useState)("");
  const [deviceTarget, setDeviceTarget] = (0, import_react11.useState)("both");
  const [pendingFiles, setPendingFiles] = (0, import_react11.useState)([]);
  const [submitting, setSubmitting] = (0, import_react11.useState)(false);
  const submit = async () => {
    if (!projectId || !title.trim()) return;
    setSubmitting(true);
    const created = await board.createTask({
      projectId,
      title: title.trim(),
      summary: summary.trim(),
      deviceTestTarget: deviceTarget
    });
    if (created && pendingFiles.length > 0) {
      for (const file of pendingFiles) {
        await board.uploadTaskAttachment(created.id, file);
      }
    }
    setSubmitting(false);
    if (created) onClose();
  };
  return /* @__PURE__ */ import_react11.default.createElement(import_react11.default.Fragment, null, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react11.default.createElement("h3", { className: "tb-modal-title" }, "\u63D0\u65B0\u9700\u6C42"), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u6240\u5C5E\u9879\u76EE"), /* @__PURE__ */ import_react11.default.createElement("select", { className: "tb-select", value: projectId, onChange: (e) => setProjectId(e.target.value) }, projects.map((p) => /* @__PURE__ */ import_react11.default.createElement("option", { key: p.id, value: p.id }, p.name)))), /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u4E00\u53E5\u8BDD\u60F3\u6CD5"), /* @__PURE__ */ import_react11.default.createElement(
    "input",
    {
      className: "tb-input",
      value: title,
      placeholder: "\u4F8B\u5982\uFF1A\u652F\u6301\u4EFB\u52A1\u5361\u7247\u5BFC\u51FA\u5F52\u6863\u62A5\u544A",
      onChange: (e) => setTitle(e.target.value)
    }
  )), /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u8865\u5145\u80CC\u666F\uFF08\u53EF\u9009\uFF09"), /* @__PURE__ */ import_react11.default.createElement(
    "textarea",
    {
      className: "tb-textarea",
      value: summary,
      placeholder: "\u4E0D\u7528\u4E00\u6B21\u5199\u5168\uFF0CAI \u4F1A\u5148\u67E5\u73B0\u72B6\u518D\u7ED9\u51FA 2\u20133 \u79CD\u53EF\u884C\u505A\u6CD5",
      onChange: (e) => setSummary(e.target.value)
    }
  )), /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u5B9E\u6D4B\u8BBE\u5907\u8303\u56F4"), /* @__PURE__ */ import_react11.default.createElement(
    "select",
    {
      className: "tb-select",
      value: deviceTarget,
      onChange: (e) => setDeviceTarget(e.target.value)
    },
    /* @__PURE__ */ import_react11.default.createElement("option", { value: "both" }, "\u7535\u8111\u4E0E\u624B\u673A\u5747\u53EF\u5B9E\u6D4B"),
    /* @__PURE__ */ import_react11.default.createElement("option", { value: "pc_only" }, "\u4EC5\u9650\u7535\u8111\u5B9E\u6D4B"),
    /* @__PURE__ */ import_react11.default.createElement("option", { value: "mobile_only" }, "\u4EC5\u9650\u624B\u673A\u5B9E\u6D4B")
  )), /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u521D\u59CB\u53C2\u8003\u56FE/\u6587\u672C\u9644\u4EF6\uFF08\u53EF\u9009\uFF09"), /* @__PURE__ */ import_react11.default.createElement(
    AttachmentUploader,
    {
      api: board.api,
      pendingFiles,
      disabled: submitting || board.connectionState !== "connected",
      onPendingFilesChange: setPendingFiles
    }
  ))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn", onClick: onClose }, "\u53D6\u6D88"), /* @__PURE__ */ import_react11.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: submitting || !projectId || !title.trim() || board.connectionState !== "connected",
      onClick: () => void submit()
    },
    "\u521B\u5EFA\u5E76\u5F00\u59CB\u6478\u5E95"
  )));
}
function AddProjectModal({
  board,
  onClose
}) {
  const [name2, setName] = (0, import_react11.useState)("");
  const [rootPath, setRootPath] = (0, import_react11.useState)("");
  const [createIfMissing, setCreateIfMissing] = (0, import_react11.useState)(false);
  const [probe, setProbe] = (0, import_react11.useState)(null);
  const [probing, setProbing] = (0, import_react11.useState)(false);
  const doProbe = async () => {
    if (!rootPath.trim()) return;
    setProbing(true);
    try {
      const res = await board.api.probeProject(rootPath.trim(), false);
      setProbe(res.probe);
    } catch (err) {
      board.showToast(err instanceof Error ? err.message : "\u63A2\u6D4B\u76EE\u5F55\u5931\u8D25", "danger");
    } finally {
      setProbing(false);
    }
  };
  const submit = async () => {
    if (!name2.trim() || !rootPath.trim()) return;
    const p = await board.bindProject({
      name: name2.trim(),
      rootPath: rootPath.trim(),
      createIfMissing
    });
    if (p) onClose();
  };
  return /* @__PURE__ */ import_react11.default.createElement(import_react11.default.Fragment, null, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react11.default.createElement("h3", { className: "tb-modal-title" }, "\u7ED1\u5B9A\u72EC\u7ACB\u9879\u76EE\u6587\u4EF6\u5939"), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u9879\u76EE\u540D\u79F0"), /* @__PURE__ */ import_react11.default.createElement("input", { className: "tb-input", value: name2, placeholder: "\u4F8B\u5982\uFF1A\u8BB0\u5FC6\u9879\u76EE", onChange: (e) => setName(e.target.value) })), /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u672C\u5730\u76EE\u5F55\u7EDD\u5BF9\u8DEF\u5F84"), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react11.default.createElement(
    "input",
    {
      className: "tb-input",
      style: { flex: "1 1 auto" },
      value: rootPath,
      placeholder: "D:\\\u9879\u76EE\u6587\u4EF6\\antigravity\\\u8BB0\u5FC6",
      onChange: (e) => setRootPath(e.target.value)
    }
  ), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn", disabled: probing || !rootPath.trim(), onClick: () => void doProbe() }, probing ? "\u63A2\u6D4B\u4E2D" : "\u63A2\u6D4B"))), /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-node-foot", style: { cursor: "pointer" } }, /* @__PURE__ */ import_react11.default.createElement(
    "input",
    {
      type: "checkbox",
      checked: createIfMissing,
      onChange: (e) => setCreateIfMissing(e.target.checked)
    }
  ), /* @__PURE__ */ import_react11.default.createElement("span", null, "\u76EE\u5F55\u4E0D\u5B58\u5728\u65F6\u81EA\u52A8\u521B\u5EFA\u72EC\u7ACB\u6587\u4EF6\u5939")), probe ? /* @__PURE__ */ import_react11.default.createElement("div", { className: `tb-notice${probe.isGitRepo ? " tb-notice-info" : " tb-notice-warn"}` }, probe.isolationBanner, probe.dirtyCount > 0 ? ` \xB7 \u4E3B\u5DE5\u4F5C\u533A\u6709 ${probe.dirtyCount} \u4E2A\u672A\u63D0\u4EA4\u6539\u52A8` : "") : null), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn", onClick: onClose }, "\u53D6\u6D88"), /* @__PURE__ */ import_react11.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary",
      disabled: !name2.trim() || !rootPath.trim() || board.connectionState !== "connected",
      onClick: () => void submit()
    },
    "\u7ED1\u5B9A\u9879\u76EE"
  )));
}
function RemoveProjectModal({
  board,
  project,
  activeCount,
  onClose
}) {
  const [confirmCascade, setConfirmCascade] = (0, import_react11.useState)(false);
  const submit = async () => {
    const ok = await board.removeProject(project.id, activeCount > 0 ? "cancel_active" : void 0);
    if (ok) onClose();
  };
  return /* @__PURE__ */ import_react11.default.createElement(import_react11.default.Fragment, null, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react11.default.createElement("h3", { className: "tb-modal-title" }, "\u79FB\u9664\u9879\u76EE\u7ED1\u5B9A"), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-lead" }, "\u786E\u8BA4\u79FB\u9664\u300C", project.name, "\u300D\uFF08\u4E0D\u4F1A\u5220\u9664\u672C\u5730\u6587\u4EF6\u5939\uFF09\uFF1F"), activeCount > 0 ? /* @__PURE__ */ import_react11.default.createElement(import_react11.default.Fragment, null, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-notice tb-notice-warn" }, "\u8BE5\u9879\u76EE\u4ECD\u6709 ", activeCount, " \u9879\u6D3B\u8DC3\u4EFB\u52A1\u3002\u4E3A\u9632\u6B62\u5B64\u513F\u4EFB\u52A1\u843D\u5165\u5176\u4ED6\u9879\u76EE\uFF0C\u5FC5\u987B\u786E\u8BA4\u8FDE\u5E26\u79FB\u5165\u300C\u5DF2\u53D6\u6D88\u300D\u540E\u624D\u53EF\u79FB\u9664\u3002"), /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-node-foot", style: { cursor: "pointer" } }, /* @__PURE__ */ import_react11.default.createElement(
    "input",
    {
      type: "checkbox",
      checked: confirmCascade,
      onChange: (e) => setConfirmCascade(e.target.checked)
    }
  ), /* @__PURE__ */ import_react11.default.createElement("span", null, "\u6211\u786E\u8BA4\u5C06\u8FD9 ", activeCount, " \u9879\u6D3B\u8DC3\u4EFB\u52A1\u8FDE\u5E26\u79FB\u5165\u300C\u5DF2\u53D6\u6D88\u300D"))) : null), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn", onClick: onClose }, "\u53D6\u6D88"), /* @__PURE__ */ import_react11.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-danger",
      disabled: activeCount > 0 && !confirmCascade || board.connectionState !== "connected",
      onClick: () => void submit()
    },
    "\u786E\u8BA4\u79FB\u9664"
  )));
}
function CancelTaskModal({
  board,
  task,
  onClose
}) {
  const [reason, setReason] = (0, import_react11.useState)("");
  const submit = async () => {
    const ok = await board.cancelTask(task.id, reason.trim() || void 0);
    if (ok) onClose();
  };
  return /* @__PURE__ */ import_react11.default.createElement(import_react11.default.Fragment, null, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-head" }, /* @__PURE__ */ import_react11.default.createElement("h3", { className: "tb-modal-title" }, "\u53D6\u6D88\u5E76\u5F52\u6863\u4EFB\u52A1"), /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: onClose }, /* @__PURE__ */ import_react11.default.createElement(IconClose, { size: 14 }))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-body" }, /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-notice tb-notice-warn" }, "\u5C06\u300C", task.title, "\u300D\uFF08", getStageLabel(task.stage), "\uFF09\u79FB\u5165\u300C\u9879\u76EE \u2192 \u5DF2\u53D6\u6D88\u300D\u3002\u4E3B\u9879\u76EE\u76EE\u5F55\u4E0D\u4F1A\u88AB\u6539\u52A8\uFF0C\u540E\u7EED\u652F\u6301\u6309\u539F\u9700\u6C42\u91CD\u65B0\u53D1\u8D77\u3002"), /* @__PURE__ */ import_react11.default.createElement("div", null, /* @__PURE__ */ import_react11.default.createElement("label", { className: "tb-label" }, "\u53D6\u6D88\u539F\u56E0\uFF08\u53EF\u9009\uFF09"), /* @__PURE__ */ import_react11.default.createElement("input", { className: "tb-input", value: reason, placeholder: "\u4F8B\u5982\uFF1A\u9700\u6C42\u4F18\u5148\u7EA7\u8C03\u6574", onChange: (e) => setReason(e.target.value) }))), /* @__PURE__ */ import_react11.default.createElement("div", { className: "tb-modal-foot" }, /* @__PURE__ */ import_react11.default.createElement("button", { type: "button", className: "tb-btn", onClick: onClose }, "\u5148\u4E0D\u53D6\u6D88"), /* @__PURE__ */ import_react11.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-danger",
      disabled: board.connectionState !== "connected",
      onClick: () => void submit()
    },
    "\u786E\u8BA4\u53D6\u6D88"
  )));
}

// src/client/components/desktop-board.tsx
function DesktopBoard({ board }) {
  const [selectedProjectId, setSelectedProjectId] = (0, import_react12.useState)("all");
  const [query, setQuery] = (0, import_react12.useState)("");
  const [onlyWaitingHuman, setOnlyWaitingHuman] = (0, import_react12.useState)(false);
  const [openTray, setOpenTray] = (0, import_react12.useState)(null);
  const [selectedTaskId, setSelectedTaskId] = (0, import_react12.useState)(null);
  const [nodesOpen, setNodesOpen] = (0, import_react12.useState)(false);
  const [legendOpen, setLegendOpen] = (0, import_react12.useState)(false);
  const [modal, setModal] = (0, import_react12.useState)(null);
  const [drag, setDrag] = (0, import_react12.useState)(null);
  const dragCleanupRef = (0, import_react12.useRef)(null);
  const composingRef = (0, import_react12.useRef)(false);
  const searchInputRef = (0, import_react12.useRef)(null);
  const boardWrapRef = (0, import_react12.useRef)(null);
  const rowRefs = (0, import_react12.useRef)({});
  const dragMovedRef = (0, import_react12.useRef)(false);
  const dragStartRef = (0, import_react12.useRef)(null);
  (0, import_react12.useEffect)(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);
  const activeProjects = (0, import_react12.useMemo)(
    () => board.projects.filter((p) => p.status === "active"),
    [board.projects]
  );
  const pool = (0, import_react12.useMemo)(() => summarizePool(board.nodes), [board.nodes]);
  (0, import_react12.useEffect)(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
      if (e.key === "Escape") {
        setNodesOpen(false);
        setLegendOpen(false);
        if (!modal) setSelectedTaskId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modal]);
  const filteredTasks = (0, import_react12.useMemo)(() => {
    const base = filterTasksByProjectAndQuery(
      board.tasks,
      board.projectsById,
      selectedProjectId,
      query
    );
    return onlyWaitingHuman ? base.filter(isTaskWaitingHuman) : base;
  }, [board.projectsById, board.tasks, onlyWaitingHuman, query, selectedProjectId]);
  const selectedTask = (0, import_react12.useMemo)(
    () => selectedTaskId ? board.tasks.find((t) => t.id === selectedTaskId) ?? null : null,
    [board.tasks, selectedTaskId]
  );
  const trayTasks = (0, import_react12.useMemo)(
    () => openTray ? filteredTasks.filter((t) => t.stage === openTray) : [],
    [filteredTasks, openTray]
  );
  const countByStage = (stage) => filteredTasks.filter((t) => t.stage === stage).length;
  const findHoverRow = (clientY) => {
    for (const meta of BOARD_ROWS) {
      const el = rowRefs.current[meta.key];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) return meta.key;
    }
    return null;
  };
  const startCardDrag = (e, task, fromRow) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (board.connectionState !== "connected") {
      setSelectedTaskId(task.id);
      return;
    }
    dragCleanupRef.current?.();
    const rect = e.currentTarget.getBoundingClientRect();
    const originOffsetX = e.clientX - rect.left;
    const originOffsetY = e.clientY - rect.top;
    dragMovedRef.current = false;
    dragStartRef.current = { x: e.clientX, y: e.clientY };
    let latestHoverRow = fromRow;
    let dragStarted = false;
    const onMove = (ev) => {
      if (dragStartRef.current) {
        const dist = Math.hypot(
          ev.clientX - dragStartRef.current.x,
          ev.clientY - dragStartRef.current.y
        );
        if (dist > 6) dragMovedRef.current = true;
      }
      if (!dragMovedRef.current) return;
      const wrap = boardWrapRef.current;
      if (wrap) {
        const r = wrap.getBoundingClientRect();
        if (ev.clientY < r.top + 52) wrap.scrollTop -= 10;
        else if (ev.clientY > r.bottom - 52) wrap.scrollTop += 10;
      }
      const hoverRow = findHoverRow(ev.clientY);
      latestHoverRow = hoverRow;
      if (!dragStarted) {
        dragStarted = true;
        setDrag({
          task,
          fromRow,
          x: ev.clientX,
          y: ev.clientY,
          width: rect.width,
          offsetX: originOffsetX,
          offsetY: originOffsetY,
          hoverRow,
          returning: false,
          originRect: { left: rect.left, top: rect.top }
        });
      } else {
        setDrag((prev) => prev ? { ...prev, x: ev.clientX, y: ev.clientY, hoverRow } : null);
      }
    };
    const onCancel = () => {
      cleanup();
      setDrag(null);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      if (!dragMovedRef.current) {
        setDrag(null);
        setSelectedTaskId(task.id);
        return;
      }
      const toRow = latestHoverRow;
      if (!toRow || toRow === fromRow) {
        setDrag((prev) => prev ? { ...prev, returning: true } : null);
        window.setTimeout(() => setDrag(null), 190);
        return;
      }
      const allowed = isDragTransitionAllowed(task, fromRow, toRow);
      if (!allowed) {
        const reason = getDragBlockReason(task, fromRow, toRow);
        board.showToast(reason || "\u4E0D\u652F\u6301\u76F4\u63A5\u8DF3\u5173", "warn");
        board.triggerShake(task.id);
        setDrag((prev) => prev ? { ...prev, returning: true } : null);
        window.setTimeout(() => setDrag(null), 190);
        return;
      }
      setDrag(null);
      if (toRow === "confirm") {
        void board.bumpSpec(task.id, "dragged_to_confirm", void 0, true);
      } else if (toRow === "developing") {
        if (fromRow === "confirm" && task.specVersion < 1) {
          void board.lockSpec(task.id, task.summary || task.title, true);
        } else {
          void board.transitionStage(task.id, "developing", "drag_move");
        }
      }
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };
  const renderCardFace = (task, rowKey, isClone = false) => {
    const project = board.projectsById[task.projectId];
    const isGhost = task.stage === "queued";
    const gateBlocked = isTaskGateBlocked(task, board.gatesByTask);
    const isStopped = Boolean(task.stoppedReason);
    const faceCls = [
      "tb-card-face",
      isGhost ? "is-ghost" : "",
      selectedTaskId === task.id && !isClone ? "selected" : "",
      isStopped ? "stopped" : "",
      gateBlocked ? "danger-edge" : "",
      drag?.task.id === task.id && !isClone ? "is-origin" : "",
      board.justArrivedTaskId === task.id && !isClone ? "just-arrived" : "",
      board.justShookTaskId === task.id && !isClone ? "just-shook" : "",
      `tb-stage-${rowKey === "verifying" ? "verify" : rowKey}`
    ].filter(Boolean).join(" ");
    const dotCls = isStopped ? "tb-dot tb-dot-warn" : gateBlocked ? "tb-dot tb-dot-danger" : isGhost ? "tb-dot tb-dot-dev tb-dot-hollow" : rowKey === "confirm" ? "tb-dot tb-dot-confirm tb-dot-pulse" : rowKey === "developing" ? "tb-dot tb-dot-dev" : rowKey === "verifying" ? "tb-dot tb-dot-verify" : "tb-dot tb-dot-test";
    return /* @__PURE__ */ import_react12.default.createElement("div", { className: faceCls }, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-card-band" }, /* @__PURE__ */ import_react12.default.createElement("span", { className: `tb-card-stage${isStopped ? " is-warn" : gateBlocked ? " is-danger" : ""}` }, /* @__PURE__ */ import_react12.default.createElement("span", { className: dotCls }), isStopped ? "\u8282\u70B9\u79BB\u7EBF\u505C\u7EBF" : gateBlocked ? "\u9632\u4F5C\u5F0A\u62E6\u622A" : task.paused ? "\u5DF2\u624B\u52A8\u6682\u505C" : getStageLabel(task.stage)), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-card-id" }, "v", task.specVersion)), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-card-body" }, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-card-title" }, task.title), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-card-sub" }, task.summary || (project ? project.name : ""))), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-card-foot" }, /* @__PURE__ */ import_react12.default.createElement("span", null, project?.name ?? "", " \xB7 ", formatUpdatedLabel(task.updatedAt)), (task.stage === "developing" || task.stage === "verifying") && !task.paused && !isStopped ? /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-mini-bar" }, /* @__PURE__ */ import_react12.default.createElement("i", { style: { width: task.stage === "verifying" ? "76%" : "48%" } })) : task.deviceTestTarget === "pc_only" ? /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-pill" }, "\u4EC5\u7535\u8111") : null));
  };
  return /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-desktop" }, /* @__PURE__ */ import_react12.default.createElement("header", { className: "tb-topbar" }, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-brand" }, /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-brand-mark" }, /* @__PURE__ */ import_react12.default.createElement(IconBoard, { size: 14 })), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-brand-title" }, "\u4EFB\u52A1\u770B\u677F"), /* @__PURE__ */ import_react12.default.createElement(
    "span",
    {
      className: `tb-conn-dot${board.connectionState === "reconnecting" ? " is-reconnecting" : board.connectionState === "offline" ? " is-offline" : ""}`,
      title: board.connectionState === "connected" ? "\u5B9E\u65F6\u4E8B\u4EF6\u6D41\u5DF2\u8FDE\u63A5" : board.connectionState === "reconnecting" ? "\u6B63\u5728\u91CD\u8FDE\u2026" : "\u5F53\u524D\u79BB\u7EBF"
    }
  )), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-topbar-right" }, /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-cap-btn${pool.hasError ? " is-err" : pool.hasWarn ? " is-warn" : ""}`,
      onClick: () => setNodesOpen((v) => !v)
    },
    "AI \u52A9\u624B ",
    pool.ready,
    "/",
    pool.total,
    " \u5728\u7EBF",
    pool.missingLabel
  ), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm",
      onClick: () => setModal({ kind: "settings" })
    },
    /* @__PURE__ */ import_react12.default.createElement(IconSettings, { size: 14 }),
    "\u8BBE\u7F6E"
  ))), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-toolbar" }, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-proj-tabs" }, /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-tab${selectedProjectId === "all" ? " active" : ""}`,
      onClick: () => setSelectedProjectId("all")
    },
    "\u5168\u90E8"
  ), activeProjects.map((proj) => /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      key: proj.id,
      type: "button",
      className: `tb-tab${selectedProjectId === proj.id ? " active" : ""}`,
      onClick: () => setSelectedProjectId(proj.id),
      onContextMenu: (e) => {
        e.preventDefault();
        const activeCount = board.tasks.filter(
          (t) => t.projectId === proj.id && t.stage !== "done" && t.stage !== "cancelled"
        ).length;
        setModal({ kind: "remove-project", project: proj, activeCount });
      },
      title: `${proj.rootPath}\uFF08\u53F3\u952E\u79FB\u9664\u9879\u76EE\u7ED1\u5B9A\uFF09`
    },
    proj.name
  )), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-chip-btn",
      disabled: board.connectionState !== "connected",
      onClick: () => setModal({ kind: "add-project" })
    },
    /* @__PURE__ */ import_react12.default.createElement(IconPlus, { size: 12 }),
    " \u6DFB\u52A0\u9879\u76EE"
  )), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-toolbar-right" }, /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-chip-btn${onlyWaitingHuman ? " active" : ""}`,
      onClick: () => setOnlyWaitingHuman((v) => !v)
    },
    "\u5F85\u4F60\u5904\u7406"
  ), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-search-wrap" }, /* @__PURE__ */ import_react12.default.createElement(
    "input",
    {
      ref: searchInputRef,
      type: "text",
      className: "tb-search",
      value: query,
      placeholder: "\u641C\u7D22 (Ctrl+K)",
      onChange: (e) => setQuery(e.target.value),
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionEnd: () => {
        composingRef.current = false;
      }
    }
  ), query ? /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-search-clear",
      "aria-label": "\u6E05\u7A7A\u641C\u7D22",
      onClick: () => setQuery("")
    },
    "\xD7"
  ) : null), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-seg" }, /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: board.prefs.deckMode === "deck" ? "active" : "",
      onClick: () => board.updatePrefs({ deckMode: "deck" })
    },
    "\u53E0\u653E"
  ), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: board.prefs.deckMode === "flat" ? "active" : "",
      onClick: () => board.updatePrefs({ deckMode: "flat" })
    },
    "\u5E73\u94FA"
  )), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-chip-btn${openTray === "pr_open" ? " active" : ""}`,
      onClick: () => setOpenTray((v) => v === "pr_open" ? null : "pr_open")
    },
    "\u7B49\u5F85\u5408\u5E76 ",
    countByStage("pr_open")
  ), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-chip-btn${openTray === "done" ? " active" : ""}`,
      onClick: () => setOpenTray((v) => v === "done" ? null : "done")
    },
    "\u5DF2\u5B8C\u6210 ",
    countByStage("done")
  ), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-chip-btn${openTray === "cancelled" ? " active" : ""}`,
      onClick: () => setOpenTray((v) => v === "cancelled" ? null : "cancelled")
    },
    "\u5DF2\u53D6\u6D88 ",
    countByStage("cancelled")
  ), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-icon",
      title: "\u56FE\u4F8B",
      "aria-label": "\u56FE\u4F8B",
      onClick: () => setLegendOpen((v) => !v)
    },
    "?"
  ), /* @__PURE__ */ import_react12.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-sm",
      disabled: activeProjects.length === 0 || board.connectionState !== "connected",
      onClick: () => setModal({
        kind: "create-task",
        defaultProjectId: selectedProjectId === "all" ? activeProjects[0]?.id : selectedProjectId
      })
    },
    /* @__PURE__ */ import_react12.default.createElement(IconPlus, { size: 13 }),
    " \u63D0\u65B0\u9700\u6C42"
  ))), board.connectionState !== "connected" ? /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-env-banner" }, /* @__PURE__ */ import_react12.default.createElement("span", null, board.connectionState === "offline" ? "\u5F53\u524D\u5904\u4E8E\u79BB\u7EBF\u6A21\u5F0F\uFF1A\u4EC5\u53EF\u6D4F\u89C8\u7F13\u5B58\u4E0E\u6682\u5B58\u7559\u8A00\uFF0C\u4FEE\u6539\u64CD\u4F5C\u5DF2\u7981\u7528\u3002" : "\u6B63\u5728\u91CD\u8FDE\u672C\u673A DSH \u63A7\u5236\u9762\u2026"), /* @__PURE__ */ import_react12.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", onClick: () => void board.refreshAll() }, "\u91CD\u8BD5\u8FDE\u63A5")) : null, /* @__PURE__ */ import_react12.default.createElement(
    "div",
    {
      ref: boardWrapRef,
      className: `tb-board-wrap${selectedTask ? " depth-back" : ""}`
    },
    activeProjects.length === 0 && !board.loading ? /* @__PURE__ */ import_react12.default.createElement("section", { className: "tb-onboard" }, /* @__PURE__ */ import_react12.default.createElement("div", null, /* @__PURE__ */ import_react12.default.createElement("h1", null, "\u5F00\u59CB\u4F7F\u7528\u4EFB\u52A1\u770B\u677F"), /* @__PURE__ */ import_react12.default.createElement("p", null, "\u5148\u914D\u7F6E AI \u52A9\u624B\u6C60\u4E0E\u5E76\u53D1\u4E0A\u9650\uFF0C\u518D\u7ED1\u5B9A\u7B2C\u4E00\u4E2A\u72EC\u7ACB\u9879\u76EE\u6587\u4EF6\u5939\u3002")), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-onboard-grid" }, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-surface-card" }, /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-step-num" }, "1"), /* @__PURE__ */ import_react12.default.createElement("strong", null, "\u914D\u7F6E AI \u52A9\u624B\u4E0E\u540C\u65F6\u5E72\u6D3B\u6570"), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-approach-desc" }, "\u5F53\u524D\u5DF2\u5C31\u7EEA ", pool.ready, "/", pool.total, " \u4E2A\u8282\u70B9\uFF1B\u70B9\u5F00\u53EF\u67E5\u770B 5 \u6001\u5E76\u81EA\u5B9A\u4E49\u5E76\u53D1\u4E0A\u9650\u3002"), /* @__PURE__ */ import_react12.default.createElement("button", { type: "button", className: "tb-btn", onClick: () => setNodesOpen(true) }, "\u6253\u5F00 AI \u52A9\u624B\u6C60")), /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-surface-card" }, /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-step-num" }, "2"), /* @__PURE__ */ import_react12.default.createElement("strong", null, "\u7ED1\u5B9A\u7B2C\u4E00\u4E2A\u72EC\u7ACB\u9879\u76EE\u6587\u4EF6\u5939"), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-approach-desc" }, "\u4E0D\u5F3A\u5EFA\u603B\u76EE\u5F55\uFF1B\u6BCF\u4E2A\u9879\u76EE\u72EC\u7ACB\u7ED1\u5B9A\u8DEF\u5F84\u5E76\u81EA\u52A8\u63A2\u6D4B Git / \u810F\u6539\u52A8\u72B6\u6001\u3002"), /* @__PURE__ */ import_react12.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-primary",
        disabled: board.connectionState !== "connected",
        onClick: () => setModal({ kind: "add-project" })
      },
      "\u6DFB\u52A0\u9879\u76EE\u6587\u4EF6\u5939"
    )))) : /* @__PURE__ */ import_react12.default.createElement(import_react12.default.Fragment, null, openTray ? /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-tray-drawer" }, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-row-between", style: { marginBottom: 8 } }, /* @__PURE__ */ import_react12.default.createElement("strong", { style: { fontSize: 12.5 } }, getStageLabel(openTray), "\uFF08", trayTasks.length, "\uFF09"), /* @__PURE__ */ import_react12.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-ghost", onClick: () => setOpenTray(null) }, "\u6536\u8D77")), trayTasks.length === 0 ? /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-acc-summary" }, "\u6682\u65E0\u4EFB\u52A1") : /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-tray-grid" }, trayTasks.map((t) => /* @__PURE__ */ import_react12.default.createElement(
      "button",
      {
        key: t.id,
        type: "button",
        className: "tb-tray-card",
        onClick: () => setSelectedTaskId(t.id)
      },
      /* @__PURE__ */ import_react12.default.createElement("strong", { style: { fontSize: 13 } }, t.title),
      /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-acc-summary" }, board.projectsById[t.projectId]?.name ?? "", " \xB7 ", formatUpdatedLabel(t.updatedAt))
    )))) : null, /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-rows" }, BOARD_ROWS.map((rowMeta) => {
      const rowTasks = filteredTasks.filter((t) => getTaskRowKey(t) === rowMeta.key);
      const isHover = drag?.hoverRow === rowMeta.key && drag.fromRow !== rowMeta.key;
      const allowDrop = isHover && drag ? isDragTransitionAllowed(drag.task, drag.fromRow, rowMeta.key) : false;
      const blockReason = isHover && drag && !allowDrop ? getDragBlockReason(drag.task, drag.fromRow, rowMeta.key) : "";
      return /* @__PURE__ */ import_react12.default.createElement(
        "section",
        {
          key: rowMeta.key,
          ref: (el) => {
            rowRefs.current[rowMeta.key] = el;
          },
          "data-row-key": rowMeta.key,
          className: `tb-row${rowMeta.key === "developing" || rowMeta.key === "verifying" ? " is-ai" : ""}${isHover ? allowDrop ? " drop-allow" : " drop-blocked" : ""}`
        },
        /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-row-head" }, /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-row-title-line" }, /* @__PURE__ */ import_react12.default.createElement("span", { className: `tb-dot ${rowMeta.dotCls}` }), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-row-title" }, rowMeta.label), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-row-count" }, rowTasks.length)), /* @__PURE__ */ import_react12.default.createElement("span", { className: "tb-row-cue" }, isHover ? allowDrop ? "\u677E\u5F00\u6D41\u8F6C\u81F3\u6B64\u9636\u6BB5" : blockReason : "")),
        /* @__PURE__ */ import_react12.default.createElement(
          "div",
          {
            className: `tb-deck-row${board.prefs.deckMode === "flat" ? " is-flat" : " is-deck"}${rowTasks.length === 0 ? " is-empty" : ""}${drag ? " is-dragging" : ""}`
          },
          rowTasks.length === 0 ? /* @__PURE__ */ import_react12.default.createElement("div", { className: "tb-row-empty" }, rowMeta.emptyHint) : rowTasks.map((task, idx) => /* @__PURE__ */ import_react12.default.createElement(
            "div",
            {
              key: task.id,
              className: "tb-card-slot",
              role: "button",
              tabIndex: 0,
              style: { zIndex: idx + 1 },
              "data-task-id": task.id,
              onPointerDown: (e) => startCardDrag(e, task, rowMeta.key),
              onClick: () => {
                if (!dragMovedRef.current) setSelectedTaskId(task.id);
              },
              onKeyDown: (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setSelectedTaskId(task.id);
                }
              }
            },
            renderCardFace(task, rowMeta.key)
          ))
        )
      );
    })))
  ), drag ? /* @__PURE__ */ import_react12.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react12.default.createElement(
    "div",
    {
      className: `tb-drag-clone${drag.hoverRow && drag.hoverRow !== drag.fromRow && !isDragTransitionAllowed(drag.task, drag.fromRow, drag.hoverRow) ? " is-blocked" : ""}${drag.returning ? " is-returning" : ""}`,
      style: {
        width: `${drag.width}px`,
        left: 0,
        top: 0,
        transform: drag.returning ? `translate3d(${drag.originRect.left}px, ${drag.originRect.top}px, 0) scale(1)` : `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0) scale(1.03)`
      }
    },
    renderCardFace(drag.task, drag.fromRow, true)
  )) : null, nodesOpen ? /* @__PURE__ */ import_react12.default.createElement(NodesPopover, { board, onClose: () => setNodesOpen(false) }) : null, legendOpen ? /* @__PURE__ */ import_react12.default.createElement(LegendPopover, { reducedMotion: board.prefs.reducedMotion, onClose: () => setLegendOpen(false) }) : null, selectedTask ? /* @__PURE__ */ import_react12.default.createElement(
    DesktopDrawer,
    {
      task: selectedTask,
      board,
      onClose: () => setSelectedTaskId(null),
      onOpenModal: (nextModal) => setModal(nextModal)
    }
  ) : null, /* @__PURE__ */ import_react12.default.createElement(
    BoardModalHost,
    {
      modal,
      board,
      activeProjects,
      onClose: () => setModal(null)
    }
  ));
}

// src/client/components/mobile-shell.tsx
var import_react15 = __toESM(require("react"), 1);

// src/client/components/mobile-settings.tsx
var import_react13 = __toESM(require("react"), 1);
function MobileSettingsRoot({
  board,
  onOpenSubpage
}) {
  const readyCount = board.nodes.filter(
    (n) => n.connState === "active_online" || n.connState === "standby_wakeable"
  ).length;
  const activeProjCount = board.projects.filter((p) => p.status === "active").length;
  const pendingOutbox = board.outbox.filter((o) => o.status !== "sent").length;
  const activePreviews = board.previews.filter((p) => p.status === "active").length;
  return /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-view anim-tab" }, /* @__PURE__ */ import_react13.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-phone-title" }, "\u8BBE\u7F6E"))), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-phone-body" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-label" }, /* @__PURE__ */ import_react13.default.createElement("span", null, "\u534F\u4F5C\u4E0E\u8FDE\u63A5")), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-list" }, /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-wx-row", onClick: () => onOpenSubpage("nodes") }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "AI \u52A9\u624B\u4E0E\u5E76\u53D1")), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-right" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-setting-val" }, readyCount, "/", board.nodes.length), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react13.default.createElement(IconChevronRight, { size: 14 })))), /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-wx-row", onClick: () => onOpenSubpage("projects") }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u9879\u76EE\u7BA1\u7406")), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-right" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-setting-val" }, activeProjCount, " \u4E2A"), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react13.default.createElement(IconChevronRight, { size: 14 })))), /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-wx-row", onClick: () => onOpenSubpage("memory") }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u8FDE\u63A5\u4E0E\u8BB0\u5FC6\u5E93")), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-right" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: `tb-m-setting-val${pendingOutbox > 0 ? " is-warn" : " is-ok"}` }, pendingOutbox > 0 ? `\u5F85\u53D1 ${pendingOutbox}` : "\u5DF2\u540C\u6B65"), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react13.default.createElement(IconChevronRight, { size: 14 })))), /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-wx-row", onClick: () => onOpenSubpage("previews") }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u9884\u89C8\u7A97\u53E3\u7BA1\u7406")), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-right" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-setting-val" }, activePreviews, " \u6D3B\u8DC3"), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react13.default.createElement(IconChevronRight, { size: 14 }))))), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-label" }, /* @__PURE__ */ import_react13.default.createElement("span", null, "\u504F\u597D\u8BBE\u7F6E")), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-list" }, /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-wx-row", onClick: () => onOpenSubpage("appearance") }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u5916\u89C2")), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-right" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-setting-val" }, board.prefs.theme === "dark" ? "\u6DF1\u8272" : board.prefs.theme === "light" ? "\u6D45\u8272" : "\u8DDF\u968F\u5BBF\u4E3B"), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react13.default.createElement(IconChevronRight, { size: 14 })))), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-row" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u95F2\u7F6E\u65F6\u81EA\u52A8\u5524\u9192\u5916\u90E8\u52A9\u624B")), /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": board.prefs.wakeExternalIdle,
      className: `tb-switch${board.prefs.wakeExternalIdle ? " on" : ""}`,
      onClick: () => board.updatePrefs({ wakeExternalIdle: !board.prefs.wakeExternalIdle })
    }
  )), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-row" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u9ED8\u8BA4\u5B8C\u6210\u65B9\u5F0F")), /* @__PURE__ */ import_react13.default.createElement(
    "select",
    {
      className: "tb-select",
      style: { width: 120 },
      value: board.prefs.defaultFinishMode,
      onChange: (e) => board.updatePrefs({
        defaultFinishMode: e.target.value
      })
    },
    /* @__PURE__ */ import_react13.default.createElement("option", { value: "pr_open" }, "\u5F00 PR"),
    /* @__PURE__ */ import_react13.default.createElement("option", { value: "local_merge" }, "\u672C\u5730\u5408\u5E76")
  )), /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-wx-row", onClick: () => onOpenSubpage("advanced") }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u66F4\u591A\u9AD8\u7EA7\u4E0E\u52A8\u6548")), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react13.default.createElement(IconChevronRight, { size: 14 }))))));
}
function MobileSettingsSubpage({
  page,
  board,
  onBack,
  onOpenModal
}) {
  const offline = isMutationBlockedOffline(board.connectionState);
  const titleMap = {
    nodes: "AI \u52A9\u624B\u4E0E\u5E76\u53D1",
    projects: "\u9879\u76EE\u7BA1\u7406",
    memory: "\u8FDE\u63A5\u4E0E\u8BB0\u5FC6\u5E93",
    previews: "\u9884\u89C8\u7A97\u53E3\u7BA1\u7406",
    appearance: "\u5916\u89C2",
    advanced: "\u66F4\u591A\u9AD8\u7EA7\u4E0E\u52A8\u6548"
  };
  return /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-view anim-push" }, /* @__PURE__ */ import_react13.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-phone-back", onClick: onBack }, /* @__PURE__ */ import_react13.default.createElement(IconChevronLeft, { size: 16 }), "\u8FD4\u56DE"), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-phone-title is-sub" }, titleMap[page]))), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-phone-body", style: { paddingTop: 12 } }, page === "nodes" ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-list" }, board.nodes.length === 0 ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-row" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-setting-val" }, "\u6682\u65E0\u5DF2\u767B\u8BB0\u8282\u70B9")) : board.nodes.map((node) => /* @__PURE__ */ import_react13.default.createElement("div", { key: node.id, className: "tb-m-node-wrap" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-node-row" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-node-trigger" }, /* @__PURE__ */ import_react13.default.createElement(NodeGlyph, { connState: node.connState }), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-name" }, node.displayName), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-desc" }, CONN_META[node.connState].label, " \xB7 ", node.loadState === "busy" ? "\u5FD9\u788C" : "\u7A7A\u95F2"))), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-stepper" }, /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      disabled: offline || node.maxConcurrency <= 1,
      onClick: () => void board.setNodeConcurrency(node.id, node.maxConcurrency - 1)
    },
    "\u2212"
  ), /* @__PURE__ */ import_react13.default.createElement("span", null, node.maxConcurrency), /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      disabled: offline,
      onClick: () => void board.setNodeConcurrency(node.id, node.maxConcurrency + 1)
    },
    "+"
  ))), node.errorReason ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-node-extra" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-notice tb-notice-danger" }, node.errorReason)) : null))) : page === "projects" ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-card-stack" }, board.projects.filter((p) => p.status === "active").map((proj) => {
    const activeCount = board.tasks.filter(
      (t) => t.projectId === proj.id && t.stage !== "done" && t.stage !== "cancelled"
    ).length;
    return /* @__PURE__ */ import_react13.default.createElement("div", { key: proj.id, className: "tb-m-mini-card" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react13.default.createElement("strong", { className: "tb-m-mini-title" }, proj.name), /* @__PURE__ */ import_react13.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-sm tb-btn-danger",
        disabled: offline,
        onClick: () => onOpenModal({ kind: "remove-project", project: proj, activeCount })
      },
      "\u79FB\u9664"
    )), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-sess-meta-path" }, proj.rootPath), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-mini-sub" }, /* @__PURE__ */ import_react13.default.createElement("span", null, proj.isGitRepo ? "Git \u9694\u79BB" : "\u666E\u901A\u6587\u4EF6\u5939", " \xB7 \u6D3B\u8DC3 ", activeCount, " \u9879")));
  }), /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline,
      onClick: () => onOpenModal({ kind: "add-project" })
    },
    "\u6DFB\u52A0\u72EC\u7ACB\u9879\u76EE\u6587\u4EF6\u5939"
  )) : page === "memory" ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-card-stack" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-mini-card" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react13.default.createElement("strong", null, "\u5B9E\u65F6\u8FDE\u63A5\u72B6\u6001"), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-pill" }, board.connectionState)), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-mini-sub" }, "\u6700\u65B0\u4E8B\u4EF6\u6E38\u6807 #", board.latestEventId)), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-mini-card" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react13.default.createElement("strong", null, "\u8BB0\u5FC6\u5E93\u5F85\u53D1 Outbox"), /* @__PURE__ */ import_react13.default.createElement("span", null, board.outbox.filter((o) => o.status !== "sent").length, " \u6761")), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm tb-btn-primary", disabled: offline, onClick: () => void board.flushOutbox() }, "\u7ACB\u5373\u63A8\u9001"), /* @__PURE__ */ import_react13.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", disabled: offline, onClick: () => void board.requeueOutbox() }, "\u91CD\u6392\u5931\u8D25\u9879")))) : page === "previews" ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-card-stack" }, board.previews.length === 0 ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-mini-card is-static" }, "\u6682\u65E0\u767B\u8BB0\u7684\u9884\u89C8\u7A97\u53E3") : board.previews.map((pv) => /* @__PURE__ */ import_react13.default.createElement("div", { key: pv.id, className: "tb-m-mini-card" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-row-between" }, /* @__PURE__ */ import_react13.default.createElement("strong", null, pv.kind, " \xB7 v", pv.round), /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-pill" }, pv.status)), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-actions" }, /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm",
      disabled: offline || pv.status !== "active",
      onClick: () => void board.togglePreviewSleepOrStop(pv.id, "sleep")
    },
    "\u4F11\u7720"
  ), /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-danger",
      disabled: offline || pv.status === "stopped",
      onClick: () => void board.togglePreviewSleepOrStop(pv.id, "stop")
    },
    "\u505C\u6B62"
  ))))) : page === "appearance" ? /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-m-card-stack" }, ["auto", "light", "dark"].map((t) => /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      key: t,
      type: "button",
      className: `tb-m-pref-row${board.prefs.theme === t ? " picked" : ""}`,
      onClick: () => board.updatePrefs({ theme: t })
    },
    /* @__PURE__ */ import_react13.default.createElement("span", null, t === "auto" ? "\u8DDF\u968F\u5BBF\u4E3B\u4E3B\u9898" : t === "light" ? "\u6D45\u8272\u6A21\u5F0F" : "\u6DF1\u8272\u6A21\u5F0F"),
    board.prefs.theme === t ? /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-m-pref-check" }, "\u2713") : null
  ))) : /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-list" }, /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-row" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u51CF\u5F31\u754C\u9762\u52A8\u6548")), /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": board.prefs.reducedMotion,
      className: `tb-switch${board.prefs.reducedMotion ? " on" : ""}`,
      onClick: () => board.updatePrefs({ reducedMotion: !board.prefs.reducedMotion })
    }
  )), /* @__PURE__ */ import_react13.default.createElement("div", { className: "tb-wx-row" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react13.default.createElement("span", { className: "tb-wx-name" }, "\u9884\u89C8\u73AF\u5883\u5F00\u542F\u5B9E\u65F6\u6A21\u578B\u8C03\u7528")), /* @__PURE__ */ import_react13.default.createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": board.prefs.previewLiveModel,
      className: `tb-switch${board.prefs.previewLiveModel ? " on" : ""}`,
      onClick: () => board.updatePrefs({ previewLiveModel: !board.prefs.previewLiveModel })
    }
  )))));
}

// src/client/components/mobile-task-page.tsx
var import_react14 = __toESM(require("react"), 1);
function MobileTaskPage({
  task,
  board,
  activeTab,
  sessionOpen,
  sessionFocusId,
  onChangeTab,
  onBack,
  onOpenSession,
  onCloseSession,
  onOpenModal
}) {
  const [moreOpen, setMoreOpen] = (0, import_react14.useState)(false);
  const [specDraft, setSpecDraft] = (0, import_react14.useState)(task.lockedSpecText ?? task.summary ?? task.title);
  (0, import_react14.useEffect)(() => {
    setSpecDraft(task.lockedSpecText ?? task.summary ?? task.title);
    void board.loadTaskDetail(task.id);
  }, [task.id, task.specVersion]);
  const offline = isMutationBlockedOffline(board.connectionState);
  const messages = board.messagesByTask[task.id] ?? [];
  const taskAttachments = board.attachmentsByTask[task.id] ?? [];
  const runs = board.runsByTask[task.id] ?? [];
  const offlineMsgs = board.offlineQueue.filter((q) => q.taskId === task.id);
  const specPrompts = board.specPromptsByTask[task.id] ?? [];
  const gateBlocked = isTaskGateBlocked(task, board.gatesByTask);
  const previews = board.previews.filter((p) => p.taskId === task.id && p.status !== "stopped");
  const isTerminal = task.stage === "done" || task.stage === "cancelled";
  const implNodeIds = runs.filter((r) => r.role === "implement").map((r) => r.nodeId);
  const activeRun = [...runs].reverse().find((r) => r.status === "running");
  const openRealPreview = async (previewId) => {
    if (offline) {
      board.showToast("\u65AD\u7F51\u4E2D\uFF0C\u65E0\u6CD5\u6253\u5F00\u5B9E\u65F6\u9884\u89C8", "warn");
      return;
    }
    try {
      const res = await board.api.issuePreviewAccess(previewId);
      const safe = safeExternalUrl(res.access.url);
      if (!safe) {
        board.showToast("\u9884\u89C8\u5730\u5740\u65E0\u6548", "danger");
        return;
      }
      window.open(safe, "_blank", "noopener,noreferrer");
    } catch {
      board.showToast("\u83B7\u53D6\u5B89\u5168\u9884\u89C8\u4EE4\u724C\u5931\u8D25", "danger");
    }
  };
  if (sessionOpen) {
    const ordered = sessionFocusId ? [...runs].sort(
      (a, b) => a.sessionId === sessionFocusId ? -1 : b.sessionId === sessionFocusId ? 1 : a.createdAt - b.createdAt
    ) : runs;
    return /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-view anim-push" }, /* @__PURE__ */ import_react14.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react14.default.createElement("button", { type: "button", className: "tb-phone-back", onClick: onCloseSession }, /* @__PURE__ */ import_react14.default.createElement(IconChevronLeft, { size: 16 }), "\u8FD4\u56DE"), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-phone-title is-sub" }, "AI \u6267\u884C\u8FC7\u7A0B"))), /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-phone-body" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sess-page" }, ordered.length === 0 ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-mini-card is-static" }, "\u6682\u65E0\u771F\u5B9E\u4F1A\u8BDD\u8BB0\u5F55") : /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sess-timeline" }, ordered.map((run) => /* @__PURE__ */ import_react14.default.createElement(
      "div",
      {
        key: run.id,
        className: `tb-sess-step${run.status === "accepted" ? " is-ok" : ""}`
      },
      /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sess-step-head" }, /* @__PURE__ */ import_react14.default.createElement("span", null, board.nodesById[run.nodeId]?.displayName ?? run.nodeId, " \xB7 ", run.role), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-sess-step-tag" }, formatShortTime(run.createdAt))),
      /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sess-meta-path tb-row-between" }, /* @__PURE__ */ import_react14.default.createElement("span", null, "\u4F1A\u8BDD\uFF1A", run.sessionId), board.onJumpToDshSession ? /* @__PURE__ */ import_react14.default.createElement(
        "button",
        {
          type: "button",
          className: "tb-btn tb-btn-sm tb-btn-ghost",
          onClick: () => board.onJumpToDshSession?.(run.sessionId)
        },
        "\u6253\u5F00\u771F\u5B9E DSH \u4F1A\u8BDD \u203A"
      ) : null),
      run.summary ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sess-step-txt" }, run.summary) : null
    ))))));
  }
  return /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-view anim-push", style: { position: "relative" } }, /* @__PURE__ */ import_react14.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react14.default.createElement("button", { type: "button", className: "tb-phone-back", onClick: onBack }, /* @__PURE__ */ import_react14.default.createElement(IconChevronLeft, { size: 16 }), "\u8FD4\u56DE"), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-phone-title is-sub" }, task.title)), /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-phone-head-actions" }, /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-head-plus",
      "aria-label": "\u66F4\u591A\u64CD\u4F5C",
      onClick: () => setMoreOpen((v) => !v)
    },
    /* @__PURE__ */ import_react14.default.createElement(IconMore, { size: 18 })
  ))), moreOpen ? /* @__PURE__ */ import_react14.default.createElement(import_react14.default.Fragment, null, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-plus-backdrop", onClick: () => setMoreOpen(false) }), /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-plus-menu" }, canResumeTask(task) ? /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-plus-item",
      disabled: offline,
      onClick: () => {
        setMoreOpen(false);
        void board.resumeTask(task.id);
      }
    },
    "\u7EE7\u7EED\u6267\u884C"
  ) : canPauseTask(task) ? /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-plus-item",
      disabled: offline,
      onClick: () => {
        setMoreOpen(false);
        void board.pauseTask(task.id, "mobile_menu_pause");
      }
    },
    "\u6682\u505C\u4EFB\u52A1"
  ) : null, /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-plus-item",
      onClick: () => {
        setMoreOpen(false);
        onOpenSession(null);
      }
    },
    "\u67E5\u770B AI \u6267\u884C\u8FC7\u7A0B"
  ), !isTerminal ? /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-plus-item",
      style: { color: "var(--tb-ink-danger)" },
      disabled: offline,
      onClick: () => {
        setMoreOpen(false);
        onOpenModal({ kind: "cancel-task", task });
      }
    },
    "\u53D6\u6D88/\u7EC8\u6B62\u4EFB\u52A1"
  ) : null)) : null, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-task-seg-wrap" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-task-seg" }, /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-m-task-seg-btn${activeTab === "chat" ? " active" : ""}`,
      onClick: () => onChangeTab("chat")
    },
    "\u534F\u4F5C\u5BF9\u8BDD",
    /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-seg-cnt" }, messages.length + offlineMsgs.length)
  ), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-m-task-seg-btn${activeTab === "work" ? " active" : ""}`,
      onClick: () => onChangeTab("work")
    },
    "\u5F53\u524D\u5904\u7406"
  ))), activeTab === "chat" ? /* @__PURE__ */ import_react14.default.createElement(
    ChatStream,
    {
      task,
      api: board.api,
      messages,
      attachments: taskAttachments,
      offlineMessages: offlineMsgs,
      specPrompts,
      nodes: board.nodes,
      nodesById: board.nodesById,
      connectionState: board.connectionState,
      onUploadAttachment: (file) => board.uploadTaskAttachment(task.id, file),
      onDeleteAttachment: (attId) => board.deleteTaskAttachment(task.id, attId),
      onSend: (content, opts) => board.sendTaskMessage(task, content, opts),
      onResolveSpecPrompt: (localId, action) => board.resolveSpecPrompt(task.id, localId, action),
      onOpenSession,
      onCreateTaskFromText: (text) => onOpenModal({ kind: "create-task", defaultProjectId: task.projectId, prefillText: text }),
      onToast: board.showToast
    }
  ) : /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-body" }, task.stoppedReason ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card is-warn" }, /* @__PURE__ */ import_react14.default.createElement("strong", null, "\u8282\u70B9\u79BB\u7EBF\u5DF2\u505C\u7EBF"), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-card-sub" }, task.stoppedReason), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline,
      onClick: () => onOpenModal({
        kind: "reassign",
        task,
        forbidNodeIds: task.stage === "verifying" ? implNodeIds : []
      })
    },
    "\u624B\u52A8\u6539\u6D3E\u5728\u7EBF\u8282\u70B9"
  )) : null, task.paused ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card" }, /* @__PURE__ */ import_react14.default.createElement("strong", null, "\u5DF2\u624B\u52A8\u6682\u505C\uFF08", getStageLabel(task.stage), "\uFF09"), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline,
      onClick: () => void board.resumeTask(task.id)
    },
    "\u7EE7\u7EED\u6267\u884C"
  )) : null, gateBlocked ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card is-danger" }, /* @__PURE__ */ import_react14.default.createElement("strong", null, "\u9632\u4F5C\u5F0A/\u673A\u68B0\u68C0\u67E5\u62E6\u622A"), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-card-sub" }, task.circuitBreakerReason ?? "\u5B58\u5728\u8FDD\u89C4\u9879"), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline,
      onClick: () => void board.transitionStage(task.id, "developing", "gate_rejected_rework")
    },
    "\u9000\u56DE\u91CD\u65B0\u4FEE\u6539"
  )) : null, activeRun ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-head" }, /* @__PURE__ */ import_react14.default.createElement("span", null, /* @__PURE__ */ import_react14.default.createElement(
    "span",
    {
      className: "tb-dot is-pulse",
      style: { background: "var(--tb-c-doing)", marginRight: 6 }
    }
  ), "AI \u6B63\u5728\u6267\u884C\uFF08", activeRun.role === "research" ? "\u6478\u5E95\u5206\u6790" : activeRun.role === "implement" ? "\u5F00\u53D1\u5B9E\u73B0" : "\u72EC\u7ACB\u76F2\u5BA1", "\u4E2D\uFF09\u2026"), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm tb-btn-ghost",
      onClick: () => onOpenSession(activeRun.sessionId)
    },
    "\u56F4\u89C2\u4F1A\u8BDD \u203A"
  ))) : null, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-head" }, /* @__PURE__ */ import_react14.default.createElement("strong", null, getStageLabel(task.stage)), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-pill" }, "v", task.specVersion)), task.deviceTestTarget === "pc_only" ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-notice tb-notice-info" }, "\u6B64\u6210\u54C1\u4E3A\u7535\u8111\u7AEF\u4E13\u5C5E\u5DE5\u5177/\u811A\u672C\uFF0C\u624B\u673A\u7AEF\u4EC5\u5C55\u793A\u6458\u8981\u4E0E\u6838\u5BF9\u8981\u70B9\uFF0C\u4E0D\u63D0\u4F9B\u8BD5\u8DD1\u8868\u5355\u3002", /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-actions", style: { marginTop: 8 } }, /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm",
      onClick: () => onChangeTab("chat")
    },
    "\u53BB\u5BF9\u8BDD\u7559\u8A00"
  ), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-sm",
      onClick: () => board.showToast("\u5DF2\u6807\u8BB0\u7559\u5F85\u56DE\u7535\u8111\u5B9E\u6D4B", "ok")
    },
    "\u7559\u5F85\u56DE\u7535\u8111\u5B9E\u6D4B"
  ))) : previews.length > 0 ? previews.map((pv) => {
    const access = board.api.resolvePreviewAccessUrl(pv);
    return /* @__PURE__ */ import_react14.default.createElement("div", { key: pv.id, className: "tb-deliv-card" }, /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-pill" }, access.banner), pv.kind !== "cli_or_api" ? /* @__PURE__ */ import_react14.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-btn tb-btn-primary tb-btn-block",
        disabled: offline,
        onClick: () => void openRealPreview(pv.id)
      },
      "\u6253\u5F00\u624B\u673A\u5B89\u5168\u9884\u89C8"
    ) : null);
  }) : /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-card-sub" }, task.summary || "\u6682\u65E0\u989D\u5916\u4EA4\u4ED8\u8BF4\u660E")), task.stage === "confirm" ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sec-label" }, "\u9700\u6C42\u786E\u8BA4\u5355"), /* @__PURE__ */ import_react14.default.createElement(
    "textarea",
    {
      className: "tb-textarea",
      value: specDraft,
      onChange: (e) => setSpecDraft(e.target.value)
    }
  ), /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline || !specDraft.trim(),
      onClick: () => void board.lockSpec(task.id, specDraft.trim(), true)
    },
    "\u786E\u8BA4\u9700\u6C42\u5E76\u5F00\u5DE5"
  )) : null, task.stage === "testing" ? /* @__PURE__ */ import_react14.default.createElement(
    TestingVerdictPanel,
    {
      task,
      board,
      offline,
      variant: "mobile",
      onApprovePreflight: () => onOpenModal({ kind: "preflight", task, mode: board.prefs.defaultFinishMode })
    }
  ) : null, task.stage !== "testing" ? /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-m-work-card" }, /* @__PURE__ */ import_react14.default.createElement("div", { className: "tb-sec-label" }, "\u4EFB\u52A1\u9644\u4EF6\uFF08", taskAttachments.length, "\uFF09"), /* @__PURE__ */ import_react14.default.createElement(
    AttachmentUploader,
    {
      api: board.api,
      taskId: task.id,
      attachments: taskAttachments,
      disabled: offline || task.stage === "cancelled",
      onUploadFile: (file) => board.uploadTaskAttachment(task.id, file),
      onRemoveAttachment: (attId) => board.deleteTaskAttachment(task.id, attId)
    }
  )) : null, task.stage === "cancelled" ? /* @__PURE__ */ import_react14.default.createElement(
    "button",
    {
      type: "button",
      className: "tb-btn tb-btn-primary tb-btn-block",
      disabled: offline,
      onClick: () => {
        void board.createTask({
          projectId: task.projectId,
          title: task.title,
          summary: task.summary,
          deviceTestTarget: task.deviceTestTarget
        }).then((created) => {
          if (created) onBack();
        });
      }
    },
    "\u6309\u539F\u9700\u6C42\u91CD\u65B0\u53D1\u8D77"
  ) : null, /* @__PURE__ */ import_react14.default.createElement("button", { type: "button", className: "tb-m-proc-row", onClick: () => onOpenSession(null) }, /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-proc-l" }, /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-proc-title" }, "\u67E5\u770B AI \u6267\u884C\u8FC7\u7A0B"), /* @__PURE__ */ import_react14.default.createElement("span", { className: "tb-m-proc-sub" }, runs.length, " \u6B21\u771F\u5B9E\u4F1A\u8BDD\u8BB0\u5F55")), /* @__PURE__ */ import_react14.default.createElement(IconChevronRight, { size: 14 }))));
}

// src/client/components/mobile-shell.tsx
function MobileShell({
  board,
  fullBleed
}) {
  const [route, setRoute] = (0, import_react15.useState)({
    tab: "projects",
    projectId: null,
    taskId: null,
    taskTab: "chat",
    sessionOpen: false,
    sessionFocusId: null,
    settingsPage: null
  });
  const [plusMenuOpen, setPlusMenuOpen] = (0, import_react15.useState)(false);
  const [modal, setModal] = (0, import_react15.useState)(null);
  const [folded, setFolded] = (0, import_react15.useState)({
    pr_open: true,
    done: true,
    cancelled: true
  });
  const [drag, setDrag] = (0, import_react15.useState)(null);
  const secRefs = (0, import_react15.useRef)({});
  const activeProjects = (0, import_react15.useMemo)(
    () => board.projects.filter((p) => p.status === "active"),
    [board.projects]
  );
  const validTasks = (0, import_react15.useMemo)(
    // §5.4 Rule 4: Exclude orphan tasks whose project was removed/missing
    () => board.tasks.filter((t) => board.projectsById[t.projectId]?.status === "active"),
    [board.projectsById, board.tasks]
  );
  const offline = isMutationBlockedOffline(board.connectionState);
  const todoAbnormal = (0, import_react15.useMemo)(
    () => validTasks.filter(
      (t) => t.stage !== "done" && t.stage !== "cancelled" && isTaskAbnormal(t, board.gatesByTask)
    ),
    [board.gatesByTask, validTasks]
  );
  const todoTesting = (0, import_react15.useMemo)(
    () => validTasks.filter((t) => t.stage === "testing" && !isTaskAbnormal(t, board.gatesByTask)),
    [board.gatesByTask, validTasks]
  );
  const todoConfirm = (0, import_react15.useMemo)(
    () => validTasks.filter((t) => t.stage === "confirm" && !isTaskAbnormal(t, board.gatesByTask)),
    [board.gatesByTask, validTasks]
  );
  const todoBadgeCount = todoAbnormal.length + todoTesting.length + todoConfirm.length;
  const isPrimaryTab = !route.projectId && !route.taskId && !route.settingsPage;
  const currentProject = route.projectId ? board.projectsById[route.projectId] ?? null : null;
  const currentTask = route.taskId ? board.tasks.find((t) => t.id === route.taskId) ?? null : null;
  const openTask = (task, tab = "work") => {
    setRoute((r) => ({
      ...r,
      taskId: task.id,
      taskTab: tab,
      sessionOpen: false,
      sessionFocusId: null
    }));
  };
  const toggleFold = (key) => {
    setFolded((prev) => ({ ...prev, [key]: !prev[key] }));
  };
  const startMobileDrag = (e, task, fromRow) => {
    e.stopPropagation();
    if (offline) {
      board.showToast("\u65AD\u7F51\u4E2D\uFF0C\u6682\u4E0D\u652F\u6301\u62D6\u62FD\u6D41\u8F6C", "warn");
      return;
    }
    const cardEl = e.currentTarget.closest(".tb-m-task-card");
    const rect = cardEl?.getBoundingClientRect();
    const initDrag = {
      task,
      fromRow,
      x: e.clientX,
      y: e.clientY,
      width: rect?.width ?? 320,
      hoverRow: fromRow
    };
    setDrag(initDrag);
    const onMove = (ev) => {
      let hover = null;
      for (const rk of ["confirm", "developing", "verifying", "testing"]) {
        const el = secRefs.current[rk];
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
          hover = rk;
          break;
        }
      }
      setDrag((prev) => prev ? { ...prev, x: ev.clientX, y: ev.clientY, hoverRow: hover } : null);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDrag((cur) => {
        if (!cur) return null;
        if (cur.hoverRow && cur.hoverRow !== cur.fromRow) {
          if (!isDragTransitionAllowed(cur.task, cur.fromRow, cur.hoverRow)) {
            board.showToast(getDragBlockReason(cur.task, cur.fromRow, cur.hoverRow), "warn");
            board.triggerShake(cur.task.id);
          } else if (cur.hoverRow === "confirm") {
            void board.bumpSpec(cur.task.id, "mobile_drag_confirm", void 0, true);
          } else if (cur.hoverRow === "developing") {
            if (cur.fromRow === "confirm") {
              void board.lockSpec(
                cur.task.id,
                cur.task.lockedSpecText || cur.task.summary || cur.task.title,
                true
              );
            } else {
              void board.transitionStage(cur.task.id, "developing", "mobile_drag_move");
            }
          }
        }
        return null;
      });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };
  const renderMiniTaskCard = (task, targetTab) => {
    const isWarn = Boolean(task.stoppedReason);
    const isDanger = isTaskGateBlocked(task, board.gatesByTask);
    const projName = board.projectsById[task.projectId]?.name ?? "";
    return /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        key: task.id,
        type: "button",
        className: `tb-m-mini-card${isWarn ? " is-warn" : ""}${isDanger ? " is-danger" : ""}`,
        onClick: () => openTask(task, targetTab)
      },
      /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-mini-top" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-mini-meta" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: `tb-dot${isWarn ? " tb-dot-warn" : isDanger ? " tb-dot-danger" : ""}` }), isWarn ? "\u505C\u7EBF" : isDanger ? "\u62E6\u622A" : getStageLabel(task.stage), " \xB7 ", projName), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-mini-right" }, task.deviceTestTarget === "pc_only" ? /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-pill" }, /* @__PURE__ */ import_react15.default.createElement(IconMonitor, { size: 11 }), " \u56DE\u7535\u8111\u8BD5") : null, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-mini-meta" }, formatUpdatedLabel(task.updatedAt)))),
      /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-mini-title" }, task.title)
    );
  };
  const renderProjectStageSection = (key, title, list, dragRowKey) => {
    const isFolded = Boolean(folded[key]);
    const isDropTarget = drag && dragRowKey && drag.hoverRow === dragRowKey && drag.fromRow !== dragRowKey;
    const allow = isDropTarget && drag && dragRowKey ? isDragTransitionAllowed(drag.task, drag.fromRow, dragRowKey) : false;
    return /* @__PURE__ */ import_react15.default.createElement(
      "div",
      {
        key,
        ref: (el) => {
          if (dragRowKey) secRefs.current[dragRowKey] = el;
        },
        className: `tb-m-sec${isDropTarget ? allow ? " m-drop-allow" : " m-drop-blocked" : ""}`
      },
      list.length === 0 ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-sec-head is-static" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-l" }, title), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-r" }, "0")) : /* @__PURE__ */ import_react15.default.createElement("button", { type: "button", className: "tb-m-sec-head", onClick: () => toggleFold(key) }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-l" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-chev" }, /* @__PURE__ */ import_react15.default.createElement(IconChevronDown, { folded: isFolded })), title), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-r" }, list.length)),
      list.length > 0 && !isFolded ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-sec-body is-cards" }, list.map((task) => {
        const rowKey = getTaskRowKey(task);
        const isGhost = task.stage === "queued";
        const isWarn = Boolean(task.stoppedReason);
        const isDanger = isTaskGateBlocked(task, board.gatesByTask);
        return /* @__PURE__ */ import_react15.default.createElement(
          "div",
          {
            key: task.id,
            className: `tb-m-task-card${isGhost ? " is-ghost" : ""}${isWarn ? " is-stopped" : ""}${isDanger ? " is-danger" : ""}${drag?.task.id === task.id ? " is-origin" : ""}`,
            "data-task-id": task.id
          },
          /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-main", role: "button", tabIndex: 0, onClick: () => openTask(task, "work") }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-top" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: `tb-m-card-stage${isWarn ? " is-warn" : isDanger ? " is-danger" : ""}` }, isWarn ? "\u505C\u7EBF\u63D0\u9192" : isDanger ? "\u9632\u4F5C\u5F0A\u62E6\u622A" : task.paused ? "\u5DF2\u6682\u505C" : getStageLabel(task.stage)), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-mini-right" }, /* @__PURE__ */ import_react15.default.createElement("span", null, formatUpdatedLabel(task.updatedAt)), rowKey ? /* @__PURE__ */ import_react15.default.createElement(
            "button",
            {
              type: "button",
              className: "tb-m-card-grip",
              "aria-label": "\u62D6\u62FD\u8C03\u6574\u9636\u6BB5",
              onClick: (e) => e.stopPropagation(),
              onPointerDown: (e) => startMobileDrag(e, task, rowKey)
            },
            /* @__PURE__ */ import_react15.default.createElement(IconGrip, { size: 13 })
          ) : null)), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-title" }, task.title), task.summary ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-sub" }, task.summary) : null)
        );
      })) : null
    );
  };
  return /* @__PURE__ */ import_react15.default.createElement("div", { className: fullBleed ? "tb-m-mobile-full" : "", style: { height: "100%" } }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-mobile-stage" }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone" }, /* @__PURE__ */ import_react15.default.createElement("div", { className: `tb-phone-screen${modal ? " is-depth-back" : ""}` }, board.connectionState !== "connected" ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-iroh-bar" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-iroh-bar-msg" }, /* @__PURE__ */ import_react15.default.createElement(
    "span",
    {
      className: `tb-conn-dot${board.connectionState === "reconnecting" ? " is-reconnecting" : " is-offline"}`
    }
  ), board.connectionState === "offline" ? "\u5DF2\u65AD\u7F51\uFF1A\u53EF\u770B\u7F13\u5B58\u4E0E\u6682\u5B58\u7559\u8A00\uFF0C\u5199\u64CD\u4F5C\u5DF2\u7981\u7528" : "\u6B63\u5728\u91CD\u8FDE\u7535\u8111\u2026"), /* @__PURE__ */ import_react15.default.createElement("button", { type: "button", className: "tb-btn tb-btn-sm", onClick: () => void board.refreshAll() }, "\u91CD\u8FDE")) : null, currentTask ? /* @__PURE__ */ import_react15.default.createElement(
    MobileTaskPage,
    {
      task: currentTask,
      board,
      activeTab: route.taskTab,
      sessionOpen: route.sessionOpen,
      sessionFocusId: route.sessionFocusId,
      onChangeTab: (tab) => setRoute((r) => ({ ...r, taskTab: tab })),
      onBack: () => setRoute((r) => ({ ...r, taskId: null, sessionOpen: false })),
      onOpenSession: (sid) => setRoute((r) => ({ ...r, sessionOpen: true, sessionFocusId: sid })),
      onCloseSession: () => setRoute((r) => ({ ...r, sessionOpen: false })),
      onOpenModal: setModal
    }
  ) : route.settingsPage ? /* @__PURE__ */ import_react15.default.createElement(
    MobileSettingsSubpage,
    {
      page: route.settingsPage,
      board,
      onBack: () => setRoute((r) => ({ ...r, settingsPage: null })),
      onOpenModal: setModal
    }
  ) : currentProject ? (
    /* Level 2: Project Tasks List (NO bottom tabbar) */
    /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-view anim-push" }, /* @__PURE__ */ import_react15.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-phone-back",
        onClick: () => setRoute((r) => ({ ...r, projectId: null }))
      },
      /* @__PURE__ */ import_react15.default.createElement(IconChevronLeft, { size: 16 }),
      "\u9879\u76EE"
    ), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-phone-title is-sub" }, currentProject.name)), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-head-actions" }, /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-head-plus",
        "aria-label": "\u63D0\u65B0\u9700\u6C42",
        disabled: offline,
        onClick: () => setModal({ kind: "create-task", defaultProjectId: currentProject.id })
      },
      /* @__PURE__ */ import_react15.default.createElement(IconPlus, { size: 19 })
    ))), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-body" }, (() => {
      const pTasks = validTasks.filter((t) => t.projectId === currentProject.id);
      const abn = pTasks.filter(
        (t) => t.stage !== "done" && t.stage !== "cancelled" && isTaskAbnormal(t, board.gatesByTask)
      );
      return /* @__PURE__ */ import_react15.default.createElement(import_react15.default.Fragment, null, abn.length > 0 ? renderProjectStageSection("abn", "\u5F02\u5E38\u4E0E\u6682\u505C", abn) : null, renderProjectStageSection(
        "confirm",
        "\u7B49\u4F60\u786E\u8BA4",
        pTasks.filter((t) => t.stage === "confirm" && !isTaskAbnormal(t, board.gatesByTask)),
        "confirm"
      ), renderProjectStageSection(
        "developing",
        "AI \u6B63\u5728\u505A",
        pTasks.filter(
          (t) => (t.stage === "queued" || t.stage === "developing") && !isTaskAbnormal(t, board.gatesByTask)
        ),
        "developing"
      ), renderProjectStageSection(
        "verifying",
        "\u81EA\u52A8\u68C0\u67E5\u4E2D",
        pTasks.filter((t) => t.stage === "verifying" && !isTaskAbnormal(t, board.gatesByTask)),
        "verifying"
      ), renderProjectStageSection(
        "testing",
        "\u7B49\u4F60\u8BD5\u7528",
        pTasks.filter((t) => t.stage === "testing" && !isTaskAbnormal(t, board.gatesByTask)),
        "testing"
      ));
    })()))
  ) : route.tab === "projects" ? (
    /* Level 1: Projects Home */
    /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-view anim-tab", style: { position: "relative" } }, /* @__PURE__ */ import_react15.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-phone-title" }, "\u9879\u76EE")), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-head-actions" }, /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-head-plus",
        "aria-label": "\u6DFB\u52A0\u6216\u63D0\u9700\u6C42",
        onClick: () => setPlusMenuOpen((v) => !v)
      },
      /* @__PURE__ */ import_react15.default.createElement(IconPlus, { size: 20 })
    ))), plusMenuOpen ? /* @__PURE__ */ import_react15.default.createElement(import_react15.default.Fragment, null, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-plus-backdrop", onClick: () => setPlusMenuOpen(false) }), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-plus-menu" }, /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-plus-item",
        disabled: offline || activeProjects.length === 0,
        onClick: () => {
          setPlusMenuOpen(false);
          setModal({ kind: "create-task", defaultProjectId: activeProjects[0]?.id });
        }
      },
      "\u63D0\u65B0\u9700\u6C42"
    ), /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-plus-item",
        disabled: offline,
        onClick: () => {
          setPlusMenuOpen(false);
          setModal({ kind: "add-project" });
        }
      },
      "\u6DFB\u52A0\u9879\u76EE\u6587\u4EF6\u5939"
    ))) : null, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-body" }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-wx-label" }, /* @__PURE__ */ import_react15.default.createElement("span", null, "\u6211\u7684\u9879\u76EE")), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-stack" }, activeProjects.length === 0 ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-mini-card is-static" }, "\u70B9\u51FB\u53F3\u4E0A\u89D2 + \u6DFB\u52A0\u7B2C\u4E00\u4E2A\u9879\u76EE") : activeProjects.map((proj) => {
      const pTasks = validTasks.filter(
        (t) => t.projectId === proj.id && t.stage !== "done" && t.stage !== "cancelled"
      );
      const hasHuman = pTasks.some(isTaskWaitingHuman);
      return /* @__PURE__ */ import_react15.default.createElement(
        "button",
        {
          key: proj.id,
          type: "button",
          className: "tb-m-proj-card",
          onClick: () => setRoute((r) => ({ ...r, projectId: proj.id }))
        },
        /* @__PURE__ */ import_react15.default.createElement("span", { className: `tb-m-proj-ico${hasHuman ? " is-live" : ""}` }, /* @__PURE__ */ import_react15.default.createElement(IconFolder, { size: 18 }), pTasks.some((t) => t.stage === "developing") ? /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-wx-av-live" }) : null),
        /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-wx-main" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-wx-l1" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-wx-name" }, proj.name), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-mini-meta" }, formatUpdatedLabel(proj.updatedAt))), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-wx-desc" }, "\u8FDB\u884C\u4E2D ", pTasks.length, " \xB7 ", proj.isGitRepo ? "Git \u9694\u79BB" : "\u666E\u901A\u76EE\u5F55")),
        /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-chev" }, /* @__PURE__ */ import_react15.default.createElement(IconChevronRight, { size: 14 }))
      );
    })), ["pr_open", "done", "cancelled"].map((st) => {
      const list = validTasks.filter((t) => t.stage === st);
      const isFolded = Boolean(folded[st]);
      return /* @__PURE__ */ import_react15.default.createElement("div", { key: st, className: "tb-m-sec" }, /* @__PURE__ */ import_react15.default.createElement("button", { type: "button", className: "tb-m-sec-head", onClick: () => toggleFold(st) }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-l" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-chev" }, /* @__PURE__ */ import_react15.default.createElement(IconChevronDown, { folded: isFolded })), getStageLabel(st)), /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-m-sec-r" }, list.length)), !isFolded ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-stack" }, list.length === 0 ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-mini-card is-static" }, "\u6682\u65E0\u4EFB\u52A1") : list.map((t) => renderMiniTaskCard(t, "work"))) : null);
    })))
  ) : route.tab === "todo" ? (
    /* Level 1: Todo Tab (pure task list, zero directory) */
    /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-view anim-tab" }, /* @__PURE__ */ import_react15.default.createElement("header", { className: "tb-phone-head" }, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-head-left" }, /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-phone-title" }, "\u5F85\u529E")), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-head-actions" }, /* @__PURE__ */ import_react15.default.createElement(
      "button",
      {
        type: "button",
        className: "tb-head-plus",
        "aria-label": "\u5FEB\u6377\u63D0\u9700\u6C42",
        disabled: offline || activeProjects.length === 0,
        onClick: () => setModal({ kind: "create-task", defaultProjectId: activeProjects[0]?.id })
      },
      /* @__PURE__ */ import_react15.default.createElement(IconPlus, { size: 20 })
    ))), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-phone-body" }, todoBadgeCount === 0 ? /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-empty-card", style: { marginTop: 14 } }, /* @__PURE__ */ import_react15.default.createElement("span", null, "\u5F53\u524D\u6CA1\u6709\u9700\u8981\u4F60\u5904\u7406\u7684\u4EFB\u52A1")) : /* @__PURE__ */ import_react15.default.createElement(import_react15.default.Fragment, null, todoAbnormal.length > 0 ? /* @__PURE__ */ import_react15.default.createElement(import_react15.default.Fragment, null, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-wx-label" }, /* @__PURE__ */ import_react15.default.createElement("span", null, "\u5F02\u5E38\u4E0E\u6682\u505C \xB7 ", todoAbnormal.length)), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-stack" }, todoAbnormal.map((t) => renderMiniTaskCard(t, "work")))) : null, todoTesting.length > 0 ? /* @__PURE__ */ import_react15.default.createElement(import_react15.default.Fragment, null, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-wx-label" }, /* @__PURE__ */ import_react15.default.createElement("span", null, "\u7B49\u4F60\u8BD5\u7528 \xB7 ", todoTesting.length)), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-stack" }, todoTesting.map((t) => renderMiniTaskCard(t, "work")))) : null, todoConfirm.length > 0 ? /* @__PURE__ */ import_react15.default.createElement(import_react15.default.Fragment, null, /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-wx-label" }, /* @__PURE__ */ import_react15.default.createElement("span", null, "\u7B49\u4F60\u786E\u8BA4 \xB7 ", todoConfirm.length)), /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-stack" }, todoConfirm.map((t) => renderMiniTaskCard(t, "work")))) : null)))
  ) : /* @__PURE__ */ import_react15.default.createElement(
    MobileSettingsRoot,
    {
      board,
      onOpenSubpage: (page) => setRoute((r) => ({ ...r, settingsPage: page }))
    }
  )), isPrimaryTab ? /* @__PURE__ */ import_react15.default.createElement("nav", { className: "tb-phone-tabbar", "aria-label": "\u4E3B\u5BFC\u822A" }, /* @__PURE__ */ import_react15.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-ptab${route.tab === "projects" ? " active" : ""}`,
      onClick: () => setRoute((r) => ({ ...r, tab: "projects" }))
    },
    /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-ptab-ico" }, /* @__PURE__ */ import_react15.default.createElement(IconFolder, { size: 17 })),
    /* @__PURE__ */ import_react15.default.createElement("span", null, "\u9879\u76EE")
  ), /* @__PURE__ */ import_react15.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-ptab${route.tab === "todo" ? " active" : ""}`,
      onClick: () => setRoute((r) => ({ ...r, tab: "todo" }))
    },
    todoBadgeCount > 0 ? /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-pbadge" }, todoBadgeCount) : null,
    /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-ptab-ico" }, /* @__PURE__ */ import_react15.default.createElement(IconTodo, { size: 17 })),
    /* @__PURE__ */ import_react15.default.createElement("span", null, "\u5F85\u529E")
  ), /* @__PURE__ */ import_react15.default.createElement(
    "button",
    {
      type: "button",
      className: `tb-ptab${route.tab === "settings" ? " active" : ""}`,
      onClick: () => setRoute((r) => ({ ...r, tab: "settings" }))
    },
    /* @__PURE__ */ import_react15.default.createElement("span", { className: "tb-ptab-ico" }, /* @__PURE__ */ import_react15.default.createElement(IconSettings, { size: 17 })),
    /* @__PURE__ */ import_react15.default.createElement("span", null, "\u8BBE\u7F6E")
  )) : null)), drag ? /* @__PURE__ */ import_react15.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react15.default.createElement(
    "div",
    {
      className: "tb-m-drag-clone tb-m-task-card",
      style: {
        width: `${drag.width}px`,
        left: 0,
        top: 0,
        padding: "12px 13px",
        transform: `translate3d(${drag.x - drag.width / 2}px, ${drag.y - 32}px, 0) scale(1.02)`
      }
    },
    /* @__PURE__ */ import_react15.default.createElement("div", { className: "tb-m-card-title" }, drag.task.title)
  )) : null, /* @__PURE__ */ import_react15.default.createElement(
    BoardModalHost,
    {
      modal,
      board,
      activeProjects,
      onClose: () => setModal(null)
    }
  ));
}

// src/client/components/task-board-app.tsx
var SPARK_VECTORS = [
  { dx: "0px", dy: "-44px" },
  { dx: "32px", dy: "-30px", alt: true },
  { dx: "44px", dy: "4px" },
  { dx: "28px", dy: "34px", alt: true },
  { dx: "-2px", dy: "44px" },
  { dx: "-32px", dy: "32px", alt: true },
  { dx: "-44px", dy: "-2px" },
  { dx: "-30px", dy: "-32px", alt: true }
];
function TaskBoardApp({
  apiPrefix = "/api/task-board",
  onJumpToDshSession
}) {
  const board = useTaskBoard(apiPrefix, onJumpToDshSession);
  const [isNarrow, setIsNarrow] = (0, import_react16.useState)(
    typeof window !== "undefined" ? window.innerWidth <= 768 : false
  );
  const [showCelebrate, setShowCelebrate] = (0, import_react16.useState)(false);
  (0, import_react16.useEffect)(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 768px)");
    const sync = () => setIsNarrow(mq.matches);
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);
  (0, import_react16.useEffect)(() => {
    if (typeof document === "undefined") return;
    if (board.prefs.theme === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else if (board.prefs.theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  }, [board.prefs.theme]);
  (0, import_react16.useEffect)(() => {
    if (board.celebrateKey === 0) return;
    setShowCelebrate(true);
    const timer = window.setTimeout(() => setShowCelebrate(false), 620);
    return () => window.clearTimeout(timer);
  }, [board.celebrateKey]);
  const useMobile = board.prefs.layout === "mobile" || board.prefs.layout === "auto" && isNarrow;
  const rootCls = [
    "tb-root",
    board.prefs.reducedMotion ? "reduced-motion" : "",
    board.pageHidden ? "page-hidden" : ""
  ].filter(Boolean).join(" ");
  return /* @__PURE__ */ import_react16.default.createElement("div", { className: rootCls }, useMobile ? /* @__PURE__ */ import_react16.default.createElement(MobileShell, { board, fullBleed: isNarrow }) : /* @__PURE__ */ import_react16.default.createElement(DesktopBoard, { board }), showCelebrate ? /* @__PURE__ */ import_react16.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react16.default.createElement("div", { className: "tb-celebrate", "aria-hidden": "true" }, /* @__PURE__ */ import_react16.default.createElement("div", { className: "tb-celebrate-badge" }, /* @__PURE__ */ import_react16.default.createElement(CheckSvg, { animate: true }), SPARK_VECTORS.map((s, i) => /* @__PURE__ */ import_react16.default.createElement(
    "span",
    {
      key: i,
      className: `tb-spark${s.alt ? " alt" : ""}`,
      style: { "--dx": s.dx, "--dy": s.dy }
    }
  ))))) : null, board.toast ? /* @__PURE__ */ import_react16.default.createElement(TbPortal, { reducedMotion: board.prefs.reducedMotion }, /* @__PURE__ */ import_react16.default.createElement("div", { key: board.toast.id, className: "tb-toast", role: "status", "aria-live": "polite" }, board.toast.text)) : null);
}

// src/client/styles-base.css
var styles_base_default = '  /* ================= SCOPED COMPONENT ROOT (.tb-root) ================= */\n  .tb-root,\n  [data-theme="light"] .tb-root {\n    --tb-canvas: var(--dsw-specific-sidebar-fill, #F1F3F7);\n    --tb-bg: var(--dsw-alias-bg-base, #FFFFFF);\n    --tb-surface: var(--dsw-alias-bg-base, #FFFFFF);\n    --tb-ghost-bg: var(--dsw-alias-bg-layer-1, #F6F7FA);\n    --tb-subtle: var(--dsw-alias-bg-layer-1, #EBEEF3);\n    --tb-glass: rgba(255, 255, 255, 0.88);\n    --tb-hover: rgba(15, 23, 42, 0.038);\n    --tb-border: var(--dsw-alias-border-l1, rgba(15, 23, 42, 0.07));\n    --tb-border-strong: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.12));\n    --tb-border-dash: var(--dsw-alias-border-l3, rgba(15, 23, 42, 0.21));\n    --tb-ink: var(--dsw-alias-label-primary, #14171F);\n    --tb-ink-2: var(--dsw-alias-label-secondary, #3D4452);\n    --tb-muted: var(--dsw-alias-label-tertiary, #667085);\n    --tb-accent: var(--dsw-alias-state-business-primary, #2F5AE0);\n    --tb-accent-hover: #244BC4;\n    --tb-accent-soft: rgba(47, 90, 224, 0.09);\n    --tb-accent-glow: rgba(47, 90, 224, 0.20);\n    --tb-accent-ink: var(--dsw-alias-label-on-color, #FFFFFF);\n\n    /* Self-declared dsh-context stage palette (zero dependency on dsh-context install) */\n    --tb-c-confirm: #EC4899;\n    --tb-c-dev: #3B82F6;\n    --tb-c-verify: #8B5CF6;\n    --tb-c-test: #14B8A6;\n    --tb-c-warn: #F97316;\n    --tb-c-danger: #F43F5E;\n\n    /* Separate WCAG >= 4.5:1 pill & semantic text inks */\n    --tb-ink-confirm: #BE185D;\n    --tb-soft-confirm: rgba(236, 72, 153, 0.10);\n    --tb-ink-dev: #1D4ED8;\n    --tb-soft-dev: rgba(59, 130, 246, 0.10);\n    --tb-ink-verify: #6D28D9;\n    --tb-soft-verify: rgba(139, 92, 246, 0.10);\n    --tb-ink-test: #0F766E;\n    --tb-soft-test: rgba(20, 184, 166, 0.10);\n    --tb-ink-warn: #B83B08;\n    --tb-soft-warn: rgba(249, 115, 22, 0.10);\n    --tb-ink-danger: #BE123C;\n    --tb-soft-danger: rgba(244, 63, 94, 0.10);\n\n    --tb-scrim: rgba(15, 17, 21, 0.28);\n    --tb-card-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 6px 18px rgba(15, 23, 42, 0.045);\n    --tb-card-shadow-press: 0 1px 3px rgba(15, 23, 42, 0.06);\n    --tb-deck-shadow: -4px 0 14px rgba(15, 23, 42, 0.05), 0 6px 18px rgba(15, 23, 42, 0.045);\n    --tb-deck-shadow-hover: 0 14px 30px rgba(15, 23, 42, 0.11), 0 2px 6px rgba(15, 23, 42, 0.045);\n    --tb-deck-shadow-drag: 0 22px 50px rgba(15, 23, 42, 0.20), 0 6px 14px rgba(15, 23, 42, 0.09);\n    --tb-card-inset: inset 0 1px 0 rgba(255, 255, 255, 0.88);\n    --tb-shadow-pop: 0 16px 42px rgba(15, 23, 42, 0.14);\n    --tb-shimmer: linear-gradient(108deg, transparent 22%, rgba(255, 255, 255, 0.72) 50%, transparent 78%);\n    --tb-fade-other: linear-gradient(to bottom, rgba(255, 255, 255, 0), #FFFFFF 88%);\n    --tb-fade-me: linear-gradient(to bottom, rgba(220, 232, 255, 0), #DCE8FF 88%);\n    --tb-chat-me: #DCE8FF;\n    --tb-chat-me-bg: #DCE8FF;\n    --tb-chat-me-ink: #14171F;\n    --tb-chat-me-border: transparent;\n    --tb-chat-other: #FFFFFF;\n    --tb-chat-other-bg: #FFFFFF;\n    --tb-quote-bg: rgba(15, 23, 42, 0.065);\n    --tb-composer-bg: #F6F7F9;\n    --tb-scroll-thumb: rgba(15, 23, 42, 0.16);\n    --tb-seg-track: #E7EAF0;\n    --tb-seg-active: #FFFFFF;\n\n    height: 100%;\n    width: 100%;\n    position: relative;\n    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;\n    font-size: 13.5px;\n    line-height: 1.48;\n    color: var(--tb-ink);\n    background: var(--tb-canvas);\n    -webkit-font-smoothing: antialiased;\n  }\n\n  [data-theme="dark"] .tb-root,\n  body[data-ds-dark-theme] .tb-root {\n    --tb-canvas: var(--dsw-alias-bg-base, #111111);\n    --tb-bg: var(--dsw-alias-bg-layer-1, #181818);\n    --tb-surface: var(--dsw-alias-bg-layer-2, #1F1F1F);\n    --tb-ghost-bg: var(--dsw-alias-bg-layer-1, #161616);\n    --tb-subtle: #262626;\n    --tb-glass: rgba(24, 24, 24, 0.90);\n    --tb-hover: rgba(255, 255, 255, 0.06);\n    --tb-border: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));\n    --tb-border-strong: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));\n    --tb-border-dash: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.22));\n    --tb-ink: var(--dsw-alias-label-primary, #F2F2F2);\n    --tb-ink-2: var(--dsw-alias-label-secondary, #D4D4D4);\n    --tb-muted: var(--dsw-alias-label-tertiary, #8E8E93);\n    --tb-accent: var(--dsw-alias-state-business-primary, #3B6EE8);\n    --tb-accent-hover: #4F80F0;\n    --tb-accent-soft: rgba(79, 128, 240, 0.18);\n    --tb-accent-glow: rgba(79, 128, 240, 0.30);\n    --tb-accent-ink: #FFFFFF;\n\n    --tb-c-confirm: #F472B6;\n    --tb-c-dev: #60A5FA;\n    --tb-c-verify: #A78BFA;\n    --tb-c-test: #2DD4BF;\n    --tb-c-warn: #FB923C;\n    --tb-c-danger: #FB7185;\n\n    --tb-ink-confirm: #F9A8D4;\n    --tb-soft-confirm: rgba(244, 114, 182, 0.16);\n    --tb-ink-dev: #93C5FD;\n    --tb-soft-dev: rgba(96, 165, 250, 0.16);\n    --tb-ink-verify: #C4B5FD;\n    --tb-soft-verify: rgba(167, 139, 250, 0.16);\n    --tb-ink-test: #5EEAD4;\n    --tb-soft-test: rgba(45, 212, 191, 0.15);\n    --tb-ink-warn: #FDBA74;\n    --tb-soft-warn: rgba(251, 146, 60, 0.16);\n    --tb-ink-danger: #FDA4AF;\n    --tb-soft-danger: rgba(251, 113, 133, 0.16);\n\n    --tb-scrim: rgba(0, 0, 0, 0.56);\n    --tb-card-shadow: 0 2px 10px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06);\n    --tb-card-shadow-press: 0 1px 4px rgba(0, 0, 0, 0.34);\n    --tb-deck-shadow: -5px 0 16px rgba(0, 0, 0, 0.42), 0 6px 18px rgba(0, 0, 0, 0.26);\n    --tb-deck-shadow-hover: 0 14px 32px rgba(0, 0, 0, 0.50);\n    --tb-deck-shadow-drag: 0 24px 56px rgba(0, 0, 0, 0.66);\n    --tb-card-inset: inset 0 1px 0 rgba(255, 255, 255, 0.07);\n    --tb-shadow-pop: 0 20px 50px rgba(0, 0, 0, 0.56);\n    --tb-shimmer: linear-gradient(108deg, transparent 22%, rgba(155, 178, 255, 0.22) 50%, transparent 78%);\n    --tb-fade-other: linear-gradient(to bottom, rgba(42, 42, 45, 0), #2A2A2D 88%);\n    --tb-fade-me: linear-gradient(to bottom, rgba(42, 82, 180, 0), #2A52B4 88%);\n    --tb-chat-me: #325EC6;\n    --tb-chat-me-bg: linear-gradient(180deg, #3664CE 0%, #2A52B4 100%);\n    --tb-chat-me-ink: #FFFFFF;\n    --tb-chat-me-border: transparent;\n    --tb-chat-other: #303033;\n    --tb-chat-other-bg: linear-gradient(180deg, #333336 0%, #2A2A2D 100%);\n    --tb-quote-bg: rgba(255, 255, 255, 0.085);\n    --tb-composer-bg: #181818;\n    --tb-scroll-thumb: rgba(255, 255, 255, 0.18);\n    --tb-seg-track: #141414;\n    --tb-seg-active: #2B2B2B;\n  }\n\n  .tb-root *, .tb-root *::before, .tb-root *::after { box-sizing: border-box; }\n  .tb-root * { scrollbar-width: thin; scrollbar-color: var(--tb-scroll-thumb) transparent; }\n  .tb-root *::-webkit-scrollbar { width: 5px; height: 5px; }\n  .tb-root *::-webkit-scrollbar-track { background: transparent; }\n  .tb-root *::-webkit-scrollbar-thumb { background: var(--tb-scroll-thumb); border-radius: 999px; }\n  .tb-root *::-webkit-scrollbar-button { display: none; width: 0; height: 0; }\n  .tb-root :where(button, input, textarea, select) { font: inherit; color: inherit; }\n  .tb-root :where(button) { cursor: pointer; background: none; border: none; padding: 0; }\n  .tb-root button:disabled { opacity: 0.46; cursor: not-allowed; }\n  .tb-root button:focus-visible,\n  .tb-root input:focus-visible,\n  .tb-root textarea:focus-visible,\n  .tb-root select:focus-visible,\n  .tb-root [tabindex="0"]:focus-visible {\n    outline: 2px solid var(--tb-accent);\n    outline-offset: 2px;\n  }\n\n  /* ================= KEYFRAMES ================= */\n  @keyframes tbSpringIn {\n    0% { opacity: 0; transform: translateY(10px) scale(0.97); }\n    100% { opacity: 1; transform: translateY(0) scale(1); }\n  }\n  @keyframes tbShimmerSweep {\n    0% { transform: translateX(-120%); }\n    100% { transform: translateX(120%); }\n  }\n  @keyframes tbPulseBreath {\n    0%, 100% { opacity: 1; transform: scale(1); }\n    50% { opacity: 0.62; transform: scale(0.88); }\n  }\n  @keyframes tbDotRing {\n    0% { opacity: 0.46; transform: scale(0.75); }\n    100% { opacity: 0; transform: scale(2.2); }\n  }\n  @keyframes tbBarFlow {\n    0% { transform: translateX(-110%); }\n    100% { transform: translateX(220%); }\n  }\n  @keyframes tbDampedShake {\n    0%, 100% { transform: translateX(0); }\n    22% { transform: translateX(-4px); }\n    48% { transform: translateX(4px); }\n    72% { transform: translateX(-2px); }\n  }\n  @keyframes tbDrawerIn {\n    0% { transform: translateX(100%); opacity: 0.9; }\n    100% { transform: translateX(0); opacity: 1; }\n  }\n  @keyframes tbSheetUp {\n    0% { transform: translateY(100%); }\n    100% { transform: translateY(0); }\n  }\n  @keyframes tbModalPop {\n    0% { opacity: 0; transform: translateY(10px) scale(0.97); }\n    100% { opacity: 1; transform: translateY(0) scale(1); }\n  }\n  @keyframes tbScrimFade { 0% { opacity: 0; } 100% { opacity: 1; } }\n  @keyframes tbStampSettle { 0% { opacity: 0; transform: scale(1.15); } 100% { opacity: 1; transform: scale(1); } }\n  @keyframes tbDrawCheck { to { stroke-dashoffset: 0; } }\n  @keyframes tbCheckBounce { 0% { transform: scale(1); } 45% { transform: scale(1.12); } 100% { transform: scale(1); } }\n  @keyframes tbChipPop { 0% { opacity: 0; transform: scale(0.88); } 100% { opacity: 1; transform: scale(1); } }\n  @keyframes tbSparkFly { 0% { opacity: 0.95; transform: translate(0, 0) scale(1); } 100% { opacity: 0; transform: translate(var(--dx), var(--dy)) scale(0.25); } }\n  @keyframes tbToastIn { 0% { opacity: 0; transform: translate(-50%, 8px) scale(0.96); } 100% { opacity: 1; transform: translate(-50%, 0) scale(1); } }\n  @keyframes tbSlidePush { 0% { opacity: 0.72; transform: translateX(18px); } 100% { opacity: 1; transform: translateX(0); } }\n  @keyframes tbSlidePop  { 0% { opacity: 0.78; transform: translateX(-14px); } 100% { opacity: 1; transform: translateX(0); } }\n  @keyframes tbTabFade   { 0% { opacity: 0.65; transform: translateY(3px); } 100% { opacity: 1; transform: translateY(0); } }\n\n  /* ================= SHARED CONTROLS ================= */\n  .tb-btn {\n    display: inline-flex; align-items: center; justify-content: center; gap: 6px;\n    height: 32px; padding: 0 12px; border-radius: 9px;\n    font-size: 12.5px; font-weight: 550;\n    border: 1px solid var(--tb-border-strong);\n    background: var(--tb-surface); color: var(--tb-ink);\n    box-shadow: var(--tb-card-inset);\n    transition: transform .15s cubic-bezier(0.22, 1, 0.36, 1), background .14s, border-color .14s;\n    white-space: nowrap;\n  }\n  .tb-btn:hover:not(:disabled) { background: var(--tb-hover); }\n  .tb-btn:active:not(:disabled) { transform: scale(0.975); }\n  .tb-btn-primary {\n    background: var(--tb-accent); border-color: var(--tb-accent); color: var(--tb-accent-ink);\n    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);\n  }\n  .tb-btn-primary:hover:not(:disabled) { background: var(--tb-accent-hover); border-color: var(--tb-accent-hover); }\n  .tb-btn-ghost { border-color: transparent; background: transparent; box-shadow: none; color: var(--tb-ink-2); }\n  .tb-btn-ghost:hover:not(:disabled) { background: var(--tb-hover); color: var(--tb-ink); }\n  .tb-btn-danger { color: var(--tb-ink-danger); border-color: var(--tb-border-strong); }\n  .tb-btn-danger:hover:not(:disabled) { background: var(--tb-soft-danger); border-color: var(--tb-c-danger); }\n  .tb-btn-sm { height: 27px; padding: 0 9px; font-size: 12px; border-radius: 8px; }\n  .tb-btn-icon { width: 28px; height: 28px; padding: 0; border-radius: 8px; }\n  .tb-btn-block { width: 100%; height: auto; min-height: 40px; padding: 8px 14px; font-size: 13.5px; line-height: 1.36; white-space: normal; text-align: center; }\n\n  .tb-pill {\n    display: inline-flex; align-items: center; gap: 5px;\n    height: 22px; padding: 0 8px; border-radius: 999px;\n    font-size: 11px; font-weight: 560;\n    background: var(--tb-subtle); color: var(--tb-ink-2);\n    border: 1px solid var(--tb-border); white-space: nowrap;\n  }\n  .tb-pill-confirm { color: var(--tb-ink-confirm); background: var(--tb-soft-confirm); border-color: transparent; }\n  .tb-pill-dev     { color: var(--tb-ink-dev); background: var(--tb-soft-dev); border-color: transparent; }\n  .tb-pill-verify  { color: var(--tb-ink-verify); background: var(--tb-soft-verify); border-color: transparent; }\n  .tb-pill-test,\n  .tb-pill-ok      { color: var(--tb-ink-test); background: var(--tb-soft-test); border-color: transparent; }\n  .tb-pill-warn    { color: var(--tb-ink-warn); background: var(--tb-soft-warn); border-color: transparent; }\n  .tb-pill-danger  { color: var(--tb-ink-danger); background: var(--tb-soft-danger); border-color: transparent; }\n  .tb-stamp-anim   { animation: tbStampSettle .24s cubic-bezier(0.34, 1.36, 0.64, 1) both; }\n\n  /* Stage dots \u2014 strictly reserved for the 4 task stages & active states */\n  .tb-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; display: inline-block; background: var(--tb-c-dev); color: var(--tb-c-dev); }\n  .tb-dot-confirm { background: var(--tb-c-confirm); color: var(--tb-c-confirm); }\n  .tb-dot-dev     { background: var(--tb-c-dev); color: var(--tb-c-dev); }\n  .tb-dot-verify  { background: var(--tb-c-verify); color: var(--tb-c-verify); }\n  .tb-dot-test    { background: var(--tb-c-test); color: var(--tb-c-test); }\n  .tb-dot-warn    { background: var(--tb-c-warn); color: var(--tb-c-warn); }\n  .tb-dot-danger  { background: var(--tb-c-danger); color: var(--tb-c-danger); }\n  .tb-dot-hollow  { width: 8px; height: 8px; background: transparent !important; border: 1.8px solid currentColor; }\n  .tb-dot-pulse   { position: relative; animation: tbPulseBreath 1.6s ease-in-out infinite; }\n  .tb-dot-pulse::after {\n    content: ""; position: absolute; inset: -3px; border-radius: 50%;\n    background: currentColor; pointer-events: none;\n    animation: tbDotRing 1.6s ease-out infinite;\n  }\n\n  /* Distinct node connection badges (no clash with stage hollow rings) */\n  .tb-node-glyph {\n    width: 14px; height: 14px; flex: 0 0 auto;\n    display: inline-grid; place-items: center;\n    font-size: 10px; line-height: 1; font-weight: 700;\n    border-radius: 4px;\n    background: var(--tb-subtle); color: var(--tb-ink-2);\n    border: 1px solid var(--tb-border-strong);\n  }\n  .tb-node-glyph.is-active  { color: var(--tb-ink-test); background: var(--tb-soft-test); border-color: transparent; }\n  .tb-node-glyph.is-standby { color: var(--tb-ink-dev); background: var(--tb-soft-dev); border-color: transparent; }\n  .tb-node-glyph.is-error   { color: var(--tb-ink-danger); background: var(--tb-soft-danger); border-color: transparent; }\n  .tb-node-glyph.is-off     { color: var(--tb-muted); background: transparent; border-style: dashed; }\n\n  .tb-input, .tb-textarea, .tb-select {\n    width: 100%; border: 1px solid var(--tb-border-strong); border-radius: 9px;\n    padding: 8px 10px; font-size: 13px; background: var(--tb-surface); color: var(--tb-ink);\n    transition: border-color .16s, box-shadow .16s;\n  }\n  .tb-input:focus, .tb-textarea:focus, .tb-select:focus {\n    outline: none; border-color: var(--tb-accent); box-shadow: 0 0 0 3px var(--tb-accent-glow);\n  }\n  .tb-textarea { resize: vertical; min-height: 66px; line-height: 1.5; }\n  .tb-label { display: block; font-size: 12px; color: var(--tb-muted); margin-bottom: 5px; font-weight: 500; }\n  .tb-mono {\n    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n    font-size: 12px; line-height: 1.5; padding: 10px 11px; border-radius: 9px;\n    background: var(--tb-subtle); color: var(--tb-ink-2);\n    border: 1px solid var(--tb-border); white-space: pre-wrap; word-break: break-word; margin: 0;\n  }\n  .tb-chk { width: 14px; height: 14px; display: inline-block; vertical-align: middle; }\n  .tb-chk path { fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 20; stroke-dashoffset: 0; }\n  .tb-chk.animate path { stroke-dashoffset: 20; animation: tbDrawCheck .22s cubic-bezier(0.22, 1, 0.36, 1) forwards; }\n\n  .tb-stepper {\n    display: inline-flex; align-items: center; gap: 0;\n    border: 1px solid var(--tb-border-strong); border-radius: 8px;\n    background: var(--tb-surface); overflow: hidden;\n  }\n  .tb-stepper button { width: 24px; height: 24px; display: grid; place-items: center; font-size: 13px; color: var(--tb-ink-2); }\n  .tb-stepper button:hover:not(:disabled) { background: var(--tb-hover); color: var(--tb-ink); }\n  .tb-stepper span { min-width: 24px; text-align: center; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }\n\n/* Portal wrapper inherits .tb-root tokens while staying click-through until a child catches pointers */\n.tb-portal-host {\n  position: fixed !important;\n  inset: 0 !important;\n  width: 100vw !important;\n  height: 100vh !important;\n  background: transparent !important;\n  pointer-events: none !important;\n  z-index: 60 !important;\n}\n.tb-portal-host > * { pointer-events: auto; }\n.tb-portal-host > .tb-drag-clone,\n.tb-portal-host > .tb-m-drag-clone,\n.tb-portal-host > .tb-celebrate,\n.tb-portal-host > .tb-toast,\n.tb-portal-host > .tb-fly-ghost { pointer-events: none; }\n.tb-drawer-chat {\n  border: 1px solid var(--tb-border);\n  border-radius: 12px;\n  background: var(--tb-canvas);\n  display: flex;\n  flex: 0 0 auto;\n  flex-direction: column;\n  overflow: hidden;\n  min-height: 220px;\n  max-height: 360px;\n}\n.tb-drawer-chat .tb-room-feed { padding: 10px 10px 12px; gap: 10px; }\n.tb-drawer-chat .tb-wx-chat-av { width: 34px; height: 34px; font-size: 12.5px; }\n.tb-drawer-chat .tb-msg-col { max-width: calc(100% - 88px); }\n.tb-drawer-chat .tb-bubble { min-width: 34px; min-height: 34px; padding: 8px 11px; font-size: 12.5px; }\n.tb-drawer-chat .tb-bubble::after { top: 12px; }\n.tb-msg.me .tb-attach {\n  background: rgba(255, 255, 255, 0.18);\n  border-color: rgba(255, 255, 255, 0.28);\n  color: var(--tb-chat-me-ink);\n}\n.tb-offline-badge {\n  display: inline-flex; align-items: center; gap: 4px;\n  font-size: 10.5px; font-weight: 560;\n  color: var(--tb-ink-warn); background: var(--tb-soft-warn);\n  padding: 1px 6px; border-radius: 999px;\n}\n.tb-conn-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; background: var(--tb-c-test); }\n.tb-conn-dot.is-reconnecting { background: var(--tb-c-warn); }\n.tb-conn-dot.is-offline { background: var(--tb-c-danger); }\n.tb-m-mobile-full .tb-mobile-stage { padding: 0; }\n.tb-m-mobile-full .tb-phone { width: 100%; height: 100%; border-radius: 0; border: none; box-shadow: none; }\n.tb-m-inline-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }\n.tb-preflight-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; padding: 6px 0; border-bottom: 1px solid var(--tb-border); }\n.tb-preflight-row:last-child { border-bottom: none; }\n.tb-file-chips { display: flex; flex-wrap: wrap; gap: 5px; }\n.tb-btn-file { position: relative; overflow: hidden; }\n.tb-btn-file input[type=file] { position: absolute; inset: 0; opacity: 0; cursor: pointer; }\n.tb-drawer-chat .tb-composer-wrap { padding: 7px 8px; }\n.tb-drawer-chat .tb-room-input { height: 34px; font-size: 12.5px; }\n.tb-drawer-chat .tb-send-round { height: 32px; font-size: 12px; }\n.tb-desktop-footer-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; }\n.tb-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }\n';

// src/client/styles-desktop.css
var styles_desktop_default = '  /* ================= DESKTOP SHELL ================= */\n  .tb-desktop {\n    display: flex; flex-direction: column; height: 100%; width: 100%;\n    background: var(--tb-canvas);\n  }\n  /* Only macOS needs explicit top clearance inside main slot */\n  [data-platform="darwin"] .tb-topbar {\n    padding-top: var(--dsh-frame-top-clearance, 0px);\n    height: calc(46px + var(--dsh-frame-top-clearance, 0px));\n  }\n\n  /* Global System Topbar ONLY */\n  .tb-topbar {\n    height: 46px; padding: 0 20px;\n    display: flex; align-items: center; justify-content: space-between; gap: 12px;\n    background: var(--tb-glass);\n    backdrop-filter: saturate(150%) blur(14px);\n    -webkit-backdrop-filter: saturate(150%) blur(14px);\n    border-bottom: 1px solid var(--tb-border);\n    flex: 0 0 auto; z-index: 20;\n  }\n  .tb-brand { display: flex; align-items: center; gap: 8px; }\n  .tb-brand-mark {\n    width: 23px; height: 23px; border-radius: 6px;\n    background: var(--tb-accent-soft); color: var(--tb-ink-dev);\n    display: grid; place-items: center; flex: 0 0 auto;\n  }\n  .tb-brand-title { font-size: 14.5px; font-weight: 620; letter-spacing: -0.015em; }\n  .tb-topbar-right { display: flex; align-items: center; gap: 7px; }\n\n  .tb-cap-btn {\n    height: 28px; padding: 0 10px; border-radius: 999px;\n    display: inline-flex; align-items: center; gap: 6px;\n    font-size: 12px; font-weight: 560; color: var(--tb-ink-2);\n    background: var(--tb-surface); border: 1px solid var(--tb-border-strong);\n    box-shadow: var(--tb-card-inset);\n  }\n  .tb-cap-btn:hover { background: var(--tb-hover); }\n  .tb-cap-btn.is-warn { color: var(--tb-ink-warn); border-color: var(--tb-c-warn); background: var(--tb-soft-warn); }\n  .tb-cap-btn.is-err  { color: var(--tb-ink-danger); border-color: var(--tb-c-danger); background: var(--tb-soft-danger); }\n\n  /* Task Toolbar BELOW header */\n  .tb-toolbar {\n    padding: 8px 18px 4px;\n    max-width: 1480px; width: 100%; margin: 0 auto;\n    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;\n    flex: 0 0 auto;\n  }\n  .tb-proj-tabs { display: flex; align-items: center; gap: 3px; flex-wrap: wrap; }\n  .tb-tab {\n    height: 28px; padding: 0 9px; border-radius: 8px;\n    font-size: 12px; color: var(--tb-ink-2);\n    transition: background .14s, color .14s;\n  }\n  .tb-tab:hover { background: var(--tb-hover); color: var(--tb-ink); }\n  .tb-tab.active {\n    background: var(--tb-surface); color: var(--tb-ink); font-weight: 600;\n    border: 1px solid var(--tb-border); box-shadow: 0 1px 2px rgba(0,0,0,0.04), var(--tb-card-inset);\n  }\n  .tb-toolbar-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }\n\n  .tb-search-wrap { position: relative; display: flex; align-items: center; }\n  .tb-search {\n    width: 118px; height: 28px; border-radius: 8px; padding: 0 20px 0 8px;\n    font-size: 11.5px; border: 1px solid var(--tb-border); background: var(--tb-surface); color: var(--tb-ink);\n    transition: width .18s, border-color .14s;\n  }\n  .tb-search:focus { width: 164px; outline: none; border-color: var(--tb-accent); box-shadow: 0 0 0 2px var(--tb-accent-glow); }\n  .tb-search-clear { position: absolute; right: 5px; width: 16px; height: 16px; border-radius: 50%; font-size: 11px; color: var(--tb-muted); display: grid; place-items: center; }\n\n  .tb-seg { display: inline-flex; padding: 2px; border-radius: 8px; background: var(--tb-seg-track); border: 1px solid var(--tb-border); }\n  .tb-seg button { height: 22px; padding: 0 7px; border-radius: 6px; font-size: 11.5px; color: var(--tb-muted); }\n  .tb-seg button.active { background: var(--tb-seg-active); color: var(--tb-ink); font-weight: 560; box-shadow: 0 1px 2px rgba(0,0,0,0.08); }\n\n  .tb-chip-btn {\n    display: inline-flex; align-items: center; gap: 4px;\n    height: 28px; padding: 0 8px; border-radius: 8px;\n    font-size: 11.5px; color: var(--tb-ink-2);\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset);\n  }\n  .tb-chip-btn:hover { background: var(--tb-hover); border-color: var(--tb-border-strong); }\n  .tb-chip-btn.active { border-color: var(--tb-accent); color: var(--tb-ink-dev); background: var(--tb-accent-soft); }\n\n  .tb-env-banner {\n    max-width: 1440px; width: calc(100% - 40px); margin: 4px auto 0;\n    padding: 6px 11px; border-radius: 9px;\n    background: var(--tb-soft-warn); color: var(--tb-ink-warn);\n    font-size: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    flex: 0 0 auto;\n  }\n\n  .tb-board-wrap {\n    flex: 1 1 auto; overflow-y: auto; overflow-x: hidden;\n    padding: 6px 20px 64px;\n    transition: transform .26s cubic-bezier(0.22, 1, 0.36, 1), filter .26s;\n  }\n  .tb-board-wrap.depth-back { transform: scale(0.99); filter: brightness(0.975); }\n\n  .tb-tray-drawer {\n    max-width: 1440px; margin: 0 auto 10px;\n    padding: 10px 12px; border-radius: 12px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    animation: tbSpringIn .2s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-tray-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 8px; }\n  .tb-tray-card {\n    text-align: left; width: 100%; padding: 10px 12px; border-radius: 10px;\n    border: 1px solid var(--tb-border); background: var(--tb-canvas);\n    display: flex; flex-direction: column; gap: 5px;\n    transition: border-color .14s, background .14s;\n  }\n  .tb-tray-card:hover { border-color: var(--tb-border-strong); background: var(--tb-surface); }\n\n  /* ================= 4 HORIZONTAL SWIMLANE ROWS (NO OUTER BOXES) ================= */\n  .tb-rows { display: flex; flex-direction: column; gap: 10px; max-width: 1440px; margin: 0 auto; }\n  .tb-row {\n    display: flex; flex-direction: column; gap: 2px;\n    padding: 2px 4px 2px; border-radius: 12px;\n    background: transparent; border: 1px solid transparent;\n    transition: background .16s, border-color .16s, box-shadow .16s;\n  }\n  .tb-row.drop-allow {\n    background: var(--tb-accent-soft);\n    border-color: var(--tb-accent);\n    box-shadow: 0 0 0 2px var(--tb-accent-glow);\n  }\n  .tb-row.drop-blocked {\n    background: var(--tb-soft-danger);\n    border-color: var(--tb-c-danger);\n    border-style: dashed;\n  }\n  .tb-row-head {\n    display: flex; align-items: center; justify-content: space-between; gap: 10px;\n    padding: 2px 4px 5px;\n    border-bottom: 1px solid var(--tb-border);\n  }\n  .tb-row-title-line { display: flex; align-items: center; gap: 7px; }\n  .tb-row-title { font-size: 12.5px; font-weight: 620; color: var(--tb-ink); white-space: nowrap; }\n  .tb-row.is-ai .tb-row-title { color: var(--tb-ink-2); }\n  .tb-row-count { font-size: 11.5px; color: var(--tb-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }\n  .tb-row-cue { font-size: 11.5px; color: var(--tb-muted); white-space: nowrap; }\n  .tb-row.drop-blocked .tb-row-cue { color: var(--tb-ink-danger); font-weight: 560; }\n  .tb-row.drop-allow .tb-row-cue { color: var(--tb-ink-dev); font-weight: 560; }\n\n  .tb-deck-row {\n    display: flex; flex-direction: row; align-items: stretch;\n    overflow-x: auto; overflow-y: hidden;\n    padding: 14px 54px 14px 12px;\n    margin: -6px -12px -6px;\n    position: relative;\n    scrollbar-width: thin;\n  }\n  .tb-deck-row.is-flat { flex-wrap: nowrap; gap: 10px; }\n  .tb-deck-row.is-empty { padding: 6px 4px; margin: 0; }\n  .tb-row-empty {\n    height: 44px; width: 100%;\n    display: flex; align-items: center; justify-content: center;\n    font-size: 12px; color: var(--tb-muted);\n    border: 1px dashed var(--tb-border-strong); border-radius: 10px;\n    transition: height .18s, border-color .16s;\n  }\n  .tb-row.drop-allow .tb-row-empty { height: 68px; border-color: var(--tb-accent); color: var(--tb-ink-dev); }\n\n  /* Static outer slot owns :hover, overlap & right-parting (prevents 60fps jitter!) */\n  .tb-card-slot {\n    width: 268px; flex: 0 0 auto; position: relative;\n    transition: transform .24s cubic-bezier(0.22, 1, 0.36, 1), margin-left .2s;\n  }\n  .tb-deck-row.is-deck .tb-card-slot + .tb-card-slot { margin-left: -26px; }\n  .tb-card-slot.drop-before::before {\n    content: ""; position: absolute; left: -5px; top: 8px; bottom: 8px; width: 3px;\n    border-radius: 2px; background: var(--tb-accent); z-index: 40;\n  }\n  .tb-card-slot.drop-after::after {\n    content: ""; position: absolute; right: -5px; top: 8px; bottom: 8px; width: 3px;\n    border-radius: 2px; background: var(--tb-accent); z-index: 40;\n  }\n\n  .tb-deck-row.is-deck:not(.is-dragging) .tb-card-slot:hover { z-index: 30 !important; }\n  .tb-deck-row.is-deck:not(.is-dragging) .tb-card-slot:hover ~ .tb-card-slot { transform: translateX(34px); }\n  .tb-deck-row:not(.is-dragging) .tb-card-slot:hover .tb-card-face {\n    transform: translateY(-8px) scale(1.035);\n    box-shadow: var(--tb-card-inset), var(--tb-deck-shadow-hover);\n    border-color: var(--tb-accent);\n  }\n  .tb-deck-row:not(.is-dragging) .tb-card-slot:hover .tb-card-face.is-ghost {\n    background: var(--tb-surface);\n    border-style: solid;\n  }\n  .tb-deck-row:not(.is-dragging) .tb-card-slot:hover .tb-card-face.is-ghost .tb-card-title { color: var(--tb-ink); }\n\n  /* Inner card face owns visual styling & GPU transform */\n  .tb-card-face {\n    width: 100%; min-height: 120px; height: 100%;\n    padding: 12px 14px 10px; border-radius: 15px;\n    background: var(--tb-surface);\n    border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), var(--tb-deck-shadow);\n    display: flex; flex-direction: column; justify-content: space-between; gap: 6px;\n    position: relative; text-align: left; user-select: none;\n    touch-action: pan-x pan-y; cursor: grab; overflow: hidden;\n    transition: transform .22s cubic-bezier(0.22, 1, 0.36, 1),\n                box-shadow .22s cubic-bezier(0.22, 1, 0.36, 1),\n                border-color .16s, background .18s;\n  }\n  .tb-card-face.is-ghost {\n    background: var(--tb-ghost-bg);\n    border-style: dashed;\n    border-color: var(--tb-border-dash);\n    box-shadow: none;\n  }\n  .tb-card-face.is-ghost .tb-card-title { color: var(--tb-ink-2); }\n  .tb-card-face.is-origin { opacity: 0.25; transform: scale(0.96); }\n  .tb-card-face.selected { border-color: var(--tb-accent); }\n  .tb-card-face.stopped { border-top: 3px solid var(--tb-c-warn); }\n  .tb-card-face.danger-edge { border-top: 3px solid var(--tb-c-danger); }\n  .tb-card-face.just-arrived { animation: tbSpringIn .32s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-card-face.just-shook { animation: tbDampedShake .28s ease-out; }\n  .tb-card-face.just-arrived::after {\n    content: ""; position: absolute; inset: 0; pointer-events: none;\n    background: var(--tb-shimmer);\n    animation: tbShimmerSweep .44s cubic-bezier(0.22, 1, 0.36, 1) forwards;\n  }\n\n  .tb-card-band { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; color: var(--tb-muted); }\n  .tb-card-stage { display: inline-flex; align-items: center; gap: 6px; font-weight: 560; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-card-stage.is-warn { color: var(--tb-ink-warn); }\n  .tb-card-stage.is-danger { color: var(--tb-ink-danger); }\n  .tb-card-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; color: var(--tb-muted); flex: 0 0 auto; }\n\n  .tb-card-body { flex: 1 1 auto; display: flex; flex-direction: column; justify-content: center; gap: 3px; }\n  .tb-card-title {\n    font-size: 13.5px; font-weight: 620; line-height: 1.35; color: var(--tb-ink); letter-spacing: -0.01em;\n    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .tb-card-sub {\n    font-size: 11.5px; color: var(--tb-muted); line-height: 1.35;\n    display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .tb-card-foot {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    padding-top: 7px; border-top: 1px solid var(--tb-border);\n    font-size: 11px; color: var(--tb-muted);\n  }\n  .tb-mini-bar { height: 4px; width: 72px; background: var(--tb-subtle); border-radius: 4px; overflow: hidden; flex: 0 0 auto; }\n  .tb-mini-bar > i { display: block; height: 100%; background: var(--tb-c-dev); border-radius: 4px; position: relative; overflow: hidden; }\n  .tb-stage-verify .tb-mini-bar > i { background: var(--tb-c-verify); }\n  .tb-mini-bar > i::after {\n    content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 45%;\n    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.72), transparent);\n    animation: tbBarFlow 1.45s cubic-bezier(0.4, 0, 0.2, 1) infinite;\n  }\n  [data-theme="dark"] .tb-mini-bar > i::after,\n  body[data-ds-dark-theme] .tb-mini-bar > i::after {\n    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.48), transparent);\n  }\n\n  /* Floating Enlarged Drag Clone (outside depth-back transform!) */\n  .tb-drag-clone {\n    position: fixed; z-index: 120; pointer-events: none; margin: 0 !important;\n    box-shadow: var(--tb-card-inset), var(--tb-deck-shadow-drag) !important;\n    border-color: var(--tb-accent) !important; border-style: solid !important;\n    background: var(--tb-surface) !important;\n    transform-origin: center center; will-change: transform;\n  }\n  .tb-drag-clone.is-blocked { border-color: var(--tb-c-danger) !important; }\n  .tb-drag-clone.is-returning { transition: transform .18s cubic-bezier(0.22, 1, 0.36, 1) !important; }\n\n  /* Step 0 Cold Start */\n  .tb-onboard { max-width: 820px; margin: 28px auto; padding: 0 8px; display: flex; flex-direction: column; gap: 16px; animation: tbSpringIn .28s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-onboard h1 { margin: 0 0 4px; font-size: 22px; font-weight: 650; }\n  .tb-onboard p { margin: 0; font-size: 13.5px; color: var(--tb-muted); }\n  .tb-onboard-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }\n  @media (max-width: 720px) { .tb-onboard-grid { grid-template-columns: 1fr; } }\n  .tb-surface-card {\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    border-radius: 14px; padding: 16px; box-shadow: var(--tb-card-inset);\n    display: flex; flex-direction: column; gap: 11px;\n  }\n  .tb-step-num { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; font-size: 11.5px; font-weight: 650; background: var(--tb-accent-soft); color: var(--tb-ink-dev); }\n\n  /* ================= POPOVERS / DRAWER / MODALS (Chrome-top aware!) ================= */\n  .tb-pop-backdrop { position: fixed; inset: 0; z-index: 42; background: transparent; }\n  .tb-popover {\n    position: fixed; top: calc(var(--dsh-frame-chrome-top, 0px) + 52px); right: 20px;\n    width: min(392px, calc(100vw - 32px));\n    background: var(--tb-glass);\n    backdrop-filter: saturate(160%) blur(18px); -webkit-backdrop-filter: saturate(160%) blur(18px);\n    border: 1px solid var(--tb-border-strong); border-radius: 14px;\n    box-shadow: var(--tb-shadow-pop); z-index: 46; padding: 13px;\n    display: flex; flex-direction: column; gap: 8px;\n    animation: tbModalPop .18s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-legend-pop { right: 120px; top: calc(var(--dsh-frame-chrome-top, 0px) + 92px); width: 292px; }\n  .tb-node-item { background: var(--tb-surface); border: 1px solid var(--tb-border); border-radius: 11px; padding: 10px 11px; display: flex; flex-direction: column; gap: 6px; }\n  .tb-row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }\n  .tb-node-name { display: flex; align-items: center; gap: 7px; font-weight: 580; font-size: 13px; }\n  .tb-tags { display: flex; flex-wrap: wrap; gap: 4px; }\n  .tb-node-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--tb-muted); }\n\n  .tb-scrim { position: fixed; inset: 0; background: var(--tb-scrim); z-index: 50; animation: tbScrimFade .16s ease-out; }\n  .tb-drawer {\n    position: fixed;\n    top: calc(var(--dsh-frame-chrome-top, 0px) + 10px); right: 10px; bottom: 10px;\n    width: min(504px, calc(100vw - 20px));\n    background: var(--tb-bg); border: 1px solid var(--tb-border-strong);\n    border-radius: 16px; box-shadow: var(--tb-shadow-pop);\n    z-index: 55; display: flex; flex-direction: column; overflow: hidden;\n    animation: tbDrawerIn .24s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-drawer-head { padding: 15px 18px 12px; border-bottom: 1px solid var(--tb-border); flex: 0 0 auto; }\n  .tb-drawer-title { margin: 0; font-size: 17px; font-weight: 640; line-height: 1.35; }\n  .tb-drawer-sub { margin-top: 7px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 11.5px; color: var(--tb-muted); }\n  .tb-drawer-body { flex: 1 1 auto; overflow: auto; padding: 15px 18px 22px; display: flex; flex-direction: column; gap: 14px; }\n  .tb-drawer-foot { padding: 12px 18px; border-top: 1px solid var(--tb-border); background: var(--tb-bg); display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: 0 0 auto; }\n\n  .tb-sec-label { font-size: 12px; font-weight: 600; color: var(--tb-muted); }\n  .tb-lead { margin: 0; font-size: 13.5px; color: var(--tb-ink-2); line-height: 1.58; }\n  .tb-notice { padding: 9px 11px; border-radius: 9px; font-size: 12px; line-height: 1.5; border: 1px solid var(--tb-border); background: var(--tb-subtle); color: var(--tb-ink-2); }\n  .tb-notice-warn { background: var(--tb-soft-warn); color: var(--tb-ink-warn); border-color: transparent; }\n  .tb-notice-danger { background: var(--tb-soft-danger); color: var(--tb-ink-danger); border-color: transparent; animation: tbDampedShake .26s ease-out; }\n  .tb-notice-info { background: var(--tb-soft-dev); color: var(--tb-ink-dev); border-color: transparent; }\n\n  .tb-block { display: flex; flex-direction: column; gap: 8px; }\n  .tb-approach {\n    border: 1px solid var(--tb-border); border-radius: 11px; padding: 10px 12px;\n    background: var(--tb-surface); display: flex; flex-direction: column; gap: 3px;\n    text-align: left; width: 100%; transition: border-color .14s, background .14s;\n  }\n  .tb-approach:hover { border-color: var(--tb-border-strong); background: var(--tb-hover); }\n  .tb-approach.picked { border-color: var(--tb-accent); background: var(--tb-accent-soft); }\n  .tb-approach-desc { font-size: 12px; color: var(--tb-muted); line-height: 1.42; }\n\n  .tb-preview { border: 1px solid var(--tb-border); border-radius: 11px; overflow: hidden; background: var(--tb-canvas); }\n  .tb-preview svg { display: block; width: 100%; height: auto; }\n  .tb-preview-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 11px; border-top: 1px solid var(--tb-border); background: var(--tb-surface); font-size: 11.5px; color: var(--tb-muted); flex-wrap: wrap; }\n\n  .tb-checks { display: flex; flex-direction: column; gap: 7px; }\n  .tb-check-row { border: 1px solid var(--tb-border); border-radius: 10px; padding: 9px 11px; display: flex; flex-direction: column; gap: 7px; background: var(--tb-surface); }\n  .tb-check-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }\n  .tb-check-text { font-size: 12.5px; color: var(--tb-ink); line-height: 1.45; }\n  .tb-check-btns { display: flex; gap: 5px; flex: 0 0 auto; }\n  .tb-seg-btn { height: 26px; padding: 0 8px; border-radius: 7px; font-size: 11.5px; border: 1px solid var(--tb-border); color: var(--tb-ink-2); background: var(--tb-bg); display: inline-flex; align-items: center; gap: 4px; }\n  .tb-seg-btn.is-pass { background: var(--tb-soft-test); color: var(--tb-ink-test); border-color: transparent; animation: tbCheckBounce .22s cubic-bezier(0.34, 1.36, 0.64, 1); }\n  .tb-seg-btn.is-fail { background: var(--tb-soft-danger); color: var(--tb-ink-danger); border-color: transparent; }\n\n  .tb-acc-group { border-top: 1px solid var(--tb-border); padding-top: 6px; display: flex; flex-direction: column; gap: 3px; }\n  .tb-acc-head {\n    width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    padding: 8px 4px; font-size: 12.5px; font-weight: 560; color: var(--tb-ink-2); border-radius: 7px;\n  }\n  .tb-acc-head:hover { background: var(--tb-hover); color: var(--tb-ink); }\n  .tb-acc-summary { font-size: 11.5px; color: var(--tb-muted); font-weight: 400; }\n  .tb-acc-body { padding: 3px 4px 8px; display: flex; flex-direction: column; gap: 8px; animation: tbSpringIn .18s cubic-bezier(0.22, 1, 0.36, 1); }\n\n  .tb-substep { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid var(--tb-border); border-radius: 9px; font-size: 12.5px; background: var(--tb-surface); }\n  .tb-substep.is-pending { border-style: dashed; background: var(--tb-ghost-bg); color: var(--tb-ink-2); }\n  .tb-session-btn { width: 100%; text-align: left; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 10px; border: 1px solid var(--tb-border); border-radius: 9px; background: var(--tb-surface); transition: border-color .14s, background .14s; }\n  .tb-session-btn:hover { border-color: var(--tb-accent); background: var(--tb-hover); }\n\n  .tb-runner-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }\n  .tb-intent { display: inline-flex; gap: 3px; padding: 3px; border-radius: 8px; background: var(--tb-seg-track); border: 1px solid var(--tb-border); }\n  .tb-intent button { height: 23px; padding: 0 8px; border-radius: 6px; font-size: 11.5px; color: var(--tb-muted); }\n  .tb-intent button.active { background: var(--tb-seg-active); color: var(--tb-ink); font-weight: 560; box-shadow: 0 1px 2px rgba(0,0,0,0.08); }\n  .tb-actions { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }\n  .tb-attach { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 7px; font-size: 11.5px; background: var(--tb-subtle); border: 1px solid var(--tb-border); animation: tbChipPop .2s cubic-bezier(0.34, 1.36, 0.64, 1); }\n\n  /* Modals */\n  .tb-modal-wrap { position: fixed; inset: 0; z-index: 65; display: grid; place-items: center; padding: calc(var(--dsh-frame-chrome-top, 0px) + 16px) 16px 16px; background: var(--tb-scrim); animation: tbScrimFade .16s ease-out; }\n  .tb-modal { width: min(500px, 96vw); max-height: 86vh; background: var(--tb-bg); border: 1px solid var(--tb-border-strong); border-radius: 15px; box-shadow: var(--tb-shadow-pop); display: flex; flex-direction: column; overflow: hidden; animation: tbModalPop .22s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-modal-lg { width: min(640px, 96vw); }\n  .tb-modal-head { padding: 14px 16px; border-bottom: 1px solid var(--tb-border); display: flex; align-items: center; justify-content: space-between; gap: 10px; }\n  .tb-modal-title { margin: 0; font-size: 15px; font-weight: 620; }\n  .tb-modal-body { padding: 14px 16px; overflow: auto; display: flex; flex-direction: column; gap: 11px; }\n  .tb-modal-foot { padding: 11px 16px; border-top: 1px solid var(--tb-border); display: flex; align-items: center; justify-content: flex-end; gap: 7px; }\n\n  .tb-setting-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 9px 0; border-bottom: 1px solid var(--tb-border); }\n  .tb-setting-row:last-child { border-bottom: none; padding-bottom: 0; }\n  .tb-switch { width: 40px; height: 22px; border-radius: 999px; background: var(--tb-border-dash); position: relative; flex: 0 0 auto; transition: background .16s; }\n  .tb-switch.on { background: var(--tb-accent); }\n  .tb-switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; border-radius: 50%; background: #FFFFFF; box-shadow: 0 1px 2px rgba(0,0,0,.22); transition: transform .18s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-switch.on::after { transform: translateX(18px); }\n\n';

// src/client/styles-mobile-base.css
var styles_mobile_base_default = '  /* ================= MOBILE SHELL (Apple Card \xD7 WeChat 3-Tier, <768px safe) ================= */\n  .tb-mobile-stage { height: 100%; display: flex; align-items: center; justify-content: center; padding: 14px 12px 54px; background: var(--tb-canvas); }\n  .tb-phone {\n    width: 390px; height: min(812px, calc(100% - 12px));\n    border-radius: 34px; border: 1px solid var(--tb-border-strong);\n    background: var(--tb-canvas); box-shadow: var(--tb-shadow-pop);\n    display: flex; flex-direction: column; overflow: hidden; position: relative;\n  }\n  .tb-phone-screen {\n    flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden;\n    background: var(--tb-canvas);\n    transition: transform .26s cubic-bezier(0.22, 1, 0.36, 1), filter .26s cubic-bezier(0.22, 1, 0.36, 1);\n    transform-origin: center top;\n  }\n  .tb-phone-screen.is-depth-back { transform: scale(0.974); filter: brightness(0.94); border-radius: 16px; }\n  .tb-phone-screen.is-sheet-dragging { transition: none !important; }\n  @media (max-width: 768px) {\n    .tb-mobile-stage { padding: 0; }\n    .tb-phone { width: 100%; height: 100%; border-radius: 0; border: none; box-shadow: none; }\n  }\n  .tb-phone-head {\n    min-height: 50px; padding: calc(env(safe-area-inset-top, 0px) + 6px) 14px 6px;\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    border-bottom: 1px solid var(--tb-border);\n    background: var(--tb-glass);\n    backdrop-filter: saturate(160%) blur(16px); -webkit-backdrop-filter: saturate(160%) blur(16px);\n    flex: 0 0 auto; z-index: 12;\n  }\n  .tb-phone-head-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 auto; }\n  .tb-phone-back {\n    display: inline-flex; align-items: center; gap: 2px;\n    height: 32px; padding: 0 8px 0 4px; border-radius: 9px;\n    font-size: 13px; font-weight: 560; color: var(--tb-ink-dev);\n    flex: 0 0 auto; transition: background .14s, transform .14s;\n  }\n  .tb-phone-back:hover { background: var(--tb-accent-soft); }\n  .tb-phone-back:active { transform: scale(0.96); }\n  .tb-phone-title {\n    font-size: 16px; font-weight: 650; letter-spacing: -0.015em; color: var(--tb-ink);\n    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;\n  }\n  .tb-phone-title.is-sub { font-size: 15px; font-weight: 620; }\n  .tb-phone-head-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }\n\n  .tb-iroh-bar {\n    padding: 7px 14px; font-size: 12px;\n    background: var(--tb-soft-warn); color: var(--tb-ink-warn);\n    border-bottom: 1px solid var(--tb-border);\n    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: 0 0 auto;\n  }\n  .tb-iroh-bar-msg { display: flex; align-items: center; gap: 7px; min-width: 0; }\n  .tb-phone-body {\n    flex: 1 1 auto; overflow-y: auto; overflow-x: hidden;\n    background: var(--tb-canvas); padding-bottom: 18px;\n    -webkit-overflow-scrolling: touch;\n  }\n  .tb-m-view { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; overflow: hidden; }\n  .tb-m-view.anim-push { animation: tbSlidePush .22s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-m-view.anim-pop  { animation: tbSlidePop .2s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-m-view.anim-tab  { animation: tbTabFade .16s cubic-bezier(0.22, 1, 0.36, 1); }\n\n  .tb-phone-tabbar {\n    height: calc(60px + env(safe-area-inset-bottom, 0px));\n    padding: 4px 8px env(safe-area-inset-bottom, 0px);\n    border-top: 1px solid var(--tb-border); background: var(--tb-glass);\n    backdrop-filter: saturate(160%) blur(16px); -webkit-backdrop-filter: saturate(160%) blur(16px);\n    display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; flex: 0 0 auto; z-index: 12;\n  }\n\n  /* v12: WeChat single "+" button & popover menu */\n  .tb-head-plus {\n    width: 32px; height: 32px; border-radius: 50%;\n    display: grid; place-items: center;\n    color: var(--tb-ink); background: transparent;\n    transition: background .14s, transform .14s;\n  }\n  .tb-head-plus:hover { background: var(--tb-hover); }\n  .tb-head-plus:active { transform: scale(0.92); background: var(--tb-subtle); }\n  .tb-plus-backdrop { position: absolute; inset: 0; z-index: 32; background: transparent; }\n  .tb-plus-menu {\n    position: absolute; top: 46px; right: 12px; z-index: 36;\n    min-width: 158px; padding: 6px; border-radius: 12px;\n    background: var(--tb-bg); border: 1px solid var(--tb-border-strong);\n    box-shadow: var(--tb-shadow-pop);\n    display: flex; flex-direction: column; gap: 2px;\n    animation: tbModalPop .16s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-plus-item {\n    width: 100%; text-align: left; padding: 9px 11px; border-radius: 8px;\n    display: flex; align-items: center; gap: 9px;\n    font-size: 13px; font-weight: 540; color: var(--tb-ink);\n  }\n  .tb-plus-item:hover { background: var(--tb-hover); }\n\n  /* v12: Clickable AI avatar & inline steps & in-chat intent confirm card */\n  .tb-wx-chat-av.is-clickable { cursor: pointer; transition: transform .14s, box-shadow .14s; }\n  .tb-wx-chat-av.is-clickable:active { transform: scale(0.92); }\n  .tb-wx-chat-av.is-clickable:hover { box-shadow: 0 0 0 2px var(--tb-accent-glow); }\n  .tb-intent-card {\n    margin-top: 7px; padding: 9px 10px; border-radius: 10px;\n    background: var(--tb-soft-warn); color: var(--tb-ink-warn);\n    display: flex; flex-direction: column; gap: 7px; font-size: 12px;\n  }\n  .tb-intent-card.is-resolved { background: var(--tb-subtle); color: var(--tb-muted); }\n  .tb-intent-card-btns { display: flex; gap: 6px; flex-wrap: wrap; }\n  .tb-ptab {\n    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;\n    font-size: 11px; font-weight: 520; color: var(--tb-muted); position: relative; border-radius: 12px;\n    transition: color .15s, transform .14s;\n  }\n  .tb-ptab:active { transform: scale(0.95); }\n  .tb-ptab-ico {\n    width: 34px; height: 24px; border-radius: 999px;\n    display: grid; place-items: center; transition: background .16s;\n  }\n  .tb-ptab.active { color: var(--tb-ink-dev); font-weight: 620; }\n  .tb-ptab.active .tb-ptab-ico { background: var(--tb-accent-soft); }\n  .tb-pbadge {\n    position: absolute; top: 3px; right: calc(50% - 23px);\n    min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px;\n    background: #BE123C; color: #FFFFFF;\n    font-size: 10px; font-weight: 680; display: grid; place-items: center;\n    box-shadow: 0 0 0 2px var(--tb-bg);\n  }\n\n  /* Mobile touch target tuning inside phone */\n  .tb-phone .tb-btn-sm { height: 30px; padding: 0 10px; font-size: 12px; border-radius: 9px; }\n  .tb-phone .tb-stepper button { width: 28px; height: 28px; font-size: 14px; }\n  .tb-phone .tb-stepper span { min-width: 26px; font-size: 12.5px; }\n  .tb-phone .tb-seg-btn { height: 30px; padding: 0 10px; font-size: 12px; border-radius: 8px; }\n  .tb-phone .tb-btn-icon { width: 32px; height: 32px; border-radius: 9px; }\n\n  /* Mobile section labels & Apple inset grouped cards */\n  .tb-wx-label {\n    padding: 14px 16px 6px; font-size: 12px; font-weight: 600; color: var(--tb-muted);\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n  }\n  .tb-wx-list {\n    margin: 0 12px; border-radius: 15px; overflow: hidden;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), 0 1px 3px rgba(15, 23, 42, 0.03);\n  }\n  [data-theme="dark"] .tb-wx-list,\n  body[data-ds-dark-theme] .tb-wx-list { box-shadow: var(--tb-card-inset); }\n  .tb-wx-row {\n    width: 100%; text-align: left; display: flex; align-items: center; gap: 11px;\n    padding: 13px 14px; border-bottom: 1px solid var(--tb-border);\n    transition: background .14s, transform .14s;\n  }\n  .tb-wx-row:last-child { border-bottom: none; }\n  button.tb-wx-row:hover { background: var(--tb-hover); }\n  button.tb-wx-row:active { background: var(--tb-hover); transform: scale(0.99); }\n  .tb-wx-av {\n    width: 40px; height: 40px; border-radius: 12px; flex: 0 0 auto; position: relative;\n    background: var(--tb-subtle); color: var(--tb-ink); border: 1px solid var(--tb-border);\n    display: grid; place-items: center; font-size: 14px; font-weight: 640;\n  }\n  .tb-wx-av.is-confirm { background: var(--tb-soft-confirm); color: var(--tb-ink-confirm); border-color: transparent; }\n  .tb-wx-av.is-dev     { background: var(--tb-soft-dev); color: var(--tb-ink-dev); border-color: transparent; }\n  .tb-wx-av.is-verify  { background: var(--tb-soft-verify); color: var(--tb-ink-verify); border-color: transparent; }\n  .tb-wx-av.is-test    { background: var(--tb-soft-test); color: var(--tb-ink-test); border-color: transparent; }\n  .tb-wx-av.is-warn    { background: var(--tb-soft-warn); color: var(--tb-ink-warn); border-color: transparent; }\n  .tb-wx-av.is-danger  { background: var(--tb-soft-danger); color: var(--tb-ink-danger); border-color: transparent; }\n  .tb-wx-av-live {\n    position: absolute; right: -2px; bottom: -2px;\n    width: 10px; height: 10px; border-radius: 50%;\n    background: var(--tb-c-dev); border: 2px solid var(--tb-surface);\n  }\n  .tb-wx-main { flex: 1 1 auto; min-width: 0; }\n  .tb-wx-l1 { display: flex; align-items: center; justify-content: space-between; gap: 8px; }\n  .tb-wx-name { font-size: 14.5px; font-weight: 600; color: var(--tb-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-wx-desc { margin-top: 2px; font-size: 12px; color: var(--tb-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-wx-right { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }\n  .tb-m-chev { color: var(--tb-muted); font-size: 15px; line-height: 1; opacity: 0.72; }\n\n  /* Mobile Level 1: Standalone Floating Small Cards (Things 3 \xD7 Linear Calm Craft) */\n  .tb-m-card-stack {\n    display: flex; flex-direction: column; gap: 9px;\n    padding: 2px 14px 8px;\n  }\n  .tb-m-mini-card {\n    width: 100%; text-align: left;\n    padding: 13px 14px; border-radius: 16px;\n    background: var(--tb-surface);\n    border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), var(--tb-card-shadow);\n    display: flex; flex-direction: column; gap: 7px;\n    position: relative; overflow: hidden;\n    transition: transform .15s cubic-bezier(0.22, 1, 0.36, 1), box-shadow .15s, border-color .15s, background .15s;\n  }\n  .tb-m-mini-card:hover { border-color: var(--tb-border-strong); }\n  .tb-m-mini-card:active { transform: scale(0.985); box-shadow: var(--tb-card-shadow-press); }\n  .tb-m-mini-card.is-warn { border-left: 3px solid var(--tb-c-warn); }\n  .tb-m-mini-card.is-danger { border-left: 3px solid var(--tb-c-danger); }\n  .tb-m-mini-card.just-shook { animation: tbDampedShake .28s ease-out; }\n  .tb-m-mini-card.is-static { cursor: default; color: var(--tb-muted); font-size: 12.5px; align-items: center; padding: 14px; background: var(--tb-ghost-bg); box-shadow: none; border-style: dashed; }\n  .tb-m-mini-card.is-static:active { transform: none; }\n  .tb-m-mini-top {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n  }\n  .tb-m-mini-meta {\n    display: inline-flex; align-items: center; gap: 6px;\n    font-size: 11.5px; font-weight: 520; color: var(--tb-muted);\n    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;\n  }\n  .tb-m-mini-right { display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto; }\n  .tb-m-mini-title {\n    font-size: 14.5px; font-weight: 620; color: var(--tb-ink);\n    line-height: 1.38; letter-spacing: -0.012em;\n    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .tb-m-mini-sub {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    font-size: 12px; color: var(--tb-muted); line-height: 1.38;\n  }\n  .tb-m-mini-sub-l { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }\n  .tb-m-proj-card {\n    width: 100%; text-align: left;\n    padding: 13px 14px; border-radius: 16px;\n    background: var(--tb-surface);\n    border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), var(--tb-card-shadow);\n    display: flex; align-items: center; gap: 12px;\n    transition: transform .15s cubic-bezier(0.22, 1, 0.36, 1), box-shadow .15s, border-color .15s;\n  }\n  .tb-m-proj-card:hover { border-color: var(--tb-border-strong); }\n  .tb-m-proj-card:active { transform: scale(0.985); box-shadow: var(--tb-card-shadow-press); }\n  .tb-m-proj-ico {\n    width: 38px; height: 38px; border-radius: 12px; flex: 0 0 auto; position: relative;\n    background: var(--tb-subtle); color: var(--tb-ink-2);\n    display: grid; place-items: center;\n  }\n  .tb-m-proj-ico.is-live { background: var(--tb-soft-dev); color: var(--tb-ink-dev); }\n  .tb-m-proj-ico.is-pr   { background: var(--tb-soft-dev); color: var(--tb-ink-dev); }\n  .tb-m-proj-ico.is-done { background: var(--tb-soft-test); color: var(--tb-ink-test); }\n  .tb-m-proj-ico.is-cancel { background: var(--tb-subtle); color: var(--tb-muted); }\n  .tb-m-proj-ico .tb-wx-av-live { right: -1px; bottom: -1px; width: 9px; height: 9px; }\n\n  /* Mobile Level 2: Project Env Strip & Apple Task Cards */\n  .tb-m-env-strip {\n    margin: 10px 14px 0; padding: 8px 12px; border-radius: 12px;\n    background: var(--tb-soft-warn); color: var(--tb-ink-warn);\n    font-size: 11.5px; line-height: 1.42; display: flex; align-items: center; gap: 7px;\n  }\n  .tb-m-task-card {\n    width: 100%; border-radius: 16px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), var(--tb-card-shadow);\n    display: flex; flex-direction: column; position: relative; overflow: hidden;\n    user-select: none; -webkit-touch-callout: none;\n    transition: transform .18s cubic-bezier(0.22, 1, 0.36, 1), border-color .15s, background .15s, box-shadow .15s;\n  }\n  .tb-m-card-grip {\n    width: 28px; height: 26px; border-radius: 7px; flex: 0 0 auto;\n    display: grid; place-items: center; color: var(--tb-muted);\n    touch-action: none; user-select: none; -webkit-touch-callout: none; cursor: grab;\n  }\n  .tb-m-card-grip:active { background: var(--tb-hover); color: var(--tb-ink); }\n  .tb-phone .tb-runner-grid { grid-template-columns: 1fr; }\n  .tb-deliv-card {\n    padding: 12px; border-radius: 12px;\n    background: var(--tb-subtle); border: 1px solid var(--tb-border);\n    display: flex; flex-direction: column; gap: 9px;\n  }\n  .tb-deliv-doc {\n    padding: 10px 11px; border-radius: 9px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    font-size: 12.5px; line-height: 1.56; color: var(--tb-ink-2);\n    white-space: pre-wrap;\n  }\n  .tb-chat-sys {\n    align-self: center; max-width: 88%; padding: 4px 11px; border-radius: 999px;\n    font-size: 11px; color: var(--tb-muted); background: var(--tb-subtle);\n    text-align: center; line-height: 1.45;\n  }\n  .tb-sess-tabs {\n    display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px;\n  }\n  .tb-sess-tab {\n    flex: 0 0 auto; height: 28px; padding: 0 11px; border-radius: 999px;\n    font-size: 12px; font-weight: 540; color: var(--tb-muted);\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n  }\n  .tb-sess-tab.active {\n    color: var(--tb-ink-dev); background: var(--tb-accent-soft);\n    border-color: transparent; font-weight: 620;\n  }\n  .tb-m-attach-tray {\n    padding: 12px 14px; border-top: 1px solid var(--tb-border);\n    background: var(--tb-surface); display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;\n    animation: tbSpringIn .16s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-m-attach-btn {\n    padding: 10px 6px; border-radius: 12px; background: var(--tb-subtle);\n    border: 1px solid var(--tb-border); display: flex; flex-direction: column;\n    align-items: center; gap: 5px; font-size: 12px; font-weight: 540; color: var(--tb-ink-2);\n  }\n  .tb-m-attach-btn:active { background: var(--tb-hover); transform: scale(0.97); }\n  .tb-m-action-item {\n    width: 100%; padding: 12px 13px; border-radius: 12px; text-align: left;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    display: flex; flex-direction: column; gap: 2px; font-size: 14px; font-weight: 580; color: var(--tb-ink);\n  }\n  .tb-m-action-item.is-danger { color: var(--tb-ink-danger); }\n  .tb-m-action-item:disabled { opacity: 0.56; color: var(--tb-muted); }\n  .tb-m-action-sub { font-size: 11.5px; font-weight: 440; color: var(--tb-muted); }\n  .tb-m-sec-head.is-static { cursor: default; opacity: 0.72; }\n  [data-theme="dark"] .tb-m-task-card,\n  body[data-ds-dark-theme] .tb-m-task-card { box-shadow: var(--tb-card-inset); }\n  .tb-m-card-main {\n    width: 100%; text-align: left; padding: 12px 13px 9px;\n    display: flex; flex-direction: column; gap: 6px;\n    transition: background .14s;\n  }\n  .tb-m-card-main:active { background: var(--tb-hover); }\n  .tb-m-task-card.is-ghost {\n    background: var(--tb-ghost-bg); border-style: dashed; border-color: var(--tb-border-dash);\n    box-shadow: none;\n  }\n  .tb-m-task-card.is-ghost .tb-m-card-title { color: var(--tb-ink-2); }\n  .tb-m-task-card.is-stopped { border-left: 3.5px solid var(--tb-c-warn); }\n  .tb-m-task-card.is-danger  { border-left: 3.5px solid var(--tb-c-danger); }\n  .tb-m-task-card.just-arrived { animation: tbSpringIn .32s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-m-task-card.just-shook   { animation: tbDampedShake .28s ease-out; }\n  .tb-m-task-card.just-arrived::after {\n    content: ""; position: absolute; inset: 0; pointer-events: none;\n    background: var(--tb-shimmer); animation: tbShimmerSweep .44s cubic-bezier(0.22, 1, 0.36, 1) forwards;\n  }\n  .tb-m-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--tb-muted); }\n  .tb-m-card-stage { display: inline-flex; align-items: center; gap: 6px; font-weight: 580; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-m-card-stage.is-warn { color: var(--tb-ink-warn); }\n  .tb-m-card-stage.is-danger { color: var(--tb-ink-danger); }\n  .tb-m-card-title {\n    font-size: 14.5px; font-weight: 630; line-height: 1.38; color: var(--tb-ink); letter-spacing: -0.01em;\n    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .tb-m-card-sub {\n    font-size: 12px; color: var(--tb-muted); line-height: 1.4;\n    display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .tb-m-card-foot {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    padding: 8px 13px 10px; border-top: 1px solid var(--tb-border); font-size: 11.5px; color: var(--tb-muted);\n  }\n  .tb-m-card-enter {\n    display: inline-flex; align-items: center; gap: 3px; height: 26px; padding: 0 2px 0 8px;\n    font-size: 11.5px; font-weight: 540; color: var(--tb-muted); border-radius: 7px;\n    transition: color .14s, background .14s;\n  }\n  .tb-m-card-enter:hover { color: var(--tb-ink); background: var(--tb-hover); }\n  .tb-m-card-prog { display: flex; align-items: center; gap: 7px; }\n  .tb-m-card-cta {\n    height: 26px; padding: 0 10px; border-radius: 999px;\n    font-size: 11.5px; font-weight: 600; display: inline-flex; align-items: center; gap: 4px;\n    transition: transform .14s, filter .14s;\n  }\n  .tb-m-card-cta:active { transform: scale(0.95); }\n  .tb-m-card-cta.is-confirm { background: var(--tb-soft-confirm); color: var(--tb-ink-confirm); }\n  .tb-m-card-cta.is-test    { background: var(--tb-soft-test); color: var(--tb-ink-test); }\n  .tb-m-card-cta.is-warn    { background: var(--tb-soft-warn); color: var(--tb-ink-warn); }\n  .tb-m-card-cta.is-danger  { background: var(--tb-soft-danger); color: var(--tb-ink-danger); }\n';

// src/client/styles-mobile-task.css
var styles_mobile_task_default = '  /* Mobile Level 3: 2-Tab Full-Page Task View (Action/Details Tab vs WeChat Chat Tab, Zero Double Bottom Bar) */\n  .tb-m-task-seg-wrap {\n    padding: 8px 12px 7px; background: var(--tb-glass);\n    border-bottom: 1px solid var(--tb-border); flex: 0 0 auto;\n  }\n  .tb-m-task-seg {\n    display: grid; grid-template-columns: 1fr 1fr; gap: 3px;\n    padding: 3px; border-radius: 10px;\n    background: var(--tb-seg-track); border: 1px solid var(--tb-border);\n  }\n  .tb-m-task-seg-btn {\n    height: 30px; border-radius: 7.5px; font-size: 12.5px; font-weight: 560;\n    color: var(--tb-muted); display: inline-flex; align-items: center; justify-content: center; gap: 5px;\n    transition: background .15s, color .15s, box-shadow .15s;\n  }\n  .tb-m-task-seg-btn.active {\n    background: var(--tb-seg-active); color: var(--tb-ink); font-weight: 640;\n    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.14);\n  }\n  .tb-m-seg-cnt {\n    min-width: 16px; height: 16px; padding: 0 5px; border-radius: 999px;\n    font-size: 10.5px; font-weight: 650; display: inline-flex; align-items: center; justify-content: center;\n    background: var(--tb-hover); color: var(--tb-muted); font-variant-numeric: tabular-nums;\n  }\n  .tb-m-task-seg-btn.active .tb-m-seg-cnt {\n    background: var(--tb-accent-soft); color: var(--tb-ink-dev);\n  }\n  .tb-m-work-body {\n    flex: 1 1 auto; overflow-y: auto; overflow-x: hidden;\n    padding: 12px 12px 18px; display: flex; flex-direction: column; gap: 11px;\n    background: var(--tb-canvas); -webkit-overflow-scrolling: touch;\n  }\n  .tb-m-work-card {\n    padding: 14px; border-radius: 16px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), var(--tb-card-shadow);\n    display: flex; flex-direction: column; gap: 10px;\n  }\n  .tb-m-work-card.is-warn { border-color: var(--tb-c-warn); }\n  .tb-m-work-card.is-danger { border-color: var(--tb-c-danger); }\n  .tb-m-work-head {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n  }\n  .tb-m-work-foot {\n    flex: 0 0 auto; padding: 10px 12px calc(12px + env(safe-area-inset-bottom, 0px));\n    border-top: 1px solid var(--tb-border); background: var(--tb-glass);\n    backdrop-filter: saturate(160%) blur(16px); -webkit-backdrop-filter: saturate(160%) blur(16px);\n    display: flex; flex-direction: column; gap: 8px;\n  }\n  .tb-m-proc-row {\n    width: 100%; padding: 11px 13px; border-radius: 13px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    display: flex; align-items: center; justify-content: space-between; gap: 10px;\n    text-align: left; transition: background .14s;\n  }\n  .tb-m-proc-row:active { background: var(--tb-hover); }\n  .tb-m-proc-l { display: flex; flex-direction: column; gap: 2px; min-width: 0; }\n  .tb-m-proc-title { font-size: 13px; font-weight: 600; color: var(--tb-ink); }\n  .tb-m-proc-sub { font-size: 11.5px; color: var(--tb-muted); }\n  .tb-m-chat-strip {\n    margin: 8px 12px 0; padding: 8px 11px; border-radius: 13px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    box-shadow: var(--tb-card-inset), 0 1px 4px rgba(15, 23, 42, 0.035);\n    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: 0 0 auto;\n  }\n  .tb-m-chat-strip.is-warn { border-color: var(--tb-c-warn); background: var(--tb-soft-warn); color: var(--tb-ink-warn); box-shadow: none; }\n  .tb-m-chat-strip.is-danger { border-color: var(--tb-c-danger); background: var(--tb-soft-danger); color: var(--tb-ink-danger); box-shadow: none; }\n  .tb-m-chat-strip.is-warn .tb-room-pin-sub { color: var(--tb-ink-warn); opacity: 0.92; }\n  .tb-m-chat-strip.is-danger .tb-room-pin-sub { color: var(--tb-ink-danger); opacity: 0.92; }\n  .tb-group-avs { display: flex; align-items: center; flex: 0 0 auto; }\n  .tb-group-av-mini {\n    width: 22px; height: 22px; border-radius: 7px; font-size: 10px; font-weight: 680;\n    display: grid; place-items: center; border: 1.5px solid var(--tb-surface);\n    background: var(--tb-subtle); color: var(--tb-ink-2); margin-left: -6px;\n  }\n  .tb-group-av-mini:first-child { margin-left: 0; }\n  .tb-group-av-mini.is-ag  { background: var(--tb-soft-verify); color: var(--tb-ink-verify); }\n  .tb-group-av-mini.is-dsh { background: var(--tb-soft-dev); color: var(--tb-ink-dev); }\n  .tb-group-av-mini.is-cl  { background: var(--tb-soft-test); color: var(--tb-ink-test); }\n  .tb-group-meta { display: flex; flex-direction: column; min-width: 0; }\n  .tb-group-title { font-size: 12px; font-weight: 600; color: inherit; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-group-sub { font-size: 10.5px; color: var(--tb-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-proc-pill {\n    display: inline-flex; align-items: center; gap: 3px;\n    height: 22px; padding: 0 7px; border-radius: 999px;\n    font-size: 11px; color: var(--tb-ink-dev); background: var(--tb-soft-dev); font-weight: 560;\n  }\n  .tb-room-pin {\n    margin: 8px 10px 0; padding: 9px 11px; border-radius: 13px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border-strong);\n    box-shadow: var(--tb-card-inset), 0 2px 8px rgba(15, 23, 42, 0.04);\n    display: flex; align-items: center; justify-content: space-between; gap: 9px;\n    font-size: 12px; color: var(--tb-ink-2); flex: 0 0 auto;\n  }\n  .tb-room-pin.is-warn { border-color: var(--tb-c-warn); background: var(--tb-soft-warn); color: var(--tb-ink-warn); }\n  .tb-room-pin.is-danger { border-color: var(--tb-c-danger); background: var(--tb-soft-danger); color: var(--tb-ink-danger); }\n  .tb-room-pin-l { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; }\n  .tb-room-pin-txt { display: flex; flex-direction: column; gap: 2px; min-width: 0; }\n  .tb-room-pin-main { font-size: 12.5px; font-weight: 600; color: inherit; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-room-pin-sub { font-size: 11px; color: var(--tb-muted); display: flex; align-items: center; gap: 6px; }\n  .tb-room-pin.is-warn .tb-room-pin-sub { color: var(--tb-ink-warn); opacity: 0.92; }\n  .tb-room-pin.is-danger .tb-room-pin-sub { color: var(--tb-ink-danger); opacity: 0.92; }\n\n  .tb-room-feed {\n    flex: 1 1 auto; overflow-y: auto; overflow-x: hidden;\n    padding: 10px 12px 14px; display: flex; flex-direction: column; gap: 13px;\n    background: var(--tb-canvas); -webkit-overflow-scrolling: touch;\n  }\n  .tb-chat-time {\n    align-self: center; font-size: 10.5px; color: var(--tb-muted);\n    background: var(--tb-subtle); padding: 2px 9px; border-radius: 999px;\n    margin: 2px 0; font-variant-numeric: tabular-nums;\n  }\n  .tb-msg {\n    display: flex; flex-direction: row; align-items: flex-start; gap: 10px;\n    width: 100%;\n  }\n  .tb-msg.is-new { animation: tbSpringIn .2s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-msg.me { flex-direction: row-reverse; }\n  .tb-wx-chat-av {\n    width: 42px; height: 42px; border-radius: 6px; flex: 0 0 auto;\n    display: grid; place-items: center; font-size: 14.5px; font-weight: 640;\n    background: var(--tb-subtle); color: var(--tb-ink-2);\n    border: 1px solid var(--tb-border);\n  }\n  .tb-wx-chat-av.is-ag  { background: var(--tb-soft-verify); color: var(--tb-ink-verify); border-color: transparent; }\n  .tb-wx-chat-av.is-dsh { background: var(--tb-soft-dev); color: var(--tb-ink-dev); border-color: transparent; }\n  .tb-wx-chat-av.is-cl  { background: var(--tb-soft-test); color: var(--tb-ink-test); border-color: transparent; }\n  .tb-wx-chat-av.is-sys { background: var(--tb-subtle); color: var(--tb-muted); }\n  .tb-wx-chat-av.is-me  { background: var(--tb-accent); color: var(--tb-accent-ink); border-color: transparent; }\n  .tb-msg-col { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; max-width: calc(100% - 104px); min-width: 0; }\n  .tb-msg.me .tb-msg-col { align-items: flex-end; }\n  .tb-msg-name { font-size: 11px; color: var(--tb-muted); padding: 0 2px; line-height: 1.2; font-weight: 500; }\n  .tb-msg-route {\n    display: inline-flex; align-items: center; gap: 3px;\n    font-size: 10.5px; color: var(--tb-muted); padding: 1px 2px 0; opacity: 0.86;\n  }\n  .tb-bubble {\n    position: relative;\n    min-width: 42px;\n    min-height: 42px;\n    padding: 10px 13px; border-radius: 6px;\n    font-size: 13.5px; line-height: 1.5;\n    background: var(--tb-chat-other-bg); color: var(--tb-ink);\n    border: none; box-shadow: none;\n    display: flex; flex-direction: column; justify-content: center;\n    max-width: 100%;\n  }\n  .tb-bubble::after {\n    content: ""; position: absolute; top: 15px; left: -5px;\n    width: 0; height: 0;\n    border-top: 5px solid transparent;\n    border-bottom: 5px solid transparent;\n    border-right: 6px solid var(--tb-chat-other);\n    pointer-events: none;\n  }\n  .tb-msg.me .tb-bubble {\n    padding: 10px 13px;\n    border-radius: 6px;\n    background: var(--tb-chat-me-bg);\n    color: var(--tb-chat-me-ink);\n    border: none; box-shadow: none;\n  }\n  .tb-msg.me .tb-bubble::after {\n    left: auto; right: -5px;\n    border-right: none;\n    border-left: 6px solid var(--tb-chat-me);\n  }\n  .tb-msg.me .tb-msg-detail,\n  .tb-msg.me .tb-msg-sum { color: var(--tb-chat-me-ink); }\n  .tb-quote-ref {\n    margin-top: 3px; margin-bottom: 0;\n    padding: 6px 9px; border-radius: 6px;\n    border-left: none;\n    background: var(--tb-quote-bg);\n    font-size: 11.5px; line-height: 1.42; color: var(--tb-muted);\n    max-width: 100%;\n  }\n  .tb-quote-ref strong { font-size: 11.5px; font-weight: 560; color: var(--tb-ink-2); }\n  .tb-quote-ref span {\n    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;\n  }\n  .tb-msg-row-wrap { display: flex; align-items: flex-start; gap: 9px; width: 100%; }\n  .tb-msg-row-wrap.is-selectable { cursor: pointer; }\n  .tb-msg-row-wrap.is-selectable .tb-bubble { pointer-events: none; }\n  .tb-multi-chk {\n    width: 21px; height: 21px; border-radius: 50%; flex: 0 0 auto; margin-top: 7px;\n    border: 1.8px solid var(--tb-border-dash); background: var(--tb-surface);\n    display: grid; place-items: center; color: transparent;\n    transition: background .14s, border-color .14s, color .14s;\n  }\n  .tb-multi-chk.checked { background: var(--tb-accent); border-color: var(--tb-accent); color: var(--tb-accent-ink); }\n  .tb-bubble-wrap { position: relative; display: inline-flex; align-items: center; max-width: 100%; }\n  .tb-bubble-more {\n    position: absolute; top: 50%; transform: translateY(-50%); right: -25px;\n    width: 22px; height: 22px; border-radius: 50%;\n    display: grid; place-items: center; color: var(--tb-muted);\n    background: transparent; opacity: 0; transition: opacity .14s, background .14s;\n  }\n  .tb-msg.me .tb-bubble-more { right: auto; left: -25px; }\n  .tb-msg:hover .tb-bubble-more,\n  .tb-bubble-more:focus-visible { opacity: 0.78; }\n  .tb-bubble-more:hover { background: var(--tb-hover); opacity: 1 !important; color: var(--tb-ink); }\n  .tb-chat-hint {\n    align-self: center; font-size: 11px; color: var(--tb-muted); opacity: 0.85;\n    padding: 1px 0 3px; text-align: center;\n  }\n  .tb-bubble[data-msg-idx] { -webkit-touch-callout: none; user-select: none; }\n\n  /* WeChat-style dark floating long-press menu */\n  .tb-wx-pop-backdrop { position: absolute; inset: 0; z-index: 48; background: transparent; }\n  .tb-wx-pop {\n    position: absolute; z-index: 50; width: 256px;\n    padding: 8px 6px; border-radius: 14px;\n    background: rgba(38, 38, 40, 0.97);\n    border: 1px solid rgba(255, 255, 255, 0.14);\n    backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);\n    color: #F4F5F7;\n    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.38);\n    display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px;\n    animation: tbModalPop .14s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-wx-pop-btn {\n    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;\n    padding: 7px 2px; border-radius: 9px; font-size: 10.5px; font-weight: 520;\n    color: #ECEEF2; transition: background .12s; white-space: nowrap;\n  }\n  .tb-wx-pop-btn:hover:not(:disabled),\n  .tb-wx-pop-btn:active:not(:disabled) { background: rgba(255, 255, 255, 0.12); }\n  .tb-wx-pop-btn:disabled { opacity: 0.38; cursor: not-allowed; }\n\n  /* Multi-select bar */\n  .tb-multi-strip {\n    margin: 8px 12px 0; padding: 7px 12px; border-radius: 11px;\n    background: var(--tb-accent-soft); color: var(--tb-ink-dev);\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    font-size: 12px; font-weight: 600; flex: 0 0 auto;\n  }\n  .tb-multi-bar {\n    border-top: 1px solid var(--tb-border); background: var(--tb-glass);\n    backdrop-filter: saturate(160%) blur(16px); -webkit-backdrop-filter: saturate(160%) blur(16px);\n    padding: 10px 12px calc(12px + env(safe-area-inset-bottom, 0px));\n    display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; flex: 0 0 auto;\n  }\n  .tb-multi-act {\n    padding: 9px 6px; border-radius: 12px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    display: flex; flex-direction: column; align-items: center; gap: 4px;\n    font-size: 11.5px; font-weight: 560; color: var(--tb-ink);\n    transition: background .12s, transform .12s;\n  }\n  .tb-multi-act:active:not(:disabled) { transform: scale(0.97); background: var(--tb-hover); }\n  .tb-multi-act:disabled { opacity: 0.42; }\n  .tb-mention-inline { color: var(--tb-ink-dev); font-weight: 600; }\n  .tb-msg-sum { font-weight: 620; color: var(--tb-ink); margin-bottom: 3px; font-size: 13px; line-height: 1.44; }\n  .tb-msg-detail {\n    color: var(--tb-ink-2); font-size: 12.5px; line-height: 1.54;\n    white-space: pre-wrap; word-break: break-word; overflow: hidden; position: relative;\n    transition: max-height .26s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-msg-detail.clamped::after {\n    content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 34px;\n    background: var(--tb-fade-other); pointer-events: none;\n    transition: opacity .22s ease-out;\n  }\n  .tb-msg.me .tb-msg-detail.clamped::after { background: var(--tb-fade-me); }\n  .tb-bubble-foot {\n    margin-top: 5px; display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;\n  }\n  .tb-expand-link {\n    display: inline-flex; align-items: center; gap: 3px;\n    font-size: 11.5px; font-weight: 600; color: var(--tb-ink-dev); padding: 2px 0;\n  }\n  .tb-expand-link:active { opacity: 0.7; }\n  .tb-tts-btn {\n    display: inline-flex; align-items: center; gap: 4px;\n    height: 22px; padding: 0 7px; border-radius: 999px;\n    font-size: 11px; color: var(--tb-muted);\n    background: var(--tb-subtle); border: 1px solid var(--tb-border);\n    margin-left: auto;\n  }\n  .tb-tts-btn.is-speaking {\n    color: var(--tb-ink-dev); background: var(--tb-soft-dev); border-color: transparent;\n  }\n\n  /* Generic Schema-Driven Runner toggle row */\n  .tb-runner-toggle {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    padding: 7px 10px; border-radius: 9px; border: 1px solid var(--tb-border);\n    background: var(--tb-surface); font-size: 12.5px;\n  }\n\n  /* WeChat Voice Input Bar & Overlay */\n  .tb-voice-hold-btn {\n    flex: 1 1 auto; height: 38px; border-radius: 8px;\n    border: none; background: var(--tb-surface);\n    color: var(--tb-ink); font-size: 14px; font-weight: 560;\n    user-select: none; touch-action: none;\n    display: grid; place-items: center;\n    transition: background .12s, transform .1s;\n  }\n  .tb-voice-hold-btn.is-holding { background: var(--tb-subtle); transform: scale(0.985); }\n  .tb-voice-overlay {\n    position: absolute; inset: 0; z-index: 68;\n    background: rgba(15, 18, 26, 0.80);\n    backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);\n    display: flex; flex-direction: column; justify-content: flex-end; align-items: center;\n    padding: 20px 18px calc(26px + env(safe-area-inset-bottom, 0px));\n    color: #F3F4F6; animation: tbScrimFade .14s ease-out;\n    pointer-events: none;\n  }\n  .tb-voice-bubble {\n    width: 100%; max-width: 310px; min-height: 92px; padding: 14px 16px;\n    border-radius: 18px; background: #14B8A6; color: #062825;\n    display: flex; flex-direction: column; justify-content: space-between; gap: 10px;\n    margin-bottom: 34px; transition: background .15s, color .15s;\n  }\n  .tb-voice-overlay.zone-cancel .tb-voice-bubble { background: #F43F5E; color: #FFFFFF; }\n  .tb-voice-overlay.zone-text .tb-voice-bubble   { background: #F3F4F6; color: #181A20; }\n  .tb-voice-live-txt { font-size: 14px; font-weight: 560; line-height: 1.48; min-height: 40px; }\n  .tb-voice-wave { display: flex; align-items: center; justify-content: center; gap: 4px; height: 22px; }\n  .tb-voice-wave i {\n    display: block; width: 4px; height: 10px; border-radius: 4px; background: currentColor; opacity: 0.85;\n    animation: tbVoiceBar .85s ease-in-out infinite alternate;\n  }\n  .tb-voice-wave i:nth-child(2) { animation-delay: .12s; height: 16px; }\n  .tb-voice-wave i:nth-child(3) { animation-delay: .24s; height: 20px; }\n  .tb-voice-wave i:nth-child(4) { animation-delay: .36s; height: 14px; }\n  .tb-voice-wave i:nth-child(5) { animation-delay: .18s; height: 11px; }\n  @keyframes tbVoiceBar { 0% { transform: scaleY(0.45); } 100% { transform: scaleY(1.15); } }\n  .tb-voice-zones { width: 100%; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; margin-bottom: 22px; }\n  .tb-voice-zone {\n    width: 62px; height: 62px; border-radius: 50%;\n    background: rgba(255, 255, 255, 0.14); color: #F3F4F6;\n    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;\n    font-size: 11px; font-weight: 560; transition: transform .15s, background .15s, color .15s;\n  }\n  .tb-voice-zone strong { font-size: 18px; line-height: 1; }\n  .tb-voice-overlay.zone-cancel .tb-voice-zone.is-cancel { transform: scale(1.14); background: #F43F5E; color: #FFFFFF; }\n  .tb-voice-overlay.zone-text .tb-voice-zone.is-text     { transform: scale(1.14); background: #F3F4F6; color: #181A20; }\n  .tb-voice-hint { font-size: 12.5px; color: rgba(243, 244, 246, 0.88); font-weight: 540; }\n\n  .tb-composer-wrap {\n    position: relative;\n    border-top: 1px solid var(--tb-border); background: var(--tb-composer-bg);\n    padding: 8px 10px calc(10px + env(safe-area-inset-bottom, 0px));\n    display: flex; flex-direction: column; gap: 6px; flex: 0 0 auto;\n  }\n  .tb-quote-draft {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    padding: 5px 10px; border-radius: 9px;\n    background: var(--tb-subtle); border: none;\n    font-size: 11.5px; color: var(--tb-muted);\n    animation: tbSpringIn .14s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-quote-draft-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }\n  .tb-quote-draft-txt strong { color: var(--tb-ink-2); font-weight: 580; }\n  .tb-quote-draft-x { width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; color: var(--tb-muted); flex: 0 0 auto; font-size: 13px; }\n  .tb-quote-draft-x:hover { background: var(--tb-hover); color: var(--tb-ink); }\n  .tb-mention-pop {\n    position: absolute; left: 12px; right: 12px; bottom: calc(100% + 6px); z-index: 38;\n    padding: 7px; border-radius: 15px;\n    background: var(--tb-bg); border: 1px solid var(--tb-border-strong);\n    box-shadow: var(--tb-shadow-pop);\n    display: flex; flex-direction: column; gap: 3px;\n    animation: tbModalPop .16s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-mention-pop-title { font-size: 11px; color: var(--tb-muted); padding: 3px 8px 4px; font-weight: 560; }\n  .tb-mention-opt {\n    width: 100%; text-align: left; padding: 8px 9px; border-radius: 10px;\n    display: flex; align-items: center; gap: 9px; transition: background .12s;\n  }\n  .tb-mention-opt:hover { background: var(--tb-hover); }\n  .tb-mention-opt.active { background: var(--tb-accent-soft); }\n  .tb-mention-opt-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }\n  .tb-mention-opt-name { font-size: 13px; font-weight: 600; color: var(--tb-ink); }\n  .tb-mention-opt-role { font-size: 11px; color: var(--tb-muted); }\n  .tb-composer { display: flex; align-items: center; gap: 7px; }\n  .tb-composer .tb-comp-send { display: none; }\n  .tb-composer.has-text .tb-comp-plus { display: none; }\n  .tb-composer.has-text .tb-comp-send { display: inline-flex; }\n  .tb-room-input {\n    flex: 1 1 auto; height: 38px; border-radius: 8px;\n    border: none; padding: 0 12px;\n    background: var(--tb-surface); font-size: 13.5px; color: var(--tb-ink);\n    transition: box-shadow .16s;\n  }\n  .tb-room-input:focus { outline: none; box-shadow: 0 0 0 2px var(--tb-accent-glow); }\n  .tb-icon-round {\n    width: 34px; height: 34px; border-radius: 50%; flex: 0 0 auto;\n    display: grid; place-items: center; color: var(--tb-ink-2);\n    background: transparent; border: none;\n    transition: transform .14s, background .14s, color .14s;\n  }\n  .tb-icon-round:active { transform: scale(0.92); background: var(--tb-hover); }\n  .tb-send-round {\n    height: 34px; padding: 0 12px; border-radius: 7px; flex: 0 0 auto;\n    display: inline-flex; align-items: center; justify-content: center;\n    background: var(--tb-accent); color: var(--tb-accent-ink);\n    font-size: 12.5px; font-weight: 600; white-space: nowrap;\n    transition: transform .14s, background .14s;\n  }\n  .tb-send-round:hover { background: var(--tb-accent-hover); }\n  .tb-send-round:active { transform: scale(0.95); }\n\n  /* Mobile Todo & Nodes Directory */\n  .tb-m-empty-card {\n    margin: 0 12px; padding: 18px 16px; border-radius: 15px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    display: flex; align-items: center; gap: 12px;\n  }\n  .tb-m-node-wrap { border-bottom: 1px solid var(--tb-border); }\n  .tb-m-node-wrap:last-child { border-bottom: none; }\n  .tb-m-node-row { display: flex; align-items: center; gap: 10px; padding: 11px 13px; }\n  .tb-m-node-trigger { flex: 1 1 auto; min-width: 0; text-align: left; display: flex; align-items: center; gap: 10px; }\n  .tb-m-node-extra {\n    padding: 0 13px 12px 54px; display: flex; flex-direction: column; gap: 8px;\n    animation: tbSpringIn .18s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n\n  /* Mobile Collapsible Sections & Native Settings Rows (v17) */\n  .tb-m-sec-head {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    width: 100%; padding: 14px 16px 7px;\n    font-size: 12px; font-weight: 600; color: var(--tb-muted);\n    text-align: left; letter-spacing: 0.01em;\n  }\n  .tb-m-sec-head:active { opacity: 0.7; }\n  .tb-m-sec-l { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }\n  .tb-m-sec-r { display: inline-flex; align-items: center; gap: 5px; font-variant-numeric: tabular-nums; flex: 0 0 auto; font-weight: 520; }\n  .tb-m-sec-chev { display: inline-grid; place-items: center; color: var(--tb-muted); width: 12px; height: 12px; transition: transform .16s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-m-sec { transition: background .16s, box-shadow .16s; border-radius: 14px; }\n  .tb-m-sec.m-drop-allow { background: var(--tb-accent-soft); box-shadow: inset 0 0 0 1.5px var(--tb-accent); }\n  .tb-m-sec.m-drop-allow .tb-m-sec-r { color: var(--tb-ink-dev); font-weight: 620; }\n  .tb-m-sec.m-drop-blocked { background: var(--tb-soft-danger); box-shadow: inset 0 0 0 1.5px var(--tb-c-danger); }\n  .tb-m-sec.m-drop-blocked .tb-m-sec-r { color: var(--tb-ink-danger); font-weight: 620; }\n  .tb-m-sec-body { display: flex; flex-direction: column; gap: 9px; animation: tbSpringIn .2s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-m-sec-body.is-cards { padding: 2px 14px 8px; }\n  .tb-m-task-card.is-origin { opacity: 0.28; transform: scale(0.97); }\n  .tb-m-drag-clone {\n    position: fixed; z-index: 125; pointer-events: none; margin: 0 !important;\n    border: 1.5px solid var(--tb-accent) !important; background: var(--tb-surface) !important;\n    box-shadow: var(--tb-deck-shadow-drag) !important;\n    transform-origin: center center; will-change: transform;\n  }\n  .tb-m-drag-clone.is-blocked { border-color: var(--tb-c-danger) !important; }\n  .tb-m-drag-clone.is-returning { transition: transform .18s cubic-bezier(0.22, 1, 0.36, 1) !important; }\n\n  /* v13: Full-page Real DSH Session Timeline (1-tap from AI avatar, zero popup hops) */\n  .tb-sess-page { padding: 10px 12px 18px; display: flex; flex-direction: column; gap: 11px; }\n  .tb-sess-meta {\n    padding: 10px 12px; border-radius: 12px;\n    background: var(--tb-surface); border: 1px solid var(--tb-border);\n    display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--tb-ink-2);\n  }\n  .tb-sess-meta-line { display: flex; align-items: center; justify-content: space-between; gap: 8px; }\n  .tb-sess-meta-path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--tb-muted); word-break: break-all; }\n  .tb-sess-timeline { display: flex; flex-direction: column; gap: 0; padding-left: 10px; border-left: 2px solid var(--tb-border-strong); margin-left: 7px; }\n  .tb-sess-step { position: relative; padding: 0 0 12px 14px; display: flex; flex-direction: column; gap: 5px; }\n  .tb-sess-step::before {\n    content: ""; position: absolute; left: -6px; top: 4px; width: 10px; height: 10px;\n    border-radius: 50%; background: var(--tb-surface); border: 2px solid var(--tb-accent);\n  }\n  .tb-sess-step.is-ok::before { border-color: var(--tb-c-test); background: var(--tb-c-test); }\n  .tb-sess-step-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12.5px; font-weight: 600; color: var(--tb-ink); }\n  .tb-sess-step-tag { font-size: 10.5px; color: var(--tb-muted); font-weight: 500; }\n  .tb-sess-step-txt { font-size: 12.5px; color: var(--tb-ink-2); line-height: 1.5; }\n  .tb-sess-step-code {\n    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n    font-size: 11px; line-height: 1.48; padding: 8px 10px; border-radius: 9px;\n    background: var(--tb-subtle); color: var(--tb-ink-2); border: 1px solid var(--tb-border);\n    white-space: pre-wrap; word-break: break-word; margin: 0;\n  }\n  .tb-m-setting-val { font-size: 12.5px; color: var(--tb-muted); white-space: nowrap; }\n  .tb-m-setting-val.is-ok   { color: var(--tb-ink-test); font-weight: 560; }\n  .tb-m-setting-val.is-warn { color: var(--tb-ink-warn); font-weight: 560; }\n  .tb-m-pref-row {\n    width: 100%; text-align: left; display: flex; align-items: center; justify-content: space-between; gap: 10px;\n    padding: 12px 13px; border-radius: 12px; border: 1px solid var(--tb-border);\n    background: var(--tb-surface); transition: border-color .14s, background .14s;\n  }\n  .tb-m-pref-row.picked { border-color: var(--tb-accent); background: var(--tb-accent-soft); }\n  .tb-m-pref-check { font-size: 14px; font-weight: 700; color: var(--tb-ink-dev); }\n\n  /* Mobile Cold-Start */\n  .tb-m-onboard { padding: 14px 12px 20px; display: flex; flex-direction: column; gap: 12px; animation: tbSpringIn .24s cubic-bezier(0.22, 1, 0.36, 1); }\n  .tb-m-onboard h2 { margin: 0 0 3px; font-size: 19px; font-weight: 660; letter-spacing: -0.015em; }\n  .tb-m-onboard p  { margin: 0; font-size: 12.5px; color: var(--tb-muted); line-height: 1.5; }\n\n  /* In-frame mobile sheet (Apple Grabber + full-parity bottom sheets) */\n  .tb-sheet-wrap {\n    position: absolute; inset: 0; background: var(--tb-scrim);\n    display: flex; flex-direction: column; justify-content: flex-end; z-index: 40;\n    animation: tbScrimFade .18s ease-out;\n  }\n  .tb-sheet {\n    max-height: 89%; background: var(--tb-bg);\n    border-top-left-radius: 20px; border-top-right-radius: 20px;\n    border-top: 1px solid var(--tb-border-strong);\n    box-shadow: 0 -10px 36px rgba(15, 23, 42, 0.18);\n    display: flex; flex-direction: column; overflow: hidden;\n    animation: tbSheetUp .26s cubic-bezier(0.22, 1, 0.36, 1);\n  }\n  .tb-sheet.is-dragging { animation: none !important; transition: none !important; will-change: transform; }\n  .tb-sheet.is-snapping { animation: none !important; transition: transform .22s cubic-bezier(0.22, 1, 0.36, 1) !important; }\n  .tb-sheet-grab {\n    padding: 9px 0 5px; display: flex; justify-content: center; flex: 0 0 auto;\n    cursor: grab; touch-action: none;\n  }\n  .tb-sheet-grab:active { cursor: grabbing; }\n  .tb-sheet-handle {\n    width: 36px; height: 4px; border-radius: 999px;\n    background: var(--tb-border-dash);\n  }\n  .tb-sheet-head {\n    padding: 5px 15px 12px; border-bottom: 1px solid var(--tb-border);\n    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: 0 0 auto;\n    touch-action: none;\n  }\n  .tb-sheet-title { font-size: 15px; font-weight: 640; color: var(--tb-ink); line-height: 1.35; }\n  .tb-sheet-body {\n    padding: 13px 15px calc(18px + env(safe-area-inset-bottom, 0px));\n    overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 11px;\n    -webkit-overflow-scrolling: touch;\n  }\n  .tb-approach-pick {\n    width: 16px; height: 16px; border-radius: 50%; flex: 0 0 auto;\n    border: 1.6px solid var(--tb-border-dash); display: inline-grid; place-items: center;\n  }\n  .tb-approach.picked .tb-approach-pick { border-color: var(--tb-accent); background: var(--tb-accent); color: var(--tb-accent-ink); }\n\n  /* Effects & Toast (Desktop viewport-fixed; Mobile inside phone frame!) */\n  .tb-celebrate { position: fixed; inset: 0; pointer-events: none; z-index: 130; display: grid; place-items: center; }\n  .tb-phone .tb-celebrate { position: absolute; z-index: 90; }\n  .tb-celebrate-badge { width: 64px; height: 64px; border-radius: 50%; background: var(--tb-surface); border: 1px solid var(--tb-c-test); box-shadow: var(--tb-shadow-pop); display: grid; place-items: center; color: var(--tb-ink-test); position: relative; animation: tbModalPop .26s cubic-bezier(0.34, 1.36, 0.64, 1); }\n  .tb-spark { position: absolute; left: 50%; top: 50%; width: 5px; height: 5px; border-radius: 50%; margin: -2.5px 0 0 -2.5px; background: var(--tb-c-test); opacity: 0; animation: tbSparkFly .52s cubic-bezier(0.22, 1, 0.36, 1) forwards; }\n  .tb-spark.alt { background: var(--tb-c-dev); }\n  .tb-fly-ghost { position: fixed; z-index: 125; pointer-events: none; padding: 9px 13px; border-radius: 11px; background: var(--tb-surface); border: 1px solid var(--tb-accent); box-shadow: var(--tb-shadow-pop); font-size: 12.5px; font-weight: 580; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: transform .32s cubic-bezier(0.22, 1, 0.36, 1), opacity .32s ease-out; }\n  .tb-toast { position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); z-index: 140; pointer-events: none; padding: 8px 14px; border-radius: 999px; background: var(--tb-ink); color: var(--tb-bg); font-size: 12px; font-weight: 550; box-shadow: var(--tb-shadow-pop); animation: tbToastIn .2s cubic-bezier(0.22, 1, 0.36, 1); max-width: 90vw; text-align: center; }\n  .tb-phone .tb-toast { position: absolute; top: auto; bottom: calc(74px + env(safe-area-inset-bottom, 0px)); max-width: calc(100% - 28px); z-index: 95; }\n\n  /* Reduced motion & background tab power saving */\n  .tb-root.reduced-motion *, .tb-root.reduced-motion *::before, .tb-root.reduced-motion *::after,\n  .tb-root.page-hidden .tb-dot-pulse, .tb-root.page-hidden .tb-dot-pulse::after, .tb-root.page-hidden .tb-mini-bar > i::after {\n    animation-play-state: paused !important;\n  }\n  .tb-root.reduced-motion *, .tb-root.reduced-motion *::before, .tb-root.reduced-motion *::after {\n    animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important;\n  }\n  @media (prefers-reduced-motion: reduce) {\n    .tb-root *, .tb-root *::before, .tb-root *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; }\n  }\n\n  /* Real Attachment Uploader & Thumbnail Gallery */\n  .tb-att-uploader { display: flex; flex-direction: column; gap: 7px; }\n  .tb-att-uploader.is-compact { gap: 5px; }\n  .tb-att-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }\n  .tb-btn-file.is-disabled { opacity: 0.48; pointer-events: none; }\n  .tb-att-err {\n    display: flex; align-items: center; justify-content: space-between; gap: 8px;\n    padding: 6px 9px; border-radius: 8px; font-size: 11.5px; line-height: 1.4;\n    background: var(--tb-soft-danger); color: var(--tb-ink-danger);\n    border: 1px solid var(--tb-border);\n  }\n  .tb-att-err-x { width: 18px; height: 18px; border-radius: 50%; flex: 0 0 auto; display: grid; place-items: center; font-size: 13px; color: inherit; }\n  .tb-att-gallery { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }\n  .tb-att-item { position: relative; display: inline-flex; align-items: center; }\n  .tb-att-thumb-link {\n    display: block; width: 64px; height: 64px; border-radius: 9px; overflow: hidden;\n    border: 1px solid var(--tb-border-strong); background: var(--tb-subtle);\n  }\n  .tb-att-thumb { width: 100%; height: 100%; object-fit: cover; display: block; }\n  .tb-att-file-link {\n    display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 8px;\n    border: 1px solid var(--tb-border-strong); background: var(--tb-surface); color: var(--tb-ink-2);\n    font-size: 11.5px; text-decoration: none; max-width: 210px;\n  }\n  .tb-att-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .tb-att-file-sz { font-size: 10.5px; color: var(--tb-muted); flex: 0 0 auto; }\n  .tb-att-rm {\n    position: absolute; top: -5px; right: -5px; width: 17px; height: 17px; border-radius: 50%;\n    background: var(--tb-ink); color: var(--tb-bg); font-size: 11px; line-height: 1;\n    display: grid; place-items: center; border: 1px solid var(--tb-surface);\n  }\n';

// src/client/style-injector.ts
var STYLE_ELEMENT_ID = "dsh-task-board-styles-v20";
var refCount = 0;
function getCombinedStyles() {
  return `${styles_base_default}
${styles_desktop_default}
${styles_mobile_base_default}
${styles_mobile_task_default}`;
}
function mountTaskBoardStyles() {
  if (typeof document === "undefined") return () => {
  };
  refCount += 1;
  let el = document.getElementById(STYLE_ELEMENT_ID);
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ELEMENT_ID;
    el.textContent = getCombinedStyles();
    document.head.appendChild(el);
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    refCount = Math.max(0, refCount - 1);
    if (refCount === 0) {
      const node = document.getElementById(STYLE_ELEMENT_ID);
      node?.parentNode?.removeChild(node);
    }
  };
}

// src/client/index.ts
var name = "dsh-task-board-client";
function TaskBoardNavIcon(props) {
  const size = typeof props.size === "number" ? props.size : 18;
  return import_react17.default.createElement(IconBoard, { size });
}
function TaskBoardMainSlot(props) {
  return import_react17.default.createElement(TaskBoardApp, { onJumpToDshSession: props.onJumpToDshSession });
}
function mountSlots(slots, onJumpToDshSession) {
  const registerFn = slots?.register;
  if (!slots || typeof registerFn !== "function") return () => {
  };
  const disposers = [];
  const registerOne = (slotName, options, component) => {
    try {
      const dispose = typeof slots.inject === "function" ? slots.inject(slotName, () => registerFn.call(slots, options, component)) : registerFn.call(slots, options, component);
      if (typeof dispose === "function") disposers.push(dispose);
    } catch {
    }
  };
  registerOne(
    "sidebar.panellist",
    {
      name: "sidebar.panellist",
      id: "dsh-task-board",
      order: 25,
      label: "\u4EFB\u52A1\u770B\u677F"
    },
    TaskBoardNavIcon
  );
  registerOne(
    "main",
    {
      name: "main",
      key: "dsh-task-board"
    },
    () => TaskBoardMainSlot({ onJumpToDshSession })
  );
  return () => {
    while (disposers.length > 0) {
      const d = disposers.pop();
      try {
        d?.();
      } catch {
      }
    }
  };
}
function apply(ctx) {
  const disposeStyles = mountTaskBoardStyles();
  ctx.effect?.(() => disposeStyles, "dsh-task-board-client: styles");
  const registerWithCtx = (subCtx) => {
    const slots = subCtx.slots ?? subCtx.get?.("slots") ?? ctx.slots;
    const onJumpToDshSession = (sessionId) => {
      const uiWs = subCtx.get?.("uiWorkspace") ?? ctx.get?.("uiWorkspace");
      if (typeof uiWs?.openSession === "function") {
        uiWs.openSession(sessionId);
        return true;
      }
      return false;
    };
    const disposeSlots = mountSlots(slots, onJumpToDshSession);
    if (typeof subCtx.effect === "function") {
      subCtx.effect(() => disposeSlots, "dsh-task-board-client: slots");
    } else {
      ctx.effect?.(() => disposeSlots, "dsh-task-board-client: slots");
    }
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["slots"], registerWithCtx);
  } else {
    registerWithCtx(ctx);
  }
}
    return module.exports;
  },
});
