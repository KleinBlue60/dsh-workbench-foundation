# DSH 工作台基座 · 跨 Harness 多 Agent 协作与共享记忆演进规格（`collab-spec`）

> 本文档完整沉淀了针对本工作台基座的多轮需求访谈（`/grill-me`）、开源生态调研与最终接口设计共识，可作为全新会话直接落地的权威技术规格。

---

## 1. 现状盘点与可复用资产（Repository Baseline）

当前仓库已完成 **Cordis v4 微内核工作台基座 MVP + DSH 嵌入适配**，所有构建与集成测试均已跑通：

| 包 / 目录 | 路径 | 当前已实现能力 |
| :--- | :--- | :--- |
| **共享契约** | `packages/shared` (`@workbench/shared`) | WS 信封协议、`PluginNodeInfo`、`schemastery` 序列化器（`serializeSchema` / `extractSchemaDefaults`）、插槽类型定义 |
| **Cordis v4 内核** | `packages/kernel` (`@workbench/kernel`) | `WorkbenchLoggerService`（500 条环形缓冲区）、`StorageService`（Node 22 原生 `node:sqlite` WAL 命名空间 KV）、`ServerService`（Hono + `@hono/node-server` + `ws` + 可逆动态插件路由 + Dev Vite 中间件）、`WorkbenchService`（调用方 Fiber 绑定 `addEntry` / `rpc` / `provideState` / `broadcast`）、`PluginManagerService`（`workbench.yml` 读写、异常隔离、Dev 后端源码监听热重载） |
| **前端 SDK** | `packages/client-sdk` (`@workbench/client-sdk`) | 对称生命周期 `ClientScope`、自动重连 WS 客户端、动态 ESM 插件加载、`defineClientPlugin`、`useWorkbench()`、`<WorkbenchSlot />` |
| **Web 控制台** | `packages/web` (`@workbench/web`) | DSH 黑白灰极简中性令牌（`tokens.css`）、零闪烁主题引导（`index.html` + `theme.ts` 原生支持 `?theme=` 与 `postMessage('dsh-workbench:theme')`）、`?embed=1` 无嵌套单顶栏模式（`AppShell.vue`）、`SchemaForm.vue`、`CommandPalette.vue`、`DashboardView` / `PluginsView` / `LogsView` / `StorageView` / `SettingsView`、Rollup 多入口 `vendor/{vue,vue-router,client-sdk}.js` ImportMap |
| **DSH 桥接包** | `packages/dsh-bridge` (`@workbench/dsh-bridge`) | 随 DSH 生命周期托管启停基座进程（默认 `127.0.0.1:3090`）、DSH 左侧栏 `sidebar.panellist` + `main` iframe 面板、就绪态隐藏冗余桥接条、本地同源 `embed-proxy`（`3091`） |
| **内置示例插件** | `plugins/system-monitor`, `plugins/demo-hello` | 覆盖 `TimerService`、SQLite 持久化、可逆 HTTP 路由、RPC、状态推送与前端页面/插槽/命令面板 |
| **配置与文档** | `workbench.yml`, `docs/architecture.md` | 声明式插件配置树与基础架构文档 |

### 必须保留的工程经验与避坑清单（Verified Guardrails）
1. **`cordis@4.0.0-rc.14` 特性**：
   - `FiberState` 是 `declare const enum`，在 `verbatimModuleSyntax: true` 下不要跨包当作运行时值引用，应使用数值常量对象。
   - `Service` 构造函数只接收 2 个参数 `super(ctx, name)`；外部插件通过 `ctx.<service>.method(...)` 调用时，Cordis 自动将方法内的 `this.ctx` Shadow 为调用方 `Context`，因此在服务方法内调用 `this.ctx.effect(...)` 会精确绑定到调用方插件的 `Fiber`（热卸载零泄漏）。
