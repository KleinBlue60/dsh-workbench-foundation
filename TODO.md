# DSH Workbench Foundation · 项目 TODO 与缺陷台账

> **更新时间**：`2026-12-12`  
> **总规范入口**：[docs/SPEC.md](./docs/SPEC.md) · **基座重构计划**：[2026-12-05-thin-workbench-foundation.md](./docs/plans/2026-12-05-thin-workbench-foundation.md) · **对比台基线**：[harness-compare-baseline.md](./docs/specs/harness-compare-baseline.md) · **健康巡检**：[2026-12-07-health.md](./.devflow/audit/2026-12-07-health.md)

---

## 里程碑总览（推进顺序：Stage I `Phase A → B → C` → Stage II–IV `Phase D1 → D2 → D3`）

| 里程碑 | 所属阶段 | 目标摘要 | 当前状态 | 验收命令 |
| :---: | :---: | :--- | :---: | :--- |
| **M0** | **基线已完成** | 基座 Slice 1、对比台 UI v2 原型终审（6 入口）、总 SPEC 与 TODO 建档 | ✅ 已完成 | `pnpm run typecheck; pnpm run build; pnpm run test` |
| **M1** | **Phase A** | 止血 `harness-compare` 3 项 P0 缺陷（`RT-04` / `RT-05` / `RT-06`） | ✅ 已完成 | `pnpm run typecheck; pnpm run build; .\node_modules\.bin\vitest.cmd run plugins/harness-compare/test/` |
| **M2** | **Phase B · Slice 2** | Stage 1A：纯 DSH 跨进程代理与单机多会话隔离接力闭环 | ✅ 已完成 | `pnpm run typecheck; .\node_modules\.bin\vitest.cmd run packages/kernel/test/dsh-relay.spec.ts` |
| **M3** | **Phase B · Slice 3** | Stage 1B：接入首个外部 CLI（Claude Code）与 L2 同步审批闭环 | ✅ 已完成 | `pnpm run typecheck; .\node_modules\.bin\vitest.cmd run packages/kernel/test/cross-harness.spec.ts` |
| **M4** | **Phase B · Slice 4** | DSH 原生 React Slots 融合、`comp-compare` 封装与全仓验收 | ✅ 已完成 | `pnpm run typecheck; pnpm run build; pnpm run test` |
| **M5** | **Phase C（已完成）** | 对比台 UI v2 源码 3 切片 + 存量 P1/P2（`RT-18`–`37`）+ `#7.6` 实证 + 原型归档 | ✅ 已完成 | `pnpm run typecheck; pnpm run build; pnpm run test` |
| **M6** | **仓库治理** | Git 初始化提交、超大文件（>800 行）渐进拆分、`collab-legacy` 退役评估 | 🔄 伴随推进 | DevFlow `archCheck` & `maxFileLines <= 800` |
| **M7** | **Stage II · Phase D1** | 脱壳独立 Harness（Self-Harness Runtime）、Rust 跨平台内核底座与移动端 | 🗓️ 另开会话 | 二期独立 Harness 立项 |
| **M8** | **Stage III · Phase D2** | `comp-adapter-device` 跨端协同、边缘无头 Daemon 与 2D 画布 `comp-canvas-view` | 🗓️ 远期规划 | 三期跨端边缘立项 |
| **M9** | **Stage IV · Phase D3** | 泛平台大模型装甲（`comp-sensor-port`/`actuator-port`、`L3-Physical` 与机器人/机器狗协同） | 🗓️ 终局远景 | 四期具身装甲立项 |

---

## M0 · 已完成基线 ✅

- [x] **基座 Slice 1（2026-12-06）**：物理清零旧 5 个后台页 / `CollabWorkbenchView.vue` / `demo-hello` / `system-monitor` / `workbuddy-mcp.ts`；将旧服务解耦至默认禁用的 [collab-legacy](./plugins/collab-legacy/package.json)；在 [contracts.ts](./packages/shared/src/contracts.ts) 落地 Spec v3.2 全部外部契约；落地 `AuthPairingService`（256-bit 启动 Token + 禁 Query Token + Origin/Sec-Fetch-Site/CSP）与 `SyncLogService`（`channelSeq` CAS + `idempotencyKey` + 流式不落盘）；关闭宿主 15 项缺陷（`RT-01`–`03`、`09`–`16`、`26`、`31`–`33`）。
- [x] **对比台 UI v2 原型终审（2026-12-07，已归档）**：[harness-compare-ui-v2.html](./docs/archive/harness-compare-ui-v2.html) 已补齐 5 种状态流、宿主 `--dsw-alias-*` 令牌与 6 入口顶栏（`RT-30`），通过无头浏览器验收并正式定稿（关闭原型缺陷 `RT-07`、`08`、`27`、`38`），UI v2 源码 3 切片完成后已归档至 `docs/archive/`。
- [x] **文档收口与建档（2026-12-07）**：建立 [docs/SPEC.md](./docs/SPEC.md) 与 `TODO.md`，归档历史红队快照至 [redteam-review-2026-12-03.md](./docs/archive/redteam-review-2026-12-03.md)，并原地校准各子规范与实施计划。

---

## M1 · Phase A：对比台 P0 止血（已完成 ✅）

> 当前 [workbench.yml](./workbench.yml) 默认启用 `@workbench/plugin-harness-compare`，优先消除越权写删与公平性失真，再进入基座主线。

