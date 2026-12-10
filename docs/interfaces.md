# dsh-workbench-monorepo — 接口规范

> 记录本项目的外部契约（CLI / IPC / HTTP / WebSocket RPC / 事件协议 / 公共数据结构 / 插件扩展面）。破坏性变更必须先更新变更包 Spec 并经卡点 1 人工签字。  
> **配套宪章**：[architecture.md](./architecture.md) · **类型源码（SSOT）**：[contracts.ts](../packages/shared/src/contracts.ts) · [protocol.ts](../packages/shared/src/protocol.ts)

---

## 1. CLI 与跨进程 IPC 契约

### 1.1 内核 CLI（`packages/kernel/src/cli.ts` / `cli-commands.ts`）

| 命令 | 参数 | 说明 |
| :--- | :--- | :--- |
| `start`（默认） | `--mode <dev\|prod>` `--port <n>` `--host <addr>` `--config <path>` `--db <path>` `--allow-origin <origin>`（可重复） | 启动 Cordis 微内核与 HTTP/WS 服务 |
| `status` | `--url <base>` `--token <t>` `--json` | 探测 `GET /api/health` 并输出内核在线状态 |
| `sync resume` | `--channel <id>` `[--after <seq>]` `--url <base>` `--token <t>` `--json` | 调用 `GET /api/sync/resume` 拉取增量持久事件 |

- **环境变量回退**：`WORKBENCH_URL`（默认 `http://127.0.0.1:3090`）、`WORKBENCH_LAUNCH_TOKEN`。
- **退出码约定**：`0`（`EXIT_OK` 成功）、`1`（`EXIT_ERR` 参数/业务/HTTP 错误）、`2`（`EXIT_UNREACHABLE` 内核不可达）。

### 1.2 内核 ↔ DSH 宿主桥接 IPC 协议（Node IPC Channel）

| 方向 | 消息类型 | 载荷字段 | 语义 |
| :--- | :--- | :--- | :--- |
| `kernel -> dsh-bridge` | `workbench:ready` | `{ type, host, port, token }` | 内核就绪握手，经 IPC 秘密下发 256-bit `launchToken`（严禁打印至 stdout 或拼入 URL） |
| `dsh-bridge -> kernel` | `workbench:shutdown` | `{ type }` | Windows 首选优雅停机信号；内核触发 Cordis Fiber 回收并附 `6000ms` fail-safe |

---

## 2. HTTP 与嵌入式代理接口

### 2.1 内核 HTTP 端点（`packages/kernel/src/services/server.ts` / `sync-log.ts`）

| 方法与路径 | 鉴权要求 | 说明与响应契约 |
| :--- | :---: | :--- |
| `GET /api/health` | 免 Token（仍校验 `Origin`/`Sec-Fetch-Site` 与禁 Query Token） | 返回 `{ ok: true, mode, port, ts }` |
| `POST /api/sync/append` | 强鉴权 | 追加持久状态事件；请求体 `SyncAppendRequest`，成功 `200`，CAS 冲突返回 `409`（`code: 'CONFLICT'`） |
| `GET /api/sync/resume` | 强鉴权 | Query: `channelId`（必填）, `afterChannelSeq`, `limit`；返回 `{ ok: true, events, currentChannelSeq }` |
| `ALL /api/plugins/*` | 强鉴权 | 动态分发至插件经 `ctx.effect` 注册的可逆路由；未命中返回 `404` |
| `/mcp`, `/mcp/*` | 强鉴权 | MCP 传输入口（按插件启用情况挂载） |
| `GET /entries/:entryId/*` | 路径防逃逸 | 分发插件前端产物；URL 解码 + `realpathSync` 校验；强制 `Cache-Control: no-cache, must-revalidate` |
| `GET /*`（SPA 静态与 `/vendor/*`） | 禁 Query Token | HTML 响应附 `Content-Security-Policy: frame-ancestors ...`；非跨站文档 GET 下发 `wb_auth`（`HttpOnly; SameSite=Strict`）Cookie；HTML 与 `/vendor/*.js` 强制 `no-cache, must-revalidate` |