2. **`schemastery@3.18.0`**：使用默认导入 `import Schema from 'schemastery'`。
3. **Node 22 原生 `node:sqlite`**：使用 `DatabaseSync` + `PRAGMA journal_mode = WAL`，并在 `ctx.effect` 清理回调中调用 `db.close()`，避免 Windows 测试清理临时目录时文件锁死。
4. **Windows PowerShell 5.1 与 pnpm 11 沙箱规则**：
   - PowerShell 5.1 不支持 `&&`，串联命令用 `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`。
   - 仅在执行 `pnpm install` / `pnpm add` 时需要绕过沙箱（网络访问）；日常编译、类型检查与测试直接在沙箱内调用 `.\node_modules\.bin\*`（如 `tsc.cmd`、`vue-tsc.cmd`、`vite.cmd`、`vitest.cmd`），可避免 pnpm 11 在沙箱内读取 `D:\.pnpm-store` SQLite 索引报错。
5. **插件前端打包**：所有插件 `vite.config.ts` 必须将 `vue`、`vue-router`、`@workbench/client-sdk` 设为 `external`，并通过 `enforce: 'post'` 的 `generateBundle` 钩子把 scoped CSS 内联进 `dist/client/index.js`。
6. **端口与测试隔离**：DSH 默认占用 `3080`，工作台基座默认监听 `3090`（`dsh-bridge` 启动参数）；集成测试必须在 `tmpdir()` 中生成独立的 `workbench.yml` 与 `*.db` 夹具，严禁污染仓库根目录的 `workbench.yml`。

---

## 2. 产品定位与核心共识决策

### 2.1 一句话定位
构建一个 **以真实项目为中心、中立的 Cordis v4 跨 Harness 多 Agent 协作与共享记忆工作台**：
- **中立 Cordis Hub + 嵌在 DSH 中使用**：DSH、WorkBuddy（以及未来的 Claude Code / Codex / OpenCode）均通过「Harness Adapter 插件」平等接入；平时嵌在 DSH 侧边栏使用（`?embed=1`），也可在浏览器独立全屏打开。
- **通用项目空间模型**：不写死单一垂直行业。每个项目空间绑定 `本地工作目录 (cwd) + 活跃 Harness 会话 + 实时白板 (Live Blackboard) + 长期记忆桥接 (lan-memory) + 业务插槽面板 (workspace.widgets)`，量化、个人参数/理财台账、硬件 EDA、定时清理等高频场景均可通过项目空间与插件自然接入。

### 2.2 跨 Harness 协作与安全护栏
- **协作模式**：**项目协作频道 + MCP 双向呼叫**。人在频道中可 `@DSH` / `@WorkBuddy` / `@all` 派活；Agent 可通过基座暴露的 MCP 工具主动给其他 Harness 发消息、发起交接、拉取/长轮询邮箱、回复交接单。
- **消息语义增强（借鉴 `mcp_agent_mail`）**：
  - 单步加入宏 `workbench_join_workspace`：Agent 调 1 次工具即可同时完成注册身份 + 拉取未读收件箱 + 读取当前实时白板；
  - 支持 `threadId` 线程关联与 `ackRequired` 显式回执；
  - 支持可选的 **Advisory File Reservations（文件编辑软锁/租约，带 TTL）**，防止同目录下 DSH 与 WorkBuddy 并行改代码互相覆盖。
- **安全护栏**：**自动执行 + 轮次熔断（可按项目切换）**。
  - 同一任务链内默认允许 Agent 自动交接，但强制检查连续跳转次数（默认 `maxHops = 3`）与单次超时；超限即熔断并转为人工介入。
  - 频道流式实时可见，人可随时一键 **暂停 / 接管（Human Overseer）**。
  - 单个项目空间可随时切换为 **`approvalPolicy: 'approve'`**（跨 Harness 转发前先在频道与顶部 `Needs You` 聚合条生成待审批卡片，人工点击批准后才真正唤醒对方）。

### 2.3 与 `lan-memory` 的严格分工边界（严禁重复造轮子！）