- [x] **RT-04（P0）· 隔离路径围栏与子目录越权修复**
  - 文件：`plugins/harness-compare/src/server/isolation.ts`、`plugins/harness-compare/src/server/isolation-paths.ts`、`plugins/harness-compare/src/client/CompareArenaPage.vue`
  - 动作：`safeJoin` 改用 `realpathSync` + 分段 `lstatSync` 校验阻断 symlink/junction 逃逸（含悬空符号链接），`isRegularFile` 改用 `lstatSync`；`git-worktree` 子目录模式下 `parsePorcelainZ` / `collectGitChanges` / `computeFileDiff` / `applyToSource` 严格过滤 `repoSubdir` 外路径并拆解跨边界重命名，禁止写删原仓库外部文件；已在 [phase-a-p0-unit.spec.ts](./plugins/harness-compare/test/phase-a-p0-unit.spec.ts) 补齐 symlink 与子目录回写回归测试。
- [x] **RT-05（P0）· `api-harness` 工具开关如实禁用标注（已拍板 D-02）**
  - 文件：`plugins/harness-compare/src/client/components/ExperimentControlPanel.vue`、`plugins/harness-compare/src/client/CompareArenaPage.vue`、`plugins/harness-compare/src/server/runners/api-harness-tools.ts`
  - 动作：当活动列全部运行 `api-harness` 时，在 UI 显式禁用 `web` / `subagent` / `planning` 开关并标注「仅 `dsh-headless` 支持」，同时为 `mcp` 标注「仅控 `memory_*`」及说明 `api-harness` 仅控制 `memory_search` / `memory_read_detail`（`isToolAllowedByExperiment` 未知工具 fail-closed）；已在 [phase-a-p0-e2e.spec.ts](./plugins/harness-compare/test/phase-a-p0-e2e.spec.ts) 与 [phase-a-p0-unit.spec.ts](./plugins/harness-compare/test/phase-a-p0-unit.spec.ts) 补齐断言。
- [x] **RT-06（P0）· 公平参数与结构化输出降级披露**
  - 文件：`plugins/harness-compare/src/server/runners/api-harness-openai.ts`、`plugins/harness-compare/src/server/runners/api-harness-anthropic-gemini.ts`、`plugins/harness-compare/src/server/runners/dsh-headless.ts`、`plugins/harness-compare/src/server/runners/dsh-headless-patch.ts`、`plugins/harness-compare/src/server/runners/dsh-hook-plugin.ts`、`plugins/harness-compare/src/server/engine-executor.ts`、`plugins/harness-compare/src/server/telemetry.ts`、`plugins/harness-compare/src/client/components/CompareColumn.vue`、`plugins/harness-compare/src/client/components/ColumnTurnResponse.vue`、`plugins/harness-compare/src/client/components/StatsDrawer.vue`
  - 动作：Anthropic Messages 接入 `thinking`（含 `temperature` 冲突回避与回退）及原生 `output_config` `json_schema`（`json-object` 显式标为 `prompt-only` 降级）；Google Gemini 接入 `thinkingConfig`（`thinkingLevel`/`thinkingBudget`）与 400/422 降级检测；400/422 静默删除 `temperature`/`reasoning`/schema 及 DSH `supportedEfforts`/runtime hook 改写均写入 `RunMetrics.paramAdaptations` 并在 `CompareColumn.vue`、`ColumnTurnResponse.vue` 与 `StatsDrawer.vue` 以盲测安全方式显式披露；已在 [phase-a-p0-unit.spec.ts](./plugins/harness-compare/test/phase-a-p0-unit.spec.ts) 与 [phase-a-p0-e2e.spec.ts](./plugins/harness-compare/test/phase-a-p0-e2e.spec.ts) 补齐单测与端到端回归覆盖。
- **验收命令**：`pnpm run typecheck; pnpm run build; .\node_modules\.bin\vitest.cmd run plugins/harness-compare/test/`

---

## M2–M4 · Phase B：工作台基座核心主线（Slice 2 → Slice 3 → Slice 4）

### M2 · 基座 Slice 2（Stage 1A）：纯 DSH 跨进程代理与多会话隔离接力闭环（已完成 ✅）
- [x] 拆分 [packages/dsh-bridge/index.js](./packages/dsh-bridge/index.js)（原 943 行已拆为 `index.js` 245 行 + `process-tree.js` + `kernel-controller.js` + `host-proxy.js` + `host-proxy-ws.js`）并落地宿主侧 `comp-dsh-host-proxy`：注入 4 必需服务（`sessionController`/`sessions`/`workspaceRegistry`/`tools`）+ 可选服务（`permissionPresets`/`worktrees`/`approval`/`sessionData`），严格遵循 `workspaceId`/`cwd` 互斥、`mode: 'queue'`、仅提取 `text-delta`（`frame.type === 'end'` 判结束）及 `approval/request` & `user-questions/request` 无条件 `await next()` 透传。
- [x] 落地内核侧 `comp-adapter-dsh`（经强鉴权 `HostBridgeProtocol` `/host-bridge` 对接宿主侧）并冻结 `HostBridgeProtocol` 与 `HarnessAdapter`。
- [x] 实现 6 个一期核心能力组件：`comp-session-router`（`turnId` 追踪 + 空闲防抖队列 + `session-flow.ts`）、`comp-sandbox`（L1 Git Worktree 含 `node_modules` 联接与孤儿 GC / 非 Git 受控副本）、`comp-permission`（三层权限代数 + 防 AI 静默提权 + 能力矩阵映射）、`comp-harness-profile`、`comp-handoff`（`inline-summary` / `.workbench-handoff/` + `<gitCommonDir>/info/exclude`）、`comp-rule-pack`（YAML Schema 校验）。
- [x] 编写并跑通纯 DSH 单机多会话隔离接力端到端测试 [packages/kernel/test/dsh-relay.spec.ts](./packages/kernel/test/dsh-relay.spec.ts)。
- **验收命令**：`pnpm run typecheck; .\node_modules\.bin\vitest.cmd run packages/kernel/test/dsh-relay.spec.ts`

