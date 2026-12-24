# Workbench Foundation v2（纯设备接口基座）

面向任意设备与原子级组件的**零宿主依赖开放能力总线协议**及 **DeepSeek Harness（DSH `0.3.0+`）原生接入网关**。

本项目不再重复构建平行微内核或 UI 壳：电脑端直接复用 DSH `0.3.0` 的 Cordis 插件生态、Profile 叠层配置与沙箱权限体系；本仓库专注提供跨语言、可脱离 DSH 独立演进的设备接口底座。

---

## 仓库结构

```text
.
├── packages/
│   ├── protocol/       # @workbench/protocol —— 零依赖纯协议叶子包（4 通道帧、能力清单、Fail-Closed 访问控制、单调守卫）
│   ├── node-sdk/       # @workbench/node-sdk —— TypeScript 设备/原子节点 SDK（stdio NDJSON + 强鉴权 WS 双传输 + 示例节点）
│   ├── transport-iroh/ # @workbench/transport-iroh —— 原生 Rust iroh 跨网加密传输与 tcp-tunnel/v1 隧道
│   └── dsh-gateway/    # @workbench/dsh-gateway —— DSH 0.3.0 Cordis 插件 Bundle（Bus + StdioHost + WsGateway + IrohGateway + ToolBridge）
├── nodes/
│   └── android-adb/    # @workbench/node-android-adb —— 真实 Android 手机 ADB 原子节点（状态/截屏/白名单文件/传感器）
├── plugins/
│   └── dsh-task-board/ # @workbench/dsh-task-board —— DSH 任务看板插件（原生事件流 + 标准 MCP/HTTP/SSE）
├── examples/
│   └── python-node/    # 零第三方依赖的 Python 3 标准库 RFC 6455 WebSocket 跨语言设备节点
├── archive/v1/         # v1 归档（含 harness-compare；完整 Stage I 快照见 Git Tag archive/v1-stage1）
└── docs/               # SPEC.md、architecture.md、interfaces.md、relay-deployment.md、DESIGN.md、plans/、archive/
```

---

## 核心特性

- **四类通用能力通道**：`rpc:req/res`（命令调用）、`state:sub/snapshot/patch`（共享状态）、`event:pub/resume/ack`（可续传幂等事件）、`stream:data/ctrl`（高频实时流）。
- **三层诚实信任与默认拒绝**：区分 `owner-inproc`（DSH 本机显式授信）、`isolated-proc`（本机清洗环境 `stdio` 隔离进程）与 `remote-node`（强鉴权 WebSocket 远程节点）；非 Owner 节点默认拒绝（`no-allow`），并支持不可绕过的单调安全守卫（Monotonic Guards）。
- **大模型工具按需投影**：节点能力全部进入总线供组件自由组合；仅当命令显式声明 `exposeToAgent: true` 且命中 `allowAgentTools` 白名单时，才向 DSH `ctx.tools` 投影（默认 `lazy` 按需发现）。

---

## 使用指南（DSH 0.3.0+）

### 1. 构建本仓库并挂载到 DSH Profile

环境要求：Node.js `>= 22.0.0`、pnpm `>= 9.0.0`、Python `>= 3.10`（跨语言节点示例）。

```powershell
# 在工作台基座根目录构建打包产物
pnpm install
pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test

# 挂载到 DSH web Profile（推荐本地联调使用 link: 软链，改码重编即生效）
dsh plugin --profile web add link:D:/项目文件/antigravity/工作台/工作台基座/packages/dsh-gateway

# 如需挂载到 Desktop 桌面端，须先完全退出 DeepSeek Harness 桌面端后再执行：
# dsh plugin --profile desktop add link:D:/项目文件/antigravity/工作台/工作台基座/packages/dsh-gateway
```

核对挂载是否生效：

```powershell
dsh --profile web --dump-config
```

### 2. 在 `cordis.patch.yml` 中配置设备节点与白名单

编辑 `$DSH_HOME/profiles/<name>/cordis.patch.yml`（Windows 默认位于 `%USERPROFILE%\.dsh\profiles\web\cordis.patch.yml`）。注意 DSH 的 `config` 为**整块替换**，覆写 `workbench-device-gateway` 时需写全所需字段：

```yaml
- id: workbench-device-gateway
  name: '@workbench/dsh-gateway'
  config:
    wsEnabled: true
    host: 127.0.0.1
    port: 3190
    authToken: replace-with-your-secret-token
    agentToolMode: lazy          # lazy（推荐，防工具列表膨胀）| eager
    stdioNodes:
      - id: demo-stdio-echo
        command: node
        args:
          - D:/项目文件/antigravity/工作台/工作台基座/packages/node-sdk/dist/examples/stdio-echo-node.js
      - id: android-adb
        command: node
        args:
          - D:/项目文件/antigravity/工作台/工作台基座/nodes/android-adb/dist/cli.js
          - --adb
          - C:/Users/win10/.workbench-tools/platform-tools/adb.exe
    accessRules:
      - nodeId: demo-stdio-echo
        allowActions: []
        allowAgentTools:
          - demo.echo            # demo.secret_admin 因 exposeToAgent=false 仍会被拒绝
      - nodeId: py-sensor-node
        allowActions: []
        allowAgentTools:
          - sensor.read          # 仅显式放行允许大模型调用的命令
      - nodeId: android-adb
        allowActions: []
        allowAgentTools:
          - phone.devices
          - phone.status
          - phone.screenshot
          - phone.list_files
          - phone.read_file
          - phone.sensors
```

### 3. 启动 DSH 并接入远程 Python / 设备节点

1. 启动 DSH Web：

   ```powershell
   dsh web --no-open
   ```

2. 如配置了 `wsEnabled: true`，可在任意终端（或局域网内的另一台设备）运行内置 Python 3 示例节点接入网关：

   ```powershell
   python examples/python-node/device_node.py --url ws://127.0.0.1:3190/ws --token replace-with-your-secret-token
   ```

3. **在 DSH 对话中使用**：当 `agentToolMode: lazy` 时，大模型会看到 `device__list_capabilities` 与 `device__invoke` 两个工具，可直接对其说「列出当前已连接的设备能力并调用 `sensor.read` / `demo.echo`」。
4. **在其他 Cordis 插件中使用**：通过 `ctx.inject(['deviceBus'], (subCtx) => ...)` 订阅 `subCtx.deviceBus.onState(...)`、`onEvent(...)`、`onStream(...)` 或调用 `subCtx.deviceBus.invoke(nodeId, method, params)`。
5. **查看已连接节点状态**：携带 DSH 登录 Cookie 访问 `GET http://127.0.0.1:<dsh-web-port>/api/workbench-gateway/nodes`（未登录请求将由宿主 Fail-Closed 返回 `401`）。

---

## 开源协议

基于 [MIT License](./LICENSE) 开源。
