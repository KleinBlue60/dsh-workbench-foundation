# dsh-workbench-monorepo — 架构宪章

> 本文档受 DevFlow 受保护路径守卫约束，研发期禁止随手改写；仅在变更包通过门禁并经人工验收合并时回写更新。  
> **上游依据**：[DESIGN.md](./DESIGN.md) · [host-workbench-baseline.md](./specs/host-workbench-baseline.md) · [workbench-atom-canvas-spec.md](./specs/workbench-atom-canvas-spec.md) · [harness-compare-baseline.md](./specs/harness-compare-baseline.md)

---

## 1. 技术栈与运行基线

| 维度 | 基线规格 | 说明 |
| :--- | :--- | :--- |
| **运行时与包管理** | Node.js `>= 22.0.0`（兼容 DSH 内置 Node `24.x` 演进趋势）、pnpm `>= 9.0.0` | 原生 ESM（`"type": "module"`），Monorepo Workspace（`packages/*` + `plugins/*`） |
| **语言与类型检查** | TypeScript `5.7+`、`vue-tsc` | 全仓统一执行 `pnpm run typecheck` |
| **微内核框架** | Cordis v4（`cordis`、`@cordisjs/plugin-loader`、`@cordisjs/plugin-hmr`、`@cordisjs/plugin-timer`、`schemastery`） | 可逆插件生命周期（`ctx.effect` / `ctx.inject`），支持停用与热重载零残留 |
| **传输与持久化** | Hono + `@hono/node-server` + `ws` + Node 内置 `node:sqlite`（WAL 模式） | 默认数据落盘 `.workbench-data/workbench.db`，插件声明在 [workbench.yml](../workbench.yml) |
| **前端视图栈** | Vue `3.5+`、Vue Router `4.5+`、Vite `6+`、`lucide-vue-next` | DSH 主对话交互优先走原生 React Slots；`packages/web` 收敛为按需独立视图容器 |
| **测试框架** | Vitest `3+` | 全仓回归测试 `pnpm run test` |

---

## 2. 两物理进程模型与终局演进边界

1. **DSH 宿主进程（永不迁 Rust）**：
   - 运行 `packages/dsh-bridge`（`comp-bridge-dsh`）及未来的 `comp-dsh-host-proxy`。
   - 职责：拉起/重启独立内核子进程、通过 IPC 接收一次性启动 Token、维护强鉴权本机通道、反向代理与主题同步，以及挂载 DSH 原生 React Slots。
   - **唯一**允许直接 `ctx.inject(...)` DSH 宿主 Cordis 内存服务（必需 4 服务 `sessionController`/`sessions`/`workspaceRegistry`/`tools`；可选 3 服务 `permissionPresets`/`worktrees`/`approval`）的进程边界。
2. **独立内核进程（`packages/kernel`）**：
   - 承载领域无关基础设施底座与上层编排插件；严禁假定能直接访问 DSH 宿主进程内存服务，必须经本机强鉴权 IPC/HTTP/WS 协议（`HostBridgeProtocol`）双向通信。
   - **终局 Rust Sidecar 替换边界**：待协议稳定后，仅将无状态与持久化底座（`comp-transport`、`comp-sync-log`、`comp-auth-pairing`、`comp-storage`、`comp-logger`、`comp-proc-runner`）整体替换为 Rust Sidecar，经固定本地 Wire Protocol 对外服务；JS/TS 组件装配器（`comp-loader`）与 DSH 宿主胶水不迁 Rust。

---

## 3. 分层、模块边界与跨包依赖规则

### 3.1 Workspace 包职责矩阵

