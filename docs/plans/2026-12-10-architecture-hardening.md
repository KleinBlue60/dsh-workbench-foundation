# 2026-12-10 架构确定性审计与防呆加固计划（M6 Governance & Poka-Yoke）

> **状态**：进行中（已落盘基线快照 `3128eb0`，正推进 `AH-01` ~ `AH-04`）  
> **关联总纲**：[docs/SPEC.md](../SPEC.md) · [docs/architecture.md](../architecture.md) · [TODO.md](../../TODO.md)  
> **核心原则**：遵循「信任倒金字塔」（L1 代码/类型结构防呆 → L2 确定性静态门禁 → L3 运行时实证 → L4 极简文档），把架构约束从文字规范转化为编译期错误与自动化门禁。

---

## 1. 现状实证基线（2026-12-10 审计快照）

- **测试确定性止血（已完成 · Commit `3128eb0`）**：
  - **根因**：仓库原缺失根级 `vitest.config.ts`，无参执行 `pnpm run test` 默认 `testTimeout=5000ms` 且在 Windows 上同时拉起 17 个 worker 争抢 Chromium / Git Worktree / `dsh` & `claude.exe` 子进程，导致 8 项测试假超时。
  - **防呆落地**：新增 [vitest.config.ts](../../vitest.config.ts)（`maxWorkers: 4`、`testTimeout: 30_000`、`hookTimeout: 30_000`），实测无参 `pnpm run test` **17/17 套件（67/67 用例）22.7s 全绿**，并已提交 M0–M5 Git 基线快照 `3128eb0`。

---

## 2. 信任倒金字塔分级隐患台账与加固切片

| 编号 | 倒金字塔层级 | 根因定位（证据锚点） | 确定性防呆方案 | 状态 |
| :---: | :---: | :--- | :--- | :---: |
| **AH-01** | **L1 协议纯洁性** | `packages/shared/src/collab.ts` 与 `protocol.ts` 将已禁用插件 `collab-legacy` 的 335 行黑板/消息类型及 24 条 `collab:*` RPC 硬编码在协议叶子包；`harness-compare` 使用 `(ctx as any).get?.('collab')` | 在 `@workbench/shared` 建立支持声明合并的 `WorkbenchRpcRegistry` / `WorkbenchStateRegistry`（仅留 `sys:*` / `sync:*`）；将 `collab` 契约迁回 `plugins/collab-legacy/src/contracts.ts` 并删除 `packages/shared/src/collab.ts`；消除 `(ctx as any)` | 🔄 进行中 |
| **AH-02** | **L2 确定性门禁** | `.devflow/config.json` 虽声明 8 条 `archRules` 与 `maxFileLines: 800`，但 `gates.lint: null` 且仓库内无自包含检查脚本；同时 `packages/kernel` 内部 `services/`（2.1 底座）与 `components/`、`adapters/`（2.3/2.4 上层）缺少防反向导入锁，`ComponentManifest` 与 `Service.inject` 缺少一致性自检 | 落地零外部依赖的 `scripts/check-arch.mjs` 并接入根 `package.json` `pnpm run check:arch`，强制校验：① 8 条跨包 `archRules`；② 内核 `services/` 禁反向依赖 `components/`、`adapters/`（除 `host-bridge` 类型外）；③ `STAGE1_COMPONENT_MANIFESTS` `requires` 与 Cordis `Service.inject` 对齐；④ 零 `@ts-ignore`/`@ts-expect-error`；⑤ 新增源码 `<= 800` 行预算 | ⏳ 待执行 |
| **AH-03** | **L1 跨进程类型覆盖** | `pnpm run typecheck` 仅覆盖 `7 of 8` 包，`packages/dsh-bridge`（~2,700 行 JS）无 `tsconfig.json` 与 `typecheck`，手写 `HostBridgeProtocol` 帧不受编译期约束 | 新增 `packages/dsh-bridge/tsconfig.json`（`allowJs` + `checkJs` + `noEmit`）与 `typecheck` 脚本，为 `host-proxy.js` / `host-proxy-ws.js` 等绑定 `@workbench/shared` JSDoc 协议契约，达成全仓 `8/8` 类型检查覆盖 | ⏳ 待执行 |
| **AH-04** | **L1 代码花园去重与强类型 RPC** | ① 安全关键路径围栏 `safeJoin` 在 `packages/kernel/src/components/sandbox-paths.ts` 与 `plugins/harness-compare/src/server/isolation-paths.ts` 各写一份且 `isWithinPath` `resolve()` 行为已分叉；② `client-sdk` `rpc()` 对插件方法回退 `Promise<any>`，`harness-compare` `server/types.ts`（608 行）与 `client/types.ts`（503 行）手工复制近 500 行 DTO | ① 将唯一权威路径围栏收敛至 `@workbench/kernel`（`fs-fence.ts`）供内核沙箱与插件服务端统一复用；② 升级 `client-sdk` 与 `kernel` `rpc()` 消费 `WorkbenchRpcRegistry`（未知方法回退 `unknown` 而非 `any`），抽离 `plugins/harness-compare/src/shared/{types,rpc}.ts` 消除 ~500 行重复 DTO 与 `as` 强转 | ⏳ 待执行 |
| **AH-05** | **L3 运行时状态同步（后续阶段）** | `packages/dsh-bridge/client.js` 采用 `3s/10s` `setTimeout` HTTP 轮询 `/workbench-bridge/slots/state`；`PluginPendingView.vue` 采用 `1800ms/4000ms` 猜测计时器 | 记录为后续独立运行时切片：升级 `SlotGateway` + `bridge-api` SSE/事件推送，以及 `client-sdk` `entry:sync` 首帧确定性就绪状态机 | 📋 已建档 |

---

## 3. 验证门禁命令

每个切片合入前必须实跑通过：

```powershell
pnpm run check:arch
pnpm run typecheck
pnpm run build
pnpm run test
```
