> [!NOTE]
> **已归档（v1 历史文档）**：v1 平行微内核（`packages/{kernel,web,dsh-bridge,client-sdk,shared}`）已在 v2 重构中移除。当前活跃基座规范请查阅 [SPEC.md](../SPEC.md) 与 [architecture.md](../architecture.md)。

# 工作台基座（DSH Workbench）宿主基线 Spec（SSOT）

> **文档状态**：基线定稿（Slice 1 与 `RT-37` 已全量落地验证）｜**覆盖范围**：`packages/kernel`、`packages/web`、`packages/dsh-bridge`、`packages/client-sdk`、`packages/shared`  
> **总规范与台账**：[SPEC.md](../SPEC.md) · [TODO.md](../../TODO.md)  
> **核心铁律**：所有插件优先贴合并复用 `dsh` / Cordis 原生微内核与宿主界面范式，严禁另起炉灶或并行重写第二套实现。

---

## 1. 架构边界与复用硬红线

| 模块 | 职责定位 | 改动红线 / 稳定契约 |
| :--- | :--- | :--- |
| `packages/shared` | 跨端共享类型、RPC/WS 帧协议、概览状态定义 | 视为稳定协议层；非破坏性字段扩展需向后兼容，常规插件迭代**不得修改**。 |
| `packages/client-sdk` | 前端插件 SDK（`useWorkbench`、`useState`、`rpc`、`WorkbenchSlot`、按入口 URL 变化自动卸载重挂载） | 插件仅通过 SDK 与内核通信，**不得**私建独立 HTTP 端口或绕过 WS RPC；入口 URL 携带 `?v=<ver>&b=<buildTag>` 即可触发自动热切。 |
| `packages/kernel` | Cordis 微内核、`workbench.yml` 插件托管、SQLite 持久化、静态入口分发与优雅停机 | 插件通过 `ctx.effect` 注册可逆路由、RPC、事件与子进程清理；停用/热重载必须零残留。 |
| `packages/web` | 极简按需独立视图容器（`AppShell.vue`、`StandbyHomeView.vue`、`PluginPendingView.vue`、宿主令牌 `tokens.css`/`base.css` 与动态插件路由，已清零旧管理后台页） | 承接 `comp-compare` 等按需独立视图与插件延迟路由；严禁插件自建割裂 SPA 壳子或主题开关。 |
| `packages/dsh-bridge` | DeepSeek Harness 桌面端桥接插件（拉起内核、反向代理嵌入页、主题同步、状态与重启端点） | 作为桌面端唯一桥接层，负责子进程生命周期闭环与主题/端口透传。 |

---

## 2. 宿主核心外部契约

### 2.1 Cordis 插件扩展面（`packages/kernel`）
- **配置入口**：`workbench.yml` 声明插件 `id`、`package`、`enabled` 与 `config`。
- **可逆生命周期**：插件 `apply(ctx, config)` 中所有 HTTP 路由、WS RPC 方法、前端入口（`entries`）、插槽（`slots`）、定时任务与子进程必须挂载在 `ctx.effect(...)` 下，卸载或停机时由 Cordis Fiber 自动回收。
- **插件前端缓存控制与自动热切（已落地 `RT-16`）**：
  - `/entries/:entryId/*` 静态资源与 `/vendor/*.js` 响应头均强制为 `Cache-Control: no-cache, must-revalidate`。
  - 生产态入口 URL 附加 `?v=${version}&b=${buildTag}`，其中 `buildTag` 基于构建产物（含入口与子 chunk）内容哈希生成，消除同秒等长改动的缓存碰撞。

