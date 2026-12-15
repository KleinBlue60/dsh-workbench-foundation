# @workbench/dsh-bridge

DSH 桥接包：在 DeepSeek Harness（DSH）宿主进程内托管工作台基座（`packages/kernel/dist/cli.js`）子进程生命周期、强鉴权本机通道、SSE 实时槽位代理与按需独立视图嵌入代理，并在 DSH 前端挂载 **4 处原生 React Slots** 及按需工作台面板。

## 模块职责（Host / Client 两半）

| 半区 | 文件 | 职责 |
| --- | --- | --- |
| Host（DSH 宿主侧 Cordis 插件） | `index.js`、`kernel-controller.js`、`process-tree.js` | 用 `ctx.effect` 托管基座子进程、探测 Node ≥ 22、经 Node IPC 接收一次性 256-bit 启动 Token、优雅停机与 Windows/POSIX 进程树清理 |
| Host（宿主代理与安全网关） | `bridge-api.js`、`host-proxy.js`、`host-proxy-ws.js`、`embed-proxy.js` | 注册 `/workbench-bridge/{status,restart,slots/*}` 路由（含 `GET /workbench-bridge/slots/events` SSE 实时流式透传）、将 256-bit Token 严守在宿主进程内、桥接 `/host-bridge` WS 与按需 HTML 嵌入代理 |
| Client（DSH 原生 Slots + 独立面板） | `client.js` | 挂载 4 处 DSH 原生 React Slots（100% 消费 `--dsw-alias-*` 令牌）与 `workbench` 独立视图面板；经 `fetch()` 流式消费 SSE 推送（**零 `3s/10s` 轮询**）并双向校验 `postMessage` 同步深浅色主题 |

## 4 处 DSH 原生 React Slots 与按需独立面板

1. **`conversation.input.dock`（`workbench-relay-dock`）**：对话输入坞轻量接力状态条，提供一键收紧只读、提权二次确认、待合并/待审批徽标与打开步骤链入口。
2. **`conversation.chat.turnTail`（`workbench-turn-tail`）**：轮次尾部步骤摘要卡与每步隔离执行气泡（角色头像、工作分支、实际权限、钳制标记与全文折叠/展开）。
3. **`sidebar.right.pane.tab` / `.title` + `shell.overlay`（`comp-step-chain` & `comp-session-drawer`）**：右侧步骤链编排面板（添加步骤、启动执行、按需唤起对比台）与隔离会话追问/合并审阅抽屉；若当前 DSH 视图无右栏服务，步骤链自动优雅降级为 `shell.overlay` 抽屉。
4. **`settings.section`（`workbench-harnesses`）**：设置页「多端协作 / Multi-Harness」分区，支持自动扫描本机执行端、启停开关、全局默认权限（`readonly` / `ask` / `auto`）与头像色板配置。
5. **按需独立视图面板（`sidebar.panellist` + `main`，`id: workbench`）**：按需承载 `comp-compare`（`/plugins/harness-compare?embed=1`）等重可视化独立视图，支持 `embed-proxy.js` 提前注入主题脚本与无闪烁深浅色同步。

> 兼容性：`client.js` 显式注入 `['uiSession', 'uiSession.sessionStatus']`（面向 DSH `v0.2.3+ / v0.3.0+`）并自动回退兼容 `v0.2.2-rc.5` 的 `uiSession`；面板切换优先调用 `layout.selectPanel()`（回退 `openPanel()`），右侧栏标签注册显式传入 `id` + `kind`。

## AH-05 SSE 实时推送与安全基线

1. **零轮询 SSE 推送（`/workbench-bridge/slots/events`）**：
   - `client.js` 的 `createSlotsStore()` 通过 `fetch('/workbench-bridge/slots/events', { headers: { accept: 'text/event-stream', 'X-Workbench-Bridge': '1' }, credentials: 'same-origin' })` 订阅内核 `GET /api/slots/events` 实时快照推送，彻底消除原有 `3s / 10s` 定时轮询。
   - 断连后采用指数退避重连（`500ms → 8000ms`），并监听 `online` / `visibilitychange` 事件与基座重启 PID 变更立即恢复连接；客户端断开时 `bridge-api.js` 立即销毁上游内核连接并清理所有监听，无连接/定时器泄漏。