| 职责 | 归属方 | 具体说明 |
| :--- | :--- | :--- |
| **长期记忆与渐进召回** | **`lan-memory`（现有系统）** | 继续承担 L1(`list_anchors`) → L2(`scan_summaries`) → L3(`load_curated`) → L4(`trace_raw`) 分级检索、NAS Master 审核发布与 `memd` 离线落盘补传 |
| **大块上下文分页（Context Paging）** | **`lan-memory`（现有系统）** | 继续承担 `mem://page/N` 外部记忆页存根与 `memory_read_page` 按需召回，基座**不再自建**大对象去重/压缩引擎，也**不再自建**第二套长期记忆库 |
| **当前项目实时白板（Live Blackboard）** | **工作台基座（`CollabService`）** | 仅维护极轻量的当前协作现场（几 KB 级，落本地 SQLite）：`goal`（本轮目标）、`constraints`（临时约束）、`variables`（共享键值参数）、`pinnedRefs`（只存 `mem://page/N` / `lan-memory` 路径 / 本地文件路径指针，不复制长原文）、`handoffs`（交接单状态）与 `fileReservations`。改写后通过 WS 毫秒级推送至 UI 与全部在线会话 |
| **双向桥接体验** | **`LanMemoryBridge` 插件** | 在工作台右侧栏提供可视化的 `lan-memory` 检索/召回面板，支持一键把某条历史记忆钉到白板，或一键将协作结论沉淀提交到 `lan-memory`；当 `memd`/NAS 不可达时友好提示离线状态，绝不阻塞实时白板与跨 Harness 协作 |

---

## 3. 完整的 7 层接口契约（Interface Contracts）

### 第 1 层：两类 CLI 接口（严格区分对外命令与对内执行器）

#### 1.1 基座对外暴露的 CLI：`workbench` 命令
供终端、定时脚本、无 MCP 的 Agent 及 stdio MCP 客户端调用。所有查询/操作命令支持 `--url <http://127.0.0.1:3090>`（默认读取 `WORKBENCH_URL`）与 `--json`；统一退出码：`0` 成功、`1` 参数/业务错误、`2` 无法连接 Hub、`3` 等待超时或触发轮次熔断。

```bash
# 内核启停与健康检查
workbench start [--mode dev|prod] [--port 3090] [--host 127.0.0.1] [--config ./workbench.yml]
workbench status [--json]

# 项目空间（Workspace）管理
workbench ws list [--json]
workbench ws create <name> [--cwd <dir>] [--policy auto|approve] [--max-hops 3] [--json]
workbench ws inspect <workspaceId> [--json]

# Harness 会话注册与查询
workbench session list [--ws <workspaceId>] [--json]
workbench session register --ws <id> --harness <dsh|workbuddy|cli|...> [--label <name>] [--external-id <id>] [--json]

# 跨 Harness 消息 / 交接 / 邮箱 / 审批
workbench msg send --ws <id> --to <target> --text <content> [--from <sessionId>] [--kind chat|handoff|result] [--thread <threadId>] [--wait] [--timeout 60] [--json]
workbench msg inbox --session <sessionId> [--wait] [--timeout 30] [--ack] [--json]
workbench msg approve <messageId> [--json]
workbench msg reject <messageId> [--reason <text>] [--json]

# 实时白板与记忆桥接操作
workbench mem get --ws <id> [--json]
workbench mem set --ws <id> --section <goal|constraints|variables|pinnedRefs|handoffs> [--key <k>] --value <v> [--json]
workbench mem search <query> [--ws <id>] [--scope hot|cold|all] [--limit 10] [--json]
workbench mem commit --ws <id> --kind <decision|pitfall|verified|summary> --title <t> --content <c> [--json]

# 标准 stdio MCP 桥接（给只支持 stdio MCP 的桌面端如 WorkBuddy / Claude Desktop 使用）
workbench mcp-stdio [--url http://127.0.0.1:3090] [--harness <dsh|workbuddy>] [--session <sessionId>]
```

#### 1.2 基座调用外部 CLI Harness 的配置与运行器契约（`CliHarnessConfig`）
内置通用 `CliRunnerService`，以后接 WorkBuddy CLI / CodeBuddy CLI / Claude Code / Codex / Gemini CLI / 自定义脚本时只需声明配置，无需重复造进程管理与流式解析：