- **强鉴权凭证传递方式**（三选一，严禁 URL Query）：
  1. HTTP Header：`Authorization: Bearer <launchToken>`（或自定义鉴权头）；
  2. 同源安全文档下发的 `Cookie: wb_auth=<launchToken>`；
  3. WebSocket 握手子协议：`Sec-WebSocket-Protocol: wb-token.<launchToken>`。

### 2.2 DSH 桥接端点与 `postMessage` 协议（`packages/dsh-bridge`）

| 端点 / 通道 | 方法与校验 | 契约说明 |
| :--- | :--- | :--- |
| `GET /workbench-bridge/status` | 同源 GET | 返回 `{ ok, phase, mode, running, error, port, frameUrl, themeSync, embedPort, cliPath, pid, logs }`（`logs` 为最近 15 条截断切片） |
| `POST /workbench-bridge/restart` | 仅 `POST`（非 POST 返回 `405`）+ 同源 `Origin`/`Sec-Fetch-Site` + 请求头 `X-Workbench-Bridge: 1`（缺失返回 `403`） | 串行重启托管内核并保留 `embedPort`；`mode === 'external'` 时拒绝重启并返回 `409`（`{ restarted: false, reason: 'external-not-managed' }`） |
| `embed-proxy` 主题注入 | 排除 `HEAD` 与 `204`/`304`；严格匹配 `<head(?=[\s>])[^>]*>`；WS `upgrade` 改写上游 `Host` | 注入宿主主题同步脚本，保留 `'system'` 语义 |
| `window.postMessage` | 双向校验 `event.source` 与 `event.origin`，禁用通配 `'*'` | `iframe -> host`：`{ type: 'dsh-workbench:restart' }`；`host -> iframe`：`{ type: 'dsh-workbench:theme', theme }` |

---

## 3. WebSocket 帧协议与实时通信（`/ws`）

定义于 [packages/shared/src/protocol.ts](../packages/shared/src/protocol.ts)：

### 3.1 帧类型清单

| 方向 | `type` | 载荷结构 | 用途 |
| :--- | :--- | :--- | :--- |
| `C -> S` | `rpc:req` | `{ id, method, params? }` | 调用内核或插件注册的 RPC 方法 |
| `C -> S` | `state:sub` / `state:unsub` | `{ key }` | 订阅或退订响应式状态键 |
| `C -> S` | `ping` | `{ ts }` | 客户端保活心跳 |
| `S -> C` | `rpc:res` | `{ id, ok, data?, error?: { code, message, details? } }` | RPC 调用结果 |
| `S -> C` | `state:snapshot` / `state:patch` | `{ key, version, data }` | 状态全量快照与增量版本更新 |
| `S -> C` | `entry:sync` | `{ action: 'snapshot'\|'add'\|'remove', entries }` | 插件前端入口动态同步（带内容哈希 `?v=<ver>&b=<buildTag>`） |
| `S -> C` | `event:push` | `{ event, payload? }` | 低频业务事件推送 |
| `S -> C` | `ephemeral:stream` | `{ channelId, event, seq?, payload? }` | **高频临时流式帧（如 `text-delta`），严禁写入 SQLite `sync_events`** |
| `S -> C` | `pong` | `{ ts }` | 服务端心跳回包 |

### 3.2 内置状态键（`SystemStateMap`）

- `sys:overview`（`SystemOverviewState`：含真实内核 `port`、运行模式、版本）
- `sys:plugins`（`PluginNodeInfo[]`：插件启停、错误与健康状态）
- `sys:logs`（`LogEntry[]`：内核日志缓冲）
- `collab:workspaces` / `collab:adapters`（仅 `collab-legacy` 启用时活跃）