### M3 · 基座 Slice 3（Stage 1B）：接入首个外部 CLI（Claude Code）与 L2 同步审批闭环（已完成 ✅）
- [x] **阶段 0 前置实证（D-04）**：已实测本机 Claude Code CLI（`claude.exe 2.1.336`）`PreToolUse` Hook stdin/stdout JSON 协议——支持同步阻塞等待本地桥接裁决，`hookSpecificOutput.permissionDecision: 'allow' | 'deny'` 可在 `manual --permission-prompts none` 与 `bypassPermissions` 下精确放行/阻断（`plan` 模式 + `--tools Read,Glob,Grep` 硬阻断写入；`stdio: ['ignore', 'pipe', 'pipe']` 避免 `-p` 等待 stdin 3s 卡顿）。
- [x] 基于冻结 `HarnessAdapter` 实现 [comp-adapter-claude](./packages/kernel/src/adapters/claude-adapter.ts) 与 [claude-hook-bridge.ts](./packages/kernel/src/adapters/claude-hook-bridge.ts)（子进程追踪与 `--session-id`/`--resume` 会话恢复、L2 权限矩阵映射 `readonly`/`ask`/`auto`、`PreToolUse` 同步拦截桥接、`respondApproval` 回写、原生 SVG 图标与头像色 `#C15F3C`；诚实界定 L2 为协议/Hook 层尽力而为拦截）。
- [x] 实现 [comp-approval-gate](./packages/kernel/src/components/approval-gate.ts) 与 [sandbox-merge.ts](./packages/kernel/src/components/sandbox-merge.ts)（承接外部 CLI L2 越界同步审批与 Worktree 合并确认，调用 `comp-sync-log` `idempotencyKey` 防并发重复裁决与重复合并，支持 `DeclarativeFlowStep.requiresMergeReview`）。
- [x] 编写并跑通「DSH 只读出方案 → Claude Code 在独立 Git Worktree 编码跑单测（含 `node_modules` 联接复用与 L2 越界 `PreToolUse` 拦截）→ DSH Worktree Review 审阅合并」单机双端闭环（[packages/kernel/test/cross-harness.spec.ts](./packages/kernel/test/cross-harness.spec.ts)）。
- **验收命令**：`pnpm run typecheck; .\node_modules\.bin\vitest.cmd run packages/kernel/test/cross-harness.spec.ts`

### M4 · 基座 Slice 4：DSH 原生 React Slots 融合与全仓验收（已完成 ✅）
- [x] **阶段 1 轻前置**：已补齐 4 处 DSH 原生 Slots 的 `≤15 行 ASCII 线框 + 关键状态表` 并经人类确认（方案 1A 宿主侧代理转发 + 方案 2A `comp-compare` 清单建档与按需唤醒）。
- [x] 落地内核侧 [slot-gateway.ts](./packages/kernel/src/components/slot-gateway.ts)（拆出 `slot-gateway-types.ts` 与 `slot-gateway-routes.ts`）、宿主侧同源受控代理 [bridge-api.js](./packages/dsh-bridge/bridge-api.js)（保留 256-bit `launchToken` 在宿主进程内、强制 `X-Workbench-Bridge: 1` + `Origin`/`Sec-Fetch-Site` CSRF 与可选 `connection.admit` 校验），并在 [packages/dsh-bridge/client.js](./packages/dsh-bridge/client.js)（748 行）挂载轻 React 原生 Slots：`conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab` / `.title` / `shell.overlay`（`comp-step-chain` 与 `comp-session-drawer`）、`settings.section`；显式注入 `['uiSession', 'uiSession.sessionStatus']`（并兼容 `0.2.2-rc.5` `uiSession`）、100% 消费 `--dsw-alias-*`，零主对话 iframe 与零麦克风改写。
- [x] 在 [manifests.ts](./packages/kernel/src/components/manifests.ts) 注册 `comp-slot-gateway` / `comp-step-chain` / `comp-session-drawer` / `comp-compare`，按需复用 `harness-compare` 独立视图，并补齐 [packages/kernel/test/dsh-slots.spec.ts](./packages/kernel/test/dsh-slots.spec.ts) 执行全仓验收。
- **验收命令**：`pnpm run typecheck; pnpm run build; pnpm run test`

---

## M5 · Phase C：对比台 UI v2 源码实施、存量 P1/P2 与宿主收尾

> 注：原对比台 `Slice 0（RT-09 / RT-26）` 已在基座 Slice 1 随旧首页与旧后台页清零消解，本阶段直接从 UI v2 Slice 1 起步。