| 包路径 | 包名 | 架构层级 | 职责定位与稳定边界 |
| :--- | :--- | :---: | :--- |
| `packages/shared` | `@workbench/shared` | 协议叶子层 | 跨端共享类型、WS 帧协议、Spec v3.2 核心契约（`contracts.ts`）；**纯类型与无副作用工具，常规插件迭代不得破坏兼容**。 |
| `packages/client-sdk` | `@workbench/client-sdk` | 前端 SDK 层 | 浏览器侧插件通信与挂载 SDK（`defineClientPlugin`、`useWorkbench`、`useState`、`rpc`、`WorkbenchSlot`）；仅依赖 `@workbench/shared` 与 Vue 运行时。 |
| `packages/kernel` | `@workbench/kernel` | 领域无关微内核 | Cordis 托管、`AuthPairingService`、`ServerService`、`StorageService`、`SyncLogService`、`WorkbenchService`、`PluginManager`、`CliRunner` 与优雅停机；对上层业务载荷保持 Opaque Payload。 |
| `packages/web` | `@workbench/web` | 极简前端壳 | 承载按需独立视图（如多模型对比台与未来二期 2D 画布）、插件路由延迟承接（`PluginPendingView`）与宿主主题令牌（`tokens.css`/`base.css`）；已清零旧管理后台页，严禁插件自建割裂 SPA。 |
| `packages/dsh-bridge` | `@workbench/dsh-bridge` | DSH 宿主桥接 | 运行于 DSH 桌面端进程内，负责内核子进程生命周期闭环、`/workbench-bridge/{status,restart}` 端点、`embed-proxy` 主题同步与后续原生 React Slots 挂载。 |
| `plugins/harness-compare` | `@workbench/plugin-harness-compare` | 业务插件 | 多模型 Harness 对比台（`dsh-headless` / `api-harness` 双引擎、3 级目录隔离、盲测、遥测与 `lan-memory` 闭环）；服务端与客户端严格分目录隔离。 |
| `plugins/collab-legacy` | `@workbench/plugin-collab-legacy` | 历史兼容插件 | 保留按需加载的旧版多端协作/MCP 服务，不随默认基座硬耦合。 |

### 3.2 单向依赖规则（已同步至 [.devflow/config.json](../.devflow/config.json) `archRules`）

```text
packages/shared  <──  packages/client-sdk  <──  packages/web
       ^                     ^
       |                     └───────  plugins/*/src/client
       |
       ├────────────  packages/kernel  <──  plugins/*/src/server
       │
       └─ (IPC / HTTP / WS 跨进程协议) ─>  packages/dsh-bridge (独立运行于 DSH 宿主进程)
```

| 规则 ID | 适用范围（`from`） | 禁止依赖（`forbidImports`） | 守护目标 |
| :--- | :--- | :--- | :--- |
| `shared-is-leaf` | `packages/shared/src/**` | `@workbench/{kernel,client-sdk,web,dsh-bridge,plugin-*}`, `cordis`, `hono`, `vue`, `vue-router`, `node:*` | 确保共享协议层为纯叶子包，无运行时反向依赖 |
| `client-sdk-no-server-or-plugins` | `packages/client-sdk/src/**` | `@workbench/{kernel,web,dsh-bridge,plugin-*}`, `cordis`, `hono`, `node:*` | 确保前端 SDK 保持浏览器纯洁性 |
| `web-no-kernel-or-plugins` | `packages/web/src/**` | `@workbench/{kernel,dsh-bridge,plugin-*}`, `cordis`, `hono`, `node:*` | 前端壳仅经 `client-sdk` 与内核通信，不直连服务端或具体插件 |
| `kernel-domain-agnostic` | `packages/kernel/src/**` | `@workbench/{web,client-sdk,dsh-bridge,plugin-*}`, `vue`, `vue-router` | 微内核严格领域无关，严禁反向依赖前端或业务插件 |
| `dsh-bridge-process-isolation` | `packages/dsh-bridge/**` | `@workbench/{kernel,web,client-sdk,plugin-*}`, `hono`, `vue`, `vue-router`, `node:sqlite` | 强制物理进程隔离，桥接层仅经协议与内核通信 |
| `plugin-client-no-server-leak` | `plugins/*/src/client/**` | `@workbench/{kernel,web,dsh-bridge}`, `cordis`, `hono`, `node:*`, `../server/*` | 插件前端禁止泄露服务端代码或 Node 内置模块 |
| `plugin-server-no-ui-or-cross-plugin` | `plugins/*/src/server/**` | `@workbench/{client-sdk,web,dsh-bridge,plugin-*}`, `vue`, `vue-router`, `../client/*` | 插件服务端禁止反向依赖 UI 或直接导入其他插件 |
| `plugin-no-cross-plugin-direct-import` | `plugins/*/src/**` | `@workbench/plugin-*`, `@workbench/web`, `@workbench/dsh-bridge` | 插件间协作须经 Cordis 可选服务注入，禁止硬编码跨插件导入 |