---

## 4. RPC 方法清单

### 4.1 内核内置 RPC（`sys:*` / `sync:*`）

| 方法名 | 入参 | 出参 | 说明 |
| :--- | :--- | :--- | :--- |
| `sys:ping` | `undefined` | `{ pong: true, ts }` | 连通性探测 |
| `sys:plugins.list` | `undefined` | `PluginNodeInfo[]` | 列出全部已登记插件 |
| `sys:plugins.toggle` | `{ id, enabled }` | `PluginNodeInfo` | 启停插件并持久化至 `workbench.yml` |
| `sys:plugins.updateConfig` | `{ id, config }` | `PluginNodeInfo` | 更新插件配置并重载 |
| `sys:plugins.reload` | `{ id }` | `PluginNodeInfo` | 热重载插件（触发可逆回收与 `entry:sync`） |
| `sys:plugins.create` | `{ packageName, config?, enabled? }` | `PluginNodeInfo` | 注册新插件 |
| `sys:plugins.remove` | `{ id }` | `{ removed: boolean }` | 卸载并移除插件 |
| `sys:logs.clear` | `undefined` | `{ cleared: boolean }` | 清空内存日志缓冲 |
| `sys:storage.inspect` | `{ namespace? }?` | `StorageNamespaceSnapshot[]` | 查看存储命名空间快照 |
| `sys:storage.deleteKey` | `{ namespace, key }` | `{ deleted: boolean }` | 删除指定 KV 键 |
| `sync:append` | `SyncAppendRequest` | `SyncAppendResult` | 追加领域无关持久化事件（支持 CAS 与幂等键） |
| `sync:resume` | `SyncResumeRequest` | `SyncEventEnvelope[]` | 按 `channelId` 与 `afterChannelSeq` 断点续拉 |

### 4.2 模型对比台插件 RPC（`@workbench/plugin-harness-compare`，`hc:*`）

| 分组 | 方法清单 | 说明 |
| :--- | :--- | :--- |
| **引导与工作区** | `hc:bootstrap`、`hc:workspaces.list`、`hc:fs.readContextFile` | 首屏快照、可选协作工作区列表、受控上下文文件读取 |
| **渠道与模型** | `hc:providers.{list,save,delete,test,fetchModels}` | 多协议（`dsh-builtin` / OpenAI Completions & Responses / Anthropic / Gemini）渠道管理，返回体自动脱敏 |
| **对比会话** | `hc:sessions.{list,get,create,update,delete,persistTemp}` | 会话 CRUD 与无痕临时会话转存 |
| **执行与裁决** | `hc:run.{send,retryColumn,abort}`、`hc:verdict.save`、`hc:stats.leaderboard` | 并发流式对比、单栏重试、中止、人工裁决与历史排行 |
| **Diff 与隔离** | `hc:diff.{text,workspace}`、`hc:isolation.{applyWinner,cleanup}` | 文本/文件 Diff 查看、隔离 Worktree 二次确认回写与清理 |
| **模板与记忆** | `hc:presets.{list,save,delete}`、`hc:memory.{search,draft,commitSummary}` | 对比预设管理与 `lan-memory` 检索/沉淀闭环 |

> 历史插件 `@workbench/plugin-collab-legacy` 的 `collab:*` RPC 契约仍保留类型定义于 `packages/shared/src/protocol.ts`，仅在显式启用该插件时注册。

---

## 5. 全组件化公共数据结构（Spec v3.2 · `packages/shared/src/contracts.ts`）