### C1 · UI v2 源码三切片（`RT-24` / `RT-25` / `RT-28` / `RT-29` / `RT-30` — 已全部完成 ✅）
- [x] **UI v2 Slice 1 · 实验设置右侧抽屉化**：`ExperimentControlPanel.vue`（730 行，拆出 `useExperimentPanelState.ts` 297 行）复用宿主 `--dsw-alias-*`/`.dsh-*` 原语并合入引擎/隔离/`cwd`；`CompareTopBar.vue` 移出上述控件与 `cwdInputRef`；`CompareArenaPage.vue` 接入抽屉互斥、全视口遮罩、`role="dialog" aria-modal="true"`、`Escape` 逐层关闭（含 `v-show` 下显式 `flushPendingEdits()`）；`StatsDrawer` 在 `<=1120px` / 嵌入态切为全视口遮罩抽屉避让发送区；同步迁移 `batch2-regressions.spec.ts`（Slice 1 对应项）与 `phase-a-p0-e2e.spec.ts` 至稳定 `data-testid`，并新增 `ui-v2-slice1.spec.ts` 实测闭环（关闭 `RT-29` 及 `RT-24/25/28` Slice 1 对应项）。
- [x] **UI v2 Slice 2 · 顶栏极致瘦身（6 入口方案 `RT-30`）**：`CompareTopBar.vue`（521 行）收敛为 6 个主入口（`历史`、`新对比`、`实验设置`、`+ 栏 (N)`、`统计`、`更多 ▾`，无痕/盲测态左侧附轻徽标，移除 `↗` 箭头），盲测/渠道管理/无痕切换/记忆/同步滚动/步骤过滤与导出收纳进 `更多 ▾`（`CompareArenaPage.vue` 联动关闭与焦点回归至 `更多`）；`ProviderManagerModal.vue`（`<=820px`）、`ExperimentControlPanel.vue`、`StatsVerdictTab.vue` 保障 780px 抽屉/弹窗长表单单列无截断；同步迁移 `batch1-regressions.spec.ts`、`batch2-regressions.spec.ts`、`phase-a-p0-e2e.spec.ts` 与 `ui-v2-slice1.spec.ts` 至稳定 `data-testid` 与 `更多` 菜单路径，并新增 `ui-v2-slice2.spec.ts` 实测闭环（关闭 `RT-30` 及 `RT-24/25` Slice 2 对应项）。
- [x] **UI v2 Slice 3 · 对话极简风对比栏与原型归档**：`CompareColumn.vue` 栏头收敛为 1 行极简布局（移除 `.hc-col-meta` 次级行，保留模型下拉/盲测标签、`栏 A/B` 重复模型微标、Token/耗时与状态微标 `hc-col-status-badge`、`hc-col-param-adapt-badge` 及中止/覆写/删栏操作），`ColumnTurnResponse.vue` 将工具调用默认折叠为 1 行摘要胶囊 `hc-tool-capsule`（点击展开入参与结果明细），`CompareArenaPage.vue` / `CompareComposer.vue` 保障 780px 3–4 栏横向弹性滚动不折行裁切且不与输入区重叠、接入 `ColumnOverrideBox.vue` `Escape` 逐层关闭（含未失焦 `systemPrompt` 草稿落盘与焦点回归），次要信息切至 `--dsw-alias-text-secondary`；迁移 `batch2-regressions.spec.ts` 剩余栏头/流式/覆写选择器至稳定 `data-testid`，新增 `ui-v2-slice3.spec.ts` 实测闭环（关闭 `RT-24`、`RT-25`、`RT-28`）；已将终审原型归档至 [harness-compare-ui-v2.html](./docs/archive/harness-compare-ui-v2.html)。