```ts
export interface CliHarnessConfig {
  id: string                          // 例: 'workbuddy-cli' | 'claude-code'
  displayName: string
  command: string                     // 可执行文件名或绝对路径
  /** 支持模板变量: {{prompt}} {{cwd}} {{externalSessionId}} {{workspaceId}} {{sessionId}} */
  argsTemplate: string[]
  inputMode: 'arg' | 'stdin'
  outputMode: 'text' | 'ndjson'
  ndjsonMap?: {
    deltaPath?: string                // 例: 'delta.text' 或 'content'
    sessionIdPath?: string            // 例: 'session_id'
    donePath?: string                 // 例: 'done'
  }
  /** 基座会自动注入 WORKBENCH_URL / WORKBENCH_WORKSPACE_ID / WORKBENCH_SESSION_ID / WORKBENCH_MCP_URL */
  env?: Record<string, string>
  timeoutMs: number                   // 默认 300000，超时按进程树强杀 (Windows: taskkill /T /F)
}
```

---

### 第 2 层：统一 `HarnessAdapter` 插件契约（含 ACP 一等支持）

DSH、WorkBuddy 桌面端、CLI 工具、HTTP Agent 均作为 Cordis 插件实现同一接口，通过 `ctx.collab.registerAdapter(adapter)` 注册（绑定 `ctx.effect`）：

```ts
export type HarnessTransport = 'mcp-mailbox' | 'acp' | 'cli-exec' | 'http-api' | 'host-native'

export interface HarnessCapabilities {
  canPush: boolean          // 能否由基座主动唤醒执行（acp / cli-exec / http-api / host-native 为 true）
  canPull: boolean          // 是否支持 MCP 邮箱被动拉取/长轮询（WorkBuddy 桌面端为 true）
  canStream: boolean        // 是否支持逐片流式回报
  canListSessions: boolean  // 是否可拉取外部已有会话列表
  canResumeSession: boolean // 是否支持续接外部会话 ID
}

export interface DispatchRequest {
  dispatchId: string
  workspaceId: string
  cwd?: string
  sessionId: string
  externalSessionId?: string
  messageId: string
  threadId?: string
  prompt: string
  blackboardMarkdown: string // 基座自动拼装的当前项目实时白板精简快照
  signal: AbortSignal
}

export interface DispatchHooks {
  onChunk: (delta: string) => void
  onExternalSessionId?: (extId: string) => void
  onMeta?: (meta: Record<string, unknown>) => void
}

export interface DispatchResult {
  ok: boolean
  output: string
  externalSessionId?: string
  error?: string
}

export interface HarnessAdapter {
  readonly id: string               // 'dsh' | 'workbuddy' | 'workbuddy-cli' | ...
  readonly displayName: string
  readonly transport: HarnessTransport
  readonly capabilities: HarnessCapabilities
  healthCheck(): Promise<{ online: boolean; detail?: string }>
  listExternalSessions?(cwd?: string): Promise<Array<{ id: string; title: string; updatedAt?: number }>>
  dispatch?(req: DispatchRequest, hooks: DispatchHooks): Promise<DispatchResult>
  cancel?(dispatchId: string): Promise<void>
}
```

> **关于 ACP（Agent Client Protocol）适配器**：DSH 官方支持 `dsh --profile acp`（JSON-RPC 2.0 over stdio：`initialize` / `session/new` / `session/load` / `session/prompt` / `session/cancel`）。内置通用的 `AcpAdapter` 实现后，不仅能无缝驱动 DSH，未来也能零成本接入 Claude Code (`claude-agent-acp`)、Codex (`codex-acp`)、OpenCode 等 ACP 生态工具。

---

### 第 3 层：MCP Server 契约（`/mcp` Streamable HTTP + `workbench mcp-stdio`）

#### 3.1 MCP Tools（14 个标准工具）