---

## 4. 全组件化演进蓝图（Spec v3.2）

所有组件共享 `ComponentManifest`（含 `layer` 与 `runtime` 物理进程标记），按 4 层解耦演进（详见 [workbench-atom-canvas-spec.md](./specs/workbench-atom-canvas-spec.md)）：

- **内核持久与传输底座（`kernel`，Rust Sidecar 目标）**：`comp-transport`、`comp-sync-log`、`comp-auth-pairing`、`comp-storage`、`comp-logger`、`comp-proc-runner`。
- **宿主胶水与代理（`dsh-host`，永不迁 Rust）**：`comp-bridge-dsh`、`comp-dsh-host-proxy`。
- **执行端适配层（`kernel` JS 运行时）**：`comp-loader`、`comp-adapter-dsh`、`comp-adapter-claude`、`comp-adapter-codex`、`comp-adapter-mcp`、`comp-adapter-device`（二期）。
- **原子能力与交互层**：`comp-sandbox`、`comp-permission`、`comp-harness-profile`、`comp-session-router`、`comp-approval-gate`、`comp-handoff`、`comp-rule-pack`、`comp-step-chain`、`comp-session-drawer`、`comp-voice-port`（二期预留）、`comp-compare`、`comp-trace-recorder`、`comp-memory-lan`、`comp-canvas-view`（二期）。

---

## 5. UI/UX 宪法与原生融入约束（提炼自 DESIGN.md）

1. **外观 100% 跟随宿主，零主题开关**：
   - 全部消费宿主语义令牌 `--dsw-alias-*`、`body[data-ds-dark-theme]` 与 `.dsh-*` 原语（[tokens.css](../packages/web/src/styles/tokens.css)、[base.css](../packages/web/src/styles/base.css)），禁止硬编码 `#000`/`#fff` 或自建平行 CSS 变量体系（如 `--bg-*`/`--text-*`）；独立态仅跟随系统 `prefers-color-scheme`。
   - 外壳保持纯粹中性黑白灰，色彩仅留给 **Harness 角色头像**（原生 SVG 或克制的自选头像色）与 **语义状态色**（`info`/`success`/`warn`/`danger`）。
2. **原生能力绝不重造（路线 A 优先）**：
   - DSH 内日常主交互通过原生 React Slots（`conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab`、`shell.overlay`、`settings.section`）轻量融入，绝不重造第二套主聊天框、审批弹窗、离线 `SenseVoice` 语音引擎或 Worktree Diff 查看器。
3. **标尺与克制铁律**：
   - 字号严格 4 档（`11px` / `12.5px` / `14px` / `16px`，数值强制 `tabular-nums`）；圆角严格 3 档（`6px` / `10px` / `9999px`）；间距严格 `4px` 网格。
   - 单模块容器嵌套 **≤ 2 层**（禁卡片套卡片）；同一视野内 **≤ 3 个模块 + 1 个实心主按钮**；禁止紫蓝渐变、大面积霓虹发光、重投影与彩色徽章污染。
   - 全部抽屉与模态框必须具备全视口遮罩、`Escape` 关闭（关闭前显式 `flushPendingEdits()`）及 `role="dialog"` / `aria-modal="true"` 无障碍语义。

---

## 6. 架构红线（不可违背约束）