2. **宿主侧路由与 CSRF 防护**：
   - `GET /workbench-bridge/status`：只读 JSON 状态（`{ ok, phase, mode, running, error, port, frameUrl, themeSync, embedPort, cliPath, pid, logs }`，严禁泄露 `launchToken`）。
   - `POST /workbench-bridge/restart`：仅允许 `POST`，强制校验 `X-Workbench-Bridge: 1`、`Origin` / `Sec-Fetch-Site` 同源及可选 `connection.admit`；复用外部实例（`mode: external`）时返回 `409 Conflict`（`reason: 'external-not-managed'`）。
   - `GET/POST /workbench-bridge/slots/*`：严格白名单路由（`GET`: `state`、`events`；`POST`: `permission/grant`、`flow/draft`、`flow/run`、`session/followup`、`approval/decide`、`merge/decide`、`settings/harnesses`、`settings/scan`），强制 `X-Workbench-Bridge: 1` + 同源 CSRF + `256KB` 请求体上限，并在宿主侧注入 `X-Workbench-Token` 转发内核。
3. **子进程托管与优雅停机**：
   - 先探测 `127.0.0.1:3090`：若是基座则复用（`external`）；若被其他进程占用则安全报错；否则按 `nodePath → PATH node → DSH_NODE_EXECUTABLE → process.execPath (ELECTRON_RUN_AS_NODE=1)` 探测 Node ≥ 22 并拉起 `packages/kernel/dist/cli.js --mode prod`。
   - 卸载/重启优先通过 IPC 发送 `workbench:shutdown`（等待 `7000ms > 内核 6000ms fail-safe`），超时在 Windows 上执行 `taskkill /T /F` 与 CIM 进程树清理兜底。

## 快速校验与安装到 DSH

在仓库根目录执行（PowerShell / Bash 通用，零外部依赖）：

```powershell
# 1. 核验构建产物、Node 运行时与 @workbench/dsh-bridge 清单完整性
node scripts/dsh-plugin-setup.mjs verify

# 2. 只读查看本机 DSH 目录（$DSH_HOME 或 ~/.dsh）接入状态
node scripts/dsh-plugin-setup.mjs status

# 3. 安全预览安装变更（默认 --dry-run，不修改磁盘）
node scripts/dsh-plugin-setup.mjs install --dry-run

# 4. 正式幂等安装（自动识别 DSH v0.2 profiles/desktop & profiles/web，或平铺目录的 cordis.patch.yml）
node scripts/dsh-plugin-setup.mjs install --apply

# 如需卸载还原（默认 --dry-run 预览，加 --apply 执行）
node scripts/dsh-plugin-setup.mjs uninstall --apply
```

常用参数：`--dsh-home <path>`（指定目标 DSH 目录）、`--profile desktop,web`（指定 profile）、`--json`（结构化输出）。

## 配置项（`cordis.patch.yml`）

本包通过 `package.json` 中的 `dsh.bundle.patch: "./cordis.patch.yml"` 在被加入 profile 的 `dsh.profile.bundles` 后自动生效；如需在用户 profile 的 `cordis.patch.yml` 覆写配置，可按 `id: workbench-dsh-bridge` 覆写以下字段：

```yaml
- id: workbench-dsh-bridge
  config:
    port: 3090
    autoStart: true
    embedProxy: true
    themeSync: true
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 基座监听地址 |
| `port` | `3090` | 基座端口 |
| `cliPath` | `<repo>/packages/kernel/dist/cli.js` | 基座入口，默认按包相对位置推导 |
| `nodePath` | `''` | 指定运行基座的 Node 路径；留空时自动探测 Node ≥ 22（支持 `node:sqlite`） |
| `autoStart` | `true` | 未监听时是否自动拉起子进程 |
| `startupTimeoutMs` | `25000` | 子进程就绪等待上限（ms） |
| `embedProxy` | `true` | 是否启用独立视图嵌入代理 |
| `embedPort` | `0` | 代理端口，`0` 表示 `port + 1` |
| `themeSync` | `true` | 代理是否向 HTML 提前注入无闪烁主题同步脚本 |
| `statusPath` | `/workbench-bridge/status` | 只读状态路由 |
| `restartPath` | `/workbench-bridge/restart` | 受 CSRF 保护的重启路由（仅 `POST`） |
| `slotsPath` | `/workbench-bridge/slots` | 受 CSRF 保护的原生 Slots 代理前缀（含 `/events` SSE 推送） |
| `logLines` | `40` | 宿主侧环形缓冲日志行数（状态接口返回最近 15 条） |
| `healthCheckMs` | `5000` | 子进程健康巡检间隔（ms） |
| `crashRestartBaseMs` | `1000` | 崩溃重启退避基数（ms） |

## 运行前提

- 已完成全仓生产构建：`pnpm run build`（`packages/kernel/dist/cli.js`、`packages/web/dist/index.html`、`plugins/harness-compare/dist/{server,client}/index.js` 须存在）。
- Node.js `>= 22.0.0`（支持 `node:sqlite`，兼容本机 DSH `v0.2.2-rc.5`）；对接 DSH `v0.2.3+ / v0.3.0+` 上游版本时请关注 Node `^24.22.3 || >=26.13.1`。
