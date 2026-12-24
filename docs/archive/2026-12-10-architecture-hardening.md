> [!NOTE]
> **已归档（v1 历史计划）**：本文记录 v1 M6 架构加固台账（目标包已在 v2 移除）。当前活跃基座规范请查阅 [SPEC.md](../SPEC.md) 与 [architecture.md](../architecture.md)。

# 2026-12-10 架构确定性审计与防呆加固计划（M6 Governance & Poka-Yoke）

> **状态**：✅ M6 架构防呆加固（基线快照 + `AH-01` ~ `AH-05`）已全部落地并通过全量门禁验证  
> **关联总纲**：[docs/SPEC.md](../SPEC.md) · [docs/architecture.md](../architecture.md) · [TODO.md](../../TODO.md)  
> **核心原则**：遵循「信任倒金字塔」（L1 代码/类型结构防呆 → L2 确定性静态门禁 → L3 运行时实证 → L4 极简文档），把架构约束从文字规范转化为编译期错误与自动化门禁。

---

## 1. 现状实证基线（2026-12-10 审计与止血）

- **测试确定性止血（✅ 已完成 · Commit `3128eb0`）**：
  - **根因**：仓库原缺失根级 `vitest.config.ts`，无参执行 `pnpm run test` 默认 `testTimeout=5000ms` 且在 Windows 上同时拉起 17 个 worker 争抢 Chromium / Git Worktree / `dsh` & `claude.exe` 子进程，导致 8 项测试假超时。
  - **防呆落地**：新增 [vitest.config.ts](../../vitest.config.ts)（`maxWorkers: 4`、`testTimeout: 30_000`、`hookTimeout: 30_000`），实测无参 `pnpm run test` 全绿，并提交 M0–M5 Git 基线快照 `3128eb0`。

---

## 2. 信任倒金字塔分级隐患台账与加固交付回执

