> [!NOTE]
> **已归档（v1 历史计划）**：本文记录 v1 Stage 1A/1B 实施计划（已完结，目标包已在 v2 移除）。当前活跃基座规范请查阅 [SPEC.md](../SPEC.md) 与 [architecture.md](../architecture.md)。

# 工作台基座 · 超薄重构与单机多会话/多 Harness 一期实施计划（SSOT）

> **日期**：2026-12-06（2026-12-07 同步进度）  
> **计划状态**：定稿 · **Slice 1 已验收完成（2026-12-06）**；按 [TODO.md](../../TODO.md) 排期先完成 Phase A（对比台 P0 止血 `RT-04`/`05`/`06`），随后依次推进 Slice 2–4（一期聚焦单机多会话与多 Harness 交流，手机端另开会话专研，终局将 2.1 内核底座替换为 Rust Sidecar）  
> **总规范入口**：[SPEC.md](../SPEC.md) · **实时台账**：[TODO.md](../../TODO.md)  
> **架构 SSOT**：[workbench-atom-canvas-spec.md](./workbench-atom-canvas-spec.md)（v3.2）  
> **设计宪法**：[DESIGN.md](../DESIGN.md)  
> **宿主缺陷基线**：[host-workbench-baseline.md](./host-workbench-baseline.md)

---

## 1. 阶段 0 硬边界核实与已否决方案（防走回头路）

### 1.1 仓库与本机 DSH `v0.2.2-rc.5` 源码实证核实
- **可复用底座资产（Slice 1 已完成纯化）**：
  - `packages/kernel`：`server.ts`、`plugin-manager.ts`、`workbench.ts`、`storage.ts`、`logger.ts`（`comp-logger`）、`cli-runner.ts`（`comp-proc-runner`），并已在 Slice 1 补齐 `auth-pairing.ts` 与 `sync-log.ts`。
  - `packages/dsh-bridge`：DSH 宿主进程内胶水与原生代理（`comp-bridge-dsh` + Slice 2 即将拆出的 `comp-dsh-host-proxy`，永不迁 Rust；原 `RT-01`–`RT-03`、`RT-10`、`RT-14`、`RT-15`、`RT-31`、`RT-32` 已在 Slice 1 修复）。
  - `plugins/harness-compare`：已具备只读隔离 worktree 与结果对比能力，后续在 Slice 4 封装为按需视图组件 `comp-compare`。
- **Slice 1 已完成物理删除的存量**：
  - 5 个旧后台页 + 旧主页：`packages/web/src/views/{DashboardView,PluginsView,LogsView,StorageView,SettingsView,CollabWorkbenchView}.vue`；
  - 2 个示例插件：`plugins/demo-hello`、`plugins/system-monitor`；
  - 废弃适配器：`packages/kernel/src/adapters/workbuddy-mcp.ts`。
- **Slice 1 已完成解耦迁出内核的模块（归入默认禁用的 `plugins/collab-legacy`）**：
  - `collab.ts`、`mcp-server.ts`、`acp.ts`、`lan-memory-bridge.ts`。
- **随 Slice 1 瘦身自动消解与收敛的历史缺陷**：
  - `RT-09`（旧 `CollabWorkbenchView` 缺常态重启按钮）与 `RT-26`（780px 5 页签溢出）随旧后台壳清零已消解；
  - DSH 主对话交互拍板走 **路线 A（DSH 原生 React Slots）**，`packages/web` 已收敛为极简独立按需视图容器（`StandbyHomeView.vue` / `PluginPendingView.vue`），`RT-11`–`RT-13`、`RT-16` 已在 Slice 1 同步修复。
- **本机 DSH `v0.2.2-rc.5`（`D:\DEEPSEEK_HARNESS_V0.2\resources\app.asar`）一手源码实证**：
  - **内置运行时**：已随包内置 Node `24.21.0`、pnpm `11.28.5`；desktop profile 已启用 `@deepseek-ai/dsh-experimental-voice-input-bundle`（离线 `SenseVoice`）与 `@deepseek-ai/dsh-experimental-forge-bundle`（含 `dsh-experimental-worktree`）。
  - **前端对话区可用 React Slots**：实证存在 `conversation.input.dock`、`conversation.input.permission`、`conversation.input.activity`（语音）、`conversation.chat.turnTail`（回合尾卡）、`conversation.chat.node`、`sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`、`shell.overlay`、`settings.section`、`sidebar.panellist` + `main`。
  - **后端 Cordis 服务边界**：
    - 必需 4 服务：`['sessionController', 'sessions', 'workspaceRegistry', 'tools']`（存在于 DSH 宿主进程内存，独立内核子进程不可直接注入）；
    - 可选 3 服务：`['permissionPresets', 'worktrees', 'approval']`——其中 `ctx.permissionPresets` 提供 `current(session)` / `set(session, name)` 按会话持久化权限，`ctx.worktrees` 为 experimental 可选服务且仅面向 DSH 内部会话（外部 CLI 或未开启时须由 `comp-sandbox` 原生 `git worktree add` 兜底）；
    - 吸收 `Flock` 实证模式：`create` 参数 `workspaceId` / `cwd` 严格互斥、`mode: 'queue'` + 防抖、`text-delta` + `frame.type === 'end'`、`approval/request` & `user-questions/request` 无条件 `await next()` 透传。