### C2 · 存量 P1 / P2 缺陷与宿主收尾（已完成 ✅）
- [x] **RT-18（P1）**：`plugins/harness-compare/src/server/index.ts` `ctx.effect` cleanup 改为返回 `engine.dispose(Boolean(config.autoCleanupTempWorktrees))` Promise，停用/停机等待异步 `isolation.cleanupAll()` 完成（见 `phase-c-c2-isolation.spec.ts`）。
- [x] **RT-19（P1）**：在 `FairnessConfig` 新增 `injectWorkspaceInstructions` 与 `injectRuntimeContext` 开关并在 `ExperimentControlPanel.vue` 暴露控制；`dsh-headless-patch.ts` 与 `api-harness.ts` 对齐 `AGENTS.md`（经 `safeJoin` 围栏与 64KB 上限安全加载）及运行时上下文注入策略（`tools.enabled === false` 时双引擎统一抑制，见 `phase-c-c2-runners.spec.ts` 与 `phase-c-c2-ui.spec.ts`）。
- [x] **RT-20（P1）**：盲测开启时在 `CompareColumn.vue` 禁用单栏参数覆写按钮（`:disabled="blindMode"`）、强制关闭已打开的 `.hc-override-box` 并 flush 草稿，同时置空 `availableReasoningEfforts` 防能力枚举泄露（见 `phase-c-c2-ui.spec.ts`）。
- [x] **RT-21（P1）**：提取共享纯函数 `client/utils/run-helpers.ts`（`buildIsolationRunsByColumn`、`getLatestRunsForTurn`），在 `StatsDrawer.vue`、`StatsVerdictTab.vue`、`DiffModal.vue`、`useArenaController.ts` 与 `useArenaSecondaryActions.ts` 按栏位保留最近一次含 `diffSummary` 的 run，单栏定向追问后未参评栏位仍可查看 Diff 与应用改动（见 `phase-c-c2-ui.spec.ts`）。
- [x] **RT-22（P1）**：`isolation.ts` / `isolation-paths.ts` / `isolation-diff.ts` 对 `>2MB`（`MAX_COPY_BYTES`）文件补齐流式 `sha256File` 基线（含 Git `dirtyBaseline` 的 `isoBaselineHash` 防误删/回退与 `temp-copy` 的 `skippedLargeFiles`），并在 `hc:diff.workspace`、`DiffModal.vue` 与 `CompareArenaPage.vue` 应用确认框显式警示大文件（见 `phase-c-c2-isolation.spec.ts` 与 `phase-c-c2-ui.spec.ts`）。
- [x] **RT-23（P1）**：在 `phase-c-c2-runners.spec.ts` 补齐 `openai-responses` 多步工具循环与 `json_schema` 400 降级、`api-harness` 细粒度工具开关单测与 fail-closed 断言，以及无条件执行的 mock DSH CLI 全协议验证。
- [x] **RT-34（P2）**：`StatsDrawer.vue` 历史排行标签输入框补 `@compositionstart`/`@compositionend` 与 `ev.isComposing || isTagComposing || ev.keyCode === 229` 中文 IME 护栏（见 `phase-c-c2-ui.spec.ts`）。
- [x] **RT-35（P2）**：`engine.ts` `sendTurn` 增加服务端附件总数量（`<= 10`）与单附件体积（`<= 5MB`，精准校验 base64 解码字节数及 `textContent` UTF-8 字节数）校验（见 `phase-c-c2-isolation.spec.ts`）。
- [x] **RT-36（P2）**：`CompareTurn`（含 `hc_turns.experiment_json` 迁移）保留创建时 `experiment` 快照供 `retryColumnRun` 使用；`countPersistedSessions` 移除 `+ this.tempSessions.size` 仅统计持久化会话；`index.ts` 正式启用 `ctx.workbenchLogger` 记录启停日志与异常（见 `phase-c-c2-isolation.spec.ts`）。
- [x] **RT-37（P2 · 宿主）**：调整 [tokens.css](./packages/web/src/styles/tokens.css) 亮/暗 `--dsw-alias-text-muted` 与 `--dsw-alias-text-terminal-muted`（亮 `#6b6f78` / 暗 `#8c8c96`），经自动化校验全表面 WCAG AA 对比度均 `>= 4.5:1`（见 `phase-c-c2-ui.spec.ts`）。
- [x] **`#7.6`（实证项）**：已在真实本机 `dsh` CLI + mock 上游抓包实证：`tools.enabled && neutralPersona` 时 `includeRuntimeContext: true` 仅注入工作目录/只读策略/根代理协作说明，**零模型名与 provider 名称泄露**；如跨引擎盲测需屏蔽宿主词缀可通过 `RT-19` 新增的 `injectRuntimeContext` 开关关闭（见 `phase-c-c2-runners.spec.ts`）。

---

## M6 · 技术债与仓库治理（随切片渐进推进 · 详见 [2026-12-10-architecture-hardening.md](./docs/plans/2026-12-10-architecture-hardening.md)）

- [x] **Git 基线提交与测试运行器确定性基线（`3128eb0`）**：新增根级 [vitest.config.ts](./vitest.config.ts)（`maxWorkers: 4` / `30s` 超时）修复无参 `pnpm run test` Windows 17-worker 并发争用假超时（实测 `17/17` 套件 `67/67` 用例全绿），并将已验收的 M0–M5 成果、`.devflow/` 与文档体系落盘为干净 Git 基线快照。
- [x] **架构确定性防呆加固（`AH-01` ~ `AH-05` 已全部落地验收）**：
  - [x] `AH-01`（`a30c15e`）：剥离 `@workbench/shared` 中的 `collab-legacy` 领域类型与 `collab:*` RPC（迁入 [plugins/collab-legacy/src/contracts.ts](./plugins/collab-legacy/src/contracts.ts)），建立支持声明合并的 `WorkbenchRpcRegistry` / `WorkbenchStateRegistry` 并消除 `(ctx as any)`；
  - [x] `AH-02`（`878211e`）：落地仓库自包含 `pnpm run check:arch`（[scripts/check-arch.mjs](./scripts/check-arch.mjs)），覆盖 8 条跨包 `archRules`、内核 `services -> components/adapters` 防反向导入、`ComponentManifest` ↔ `Service.inject` 一致性自检（修复 `comp-slot-gateway` 漏声明的 `rulePack`/`handoff`/`syncLog`）、全包 `typecheck` 脚本覆盖与源码 `<= 800` 行棘轮门禁；
  - [x] `AH-03`（`b4b7484`）：为 `packages/dsh-bridge` 补齐 [tsconfig.json](./packages/dsh-bridge/tsconfig.json)（`allowJs` + `checkJs`）与 `@workbench/shared` `HostBridgeWireFrame` / `ComponentManifest` JSDoc 契约绑定，达成全仓 100% 类型检查覆盖；
  - [x] `AH-04`：将唯一权威路径围栏 `safeJoin` 收口至 [fs-fence.ts](./packages/kernel/src/services/fs-fence.ts)（消除内核与插件克隆分叉），升级 `client-sdk` / `kernel` `rpc()` 消费 `WorkbenchRpcRegistry`（未知方法回退 `unknown` 严禁退化 `any`），并抽离 [plugins/harness-compare/src/shared/](./plugins/harness-compare/src/shared/types.ts) 消除 ~500 行双端重复 DTO（同步修正 `hc:memory.commitSummary` / `hc:isolation.applyWinner` 双端契约错位）；
  - [x] `AH-05`（运行时推送与就绪状态机）：内核 [slot-gateway-routes.ts](./packages/kernel/src/components/slot-gateway-routes.ts) 提供 `GET /api/slots/events` SSE 推送（联动 `syncLog`/`onEphemeral`/`hostBridge`/`internal/status`），[bridge-api.js](./packages/dsh-bridge/bridge-api.js) 流式透传并保持 `X-Workbench-Bridge: 1` CSRF 与断连清理，[client.js](./packages/dsh-bridge/client.js) 改用 `fetch()` 流式消费 SSE + 退避重连消除 `3s/10s` 轮询；`client-sdk` 暴露 `entrySyncReady` / `mountingEntries`，[PluginPendingView.vue](./packages/web/src/views/PluginPendingView.vue) 收敛为零计时器确定性就绪状态机（补齐 `dsh-slots-sse.spec.ts`、`plugin-pending.spec.ts` 与 `reconnect.spec.ts` 回归覆盖）。