### 5.1 原子组件清单与宿主桥接协议
- **`ComponentManifest`**：`{ id, name, version, kind: 'declarative'|'code', layer: 'kernel'|'host-bridge'|'adapter'|'capability'|'ui', runtime: 'kernel'|'dsh-host'|'renderer', provides, requires, optionalRequires?, entry?, body? }`。
- **`HostBridgeAuthHandshake`**：`{ token, hostCapabilities: { hasPermissionPresets, hasWorktrees, hasVoiceInput, availableSlots } }`。
- **`HostBridgeRpcMethod`**：`dsh.sessions.{list,create,prompt,cancel,dispose,setPermission}`、`dsh.worktrees.{create,cleanup}`（信封为 `HostBridgeRpcRequest` / `HostBridgeRpcResponse`，`type: 'host-bridge:req'|'host-bridge:res'`）。

### 5.2 统一执行端适配器（`HarnessAdapter`）
- **核心类型**：
  - `ExecutionPermission`: `'readonly' | 'ask' | 'auto'`（序值 `0 < 1 < 2`，配套 `minExecutionPermission(a, b)`）
  - `SessionRunState`: `'idle' | 'busy' | 'waiting_approval' | 'waiting_user_question' | 'offline'`
  - `SessionWorkspaceTarget`: 编译期强制互斥 `{ workspaceId: string; cwd?: never } | { cwd: string; workspaceId?: never }`
- **接口方法**：`listSessions()`、`createSession(CreateSessionInput)`、`setSessionPermission?()`、`enqueuePrompt({ sessionId, text, requestId? }) -> { accepted, turnId }`、`cancelSession()`、`disposeSession()`、`respondApproval?(ApprovalDecisionInput)`，以及事件订阅 `onAssistantText`（`AssistantTextEvent` 含 `turnId`/`seq`）、`onStateChange`、`onApprovalRequest`（`ApprovalRequestEvent` 含 `isOutOfBounds`）、`onUserQuestion?`。

### 5.3 跨端持久化事件信封（`comp-sync-log`）
- **`SyncEventEnvelope<T>`**：`{ seq, channelSeq, channelId, componentId, type, originPlatform, actorId, idempotencyKey?, payload: T, createdAt }`。
- **`SyncAppendRequest<T>`**：支持 `expectedChannelSeq`（严格限定为 `channelId` 作用域 CAS）与 `idempotencyKey`（`(channelId, idempotencyKey)` 唯一索引幂等去重）。
- **`SyncAppendResult<T>`**：`{ ok: true, envelope, deduplicated }` 或 `{ ok: false, code: 'CONFLICT', currentChannelSeq }`。

### 5.4 三层权限、角色元数据、语音预留与声明式接力流
- **权限与角色分离**：`HarnessPermissionRule`（`comp-permission`）、`SessionPermissionGrant`（`grantedByHuman: true`）、`HarnessProfile`（`comp-harness-profile`，仅含显示名/启用态/原生 SVG 图标或头像色）。
- **语音预留（`comp-voice-port`，二期移动端）**：`VoiceProvider`（`id`、`isAvailable()`、`transcribe(audio, mimeType)`）；桌面一期直用 DSH 原生 `SenseVoice`。
- **声明式接力流（`comp-rule-pack` / `comp-handoff`）**：`DeclarativeStepFlow` -> `DeclarativeFlowStep[]`（含 `stepId`、`harnessId`、`instruction`、`permission`、`isolation`、`handoffFromStepIds?`、`handoffPolicy?`、`onFailure?`、`requiresMergeReview?`），其中 `HandoffPolicy.mode` 为 `'inline-summary' | 'readonly-dir'`（写入被 `.git/info/exclude` 忽略的 `.workbench-handoff/`，默认上限 `256KB`）。

---

## 6. 前端插件 SDK、DSH 原生槽位与稳定测试锚点

1. **前端插件 SDK（`packages/client-sdk`）**：
   - 插件客户端通过 `defineClientPlugin((client) => { ... })` 注册页面（`client.addPage`）、插槽组件（`client.addSlot`）、命令面板动作（`client.addCommand`），并通过 `client.rpc()`、`client.useState()` 与内核通信。
   - 宿主路由 `/plugins/:pluginPath+` 由 `PluginPendingView.vue` 承接，等待 `entry:sync` 完成注册；断连、禁用或加载失败时即时降级展示原因，热重载时保留当前路径与查询参数。