### 2.2 Windows 进程树与优雅停机协议（`packages/kernel` <-> `packages/dsh-bridge`，已落地 `RT-02` / `RT-03` / `RT-32`）
- **拉起通道**：`dsh-bridge` 以 `stdio: ['ignore', 'pipe', 'pipe', 'ipc']` 启动 `packages/kernel/dist/cli.js`，按 `nodePath` → PATH `node` → `DSH_NODE_EXECUTABLE` → `process.execPath`（`ELECTRON_RUN_AS_NODE=1`）顺序探测，遇到 `< 22` 或不支持 `node:sqlite` 的候选时自动回退下一候选运行时（`RT-32`）。
- **优雅停机与启停竞态闭环（`RT-02` / `RT-03`）**：
  1. `dsh-bridge` 优先通过 IPC 发送 `{ type: 'workbench:shutdown' }`（**严禁**在 Windows 上向 Node 子进程发送 `SIGTERM`）。
  2. `kernel/cli.ts` 收到消息后执行 `shutdown()`（触发 `instance.stop()` 清理 Cordis Fiber），附带 `6000ms` fail-safe 兜底退出；`ServerService.stop()` 先调用 `closeAllConnections()` 排空 keep-alive 连接，防止阻塞停机。
  3. `dsh-bridge` 优雅停机等待上限 `GRACEFUL_SHUTDOWN_MS = 7000ms`（严格大于 `cli.ts` 的 `6000ms` fail-safe）。
  4. `waitHealthy()` 超时或失败立即调用 `stopChild()` 回收子进程；`start()` / `startProxy()` 在异步断点后校验 `disposed` 并关闭孤立 `embed-proxy`；`dispose()` 串行等待在途 `stopChild()`、`restarting` 与 `starting` 完成。
  5. 超时或异常强杀依次执行 `taskkill /pid <pid> /T /F` 与 Windows CIM 进程树清理兜底，防止孙进程孤儿残留；宿主进程 `exit` 时执行同步 `execFileSync('taskkill', ...)` 兜底。
- **外部实例保护**：若检测到 `external` 外部工作台实例，桥接层不误杀外部进程。

### 2.3 桥接控制与嵌入代理契约（`packages/dsh-bridge`，已落地 `RT-14` / `RT-15` / `RT-33`）
- **状态端点**：`GET /workbench-bridge/status` 返回 `{ ok, phase, mode, running, error, port, frameUrl, themeSync, embedPort, cliPath, pid, logs }`，其中 `logs` 为最近 15 条截断切片（内部缓冲默认 `logLines: 40`）。健康探针优先探测内核 `/api/health`，子进程异常退出时 `waitHealthy()` 快速失败。
- **状态同步机制（`RT-14`）**：`dsh-bridge` 无服务端推送通道；`client.js` 在探测、启动或重启期间每 `700ms` 轮询一次 `/workbench-bridge/status`，就绪后降频至 `8000ms`。
- **重启端点（`RT-14`）**：
  - `/workbench-bridge/restart` **仅允许 `POST`**（非 POST 返回 `405`）；并发重启在控制器内串行化，期间 `state.phase` 置为 `'restarting'`，重启完成后保留原 `embedPort` 代理地址。
  - `state.mode === 'external'` 时拒绝重启并返回 HTTP `409 Conflict`（`{ restarted: false, reason: 'external-not-managed' }`）。
- **嵌入代理（`embed-proxy.js`，`RT-15`）**：
  - 排除 `HEAD` 请求及 `204` / `304` 无响应体状态码，仅对有响应体的 HTML 注入主题同步脚本；`<head>` 匹配使用 `/<head(?=[\s>])[^>]*>/i`，避免误伤 `<header>`。
  - 主题为 `'system'` 时保留 `localStorage` 中的 `'system'` 语义；转发上游与 WS `upgrade` 隧道时重写 `Host` 头并注入内部鉴权头。
  - `client.js` 监听 `postMessage` 收到 `{ type: 'dsh-workbench:restart' }` 时触发 `POST /workbench-bridge/restart`，重载后按最新主题重新加载。