- [x] **Stage I 发布打包与 DSH 插件接入自检工具**：新增零依赖跨平台 CLI [scripts/dsh-plugin-setup.mjs](./scripts/dsh-plugin-setup.mjs)（`verify` / `status` / `install` / `uninstall`，默认 `--dry-run` 预览、`--apply` 幂等落盘，同时兼容 DSH v0.2 `profiles/{desktop,web}` 与平铺 `cordis.patch.yml` 目录）及单元测试 [packages/kernel/test/dsh-plugin-setup.spec.ts](./packages/kernel/test/dsh-plugin-setup.spec.ts)，同步更新 [packages/dsh-bridge/README.md](./packages/dsh-bridge/README.md) 与 [README.md](./README.md) 双模式快速开始和 Stage I 人工验收清单（验收命令：`node scripts/dsh-plugin-setup.mjs verify`）。
- [ ] **超大文件渐进拆分（`.devflow/audit/2026-12-07-health.md` 12 处 `>800` 行）**：
  - [x] `packages/dsh-bridge/index.js`（943 行 → `245` 行）—— 已随 **Slice 2** 拆出 `process-tree.js` / `kernel-controller.js` / `host-proxy.js` / `host-proxy-ws.js`；
  - [x] `plugins/harness-compare` 源码 6 处与历史测试 3 处均已全部降至 `<= 800` 行：源码 `engine.ts`（1157 → `623` 行）、`isolation.ts`（838 → `651` 行，C2 拆出 `isolation-diff.ts`）、`api-harness.ts`（1997 → `493` 行）、`dsh-headless.ts`（1122 → `449` 行）、`telemetry.ts`（895 → `657` 行）、`db.ts`（1284 → `735` 行，C2 拆出 `db-schema.ts` / `db-providers.ts` / `db-leaderboard.ts`）；历史测试 `harness-compare.spec.ts`（1061 行）、`batch1-regressions.spec.ts`（1937 行）、`batch2-regressions.spec.ts`（2202 行）已拆分为 10 个模块测试 + 2 个共享 helper（均 `<= 622` 行，零删减断言），并从 [scripts/check-arch.mjs](./scripts/check-arch.mjs) `FROZEN_LEGACY_CEILINGS` 移除；
  - [ ] `plugins/collab-legacy` 2 处（`collab.ts` 2254、`collab.spec.ts` 842）—— 随退役评估处理。
- [ ] **`plugins/collab-legacy` 退役评估**：已将领域协议从 `@workbench/shared` 剥离回插件私有 `contracts.ts`；待独立 `comp-memory-lan` 接管记忆检索测试后可整包移出仓库。

---

## M7–M9 · Stage II–IV 远期演进蓝图（脱壳独立 Harness → 跨端边缘 → 具身大模型装甲）

### M7 · Stage II（Phase D1）：脱壳独立 Harness、内核 Rust 化与移动端
- [ ] **内核底座 Rust Sidecar / 独立二进制化**：待本地 Wire Protocol 与组件契约稳定后，将 2.1 无状态与持久化底座（`comp-transport`/`sync-log`/`auth-pairing`/`storage`/`logger`/`proc-runner`）整体替换为跨平台轻量 Rust 内核（覆盖 x86_64 / ARM64 / 嵌入式 Linux）。
- [ ] **自主 Self-Harness Runtime**：补齐脱离 DSH 的自主 LLM 调度、工具循环、上下文与规则编排能力（可吸收演进 `api-harness`），使工作台自成独立 Harness，同时兼容将 DSH / Claude Code / Codex 作为可选子执行器。
- [ ] **独立轻量壳与手机端专项（Android / iOS）**：交付脱离 DSH 的独立桌面/Web 壳，并基于 `Tauri Mobile`、`dsh-go`、`iroh`、`comp-auth-pairing`（局域网/公网配对）与端侧 `VoiceProvider`（`sherpa-onnx`）落地移动端。