### 1.2 已否决方案（严禁回退）
1. **否决依赖本机 `flockd` 半成品作为运行底座**：仅吸收其 DSH 原生接入与防抖排队模式，不在生产链路强绑 `flockd`。
2. **否决本机回环裸奔免鉴权**：内核可驱动代码执行 Harness，一期必须强校验一次性启动 Token + `Origin` 白名单 + `Sec-Fetch-Site`，阻断跨站 WS 劫持 RCE。
3. **否决在主对话内塞 iframe、重造第二层管理后台、外观选择、第二套主输入框或平行审批/语音**：DSH 对话内挂载走原生 React Slots，外观 100% 跟随 DSH。
4. **否决把纯子进程 L2 伪装为 OS 级硬隔离**：诚实界定 L2 为协议/Hook 层（`PreToolUse` / MCP）防误操作拦截，对抗级隔离归属 L3。
5. **否决现阶段放弃现有 Node 仓库直接从零用 Rust 重写**：先按固定本地 Wire Protocol 与领域无关底座契约跑通闭环，稳定后仅将 2.1 底座平滑替换为 Rust Sidecar。

---

## 2. 不可裁剪 Constraints

1. **两物理进程边界清晰**：DSH 宿主进程运行 `comp-bridge-dsh` + `comp-dsh-host-proxy`（唯一能注入 DSH 内存服务的模块）；独立内核进程仅通过强鉴权 `HostBridgeProtocol` 调用宿主侧代理，禁止跨进程注入幻觉。
2. **领域无关超薄内核底座（Opaque Payload + 流式不落盘）**：2.1 底座（`comp-transport`、`comp-sync-log`、`comp-auth-pairing`、`comp-storage`、`comp-logger`、`comp-proc-runner`）严禁耦合业务协议；`comp-sync-log` 提供 `channelId` 级 `expectedChannelSeq` CAS 与 `idempotencyKey` 唯一防重，高频 `text-delta` 仅走 Ephemeral WS 严禁落盘 SQLite。
3. **一期即强制本机强鉴权 + 宿主 P0 安全停机基线**：内核启动生成 256-bit 随机 Token 经 IPC 传给 `dsh-bridge`（严禁入 URL Query），全量 HTTP/WS 校验 Token + `Origin` + `Sec-Fetch-Site`；同步修补 `RT-01`–`RT-03`、`RT-10`、`RT-14`、`RT-15`、`RT-31`、`RT-32`。
4. **分级隔离与可落地沙箱（`comp-sandbox`）**：L1 独立 Session + Git Worktree（`wb/<sessionId>` 前缀、依赖复用/`setupCommand`、启动期孤儿清理）或带默认忽略清单的非 Git 副本 + 独立端口变量；L2 接入外部 CLI 必须经同步阻断 Hook/MCP 回流 `comp-approval-gate` 并回写 `respondApproval`。
5. **三层权限代数闭环与防静默提权（`comp-permission`）**：区分 `globalDefault` 继承与人类 `SessionPermissionGrant` 显式提权（不被全局默认倒锁），AI 生成步骤恒受 `min(sessionCeiling, step.permission)` 钳制；严格对齐跨端权限能力矩阵。
6. **DSH 原生 React Slots 零双壳融合**：主对话内全部挂载原生 React Slots（`conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab` / `shell.overlay`、`settings.section`），外观 100% 消费 `--dsw-alias-*`。

---

## 3. 独立可验演进切片（Stage 1A → Stage 1B 递进）

