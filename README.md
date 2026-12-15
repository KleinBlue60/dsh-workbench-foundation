# Workbench Foundation v2（纯设备接口基座）

面向任意设备与原子级组件的**零宿主依赖开放能力总线协议**及 **DeepSeek Harness（DSH `0.3.0+`）原生接入网关**。

本项目不再重复构建平行微内核或 UI 壳：电脑端直接复用 DSH `0.3.0` 的 Cordis 插件生态、Profile 叠层配置与沙箱权限体系；本仓库专注提供跨语言、可脱离 DSH 独立演进的设备接口底座。

---

## 仓库结构

```text
.
├── packages/
│   ├── protocol/      # @workbench/protocol —— 零依赖纯协议叶子包（4 通道帧、能力清单、Fail-Closed 访问控制、单调守卫）
│   ├── node-sdk/      # @workbench/node-sdk —— TypeScript 设备/原子节点 SDK（stdio NDJSON + 强鉴权 WS 双传输 + 示例节点）
│   └── dsh-gateway/   # @workbench/dsh-gateway —— DSH 0.3.0 Cordis 插件 Bundle（Bus + StdioHost + WsGateway + ToolBridge）
├── examples/
│   └── python-node/   # 零第三方依赖的 Python 3 标准库 RFC 6455 WebSocket 跨语言设备节点
├── archive/v1/        # v1 归档（含 harness-compare；完整 Stage I 快照见 Git Tag archive/v1-stage1）
└── docs/              # SPEC.md、architecture.md、interfaces.md
```

---

## 核心特性

- **四类通用能力通道**：`rpc:req/res`（命令调用）、`state:sub/snapshot/patch`（共享状态）、`event:pub/resume/ack`（可续传幂等事件）、`stream:data/ctrl`（高频实时流）。
- **三层诚实信任与默认拒绝**：区分 `owner-inproc`（DSH 本机显式授信）、`isolated-proc`（本机清洗环境 `stdio` 隔离进程）与 `remote-node`（强鉴权 WebSocket 远程节点）；非 Owner 节点默认拒绝（`no-allow`），并支持不可绕过的单调安全守卫（Monotonic Guards）。
- **大模型工具按需投影**：节点能力全部进入总线供组件自由组合；仅当命令显式声明 `exposeToAgent: true` 且命中 `allowAgentTools` 白名单时，才向 DSH `ctx.tools` 投影（默认 `lazy` 按需发现）。

---

## 快速验证

环境要求：Node.js `>= 22.0.0`、pnpm `>= 9.0.0`、Python `>= 3.10`（用于跨语言节点测试）。

```powershell
pnpm install
pnpm run check:arch; pnpm run typecheck; pnpm run build; pnpm run test
```

## 开源协议

基于 [MIT License](./LICENSE) 开源。