### M8 · Stage III（Phase D2）：跨端协同与边缘无头部署
- [ ] **跨物理机多节点协同（`comp-adapter-device`）**：基于 `iroh` 与 `comp-sync-log` 实现多设备身份配对、弱网/断网增量续传与跨机任务接力。
- [ ] **无头边缘运行时（Headless Edge Daemon）**：面向树莓派、Jetson 等边缘算力板提供无 UI 轻量驻留守护进程，支持远程管控与本地自治。
- [ ] **桌面 / 平板 2D 空间画布（`comp-canvas-view`）**：大屏按需开启可视化多设备与多任务拓扑编排画布。

### M9 · Stage IV（Phase D3）：具身智能与泛平台大模型装甲
- [ ] **统一感知与执行器端口（`comp-sensor-port` / `comp-actuator-port`）**：定义标准化端口契约，桥接视觉/语音/IMU/雷达等感知流以及 ROS2 / MAVLink / CAN / GPIO / 机器人与机器狗设备 SDK。
- [ ] **物理世界安全装甲层（`L3-Physical`）**：建立独立于大模型的确定性安全控制层——运动/力矩/电子围栏硬限幅、本地毫秒级 Watchdog、无条件硬件急停 E-Stop、断网本地安全降级自治。
- [ ] **异构终端联合闭环**：跑通跨物理体协同场景（例如：手机语音下发意图 → 电脑/云端规划推理 → 机器人/机器狗在 `L3-Physical` 安全护栏内受控执行并实时回传感知事件流）。

---

## 附录：38 项红队缺陷全量对账表（`RT-01`–`RT-38` 零遗漏核对）

> 统计口径：共 **38 项**（`38` 项已关闭/消解 + `0` 项待修 = `38`）；`#7.6` 已在真实 DSH 环境通过 mock 上游抓包实证完成。详细源码定位追溯见 [redteam-review-2026-12-03.md](./docs/archive/redteam-review-2026-12-03.md)。