| 工具名 | 核心入参 | 返回值 | 用途 |
| :--- | :--- | :--- | :--- |
| `workbench_list_workspaces` | `{}` | `{ workspaces }` | 列出全部项目空间 |
| `workbench_join_workspace` | `{ workspaceId, harness, label?, externalSessionId? }` | `{ sessionId, workspace, blackboard, unreadMessages }` | **单步加入宏**：1 次调用完成注册会话 + 拉取未读邮箱 + 获取当前实时白板 |
| `workbench_register_session` | `{ workspaceId, harness, label?, externalSessionId? }` | `{ sessionId, workspaceId }` | 仅注册/刷新会话 |
| `workbench_send_message` | `{ workspaceId, fromSessionId, to, content, kind?, threadId?, parentMessageId?, ackRequired?, artifacts? }` | `{ messageId, status, hopCount, maxHops }` | 发送消息或发起交接；自动执行 `maxHops` 熔断或单项目审批拦截 |
| `workbench_reply_message` | `{ messageId, fromSessionId, content, ack?, blackboardPatch? }` | `{ replyMessageId, blackboardVersion }` | 回复并确认回执指定消息，可选顺手更新白板 |
| `workbench_pull_inbox` | `{ sessionId, ack?, limit? }` | `{ messages, blackboardVersion }` | 非阻塞拉取发给本会话的待处理消息 |
| `workbench_wait_message` | `{ sessionId, timeoutSec? }`（最大 `60`） | `{ timedOut, messages }` | 长轮询等待另一 Harness 响应（适合 WorkBuddy 桌面端零轮询延迟协作） |
| `workbench_get_channel_history` | `{ workspaceId, limit?, beforeId?, threadId? }` | `{ messages }` | 读取项目频道历史消息 |
| `workbench_read_blackboard` | `{ workspaceId }` | `{ version, goal, constraints, variables, pinnedRefs, handoffs, markdown }` | 读取当前项目实时白板 |
| `workbench_update_blackboard` | `{ workspaceId, patch, actor }` | `{ version, updatedFields }` | 增量更新实时白板并即时广播到 UI 与其他会话 |
| `workbench_reserve_files` | `{ workspaceId, sessionId, paths, ttlSec?, exclusive?, reason? }` | `{ granted, conflicts }` | 申请文件编辑软锁租约，避免跨 Harness 并行覆盖文件 |
| `workbench_release_files` | `{ workspaceId, sessionId, paths? }` | `{ releasedCount }` | 释放文件编辑租约 |
| `workbench_search_memory` | `{ query, workspaceId?, scope?: 'hot'\|'cold'\|'all', limit? }` | `{ items, source }` | 联合检索当前白板与 `lan-memory` 长期记忆 |
| `workbench_commit_memory` | `{ workspaceId, kind, title, content, tags? }` | `{ id, target, status, reviewUrl? }` | 将协作结论/决策/避坑提交给 `lan-memory` 沉淀 |

#### 3.2 MCP Resources（3 个只读资源 URI）
- `workbench://workspaces`：全部项目空间索引（JSON）
- `workbench://workspace/{workspaceId}/blackboard`：该项目实时白板（Markdown）
- `workbench://workspace/{workspaceId}/channel`：该项目最近 30 条协作频道摘要（Markdown）

---

### 第 4 层：HTTP REST API 契约（`http://127.0.0.1:3090`）

统一响应包裹：`{ "ok": true, "data": ... }` / `{ "ok": false, "error": { "code": "...", "message": "..." } }`