### 2.4 嵌入态路由与独立窗口契约（`packages/web`，已落地 `RT-09` / `RT-11` / `RT-12` / `RT-13` / `RT-26`）
- **插件路由刷新/直达保留（`RT-11` / `RT-12`）**：
  - 路由表在兜底 `/:pathMatch(.*)*` 之前注册 `/plugins/:pluginPath+`（映射 `PluginPendingView.vue`），等待 **WS `entry:sync`** 推送并注册前端路由。
  - `PluginPendingView.vue` 在 WS 断连态同样启动兜底超时，并订阅 `sys:plugins` 与 `workbench.entryErrors`，对已禁用或加载失败的插件即时展示降级卡片与精确原因（`RT-11`）。
  - `syncPluginRoutes` 在插件热重载移除当前路由时不立即踢回 `/`，交由 `PluginPendingView` 短暂承接，并以规范化路径（兼容尾斜杠与子路由）与完整查询参数原地恢复（`RT-12`）。
- **嵌入态顶栏与独立窗口一致性（`RT-09` / `RT-13` / `RT-26`）**：
  - 旧 `/` 首页 `CollabWorkbenchView.vue` 与 5 个旧后台页已在 Slice 1 物理清零，`AppShell.vue` 窄屏顶栏不再横向溢出（`RT-09` / `RT-26`）。
  - `AppShell.vue` 仅在 `window.self !== window.top`（真 iframe 嵌入态）时展示内核「重启」按钮；独立标签页打开 `?embed=1` 时不渲染误导性内核重启按钮（`RT-13`）。
  - `openStandalone()` 自动将 `url.port` 切换为 `overview.port`（真实内核端口）并移除 `embed=1`、`reload` 参数（`RT-09`）。

### 2.5 安全契约（本机强鉴权 / CSRF / `postMessage` / 静态路径，已落地 `RT-01` / `RT-10` / `RT-31`）
- **本机启动 Token 与防跨站劫持（`AuthPairingService`）**：
  - 内核启动生成 256-bit 随机 `launchToken` 经 IPC（`workbench:ready`）秘密下发给 `dsh-bridge`，**严禁出现在 URL Query**（命中返回 `400 TOKEN_IN_QUERY_FORBIDDEN`）。
  - 除 `GET /api/health` 外的 `/api/*`、`/mcp*` 与 `/ws` 强校验凭证（`Authorization: Bearer`、`HttpOnly; SameSite=Strict` `wb_auth` Cookie、或 WS 子协议 `wb-token.<token>`）+ Loopback `Origin` 白名单 + `Sec-Fetch-Site`。
- **桥接重启 CSRF 防护（`RT-01`）**：`/workbench-bridge/restart` 强制校验同源 `Origin` / `Sec-Fetch-Site` 与自定义请求头 `X-Workbench-Bridge: 1`，并由 `client.js` 携带该头。
- **`postMessage` 双向校验与 `frame-ancestors`（`RT-10`）**：`client.js` 同时校验 `event.origin` 与 `event.source === frameWin`；主题监听（`embed-proxy.js` 与 `theme.ts`）校验 `event.source === window.parent`；`postMessage` 发送方禁止使用通配 `'*'`；`server.ts` 对 HTML 响应设置本地 `Content-Security-Policy: frame-ancestors`。
- **静态入口路径防逃逸（`RT-31`）**：`/entries/:entryId/*` 对路径段做安全 URL 解码后执行 `realpathSync` 根目录前缀校验，阻断符号链接越界读取。

---

## 3. 宿主基线验证命令

```powershell
# 全仓类型检查（7 个 workspace 包：5 packages + 2 plugins，含 vue-tsc）
pnpm run typecheck

# 全仓生产构建（shared / client-sdk / kernel / web + 全部插件）
pnpm run build

# 宿主内核与桥接专项回归测试（IPC 停机、缓存控制、dsh-bridge 重启、无头浏览器 F5 刷新）
.\node_modules\.bin\vitest.cmd run packages/kernel/test/batch3-host.spec.ts

# 全仓回归测试（全部 6 个测试套件）
.\node_modules\.bin\vitest.cmd run
```

