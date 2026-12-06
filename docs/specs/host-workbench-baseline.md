# 工作台基座（DSH Workbench）宿主基线 Spec（SSOT）

> **文档状态**：基线定稿（SSOT）｜**覆盖范围**：`packages/kernel`、`packages/web`、`packages/dsh-bridge`、`packages/client-sdk`、`packages/shared`  
> **核心铁律**：所有插件优先贴合并复用 `dsh` / Cordis 原生微内核与宿主界面范式，严禁另起炉灶或并行重写第二套实现。

---

## 1. 架构边界与复用硬红线

| 模块 | 职责定位 | 改动红线 / 稳定契约 |
| :--- | :--- | :--- |
| `packages/shared` | 跨端共享类型、RPC/WS 帧协议、概览状态定义 | 视为稳定协议层；非破坏性字段扩展需向后兼容，常规插件迭代**不得修改**。 |
| `packages/client-sdk` | 前端插件 SDK（`useWorkbench`、`useState`、`rpc`、`WorkbenchSlot`、按入口 URL 变化自动卸载重挂载） | 插件仅通过 SDK 与内核通信，**不得**私建独立 HTTP 端口或绕过 WS RPC；入口 URL 携带 `?v=<ver>&b=<buildTag>` 即可触发自动热切。 |
| `packages/kernel` | Cordis 微内核、`workbench.yml` 插件托管、SQLite 持久化、静态入口分发与优雅停机 | 插件通过 `ctx.effect` 注册可逆路由、RPC、事件与子进程清理；停用/热重载必须零残留。 |
| `packages/web` | 统一前端壳（`AppShell.vue`、动态插件路由、设置/日志/插件管理页） | 统一承载独立态（左侧边栏）与嵌入态（顶部标签栏）；严禁插件自建割裂 SPA 壳子。 |
| `packages/dsh-bridge` | DeepSeek Harness 桌面端桥接插件（拉起内核、反向代理嵌入页、主题同步、状态与重启端点） | 作为桌面端唯一桥接层，负责子进程生命周期闭环与主题/端口透传。 |

---

## 2. 宿主核心外部契约

### 2.1 Cordis 插件扩展面（`packages/kernel`）
- **配置入口**：`workbench.yml` 声明插件 `id`、`package`、`enabled` 与 `config`。
- **可逆生命周期**：插件 `apply(ctx, config)` 中所有 HTTP 路由、WS RPC 方法、前端入口（`entries`）、插槽（`slots`）、定时任务与子进程必须挂载在 `ctx.effect(...)` 下，卸载或停机时由 Cordis Fiber 自动回收。
- **插件前端缓存控制与自动热切**：
  - `/entries/:entryId/*` 静态资源响应头强制为 `Cache-Control: no-cache, must-revalidate`（`packages/kernel/src/services/server.ts:170`）。
  - **现状（待修，跟踪 RT-16）**：生产态入口 URL 附加 `?v=${version}&b=${buildTag}`（`packages/kernel/src/services/workbench.ts:394`），但 `getBuildTag()` 仅用 `Math.trunc(st.mtimeMs).toString(36)` 与 `st.size.toString(36)` 生成标识（异常回退 `'0'`，`workbench.ts:74-81`），在同秒等长改动或固定时间戳构建下易碰撞且不覆盖动态子 chunk；同时 `/vendor/*.js`（`packages/web/vite.config.ts:47-50`）文件名无内容哈希，却走 `serveStaticFile` 默认响应头 `public, max-age=300`（`server.ts:98`）。
  - **目标契约（未实现，跟踪 RT-16）**：`buildTag` 改用构建产物（含入口与子 chunk）的内容 SHA-256 短哈希生成；`/vendor/*.js` 响应头强制设为 `Cache-Control: no-cache, must-revalidate`（或改为内容指纹文件名）。