| 分类 | 端点 | 用途 |
| :--- | :--- | :--- |
| **MCP 端点** | `POST /mcp`、`GET /mcp`、`DELETE /mcp` | MCP Streamable HTTP（兼容 SSE）传输 |
| **项目空间** | `GET/POST /api/workspaces`<br>`GET/PATCH/DELETE /api/workspaces/:id` | 管理项目空间（`name`、`cwd`、`approvalPolicy`、`maxHops`、`paused`） |
| **会话管理** | `GET/POST /api/workspaces/:id/sessions`<br>`DELETE /api/sessions/:sessionId` | 注册、查询与注销各 Harness 会话 |
| **协作消息** | `GET/POST /api/workspaces/:id/messages`<br>`POST /api/messages/:id/approve`<br>`POST /api/messages/:id/reject` | 发送消息、查询频道历史、批准或驳回待转发交接 |
| **会话邮箱** | `GET /api/sessions/:sessionId/inbox?wait=30&ack=1` | 给 CLI / 脚本用的长轮询收件箱端点 |
| **实时白板** | `GET/PATCH /api/workspaces/:id/blackboard`<br>`POST /api/workspaces/:id/reservations` | 读写项目实时白板与文件编辑租约 |
| **记忆桥接** | `GET /api/memory/search?q=&ws=&scope=`<br>`POST /api/memory/commit` | 联合检索与沉淀到 `lan-memory` |
| **适配器** | `GET /api/adapters`<br>`POST /api/adapters/:id/test` | 检视各 Harness Adapter 能力并执行连通性测试 |
| **插件路由** | `ALL /api/plugins/:pluginName/*` | 保留现有可逆插件自定义路由 |

---

### 第 5 层：WebSocket 控制面契约（`/ws`）

沿用现有帧协议（`rpc:req/res`、`state:sub/snapshot/patch`、`event:push`、`entry:sync`），新增协作域订阅与方法：

- **新增响应式 State Keys**：
  - `collab:workspaces`：所有项目空间列表与活跃会话/待审批计数
  - `collab:adapters`：所有已注册 Harness Adapter 在线状态、传输类型与能力矩阵
  - `collab:ws:<id>:channel`：指定项目的消息时间线、流式中间态、暂停状态
  - `collab:ws:<id>:sessions`：指定项目的活跃会话与未读邮箱计数
  - `collab:ws:<id>:blackboard`：指定项目实时白板与活跃文件租约
- **新增流式 Event Push**：
  - `collab:chunk`：`{ workspaceId, messageId, delta, done }`
  - `collab:approval_needed`：`{ workspaceId, messageId, from, to, preview }`
- **新增 RPC Methods**：
  - `collab:workspace.{create,update,delete,pause,resume}`
  - `collab:session.{register,remove}`
  - `collab:message.{send,approve,reject}`
  - `collab:blackboard.{update,pinRef,unpinRef,exportMarkdown}`
  - `collab:reservation.{acquire,release}`
  - `collab:memory.{search,commit}`
  - `collab:mcp.getSnippets`（一键生成 DSH、WorkBuddy 桌面端 `stdio` / `http` MCP 配置片段）

---

### 第 6 层：记忆桥接插件契约（`MemoryBridgeProvider`）

```ts
export interface MemoryBridgeProvider {
  readonly id: string
  readonly name: string
  checkHealth(): Promise<{ online: boolean; detail?: string }>
  search(query: { text: string; workspaceId?: string; limit?: number }): Promise<Array<{
    id: string
    source: string
    title: string
    summary: string
    path?: string
    pageRef?: string
    tags?: string[]
  }>>
  readDetail?(ref: string): Promise<string | null>
  commit(input: {
    workspaceId: string
    kind: 'decision' | 'pitfall' | 'verified' | 'summary'
    title: string
    content: string
    tags?: string[]
  }): Promise<{ id: string; status: 'published' | 'pending' | 'offline'; reviewUrl?: string }>
}
```

---

### 第 7 层：Cordis 业务事件与前端项目级插槽

- **后端 Cordis 事件（`ctx.on(...)`）**：
  - `'collab/message'`
  - `'collab/before-handoff'`（支持 `ctx.bail` 拦截、强制审批或改写注入上下文）
  - `'collab/blackboard-updated'`
  - `'collab/workspace-changed'`
- **前端新增项目级插槽（`@workbench/client-sdk`）**：
  - `workspace.widgets`（注入 `{ workspaceId, workspace, blackboard }`）
  - `workspace.header.actions`
  - `channel.message.footer`