| 编号 | 倒金字塔层级 | 根因定位（证据锚点） | 确定性防呆落地（代码 + 门禁） | 状态 |
| :---: | :---: | :--- | :--- | :---: |
| **AH-01** | **L1 协议纯洁性** | 原 `packages/shared/src/collab.ts` 与 `protocol.ts` 将已禁用插件 `collab-legacy` 的 335 行黑板/消息类型及 24 条 `collab:*` RPC 硬编码在协议叶子包；`harness-compare` 使用 `(ctx as any).get?.('collab')` | 在 [protocol.ts](../../packages/shared/src/protocol.ts) 建立支持声明合并的 `WorkbenchRpcRegistry` / `WorkbenchStateRegistry`（仅留 `sys:*` / `sync:*`）；将 `collab` 契约迁回 [plugins/collab-legacy/src/contracts.ts](../../plugins/collab-legacy/src/contracts.ts) 并物理删除 `packages/shared/src/collab.ts`；消除 `(ctx as any)` | ✅ 已完成 (`a30c15e`) |
| **AH-02** | **L2 确定性门禁** | `.devflow/config.json` `gates.lint: null` 且仓库内无自包含检查脚本；`packages/kernel` 内部 `services/`（2.1 底座）与 `components/`、`adapters/` 缺防反向导入锁；`comp-slot-gateway` 清单已发生 3 处 `Service.inject` 漏声明漂移 | 落地零外部依赖 [scripts/check-arch.mjs](../../scripts/check-arch.mjs)（`pnpm run check:arch` + 集成至 [arch-poka-yoke.spec.ts](../../packages/kernel/test/arch-poka-yoke.spec.ts)），强制校验：① 8 条跨包 `archRules`；② 内核 `services/` 禁反向依赖 `components/`、`adapters/`；③ `STAGE1_COMPONENT_MANIFESTS` ↔ `Service.inject` 对齐（修复 `comp-slot-gateway` `rulePack`/`handoff`/`syncLog`）；④ 全包 `typecheck` 脚本覆盖；⑤ 单一 `safeJoin` SSOT 与 `client-sdk` 零 `any`；⑥ `maxFileLines <= 800` 棘轮预算 | ✅ 已完成 (`878211e`) |
| **AH-03** | **L1 跨进程类型覆盖** | 原 `packages/dsh-bridge`（~2,700 行 JS）无 `tsconfig.json` 与 `typecheck`，手写 `HostBridgeProtocol` 帧不受编译期约束（首次接入即检出 `createHostBridgeTunnel` 参数签名不一致与 `bridge-api.js` 恒真条件） | 新增 [packages/dsh-bridge/tsconfig.json](../../packages/dsh-bridge/tsconfig.json)（`allowJs` + `checkJs` + `noEmit`）与 [ambient.d.ts](../../packages/dsh-bridge/ambient.d.ts)，在 `host-proxy.js` / `host-proxy-ws.js` 绑定 `@workbench/shared` `HostBridgeWireFrame` & `ComponentManifest` JSDoc 契约，达成全仓 100% `typecheck` 覆盖 | ✅ 已完成 (`b4b7484`) |
| **AH-04** | **L1 代码花园去重与强类型 RPC** | ① 路径围栏 `safeJoin` 在 `sandbox-paths.ts` 与 `isolation-paths.ts` 克隆两份且 `isWithinPath` `resolve()` 已分叉；② `client-sdk` `rpc()` 回退 `Promise<any>`，`harness-compare` `server/types.ts`（608 行）与 `client/types.ts`（503 行）复制 ~500 行 DTO 并隐藏了 `hc:memory.commitSummary` 等返回类型错位 | ① 唯一路径围栏收口至 [fs-fence.ts](../../packages/kernel/src/services/fs-fence.ts) 并由内核与插件统一导入；② 升级 `client-sdk` 与 `kernel` `rpc()` 消费 `WorkbenchRpcRegistry`（未知方法回退 `unknown` 而非 `any`）；③ 抽离 [shared/types.ts](../../plugins/harness-compare/src/shared/types.ts) 与 [shared/rpc.ts](../../plugins/harness-compare/src/shared/rpc.ts)，服务端 `server/types.ts` 降至 116 行、客户端 `client/types.ts` 降至 19 行，24 条 `hc:*` RPC 双端零强转全量对齐 | ✅ 已完成 |
| **AH-05** | **L3 运行时状态同步** | `packages/dsh-bridge/client.js` 采用 `3s/10s` `setTimeout` HTTP 轮询 `/workbench-bridge/slots/state`；`PluginPendingView.vue` 采用 `1800ms/4000ms` 猜测计时器 | ① 内核 [slot-gateway.ts](../../packages/kernel/src/components/slot-gateway.ts) + [slot-gateway-routes.ts](../../packages/kernel/src/components/slot-gateway-routes.ts) 暴露强鉴权 SSE `GET /api/slots/events`（合并 `syncLog`/`onEphemeral`/`hostBridge` 状态变更推流，停机/断连自动关闭）；② [bridge-api.js](../../packages/dsh-bridge/bridge-api.js) 放行 `slots/events` 无超时流式透传并保留 `X-Workbench-Bridge: 1` CSRF 校验与客户端断连清理；③ [client.js](../../packages/dsh-bridge/client.js) 改用 `fetch()` 流式读 SSE + 指数退避重连与唤醒恢复（零 `3s/10s` 轮询）；④ `client-sdk` 暴露 `entrySyncReady` / `mountingEntries`，[PluginPendingView.vue](../../packages/web/src/views/PluginPendingView.vue) 与 [plugin-pending-state.ts](../../packages/web/src/views/plugin-pending-state.ts) 收敛为零计时器确定性就绪状态机 | ✅ 已完成 |

---

## 3. 全量验证门禁

```powershell
pnpm run check:arch
pnpm run typecheck
pnpm run build
pnpm run test
```