| 编号 | 级别 | 归属 | 当前状态 | 所在阶段 / 处理说明 |
| :--- | :---: | :--- | :---: | :--- |
| **RT-01** | P0 | 宿主 / `dsh-bridge` | ✅ 已修 | 基座 Slice 1 已补同源与 `X-Workbench-Bridge: 1` CSRF 校验 |
| **RT-02** | P0 | 宿主 / `dsh-bridge` | ✅ 已修 | 基座 Slice 1 已补 `waitHealthy()` 回收、`disposed` 与 `dispose()` 串行等待 |
| **RT-03** | P0 | 宿主 / `kernel`+`dsh-bridge` | ✅ 已修 | 基座 Slice 1 已补 `closeAllConnections()`、`7000ms` 等待与 Windows CIM 兜底 |
| **RT-04** | P0 | 对比台 / `isolation.ts` | ✅ 已修 | **Phase A（M1）** `safeJoin` `realpathSync` + 分段 `lstatSync` + `repoSubdir` 严格过滤 |
| **RT-05** | P0 | 对比台 / `api-harness` | ✅ 已修 | **Phase A（M1）** UI 显式禁用标注仅 `dsh-headless` 支持，未知工具 fail-closed（D-02） |
| **RT-06** | P0 | 对比台 / 公平性 | ✅ 已修 | **Phase A（M1）** Anthropic/Gemini 对齐与参数降级写入 `RunMetrics.paramAdaptations` + 盲测安全 UI 披露 |
| **RT-07** | P0 | UI 原型 / 暗色主题 | ✅ 已修 | 原型已换用宿主 `--dsw-alias-*` + `body[data-ds-dark-theme]` |
| **RT-08** | P0 | UI 原型 / 盲测红线 | ✅ 已修 | 原型确认弹窗已消除硬编码模型名泄露 |
| **RT-09** | P1 | 宿主 / `packages/web` | ✅ 已消解 | 基座 Slice 1 已物理删除 `CollabWorkbenchView.vue` 并统一端口切换 |
| **RT-10** | P1 | 宿主 / 安全 | ✅ 已修 | 基座 Slice 1 已补 `postMessage` 双向校验与 `CSP frame-ancestors` |
| **RT-11** | P1 | 宿主 / `PluginPendingView` | ✅ 已修 | 基座 Slice 1 已修复断连卡死并订阅 `sys:plugins`/`entryErrors` |
| **RT-12** | P1 | 宿主 / `router.ts` | ✅ 已修 | 基座 Slice 1 已修复热重载踢回 `/` 与路径尾斜杠匹配 |
| **RT-13** | P1 | 宿主 / `AppShell.vue` | ✅ 已修 | 基座 Slice 1 已限定仅 `window.self !== window.top` 显示重启按钮 |
| **RT-14** | P1 | 宿主 / `dsh-bridge` | ✅ 已修 | 基座 Slice 1 已修复 `external` 重启返回 `409` 并更正为轮询契约 |
| **RT-15** | P1 | 宿主 / `embed-proxy.js` | ✅ 已修 | 基座 Slice 1 已排除 `204/304`、修 `<head>` 正则并重写 WS `Host` |
| **RT-16** | P1 | 宿主 / 缓存失效 | ✅ 已修 | 基座 Slice 1 已改用内容短哈希 `buildTag` 与 `/vendor/*.js` `no-cache` |
| **RT-17** | P1 | 对比台 / 文档披露 | ✅ 已修 | `harness-compare-baseline.md` §1.1.2 已补充 `local_secret` 明文落盘披露 |
| **RT-18** | P1 | 对比台 / `index.ts` | ✅ 已修 | **Phase C · C2（M5）** `ctx.effect` 返回 `engine.dispose(...)` 等待异步 Worktree 清理 |
| **RT-19** | P1 | 对比台 / 公平性 | ✅ 已修 | **Phase C · C2（M5）** 新增 `injectWorkspaceInstructions` / `injectRuntimeContext` 开关并对齐双引擎 |
| **RT-20** | P1 | 对比台 / `CompareColumn` | ✅ 已修 | **Phase C · C2（M5）** 盲测态禁用并关闭 `.hc-override-box`，置空 `availableReasoningEfforts` |
| **RT-21** | P1 | 对比台 / `StatsDrawer` | ✅ 已修 | **Phase C · C2（M5）** 单栏追问后按栏位保留最近含 `diffSummary` 的 run 供查看 Diff 与应用 |
| **RT-22** | P1 | 对比台 / `isolation.ts` | ✅ 已修 | **Phase C · C2（M5）** `>2MB` 文件补 `sha256File` 基线并在 Diff/确认弹窗显式警示 |
| **RT-23** | P1 | 对比台 / 测试覆盖 | ✅ 已修 | **Phase C · C2（M5）** 补齐 `openai-responses` 工具循环/schema、细粒度开关与无条件 mock CLI 覆盖 |
| **RT-24** | P1 | 对比台 / UI 切片阻断 | ✅ 已修 | **Phase C（M5 · Slice 1–3）** 已补 `v-show`/覆写盒 `Escape` `flush` 并完成 `batch1`、`batch2`、`phase-a` 全部选择器至稳定 `data-testid` 迁移 |
| **RT-25** | P1 | UI 原型 / 原生复用 | ✅ 已修 | **Phase C（M5 · Slice 1–3）** 原型已归档；源码侧已全部复用宿主 `--dsw-alias-*`、`body[data-ds-dark-theme]` 与 `.dsh-*` 原语，次要文本改用 `--dsw-alias-text-secondary` |
| **RT-26** | P1 | 宿主 / 窄屏顶栏 | ✅ 已消解 | 基座 Slice 1 已清零 5 个旧后台页签，窄屏不再溢出 |
| **RT-27** | P1 | UI 原型 / 状态流 | ✅ 已修 | 原型已补齐 5 种状态流全部交互与编辑器控件 |
| **RT-28** | P1 | 对比台 / 窄屏重叠 | ✅ 已修 | **Phase C（M5 · Slice 1–3）** `StatsDrawer` 780px 遮罩抽屉避让、`CompareComposer` 消除与横向滚动条粘性重叠，780px 4 栏横向弹性滚动不折行无重叠通过实测 |
| **RT-29** | P1 | 对比台 / 无障碍 | ✅ 已修 | **Phase C（M5 · Slice 1）** 全抽屉/弹层/浮层已接入 `Escape` 关闭、全视口遮罩、焦点回归与 `role="dialog" aria-modal="true"` |
| **RT-30** | P1 | 对比台 / 6 入口顶栏 | ✅ 已修 | **Phase C（M5 · Slice 2）** `CompareTopBar.vue` 已收敛为 6 个主入口，`更多 ▾` 收纳低频项且零 `↗` 箭头，780px 抽屉/弹窗表单单列无截断 |
| **RT-31** | P2 | 宿主 / `server.ts` | ✅ 已修 | 基座 Slice 1 已补 URL 解码与 `realpathSync` 路径前缀校验 |
| **RT-32** | P2 | 宿主 / `dsh-bridge` | ✅ 已修 | 基座 Slice 1 已补低版本 `node < 22` 启动失败回退探测 |
| **RT-33** | P2 | 宿主 / 文档对齐 | ✅ 已修 | 基座 Slice 1 已对齐 `status` 字段与 `dsh-bridge/README.md` |
| **RT-34** | P2 | 对比台 / `StatsDrawer` | ✅ 已修 | **Phase C · C2（M5）** 历史排行标签输入框补中文 IME 护栏 |
| **RT-35** | P2 | 对比台 / `engine.ts` | ✅ 已修 | **Phase C · C2（M5）** `hc:run.send` 补服务端附件体积（`<=5MB`）与数量（`<=10`）校验 |
| **RT-36** | P2 | 对比台 / 一致性 | ✅ 已修 | **Phase C · C2（M5）** `CompareTurn` 快照重试、`countPersistedSessions` 排除临时会话与 `workbenchLogger` 启用 |
| **RT-37** | P2 | 宿主 / `tokens.css` | ✅ 已修 | **Phase C · C2（M5）** 提升亮/暗 `--dsw-alias-text-muted` 对比度至 `>= 4.5:1`（`#6b6f78` / `#8c8c96`） |
| **RT-38** | P2 | UI 原型 / 宽屏还原 | ✅ 已修 | 原型 `1240px` 独立宽屏已切换为独立侧栏/状态栏示意 |