---

## 4. 新版 DSH 风格「项目协作台」UI 规格

继续严格遵守真实 DSH 黑白灰极简中性色体系（`#ffffff` / `#f8f8fa` / `#18181b` 浅色；`#141417` / `#0f1013` / `#f4f4f6` 深色）与 `?embed=1` 无嵌套单栏规范：

1. **默认首屏 = 响应式「项目协作台」（`/`）**：
   - **顶部单行工作条（44px）**：项目空间切换下拉 + 本项目活跃 Harness 状态胶囊（`DSH` / `WorkBuddy`）+ `+ 新建项目` + 右侧「MCP 接入向导」按钮 + 「基座运维」入口（点击可切换到现有的插件管理/运行日志/存储与插槽/系统设置，保留全部现有运维能力）。
   - **顶部聚合提醒条（Needs You）**：仅当存在待人工审批交接、或某会话有待认领消息时出现，支持一键批准/驳回/唤醒。
   - **左主区（嵌入态 ~62%）· 跨 Harness 协作频道**：
     - 统一时间线渲染人类指令、DSH 回复、WorkBuddy 回复、交接单卡片（显示 `Hop 1/3`、`threadId`、关联白板变更、操作按钮）与文件租约提示；
     - 底部输入框支持 `@DSH` / `@WorkBuddy` / `@all` 快捷选中对象，并显示当前项目是「自动熔断模式 (`maxHops=3`)」还是「人工审批模式」。
   - **右辅区（嵌入态 ~38%，可一键折叠）· 共享上下文与记忆**：
     - Tab 1 **实时白板**：直接可视化编辑 `goal`、`constraints`、`variables`、`pinnedRefs`（展示 `mem://page/N` 等指针），查看当前文件租约；
     - Tab 2 **`lan-memory` 记忆**：按关键词检索历史决策/避坑，一键钉到当前白板，或一键把当前白板与结论沉淀至 `lan-memory`；
     - Tab 3 **项目扩展**：渲染 `<WorkbenchSlot name="workspace.widgets" />`。
   - **宽屏独立模式（>1280px）**：左侧自动展开「项目空间与活跃会话导航栏」，形成三栏指挥台。

---

## 5. 分阶段实施路线与验收标准

1. **Phase 1：协作与白板内核 + MCP / CLI 基础设施**
   - 在 `packages/shared` 定义协作协议、白板、会话、租约与 Adapter 类型；
   - 在 `packages/kernel` 新增 `CollabService`（SQLite 表：`workspaces`, `sessions`, `messages`, `blackboards`, `file_reservations`；`maxHops` 熔断器；审批拦截机；长轮询邮箱阻塞队列）；
   - 新增标准 `McpServerService`（`/mcp` Streamable HTTP）与 `workbench` CLI（含 `workbench mcp-stdio`）。
2. **Phase 2：Harness Adapter 与 `lan-memory` 桥接**
   - 实现 `WorkBuddyMcpAdapter`（`mcp-mailbox`）、通用 `AcpAdapter`（支持 `dsh --profile acp` 等）、通用 `CliRunnerService`（支持 `CliHarnessConfig`）与 `LanMemoryBridge` 插件。
3. **Phase 3：DSH 项目协作台前端重构**
   - 新增首屏 `CollabWorkbenchView`（含 MCP 接入向导弹窗、Needs You 聚合条、频道流与 `@` 输入器、右侧白板/`lan-memory`/扩展三标签），将现有插件/日志/存储/设置整合进顶部「基座运维」路由/菜单。
4. **Phase 4：全链路自动化测试与实盘探活**
   - 新增 Vitest 集成测试覆盖：项目创建、双会话 `workbench_join_workspace`、跨会话 `send/wait/reply`、`maxHops=3` 熔断、人工审批流拦截与放行、白板更新同步、文件租约冲突检测、`workbench mcp-stdio` 桥接调用；
   - 全量 `typecheck` + `build` + DEV/PROD 实盘 HTTP/WS/MCP 探活全部通过。