### 2.2 Windows 进程树与优雅停机协议（`packages/kernel` <-> `packages/dsh-bridge`）
- **拉起通道**：`dsh-bridge` 以 `stdio: ['ignore', 'pipe', 'pipe', 'ipc']` 启动 `packages/kernel/dist/cli.js`（`packages/dsh-bridge/index.js:249-254`），隔离 `ELECTRON_RUN_AS_NODE` 候选并支持 `process.execPath` 兜底（`index.js:221-247,606-619`；注：当前 `nodeCandidates` 仅在 `ENOENT` 时回退，若首候选 `node < 22` 非零退出不会尝试兜底运行时，跟踪 RT-32）。
- **优雅停机与启停竞态（现状与目标）**：
  1. `dsh-bridge` 优先通过 IPC 发送 `{ type: 'workbench:shutdown' }`（**严禁**在 Windows 上向 Node 子进程发送 `SIGTERM`，见 `packages/dsh-bridge/index.js:380-394`）。
  2. `kernel/cli.ts` 收到消息后执行 `shutdown()`（触发 `instance.stop()` 清理 Cordis Fiber），附带 `6000ms` fail-safe 兜底退出（`packages/kernel/src/cli.ts:46-64`）。
  3. **现状数值与缺陷（跟踪 RT-02、RT-03）**：
     - `ServerService.stop()` 仅调用 `httpServer.close()` 而未调用 `closeAllConnections()`（`packages/kernel/src/services/server.ts:349-352`），HTTP keep-alive 连接可阻塞停机。
     - `dsh-bridge` 优雅等待上限存在**超时倒挂**：`stopChild()` 为 `3500ms`、`dispose()` 为 `3000ms`（`packages/dsh-bridge/index.js:446,463`），均小于 `cli.ts` 的 `6000ms` fail-safe，导致桥接层提前强制杀进程。
     - `waitHealthy()` 超时或失败后仅设置 `phase='error'` 未调用 `stopChild()`（`index.js:187-194`），会泄漏后台存活的子进程；`start()`/`startProxy()` 在 `await` 后未校验 `disposed`（`index.js:145-203,342-370`）；`stopChild()` 与 `dispose()` 在 `await terminateChild()` 前即置空 `child = null`，且 `dispose()` 未等待在途 `stopChild()`/`restarting`/`starting`（`index.js:442-464`）。
     - 超时强杀使用 `taskkill /pid <pid> /T /F`；当 `taskkill` 报错或返回非零时，`dsh-bridge` 回退 `child.kill('SIGKILL')` 仅能杀直接子进程（`index.js:637-689`），`cli-runner.ts:71` 则吞错且无回退，在 Windows 上可能遗留孙进程孤儿。
  4. **目标契约（未实现，跟踪 RT-02、RT-03）**：
     - `ServerService.stop()` 须先调用 `closeAllConnections()` 排空 keep-alive 连接（RT-03）。
     - `dsh-bridge` 优雅停机等待时间必须 `>= 6500ms`（严格大于 `cli.ts` 的 `6000ms` fail-safe）（RT-03）。
     - `waitHealthy()` 失败/超时须立即调用 `stopChild()` 回收子进程；`start()`/`startProxy()` 异步断点后须校验 `disposed` 并关闭孤立 `embed-proxy`；`dispose()` 须等待在途 `stopChild()`、`restarting` 与 `starting` 完成（RT-02）。
     - Windows 下 `taskkill` 失败或受限时须有 Job Object 或 WMI/CIM 进程树兜底，防止孙进程孤儿残留（RT-03）。
  5. 宿主进程 `exit` 时执行同步 `execFileSync('taskkill', ...)` 兜底（`index.js:302-306,667-689`）。
- **外部实例保护**：若检测到 `external` 外部工作台实例，桥接层不误杀外部进程（`index.js:154-164,416-426`）。

### 2.3 桥接控制与嵌入代理契约（`packages/dsh-bridge`）
- **状态端点**：`GET /workbench-bridge/status` 返回 `publicStatus(state)` 字段 `{ ok, phase, mode, running, error, port, frameUrl, themeSync, embedPort, cliPath, pid, logs }`（`packages/dsh-bridge/index.js:94-98,493-508`），其中 `logs` 为最近 15 条截断切片（`state.logs.slice(-15)`，内部缓冲上限由 `cfg.logLines` 默认 40 控制，`index.js:59,320-322`）（跟踪 RT-33；注：`packages/dsh-bridge/README.md` 同步待修）。健康探针优先探测内核 `/api/health`（`index.js:573-591`），子进程异常退出时 `waitHealthy()` 快速失败（`index.js:331-334`）。
- **状态同步机制（更正，跟踪 RT-14）**：`dsh-bridge` 无服务端主动推送/广播通道；`client.js` 在就绪后每 `8000ms` 轮询一次 `/workbench-bridge/status`（探测、启动或重启期间为 `700ms`，`packages/dsh-bridge/client.js:201-215,228,247`）。
- **重启端点**：
  - `/workbench-bridge/restart` **仅允许 `POST`**（非 POST 返回 `405`，`packages/dsh-bridge/index.js:108-117`）；并发重启在控制器内串行化（`index.js:407`），期间 `state.phase` 置为 `'restarting'`（`index.js:428`），重启完成后保留原 `embedPort` 代理地址（`index.js:344-350`）。
  - **`external` 模式现状（跟踪 RT-14）**：当前 `state.mode === 'external'` 时调用 `/workbench-bridge/restart` 不会重启外部进程，却返回 `200` 且响应体包含 `restarted: true`（`index.js:118-119,416-426`，`reason: 'external-adopted'`），属于假成功。
  - **目标契约（未实现，跟踪 RT-14）**：`external` 模式下调用 `/workbench-bridge/restart` 应拒绝操作并返回 HTTP `409`（如 `{ restarted: false, reason: 'external-not-managed' }`）。