### 6.1 本机强鉴权与安全边界
- **严禁本机裸奔免鉴权**：内核启动生成 256-bit 随机启动 Token，经 IPC 下发给 `dsh-bridge` 或经同源安全文档请求的 `HttpOnly; SameSite=Strict` Cookie 传递，**严禁出现在 URL Query 参数中**（命中直接返回 `400 TOKEN_IN_QUERY_FORBIDDEN`）。
- **防跨站劫持与 CSRF**：所有 `/api/*`（除 `GET /api/health`）、`/mcp*` 与 `/ws` 握手强制校验 Token + Loopback `Origin` 白名单 + `Sec-Fetch-Site`；HTML 响应强制设置 `Content-Security-Policy: frame-ancestors`；`/workbench-bridge/restart` 仅允许 `POST` 且须校验同源 `Origin`/`Sec-Fetch-Site` 与自定义头 `X-Workbench-Bridge: 1`。
- **静态资源防逃逸与防陈旧缓存**：`/entries/:entryId/*` 与 SPA 静态服务必须解码路径段并执行 `realpathSync` 根目录前缀校验；`/entries/:entryId/*` 与 `/vendor/*.js` 强制 `Cache-Control: no-cache, must-revalidate`，入口 URL 附内容哈希 `buildTag`。
- **凭据安全披露**：`harness-compare` 的 `local-secret` 鉴权模式以未加密明文存盘于 `.workbench-data/workbench.db`，高敏密钥必须优先推荐 `env-var` 或 `dsh-managed`；接口与导出严格脱敏。

### 6.2 领域无关与数据持久化不变量
- **流式帧与持久事件严格分离**：高频 `text-delta` 流式输出仅经 `ephemeral:stream` WS 帧内存扇出，**严禁写入 SQLite `sync_events` 表**；仅回合起止、审批裁决、步骤切换与接力产物等状态事件通过 `SyncLogService` 落盘，并受 `channelId` 级 `expectedChannelSeq` CAS 与 `(channelId, idempotencyKey)` 唯一索引保护。
- **插件隔离与并发护栏**：`harness-compare` 隔离 Worktree 回写前须做 `realpathSync` 路径围栏校验（防符号链接与 `repoSubdir` 越权，跟踪 RT-04）；插件卸载/停机必须同步等待异步隔离清理完成（跟踪 RT-18）；盲测开启期间严禁在 UI、导出或参数覆写抽屉中泄露模型标识（跟踪 RT-20）。

### 6.3 生命周期与 Windows 进程树纪律
- **可逆零残留**：插件所有 HTTP 路由、WS RPC、前端入口、插槽、定时器与子进程必须挂载在 Cordis `ctx.effect(...)` 下。
- **Windows 优雅停机协议**：`dsh-bridge` 严禁在 Windows 上向内核子进程发送 `SIGTERM`，必须通过 IPC 发送 `{ type: 'workbench:shutdown' }`；`ServerService.stop()` 须先调用 `closeAllConnections()` 排空 keep-alive 连接；桥接优雅等待上限须 `>= 6500ms`（严格大于 `cli.ts` 的 `6000ms` fail-safe）；超时强杀须通过 `taskkill /pid <pid> /T /F` 及进程树兜底回收孙进程，且绝不误杀外部 `external` 实例。
- **DSH 宿主服务调用纪律**：严禁调用 `selectModel` 或篡改宿主模型/Provider/密钥；`sessionController.create` 严格 `workspaceId` / `cwd` 二选一；投递消息用 `mode: 'queue'` + 空闲防抖；`approval` 中间件无条件 `await next()` 透传原生弹窗。

### 6.4 分级物理隔离与三层权限代数
- **三级诚实隔离**：L1 默认独立会话 + Git Worktree（`wb/<sessionId>`，非 Git 目录退化为带默认忽略清单的受控临时副本）；L2 外部 CLI 同步阻断式工具拦截（明确界定为防模型误操作的协议/Hook 级尽力而为，非 OS 强隔离）；L3 高危/对抗场景必须使用 OS 级沙箱或远端容器。
- **三层权限代数（防 AI 静默提权）**：权限严格序 `readonly (0) < ask (1) < auto (2)`。存在人类显式 `SessionPermissionGrant` 时 `sessionCeiling = grant.level`，否则 `min(globalDefault, sessionRequested ?? globalDefault)`；单步执行始终强制钳制 `stepEffective = min(sessionCeiling, step.permission)`。

---

## 7. 基线验证命令

```powershell
# 全仓类型检查（packages + plugins，含 vue-tsc）
pnpm run typecheck

# 全仓生产构建
pnpm run build

# 全仓回归测试
pnpm run test
```