| 切片 | 目标与改动范围 | 完成后验收命令 |
| :--- | :--- | :--- |
| **Slice 1 · 存量清零、底座纯化、强鉴权契约与宿主 P0 加固 ✅ 已完成（2026-12-06）** | ① 物理删除 5 个旧后台页、旧 `CollabWorkbenchView.vue`、`demo-hello`、`system-monitor` 与 `workbuddy-mcp.ts`（同步更新 `workbench.yml`、路由与测试），将 `packages/web` 收敛为极简独立视图容器；<br>② 将 `collab.ts`、`mcp-server.ts`、`acp.ts`、`lan-memory-bridge.ts` 从 `packages/kernel` 解耦迁出至默认禁用的 `plugins/collab-legacy`，落地 2.1 底座（`auth-pairing.ts`、`sync-log.ts`、`Ephemeral WS` 分流）；<br>③ 在 `packages/shared/src/contracts.ts` 定死 Spec v3.2 全部契约；<br>④ 修复 `host-workbench-baseline.md` 15 项缺陷（`RT-01`–`03`、`10`–`16`、`31`–`33` 及消解 `RT-09`/`26`）。 | `pnpm run typecheck; pnpm run build; .\node_modules\.bin\vitest.cmd run packages/kernel/test/batch3-host.spec.ts` |
| **Slice 2（Stage 1A）· 纯 DSH 跨进程代理与多会话隔离接力闭环 ✅ 已完成（2026-12-09）** | ① 在 `packages/dsh-bridge` 拆分超长 `index.js`（943 行 → `245` 行）并实现宿主侧 `comp-dsh-host-proxy`（注入 4 必需服务 + 可选 `permissionPresets`/`worktrees`/`approval`/`sessionData`，严格遵循 `create` 互斥、`mode: 'queue'`、`text-delta` + `frame.type === 'end'`、`approval/request` & `user-questions/request` 无条件 `next()`），并通过强鉴权 `HostBridgeProtocol` 对接内核侧 `comp-adapter-dsh`；<br>② 实现 6 个一期核心组件：`comp-session-router`（`turnId` 追踪与 Busy-Aware 空闲防抖队列）、`comp-sandbox`（L1 Git Worktree 含依赖复用与孤儿 GC / 受控忽略清单的非 Git 副本）、`comp-permission`（显式授权公式 + 防 AI 静默提权钳制 + 能力矩阵映射）、`comp-harness-profile`（纯声明元数据）、`comp-handoff`（白名单传递与 `<gitCommonDir>/info/exclude` 忽略目录）与 `comp-rule-pack`（YAML 声明校验）；<br>③ 跑通纯 DSH 单机多会话隔离接力端到端闭环并冻结 `HostBridgeProtocol` 与 `HarnessAdapter`。 | `pnpm run typecheck; .\node_modules\.bin\vitest.cmd run packages/kernel/test/dsh-relay.spec.ts` |
| **Slice 3（Stage 1B）· 接入首个外部 CLI（Claude Code）与同步审批闭环 ✅ 已完成（2026-12-09）** | ① **阶段 0 前置实证（D-04）**：已实测本机 `claude.exe 2.1.336` `PreToolUse` Hook stdin/stdout JSON 同步阻断协议通过（无需退回 `--permission-prompt-tool` MCP），并实证 `-p` 须关闭 stdin 防 3s 等待；<br>② 基于 Slice 2 冻结契约实现 `comp-adapter-claude`（`--session-id`/`--resume` 会话恢复、L2 权限矩阵 `readonly`/`ask`/`auto`、`PreToolUse` 独立回环桥接、`respondApproval` 回写、原生 SVG 图标/头像色 `#C15F3C`）；<br>③ 实现 `comp-approval-gate` 与 `sandbox-merge.ts`（承接外部 CLI L2 越界同步审批与 Worktree 合并确认，调用 `comp-sync-log` `idempotencyKey` 防并发重复裁决与重复合并）；<br>④ 跑通「DSH 只读出方案 → Claude Code 在独立 Git Worktree 编码跑单测（含 `node_modules` 联接复用与 L2 越界拦截）→ DSH Worktree Review 审阅合并」单机双端闭环。 | `pnpm run typecheck; .\node_modules\.bin\vitest.cmd run packages/kernel/test/cross-harness.spec.ts` |
| **Slice 4 · DSH 原生 React Slots 融合与全仓验收 ✅ 已完成（2026-12-10）** | ① **阶段 1 轻前置**：已输出并经人类确认 4 处 DSH 原生 Slots 的 `≤15 行 ASCII 线框 + 关键状态表`；<br>② 落地内核侧 `comp-slot-gateway`（`/api/slots/*`）与宿主侧 `packages/dsh-bridge/bridge-api.js`（`/workbench-bridge/slots/*` CSRF + 256-bit Token 宿主内代签），并在 `packages/dsh-bridge/client.js`（748 行）挂载兼容 React 19、`ui-slots` 隔离与 `['uiSession', 'uiSession.sessionStatus']` 的 4 处 DSH 原生 React Slots（`conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab` / `shell.overlay`、`settings.section`），100% 消费 `--dsw-alias-*`，绝不塞主对话 iframe、不造第二套输入框、不碰原生 `SenseVoice` 麦克风；<br>③ 在 `manifests.ts` 建档 `comp-compare`（动态探测并按需唤醒 `harness-compare` 独立视图）；<br>④ 补齐 `packages/kernel/test/dsh-slots.spec.ts` 并通过全仓验收。 | `pnpm run typecheck; pnpm run build; pnpm run test` |