2. **DSH 原生 React Slots 挂载位（Spec v3.2 路线 A）**：
   - `conversation.input.dock`（会话接力/权限状态条）、`conversation.chat.turnTail`（薄步骤摘要卡与外部 Harness 接力气泡）、`sidebar.right.pane.tab` + `shell.overlay`（`comp-step-chain` / `comp-session-drawer`）、`settings.section`（极简执行端设置）、`sidebar.panellist` + `main`（按需打开独立视图）。
3. **对比台 UI v2 稳定 E2E 锚点（RT-24 约定）**：
   - 自动化测试必须定位 `data-testid`（`hc-btn-*`、`hc-experiment-drawer`、`hc-col-*`、`hc-tool-capsule`、`hc-export-{md,json}`、`hc-composer-*`），严禁依赖中文文案或内部样式类名。

---

## 7. 错误码、HTTP 状态码与兼容性约定

### 7.1 统一错误码表

| 错误码 | 触发层 | 典型 HTTP 状态 | 语义与客户端处理建议 |
| :--- | :--- | :---: | :--- |
| `TOKEN_IN_QUERY_FORBIDDEN` | `AuthPairingService` | `400` | URL Query 包含敏感 Token 字段；立刻改用 `Authorization: Bearer`、Cookie 或 WS 子协议 |
| `UNAUTHORIZED` | `AuthPairingService` | `401` | 缺失或无效启动 Token；重新从 IPC / 宿主桥接获取凭证 |
| `ORIGIN_FORBIDDEN` | `AuthPairingService` | `403` | `Origin` 不在 loopback 或白名单内；检查 `--allow-origin` 与代理配置 |
| `CROSS_SITE_FORBIDDEN` | `AuthPairingService` | `403` | `Sec-Fetch-Site: cross-site` 跨站请求被阻断 |
| `CONFLICT` | `SyncLogService` | `409` | `expectedChannelSeq` CAS 冲突；返回 `currentChannelSeq`，客户端须先 `sync:resume` 再重试 |
| `METHOD_NOT_FOUND` | `WorkbenchService` | WS `rpc:res` (`ok: false`) | 目标 RPC 未注册或对应插件已停用 |
| `RPC_ERROR` | `WorkbenchService` | WS `rpc:res` (`ok: false`) | RPC 处理函数抛出异常；错误信息在 `error.message` |

### 7.2 桥接特有 HTTP 状态码
- `405 Method Not Allowed`：非 `POST` 访问 `/workbench-bridge/restart`（附 `Allow: POST`）。
- `403 Forbidden`：`/workbench-bridge/restart` 缺失 `X-Workbench-Bridge: 1` 或来源校验失败；或静态路径越权/符号链接逃逸。
- `409 Conflict`：`mode === 'external'` 时请求 `/workbench-bridge/restart`（返回 `reason: 'external-not-managed'`）。

### 7.3 向后兼容与演进约定
- **`packages/shared` 非破坏性演进**：新增接口字段默认设为可选（`?`），禁止删除或收窄既有字段类型；WS 未知事件类型由旧客户端安全忽略。
- **双引擎差异显式披露**：涉及 `dsh-headless` 与 `api-harness` 能力不对称（工具子集、结构化输出降级、`reasoningEffort` / `temperature` 静默降级）时，须在 `RunMetrics` 与 UI 显式披露降级原因，禁止静默假成功（跟踪 RT-05 / RT-06 / RT-19）。
- **破坏性变更门禁**：任何移除/重命名 RPC 方法、变更帧结构、调整鉴权头或修改 `SyncEventEnvelope` 语义的改动，必须先提交变更包 Spec 经人工签字，并在合并后同步回写本文档。