- **嵌入代理（`embed-proxy.js`）**：
  - `HEAD` 请求跳过 HTML 主题脚本注入（`packages/dsh-bridge/embed-proxy.js:59`）。
  - 主题为 `'system'` 时保留 `localStorage` 中的 `'system'` 语义，不强行覆写为 `'light'`（`embed-proxy.js:23`）。
  - `client.js` 监听 `postMessage` 收到 `{ type: 'dsh-workbench:restart' }` 时触发 `POST /workbench-bridge/restart`，重载后按最新主题重新加载（`packages/dsh-bridge/client.js:286-314`）。
  - **现状与目标契约（未实现，跟踪 RT-15）**：当前 `embed-proxy.js:59` 未排除 `204/304` 无响应体状态码、`embed-proxy.js:171` 正则 `/<head[^>]*>/i` 在片段中会误匹配 `<header>`、`embed-proxy.js:91-101,153-160` WS `upgrade` 隧道未改写 `Host` 头；目标契约要求仅对有响应体（排除 `204/304`）的 HTML 注入、正则改为 `/<head(?=[\s>])[^>]*>/i` 并在 `serializeRequest` 中将 `Host` 改写为上游地址。

### 2.4 嵌入态路由与独立窗口契约（`packages/web`）
- **插件路由刷新/直达保留**：
  - 路由表在兜底 `/:pathMatch(.*)*` 之前注册 `/plugins/:pluginPath+`（映射 `PluginPendingView.vue`，`packages/web/src/router.ts:22-23`）。
  - **等待条件（更正，跟踪 RT-11）**：直接访问或按 `F5` 刷新 `/plugins/<id>?embed=1&theme=...&workspaceId=...` 时，实际等待 **WS `entry:sync`**（而非 `overview`）推送并注册前端路由（`packages/client-sdk/src/client.ts:82-83`、`packages/web/src/router.ts:28-62`）。
  - **断连卡死现状与目标（跟踪 RT-11）**：当前 `PluginPendingView.vue:23` 在 `armGraceTimer()` 中遇到 `!workbench.connected.value` 直接 `return`，导致 WS 离线时页面永久卡死在「正在加载插件页面…」；且未读取 `sys:plugins` 与 `workbench.entryErrors`（`client.ts:83`）区分禁用或加载失败。**目标契约（未实现，跟踪 RT-11）**：断连态同样启动兜底超时，并订阅 `sys:plugins` 与 `entryErrors`，对已禁用或加载失败的插件即时展示「未找到插件页面」降级卡片与精确原因。
  - **热重载路由保活现状与目标（跟踪 RT-12）**：当前插件热重载触发 `entry:sync` 先移除再添加路由时，`syncPluginRoutes` 在移除当前路由瞬间执行 `router.replace('/')`（`packages/web/src/router.ts:35-39`），将用户踢回 `/` 并丢失查询参数，且第 58 行 `p.path === currentPath` 严格相等匹配会漏掉带尾斜杠或子路由路径。**目标契约（未实现，跟踪 RT-12）**：热重载移除插件路由时不立即跳回 `/`，交由 `PluginPendingView` 短暂承接并以规范化路径与完整查询参数原地恢复。