---

## 4. 已知缺陷跟踪

| 编号 | 级别 | 一句话描述 | 状态 |
| :--- | :---: | :--- | :---: |
| **RT-01** | P0 | `/workbench-bridge/restart` 缺乏同源 `Origin`/`Sec-Fetch-Site` 与自定义头校验，存在跨站 CSRF 重启 DoS 风险 | 已修（Slice 1） |
| **RT-02** | P0 | `dsh-bridge` `waitHealthy()` 失败未回收子进程、`start()`/`startProxy()` 缺 `disposed` 检查及 `dispose()` 未等在途停机/重启 | 已修（Slice 1） |
| **RT-03** | P0 | `ServerService.stop()` 未调 `closeAllConnections()`、`dsh-bridge` 优雅等待（3000/3500ms）小于 `cli.ts` 6000ms 造成倒挂，且 Windows `SIGKILL` 回退遗留孙进程孤儿 | 已修（Slice 1） |
| **RT-09** | P1 | `/` 首页 `CollabWorkbenchView` 嵌入态顶栏缺少常态「重启」按钮，且 `openStandalone()` 未将端口切换为真实内核端口 | 已消解（Slice 1 删除旧首页，统一端口切换） |
| **RT-10** | P1 | `postMessage` 校验不完整（`client.js` 缺 `event.origin`、主题监听缺 `window.parent` 校验、发送使用 `'*'`）且内核 HTML 缺 `CSP frame-ancestors` | 已修（Slice 1） |
| **RT-11** | P1 | `PluginPendingView.vue` 在 WS 断连时 `armGraceTimer` 直接返回导致永久卡死，且未读取 `sys:plugins` 与 `entryErrors` | 已修（Slice 1） |
| **RT-12** | P1 | `syncPluginRoutes` 在插件热重载移除路由时立即 `router.replace('/')` 踢回首页并丢失参数，且精确匹配漏掉尾斜杠与子路由 | 已修（Slice 1） |
| **RT-13** | P1 | 独立标签页访问 `?embed=1` 时仍显示「重启」内核按钮，点击仅静默刷新页面造成文案与行为误导 | 已修（Slice 1） |
| **RT-14** | P1 | `external` 模式下调用 `/workbench-bridge/restart` 未重启外部进程却返回 `200 { restarted: true }` 假成功 | 已修（Slice 1） |
| **RT-15** | P1 | `embed-proxy.js` 未排除 `204/304` 注入、`<head>` 正则误匹配 `<header>` 且 WS `upgrade` 转发未改写上游 `Host` | 已修（Slice 1） |
| **RT-16** | P1 | `buildTag` 仅用 `mtimeMs + size` 易碰撞且忽略子 chunk，`/vendor/*.js` 无内容哈希却缓存 300s | 已修（Slice 1） |
| **RT-26** | P1 | `AppShell.vue` 嵌入态顶栏在 780px 窄窗下横向溢出，导致插件页签被截断或挤出视口 | 已消解（Slice 1 清零 5 个旧后台页签） |
| **RT-31** | P2 | `/entries/:entryId/*` 静态服务缺少 `realpathSync` 符号链接越界校验与 URL 编码路径解码 | 已修（Slice 1） |
| **RT-32** | P2 | `dsh-bridge` `nodeCandidates` 仅在 `ENOENT` 回退，`node < 22` 非零退出时不尝试兜底运行时 | 已修（Slice 1） |
| **RT-33** | P2 | `packages/dsh-bridge/README.md` 仍过时描述 `packages/web` 不读 `?theme=` 且不监听 `postMessage`（Spec 2.3 已补齐字段） | 已修（Slice 1） |
| **RT-37** | P2 | `packages/web/src/styles/tokens.css` `--dsw-alias-text-muted` 亮/暗对比度已调整至 WCAG AA `>= 4.5:1`（`#6b6f78` / `#8c8c96`） | 已修（Phase C · C2） |
