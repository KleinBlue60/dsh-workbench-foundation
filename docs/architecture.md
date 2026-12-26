# Workbench Foundation v2 — 架构宪章

> **基准**：`2026-12-15` 重构定稿（取代 v1 平行微内核架构；v1 历史快照位于 Git Tag `archive/v1-stage1`）。  
> **上游依据**：[SPEC.md](./SPEC.md) · [interfaces.md](./interfaces.md)

---

## 1. 技术栈与运行基线

| 维度 | 基线规格 | 说明 |
| :--- | :--- | :--- |
| **运行时与包管理** | Node.js `>= 22.0.0`（兼容 DSH `0.3.0-rc.1` / `0.4.0-alpha.1` 内置 Node `24.x`）、pnpm `>= 9.0.0` | 原生 ESM（`"type": "module"`），Monorepo Workspace（`packages/*`、`nodes/*`、`plugins/*`） |
| **语言与类型检查** | TypeScript `5.7+` | 严格模式 + `verbatimModuleSyntax`，全仓执行 `pnpm run typecheck` |
| **宿主运行时** | DeepSeek Harness `0.3.0-rc.1+` / `0.4.0-alpha.1+`（Cordis v4） | `dsh-gateway` 作为零外部 `dependencies` 的单文件 Bundle 挂载于 DSH 宿主 |
| **测试框架** | Vitest `3+` + Python `3.12`（跨语言 E2E） | 覆盖协议单测、Node SDK、真实 `stdio` 子进程与真实 Python WS 节点 |

---

## 2. Workspace 包职责与单向依赖规则

```text
packages/protocol (零依赖叶子包，无 node:* / 无 DSH / 无传输库)
       ^
       ├────────── packages/node-sdk (DeviceNode + StdioTransport + WsClientTransport)
       │                  ^
       │                  └── nodes/android-adb (真实 Android 手机 ADB 原子节点)
       ├────────── packages/transport-iroh (原生 Rust iroh 跨网加密传输与 tcp-tunnel/v1)
       │                  ^
       └────────── packages/dsh-gateway (DSH 0.3.x / 0.4.x Cordis Bundle，esbuild 打包)

plugins/dsh-task-board (顶层独立任务看板插件；packages/* 与 nodes/* 对其零反向依赖)
```

| 包路径 | 包名 | 职责定位 | 硬性约束 |
| :--- | :--- | :--- | :--- |
| `packages/protocol` | `@workbench/protocol` | 零依赖协议叶子层 | 禁止导入 `@workbench/*`、`cordis`、`@deepseek-ai/*`、`ws`、`node:*`、`vue`、`react`、`hono` |
| `packages/node-sdk` | `@workbench/node-sdk` | 通用设备 / 原子节点 SDK | 禁止导入 `@workbench/dsh-gateway`、`cordis`、`@deepseek-ai/*` 或 UI 框架 |
| `packages/transport-iroh` | `@workbench/transport-iroh` | 原生 Rust `iroh` 跨网加密传输与隧道 | 供 `dsh-gateway` 与远程节点复用，禁止反向依赖 `dsh-gateway` 或 `plugins/*` |
| `packages/dsh-gateway` | `@workbench/dsh-gateway` | DSH 0.3.x / 0.4.x 插件网关 | `package.json` 必须满足 `engines.dsh: "^0.3.0-rc.1 \|\| ^0.4.0-alpha.1"` 与 `dependencies: {}`；禁止引入 `hono`、`vue`、`node:sqlite` |
| `nodes/android-adb` | `@workbench/node-android-adb` | Android ADB 真实设备原子节点 | 基于 `@workbench/node-sdk`，禁止反向依赖 `dsh-gateway` 或 `plugins/*` |
| `plugins/dsh-task-board` | `@workbench/dsh-task-board` | DSH 任务看板插件（原生事件流 + 标准 MCP/HTTP/SSE） | `package.json` 必须满足 `engines.dsh: "^0.3.0-rc.1 \|\| ^0.4.0-alpha.1"` 与 `dependencies: {}`；禁止 `packages/*`、`nodes/*` 反向依赖 |

上述规则由 [scripts/check-arch.mjs](../scripts/check-arch.mjs) 与 [.devflow/config.json](../.devflow/config.json) 强制校验（`pnpm run check:arch`），并强制单文件 `<= 800` 行及生产代码零 `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`。

---

## 3. DSH 0.3.x / 0.4.x 插件安全红线

1. **禁止顶层声明可选宿主服务**：`packages/dsh-gateway/src/index.ts` 不得导出顶层 `export const inject`，所有 `tools`、`connection`、`webServer` 均通过 `ctx.inject([...], subCtx => ...)` 懒注入并绑定至 `subCtx.effect` 可逆清理。
2. **Fail-Closed `connection.admit` 校验**：显式拒绝 `typeof admit !== 'function'`（返回 `503`）以及 `false` / `null` / `{ rejection: 401 | 403 }`（真值对象陷阱）。
3. **跨进程环境清洗与优雅回收**：`StdioNodeHost` 启动隔离原子进程前强制剔除 `DSH_*` 及各类凭据环境变量；Windows 上采用 `taskkill /PID <pid> /T /F` 兜底回收进程树。
4. **严禁 URL Query 传递 Token**：`WsGatewayServer` 与 `WsClientTransport` 对含 `?token=` 的请求一律返回 `400 TOKEN_IN_QUERY_FORBIDDEN`。