- **嵌入态顶栏与独立窗口一致性（`AppShell.vue` / `CollabWorkbenchView.vue`）**：
  - **`/` 首页顶栏缺失与 `openStandalone` 端口不一致现状与目标（跟踪 RT-09）**：当前 `AppShell.vue:123` 在 `/` 路径旁路 `.dsh-embed-bar`，改由 `CollabWorkbenchView.vue:320-456` 自绘顶栏；其常态嵌入工具栏（`:422-429`）仅渲染「刷新」与「新窗口」，缺少常态「重启」按钮（仅在 `staleBackend` 横幅出现，`:459-473`），且 `CollabWorkbenchView.vue:302-307` 的 `openStandalone()` 未将 `url.port` 切换为 `overview.port`（`AppShell.vue:108` 在 `overview` 未就绪时亦会保留代理端口）。**目标契约（未实现，跟踪 RT-09）**：抽取统一 `openStandalone(overviewPort)` 工具函数供两处共用（自动切换真实内核端口并移除 `embed=1`、`reload`），并在 `CollabWorkbenchView` 嵌入态顶栏补齐显式常态「重启」按钮。
  - **非 iframe 打开 `?embed=1` 的「重启」现状与目标（跟踪 RT-13）**：当前在独立浏览器标签页打开带 `?embed=1` 的页面时，`AppShell.vue:316-323` 仍渲染「重启」按钮（`title="重启工作台基座内核"`），但 `restartWorkbench`（`:98-104`）在 `window.self === window.top` 时仅静默执行 `reloadApp()` 刷新页面，文案与行为误导。**目标契约（未实现，跟踪 RT-13）**：仅在 `window.self !== window.top` 时显示内核「重启」按钮；非 iframe 态改为明确提示需重启后端进程或隐藏该按钮。
  - **780px 窄屏顶栏溢出现状与目标（跟踪 RT-26）**：当前 `AppShell.vue:74-80,276-344,690-778` 在 780px 嵌入态下，5 个 `coreNav` 页签加 `.embed-right` 6 个控件导致 `.embed-left` 横向溢出，启用插件时插件页签被截断甚至完全挤出视口（`@media (max-width: 960px)` 仅隐藏 `.dsh-kbd`）。**目标契约（未实现，跟踪 RT-26）**：`<= 960px` 嵌入态须将低频核心页签与设置/刷新等次要操作收纳进溢出菜单，优先保障已激活插件页签完整可见。

### 2.5 安全契约（HTTP / `postMessage` / 静态路径）
- **桥接重启 CSRF 防护（目标契约，未实现，跟踪 RT-01）**：
  - **现状**：`packages/dsh-bridge/index.js:106-120` 仅校验 `method !== 'POST'`，`packages/dsh-bridge/client.js:292-296` 未携带自定义请求头，本机或第三方网页可通过 `<form method="POST">` 或 `fetch(..., { mode: 'no-cors' })` 无预检触发内核重启造成 DoS。
  - **目标契约（未实现，跟踪 RT-01）**：`/workbench-bridge/restart` 路由须校验同源 `Origin` / `Sec-Fetch-Site` 与自定义请求头（如 `X-Workbench-Bridge: 1`），并由 `client.js` 携带该头。
- **`postMessage` 双向校验与 `frame-ancestors`（目标契约，未实现，跟踪 RT-10）**：
  - **现状**：`packages/dsh-bridge/client.js:308` 仅校验 `event.source === frameWin` 未校验 `event.origin`；`packages/dsh-bridge/embed-proxy.js:31-35` 与 `packages/web/src/theme.ts:76-85` 监听 `dsh-workbench:theme` 完全无 `event.source`/`event.origin` 校验；`AppShell.vue:100`、`CollabWorkbenchView.vue:222` 与 `client.js:277` 均使用 `postMessage(..., '*')`；`packages/kernel/src/services/server.ts:262-277` 未对 HTML 响应设置 `CSP frame-ancestors`。
  - **目标契约（未实现，跟踪 RT-10）**：`client.js` 校验 `event.origin` + `event.source === frameWin`；主题消息监听（`embed-proxy.js` 与 `theme.ts`）须校验 `event.source === window.parent`（及预期来源）；`postMessage` 应避免通配 `'*'`；`server.ts` 对 HTML 响应设置本地 `Content-Security-Policy: frame-ancestors` 策略。
- **静态入口路径防逃逸（目标契约，未实现，跟踪 RT-31）**：
  - **现状**：`packages/kernel/src/services/server.ts:77-85,159-173` 中 `safeJoin` 仅做词法 `normalize`/`resolve`（可防 `..` 与 `\`），但缺少 `realpathSync` 符号链接前缀校验与 `urlPath` URL 解码。
  - **目标契约（未实现，跟踪 RT-31）**：对 `/entries/:entryId/*` 路径段安全解码后补充 `realpathSync` 前缀校验，阻断符号链接越界读取。

---

## 3. 宿主基线验证命令

```powershell
# 全仓类型检查（8 个 workspace 项目含 vue-tsc）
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
