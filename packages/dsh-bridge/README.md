# @workbench/dsh-bridge

DSH 桥接包：在 DeepSeek Harness 宿主进程内托管工作台基座（`packages/kernel/dist/cli.js`）子进程生命周期、强鉴权本机通道与按需独立视图嵌入代理（并在后续切片挂载 DSH 原生 React Slots）。

## 两半

| 半区 | 文件 | 职责 |
| --- | --- | --- |
| Host（DSH 宿主侧 Cordis 插件） | `index.js`、`embed-proxy.js` | 用 `ctx.effect` 托管基座子进程、通过 IPC 接收一次性 256-bit 启动 Token、注册只读状态与 CSRF 保护的重启路由、按需提供同机嵌入代理 |
| Client（DSH Slot） | `client.js` | 在 `sidebar.panellist` 与 `main` 注册工作台按需视图面板，安全校验 `postMessage` 来源并同步深浅色主题 |

## Host 行为与安全基线

1. 先探测 `127.0.0.1:3090`：
   - 已是基座 → **复用**（`mode: external`），不重复拉起、卸载时不误杀；在 `external` 模式下调用 `POST /workbench-bridge/restart` 会返回 HTTP `409 Conflict`（`reason: 'external-not-managed'`）。
   - 被其它服务占用 → 报错并停止，不会误杀。
2. 否则按 `autoStart` 拉起 `node packages/kernel/dist/cli.js --mode prod --port <port>`：
   - 启动器按 `nodePath` → PATH `node` → `DSH_NODE_EXECUTABLE` → `process.execPath`（`ELECTRON_RUN_AS_NODE=1`）顺序探测，自动跳过低于 Node 22 或不兼容 `node:sqlite` 的候选。
   - 内核启动完成后通过 IPC（`workbench:ready`）向桥接层交付一次性 256-bit 启动 Token，**严禁**写入 URL Query 或暴露在 `/workbench-bridge/status` 响应中。
3. 优雅停机与进程树清理：
   - 卸载或重启时优先通过 IPC 发送 `workbench:shutdown`，等待上限 `7000ms`（严格大于内核 `6000ms` fail-safe）；超时或异常退出时在 Windows 上依次执行 `taskkill /T /F` 与 CIM 进程树清理兜底，防止孙进程孤儿残留。
4. 路由与 CSRF 防护：
   - `GET /workbench-bridge/status` 返回 `{ ok, phase, mode, running, error, port, frameUrl, themeSync, embedPort, cliPath, pid, logs }`（最近 15 条日志）。
   - `POST /workbench-bridge/restart` 仅允许 `POST`，强制校验 `X-Workbench-Bridge: 1` 自定义头、同源 `Origin` 与 `Sec-Fetch-Site`，阻断跨站 CSRF 重启 DoS。

## Client 行为与主题同步

- 侧边栏入口 `id` 与 `main` 面板 `key` 同为 `workbench`；
- 面板轮询 `/workbench-bridge/status`（启动/重启期间 `700ms`，就绪后 `8000ms`），并在就绪后加载独立视图容器 `iframe`；
- 主题同步：`packages/web` 原生支持读取 `?theme=light|dark|system` 并监听经 `event.source === window.parent` 与来源白名单校验的 `dsh-workbench:theme` `postMessage`；同时 `embed-proxy.js` 会在同源转发 HTML 文档（排除 `HEAD`、`204`、`304`）时提前注入主题脚本与上游 `X-Workbench-Token` / `Host` 头，确保首次绘制无闪烁且无缝通过内核强鉴权。
- `client.js` 与 `iframe` 之间的 `postMessage` 均校验显式 `origin` 与 `event.source`，不再使用通配 `'*'`。

## 配置（`cordis.patch.yml`）

```yaml
- id: workbench-dsh-bridge
  config:
    port: 3090
    autoStart: true
    embedProxy: true
    themeSync: true
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 监听地址 |
| `port` | `3090` | 基座端口 |
| `cliPath` | `<repo>/packages/kernel/dist/cli.js` | 基座入口，默认由本包位置推导 |
| `nodePath` | `''` | 运行基座的 node；留空时自动探测 Node ≥ 22（支持 `node:sqlite`） |
| `autoStart` | `true` | 未监听时是否自动拉起 |
| `startupTimeoutMs` | `25000` | 启动等待上限 |
| `embedProxy` | `true` | 是否启用嵌入代理 |
| `embedPort` | `0` | 代理端口，`0` 表示 `port + 1` |
| `themeSync` | `true` | 代理是否向 HTML 提前注入主题同步脚本 |
| `statusPath` | `/workbench-bridge/status` | 状态路由（DSH 源，只读 JSON） |
| `restartPath` | `/workbench-bridge/restart` | 重启路由（仅 POST + CSRF 校验） |
| `logLines` | `40` | 内部保留的日志行数（状态接口返回最近 15 条） |

## 前提

- 基座已构建：`pnpm build`（`packages/kernel/dist/cli.js`、`packages/web/dist` 必须存在）；
- Node ≥ 22（`node:sqlite`）。
