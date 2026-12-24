> [!NOTE]
> **已归档（v1 历史文档）**：`plugins/harness-compare` 已归档至 `archive/v1/harness-compare/`。当前活跃基座规范请查阅 [SPEC.md](../SPEC.md) 与 [architecture.md](../architecture.md)。

# 模型对比台（`@workbench/plugin-harness-compare`）基线与 UI 精简 Spec（SSOT）

> **文档状态**：基线定稿 + M5 Phase C（C1 UI v2 + C2 P1/P2 收尾 + `#7.6` 实证）已全部落地（按 [TODO.md](../../TODO.md)）  
> **总规范与台账**：[SPEC.md](../SPEC.md) · [TODO.md](../../TODO.md)  
> **插件位置**：`plugins/harness-compare/`（已注册于 `workbench.yml`）  
> **已归档原型**：[harness-compare-ui-v2.html](./harness-compare-ui-v2.html)  
> **历史红队快照**：[redteam-review-2026-12-03.md](./redteam-review-2026-12-03.md)

---

## 1. 现状能力基线（已通过 39/39 回归验证，含红队校准边界）

### 1.1 双执行引擎能力矩阵与公平控制边界

> 以下矩阵严格按代码现状描述，并明确标注跨引擎 / 跨协议的未对齐边界与目标契约。

#### 1.1.1 双执行引擎能力矩阵（RT-05、RT-06、RT-19）

| 能力维度 | `dsh-headless`（DSH CLI + `file:///` Hook） | `api-harness`（内置多协议循环） | 差异说明与目标契约 |
| :--- | :--- | :--- | :--- |
| **基础工具：`fs` / `search` / `shell`** | 支持（映射为 `tool-fs`、`tool-fs-search`、`tool-bash`/`tool-pwsh`/`tool-jobs`，见 `dsh-headless.ts:64-66`） | 支持（`list_dir`/`read_file`/`write_file`、`search_text`、`run_command`，见 `api-harness.ts:317-384`） | 双引擎均已实现，`read-only` 策略下拦截写盘与命令执行 |
| **扩展工具：`web` / `subagent` / `planning`** | 支持（映射为 `tool-web`、`tool-subagent*`/`tool-workflow`、`tool-todo`/`tool-goal`/`tool-skill` 等，见 `dsh-headless-patch.ts`） | **已显式禁用**（`api-harness-tools.ts` 仅保留核心组并未知工具 fail-closed；活动列全为 `api-harness` 时在 `ExperimentControlPanel.vue` 禁用并标注仅 `dsh-headless` 支持） | **RT-05（已修 · D-02）**：不在 `api-harness` 重造平行工具链；UI 显式禁用上述开关并标注仅 `dsh-headless` 支持 |
| **`mcp` 工具开关** | 控制 `mcp-resources`、`lan-memory-dsh` 及用户配置 MCP/记忆插件（`dsh-headless-patch.ts`） | **仅控制 `memory_search` / `memory_read_detail`**（`api-harness-tools.ts`），不接入通用 MCP Server | **RT-05（已修 · D-02）**：已在 UI 显式标注 `api-harness` 引擎下 `mcp` 开关仅控制记忆检索工具 |
| **结构化输出约束（`json-schema` / `json-object` / `markdown-template`）** | 通过 Hook `structuredOutputText` 拼入提示词文本约束（`dsh-headless-patch.ts`），无原生 schema 约束；启用 `json-schema`/`json-object` 时记入 `RunMetrics.paramAdaptations` 降级为 `prompt-only` | **OpenAI Completions / Responses / Gemini** 走原生参数（遇 400/422 降级重试）；**Anthropic Messages** 接入原生 `output_config.format`（`json-schema`）并在 `json-object` 或 400/422 退回时显式记入 `prompt-only` 降级 | **RT-06（已修）**：跨协议原生约束与降级轨迹已写入 `RunMetrics.paramAdaptations` 并在 `CompareColumn.vue` / `ColumnTurnResponse.vue` / `StatsDrawer.vue` 显式披露（盲测安全） |
| **`reasoningEffort` 公平参数** | 通过 `normalizeReasoningEffortForRoute` 映射（`dsh-headless-patch.ts`），`dsh-builtin`、`dsh:` 模型 `supportedEfforts` 及 `CUSTOM_PI_AI_REASONING_EFFORTS_MAP` 改写/移除与 Hook 运行时偏差均记入 `paramAdaptations` | **OpenAI Completions / Responses**、`Anthropic Messages`（`thinking` `enabled`/`disabled`）与 **Gemini**（`thinkingConfig` `thinkingLevel`/`thinkingBudget`）均已接入；400/422 删除或改写重试时记录 `paramAdaptations` | **RT-06（已修）**：实际生效挡位与静默改写/降级原因均写入 `RunMetrics.paramAdaptations` 并在 UI 显式披露 |
| **`temperature` 公平参数** | 通过 Hook `config.temperature` 传递（`dsh-hook-plugin.ts` 回传实际请求参数以便比对改写） | 四协议均在请求体下发（Anthropic 启用 `thinking` 且 `temperature !== 1` 时按协议回避并在 `thinking` 被拒时恢复）；遇 400/422 静默删除或 DSH hook 改写均写入 `RunMetrics.paramAdaptations` | **RT-06（已修）**：触发静默删除/改写降级时已在 `RunMetrics.paramAdaptations` 与 UI 徽标/抽屉显式披露 |
| **`AGENTS.md` 与运行时上下文注入** | 默认与 `FairnessConfig.injectWorkspaceInstructions`（加载 `AGENTS.md`）及 `FairnessConfig.injectRuntimeContext` 绑定；`tools.enabled === false` 时强制全部关闭（`dsh-headless-patch.ts`） | 与 `dsh-headless` 对齐：按 `injectWorkspaceInstructions`（`safeJoin` 读取 ≤64KB `AGENTS.md`）与 `injectRuntimeContext`（注入 `Workspace cwd` / `Isolation mode`）注入；`tools.enabled === false` 时强制关闭（`api-harness.ts`） | **RT-19 已修（C2）**：`FairnessConfig` 新增 `injectWorkspaceInstructions` 与 `injectRuntimeContext`（默认均 `true`），`ExperimentControlPanel.vue` 提供控制开关，双引擎对称注入 |
| **中性化人设（`neutralPersona`）** | 设置 `includeHarnessIdentity: !neutralPersona`、`personaPrefix: 'You are a coding agent.'`（`dsh-headless-patch.ts`） | `neutralPersona` 开启时使用 `'You are a coding agent.'`（`api-harness.ts`） | **`#7.6` 已抓包实证**：真实 `dsh.cmd` 直连 mock 上游抓包确认，`tools.enabled && neutralPersona` + `includeRuntimeContext: true` 时上游请求 `messages` 仅注入 `AGENTS.md`、`Current working directory`、`Current DSH file policy`、`Approval prompts are disabled`、`You are the root agent...` 与 `<available_skills>`，**零模型名与 provider 名泄露**（另可通过 `injectRuntimeContext: false` 关闭运行时注入） |

- **实验公平性控制现状**：支持统一引擎、中性化人设、统一 `Temperature` / `Reasoning Effort` / `maxToolSteps`、全栏共享 `System Prompt` 与统一记忆开关（上述跨协议/跨引擎未实现对齐项以 `RT-05` / `RT-06` / `RT-19` 跟踪）。

#### 1.1.2 凭据与密钥存储安全边界（RT-17）
- **明文落盘边界披露**：在渠道管理选择 `local-secret` 鉴权模式时，API Key **以未加密明文**保存在本机 SQLite 数据库 `.workbench-data/workbench.db` 的 `hc_providers.local_secret` 列（`plugins/harness-compare/src/server/db.ts:82,344`），仅在服务端接口响应与导出报告时进行脱敏；前端已在 `ProviderManagerModal.vue:284-286` 向用户展示明文存储提示。
- **使用建议**：对高敏生产密钥或共享环境，**建议优先使用 `env-var`（引用环境变量名）或 `dsh-managed` 凭据模式**，避免密钥明文写入本地数据库。

### 1.2 目录隔离、盲测与统计裁决
- **3 级隔离**：`read-only`（默认只读沙箱）、`isolated-worktree`（Git worktree / 临时副本隔离 + Diff 查看 + 人工二次确认应用回原目录）、`shared-cwd`（共享目录）。
- **盲测与统计**：支持盲测模式（隐藏各栏模型名称与排行、Diff 标识）、人工裁决、重试去重、Turn >= 2 重试重置 DSH `externalSessionId`、Markdown / JSON 本地 Blob 导出、以及 `lan-memory` 记忆检索与沉淀。
- **稳定性护栏**：启动孤儿 `running` 恢复、同会话并发互斥锁、无痕临时会话不落 SQLite、中文 IME `Enter` 防误发（输入区）、>5MB 图片前端拦截、WS 断线重连自动状态回补。

### 1.3 已知缺陷跟踪（红队复核确认，待代码/测试修复）

| 编号 | 级别 | 所属模块 / 文件 | 问题描述 | 状态 |
| :--- | :---: | :--- | :--- | :--- |
| **RT-04** | **P0** | `server/isolation.ts`、`server/isolation-paths.ts`、`CompareArenaPage.vue` | `safeJoin` 补齐 `realpathSync` + 分段 `lstatSync` 符号链接围栏；`git-worktree` 子目录模式下 `parsePorcelainZ` / `collectGitChanges` / `computeFileDiff` / `applyToSource` 严格过滤 `repoSubdir` 外路径 | **已修（Phase A）** |
| **RT-05** | **P0** | `runners/api-harness-tools.ts`、`ExperimentControlPanel.vue`、`CompareArenaPage.vue` | 活动列为 `api-harness` 时在 UI 显式禁用 `web`/`subagent`/`planning` 并标注仅 `dsh-headless` 支持，`mcp` 标注仅控 `memory_*`，未知工具 fail-closed | **已修（Phase A · D-02）** |
| **RT-06** | **P0** | `runners/api-harness-*.ts`、`runners/dsh-headless*.ts`、`runners/dsh-hook-plugin.ts`、`engine-executor.ts`、`CompareColumn.vue`、`StatsDrawer.vue` | Anthropic/Gemini 接入 `reasoningEffort` 与原生 schema（Anthropic `json_schema`），所有降级/改写写入 `RunMetrics.paramAdaptations` 并在 UI 盲测安全披露 | **已修（Phase A）** |
| **RT-17** | **P1** | `docs/specs/harness-compare-baseline.md`、`server/db.ts:82,344` | Spec 原文遗漏 `local_secret` 未加密明文存 `.workbench-data/workbench.db` 的安全边界披露与 `env-var` 建议 | **已修（本 Spec §1.1.2）** |
| **RT-18** | **P1** | `server/index.ts`、`server/engine.ts` | 插件停用/停机清理 `ctx.effect` 返回 `engine.dispose(...)`（await `cleanupAll()`），消除隔离 Worktree 磁盘残留 | **已修（Phase C · C2）** |
| **RT-19** | **P1** | `runners/dsh-headless-patch.ts`、`runners/api-harness.ts`、`ExperimentControlPanel.vue` | 对齐双引擎 `AGENTS.md` 与运行时上下文注入，并新增 `injectWorkspaceInstructions` / `injectRuntimeContext` 开关 | **已修（Phase C · C2）** |
| **RT-20** | **P1** | `client/components/CompareColumn.vue` | 盲测模式下禁用 `[data-testid="hc-col-override-btn"]`、清空 `availableReasoningEfforts` 并自动关闭展开中的覆写抽屉 | **已修（Phase C · C2）** |
| **RT-21** | **P1** | `client/utils/run-helpers.ts`、`StatsDrawer.vue`、`DiffModal.vue`、`CompareArenaPage.vue` | 按栏位聚合最近含 `diffSummary` 的 run，单栏定向追问后仍可查看并应用所有待应用隔离改动 | **已修（Phase C · C2）** |
| **RT-22** | **P1** | `server/isolation.ts`、`isolation-diff.ts`、`DiffModal.vue`、`CompareArenaPage.vue` | 对 `>2MB` 文件流式计算 SHA-256 基线，输出 `largeFileWarning` / `skippedLargeFiles` 并在 Diff 与 Apply 确认弹窗提示 | **已修（Phase C · C2）** |
| **RT-23** | **P1** | `test/phase-c-c2-runners.spec.ts` | 补齐 `openai-responses` 工具循环与结构化输出、`api-harness` 细粒度工具开关单测及无条件 mock CLI 集成测试 | **已修（Phase C · C2）** |
| **RT-34** | **P2** | `client/components/StatsDrawer.vue` | 历史排行标签输入框补齐 `compositionstart` / `compositionend` 及 `ev.isComposing \|\| ev.keyCode === 229` 中文 IME 护栏 | **已修（Phase C · C2）** |
| **RT-35** | **P2** | `server/engine.ts` | `sendTurn` 服务端强制校验附件数量 `<= 10` 及单附件解码后体积 `<= 5MB` | **已修（Phase C · C2）** |
| **RT-36** | **P2** | `server/engine.ts`、`server/index.ts`、`server/db.ts` | `CompareTurn` 保留 `experiment` 快照供 `retryColumnRun` 使用；`countPersistedSessions` 排除临时会话；`workbenchLogger` 接入挂载/清理日志 | **已修（Phase C · C2）** |

---

## 2. UI v2 精简目标态（体验定型规范）

> **解决痛点**：在 DeepSeek Harness 桌面端嵌入态（右侧窗格约 `760px–960px` 宽）下，旧版工具栏按钮过多、实验面板挤压对比区高度，且工具步骤信息密度偏高。

### 2.1 信息架构、视觉复用与交互硬约束
1. **顶栏瘦身与入口布局（RT-30 已拍板：6 入口方案）**：
   - 顶栏固定保留 **6 个高频入口**（`RT-30` 已拍板）：
     - 左侧：`历史`、`+ 新对比`（无痕态附加 `无痕中` 轻徽标，盲测态附加 `盲测中` 轻徽标）。
     - 右侧：`实验设置`（宽屏带轻摘要，窄屏隐藏摘要）、`+ 栏 (N)`、`统计`（直达 `StatsDrawer`：本次遥测 / 历史排行 / 裁决与记忆 / 隔离 Diff / 盲测揭晓）、`更多 ▾`。
   - **收纳归位**：
     - `执行引擎`、`隔离模式`、`工作目录 cwd`、`工具层预设与 7 组开关`、`结构化输出（含预设与 Schema/Markdown 编辑器）`、`实验公平性锁定` 统一归入 **「实验设置」右侧滑出抽屉**（宽 `min(420px, 92vw)`，**完全不挤压下方对比区高度**）。
     - `盲测模式`、`渠道与密钥管理`、`开启/转存无痕对比`、`记忆挂载 (lan-memory)`、`多栏同步滚动`、`时间线步骤过滤`、`导出 MD / JSON` 统一归入 **`更多 ▾` 轻量弹出菜单**（移除误导性的 `↗` 外链箭头）。
2. **原生复用与令牌硬约束（UI v2 Slice 1–3 已全量落地 · 关闭 RT-25；宿主对比度跟踪 RT-37）**：
   - **严禁将原型自建 CSS 变量或平行控件样式带入 Vue 实现**（UI v2 Slice 1–3 已完成全部源码组件切换，**RT-25 已修**）：Vue 组件复用宿主 `packages/web/src/styles/tokens.css` 与 `base.css` 提供的 `--dsw-alias-*` 语义令牌、`body[data-ds-dark-theme]` 暗色作用域以及 `.dsh-btn` / `.dsh-input` / `.dsh-select` / `.dsh-textarea` / `.dsh-switch` / `.dsh-badge` / `.dsh-card` 等原语，零 `--bg-*` / `--text-*` 平行体系。
   - **次要文本对比度说明（RT-37 已修）**：宿主 `packages/web/src/styles/tokens.css` 中 `--dsw-alias-text-muted` 与 `--dsw-alias-text-terminal-muted` 已调整为亮色 `#6b6f78`（白底 `5.04:1` / 面板底 `4.58:1`）、暗色 `#8c8c96`（终端底 `5.52:1` / 基础底 `5.16:1` / 面板底 `4.70:1`），全量满足 WCAG AA `>= 4.5:1`；对比台栏内与抽屉次要信息保持使用 `--dsw-alias-text-secondary` 与 `--dsw-alias-text-muted`。
3. **抽屉、弹层与无障碍硬约束（RT-29 已于 Slice 1 闭合，Slice 3 补齐单栏覆写 `Escape` 关闭，RT-28 已闭合）**：
   - 所有抽屉（`ExperimentControlPanel`、`StatsDrawer`、`HistoryPresetsDrawer`）、模态弹层（`ProviderManagerModal`、`DiffModal`、二次确认弹窗）、单栏覆写框（`ColumnOverrideBox`）与气泡浮层（`Add +` 附件菜单、`更多 ▾` 菜单）**支持 `Escape` 逐层关闭**（`ExperimentControlPanel` 与 `ColumnOverrideBox` 在关闭或提交前显式调用 `flushPendingEdits()` 落盘草稿并将焦点回归触发按钮）。
   - 抽屉与弹层均配备 **全视口遮罩**（拦截对顶栏及底层区域的点击穿透），并已补充 `role="dialog"`、`aria-modal="true"`、`aria-expanded` 与焦点回归（**RT-29 已修**）。
   - 窄屏（`<= 1120px` / `780px` 及嵌入态）下 `StatsDrawer` 采用全视口遮罩抽屉，`CompareComposer` 与多栏横向滚动条互不重叠（**RT-28 已修**）。
4. **对话极简风对比栏（Slice 3 已落地 · 参考 Google AI Studio）**：
   - 每栏顶部仅保留 **1 行极简栏头**：模型选择下拉（或盲测徽标）+ `栏 A/B` 重复模型消歧徽标 + 轻量 Token/耗时与状态徽标（含参数降级披露 `hc-col-param-adapt-badge`）+ 中止 / 单栏参数覆写 / 删除栏操作。
   - **工具步骤默认折叠为 1 行摘要胶囊**（`hc-tool-capsule`，如 `已完成 3 步工具调用 · 1.4s · 展开详情`），聚焦对比最终回复正文；点击即可原地展开完整工具入参与返回明细。
   - **全屏无双滚动条**：仅对比栏内部各自垂直滚动（支持比例同步滚动），底部悬浮精简输入框；3–4 栏扩展时保持横向弹性滚动（`min-width: min(340px, 100%)` + `flex-wrap: nowrap`）不折行裁切（**RT-28 已修**）。

### 2.2 核心状态流清单（必须在原型与实现中全覆盖）

| 状态 | 界面表现 | 用户可执行动作 |
| :--- | :--- | :--- |
| **空态（Empty）** | 居中轻量引导文案（显示当前引擎/公平锁状态），无多余表单噪音 | 直接输入首轮任务并发评测、切换模型、打开「实验设置」 |
| **运行中（Running）** | 顶栏/抽屉配置只读锁定；各栏实时流式输出思考/正文，工具调用以单行动态胶囊展示；底部发送按钮变为「中止全部」 | 单栏中止、全局中止、展开实时工具步骤 |
| **正常完成（Completed）** | 每栏展示简洁正文 + 折叠工具摘要 + 耗时/Token/合规徽标；盲测态隐藏模型名并显示「揭晓并裁决」 | 展开工具详情、单栏重试、查看文本/文件 Diff、裁决胜出、继续追问 |
| **报错态（Error）** | 仅失败栏显示柔和错误卡片（保留具体原因，不影响其他栏正常阅读） | 点击「重试本栏」（不污染成功栏与历史统计） |
| **人工干预（Human-in-the-loop）** | ① 隔离改动应用回原目录前弹二次确认框（展示改动文件数与目标 `cwd`，盲测态屏蔽真实模型名）；② 关闭「实验设置」抽屉自动 flush 未失焦草稿；③ 盲测揭晓前屏蔽全部真实模型名与能力特征 | 确认/取消覆盖写盘、一键揭晓并记录裁决 |

### 2.3 已拍板决策与原型/源码同步清单

#### 已拍板决策（RT-30）
- **外露「统计」直达入口（6 入口方案）**：经用户最终拍板，顶栏采纳 **6 入口方案**——在保留简洁性的前提下于右侧直达外露 **`统计`** 按钮（一键打开 `StatsDrawer` 进行遥测、历史排行、人工裁决、Diff 与盲测揭晓），顶栏结构为 `历史 / + 新对比 ｜ 实验设置 / + 栏 (N) / 统计 / 更多 ▾`；`盲测模式` 与 `渠道与密钥管理` 保留在 `更多 ▾` 菜单内，菜单项移除误导性的 `↗` 箭头，窄屏抽屉长表单（如 `JSON Schema（严格校验）`）采用单列布局避免截断。

#### 原型验收覆盖与源码侧待办跟踪
- **原型侧已验收并归档（原 `docs/specs/prototypes/harness-compare-ui-v2.html` 已归档至 [docs/archive/harness-compare-ui-v2.html](./harness-compare-ui-v2.html)）**：
  - **RT-07 / RT-08 / RT-25**：已逐字内联宿主 `tokens.css` / `base.css` 与 `.dsh-*` 原语、切换 `body[data-ds-dark-theme]` 确保亮/暗对比度 `>= 4.5:1`，盲测弹窗零模型名泄露。
  - **RT-27**：已补齐 5 种状态流完整交互（空态回显实验约束、运行态抽屉只读锁/`Thoughts`/单栏中止、完成与盲测态模型下拉/单栏覆写禁用/删栏/合规徽标/揭晓裁决、`无痕中` 徽标、步骤过滤、工具预设及 Schema / Markdown 编辑器）。
  - **RT-28（原型侧）**：已改 `.columns-grid` 为横向弹性滚动容器（支持 3–4 栏无折行裁切），并改为全视口遮罩抽屉避免遮挡发送区。
  - **RT-29（原型侧）**：抽屉与弹窗已移至 `#viewport` 顶层全视口遮罩（阻断穿透顶栏）、接入 `Escape` 关闭与焦点回归，并补齐 `role="dialog"` / `aria-modal="true"` / `aria-expanded`。
  - **RT-30（原型侧）**：已按上述已拍板决策升级为 6 入口顶栏、`统计` 直达抽屉（3 标签 + 盲测遮蔽）、无 `↗` 箭头且抽屉 780px 单列无截断。
  - **RT-38**：`1240px 独立宽屏` 已切换为宿主独立侧边栏 + 独立页头 + 底部状态栏示意并隐藏嵌入态 `.host-bar`。
- **源码侧按 [TODO.md](../../TODO.md) Phase C 落地**：UI v2 Slice 1–3 已全部落地验收，**RT-24 / RT-25 / RT-28 / RT-29 / RT-30** 均已闭合；**RT-37** 在宿主 `tokens.css` 跟踪修复（原前置宿主 `RT-09` / `RT-26` 已在基座 Slice 1 清零消解）。

---

## 3. UI v2 实施切片（Slice 1–3 已全量落地验收，原型已归档）

> **前置状态更新**：原前置依赖 `Slice 0（RT-09 / RT-26 / CollabWorkbenchView.vue）` 已在工作台基座 Slice 1 清零消解，**UI v2 在 Phase C 直接从 Slice 1 起步并已完成 Slice 1–3 全部落地**；各切片均已迁移至稳定 `data-testid` 契约（`RT-24` 已修）。

### 3.1 稳定 `data-testid` 契约与受影响测试选择器清单（RT-24 · 已完成）

为避免顶栏瘦身、文案调整与 DOM 结构重构反复打碎 E2E 测试，各切片已统一采用稳定 `data-testid` 作为自动化锚点，严禁依赖按钮中文文案或内部样式类名定位：

| 目标区域 | 约定 `data-testid`（UI v2 Slice 1–3 已全量落地） |
| :--- | :--- |
| **顶栏入口与更多菜单** | `hc-btn-history`、`hc-btn-new-session`、`hc-btn-persist-temp`、`hc-blind-pill`、`hc-btn-experiment`、`hc-btn-add-col`、`hc-btn-stats`、`hc-btn-more`、`hc-more-popover`、`hc-btn-blind`、`hc-btn-providers`、`hc-btn-temp-toggle`、`hc-btn-memory`、`hc-btn-sync-scroll`、`hc-select-step-filter` |
| **实验设置抽屉** | `hc-experiment-drawer`、`hc-exp-backdrop`、`hc-exp-close`、`hc-select-engine`、`hc-select-isolation`、`hc-input-cwd`、`hc-switch-tools`、`hc-switch-structured`、`hc-switch-fairness`、`hc-temp-btn-<val>` |
| **对比栏、栏头与折叠胶囊** | `hc-col-<index>`、`hc-col-model-select`、`hc-col-blind-badge`、`hc-col-dup-badge`、`hc-col-status-badge`、`hc-col-param-adapt-badge`、`hc-col-override-btn`、`hc-col-override-box`、`hc-ov-engine`、`hc-ov-effort`、`hc-ov-memory`、`hc-ov-temperature`、`hc-ov-system-prompt`、`hc-col-abort`、`hc-col-remove-btn`、`hc-col-retry`、`hc-streaming-hint`、`hc-tool-capsule`、`hc-tool-capsule-toggle`、`hc-tool-capsule-body` |
| **导出与附件** | `hc-export-md`、`hc-export-json`、`hc-composer-add-btn`、`hc-composer-file-input` |

**已被 Slice 1–3 迁移闭合的既有测试选择器（RT-24）**：
- ~~`plugins/harness-compare/test/batch1-regressions.spec.ts:1883`（已随 Slice 2 迁移至 `hc-btn-more` → `hc-btn-providers`）~~
- ~~`plugins/harness-compare/test/batch2-regressions.spec.ts`（Slice 1–2 对应项：历史/实验设置/+栏/统计/盲测/导出/新对比/附件已迁移至稳定 `data-testid` 与 `更多` 菜单路径）~~
- ~~`plugins/harness-compare/test/batch2-regressions.spec.ts` 栏头/流式/覆写选择器（原 `:1827,.hc-col-meta .dsh-badge`、`:1939,.hc-streaming-hint`、`:2032-2058` 覆写按钮/模型下拉/覆写框，已随 Slice 3 迁移至 `hc-col-status-badge`、`hc-streaming-hint`、`hc-col-override-btn`、`hc-col-model-select`、`hc-col-override-box`、`hc-ov-effort`、`hc-col-dup-badge`）~~

### 3.2 分切片交付与验收清单

| 切片 | 目标、联动文件范围与必交测试更新 | 验收命令 |
| :--- | :--- | :--- |
| **Slice 1 · 实验设置右侧抽屉化（✅ 已完成 · 关闭 RT-29 及 RT-24/25/28 Slice 1 对应项）** | 1. **联动范围**：已同步修改 `ExperimentControlPanel.vue`（拆出 `useExperimentPanelState.ts`，改用宿主 `--dsw-alias-*` / `.dsh-*` 原语，合入执行引擎、隔离模式、`cwd` 与 `role="dialog" aria-modal="true"`）、`CompareTopBar.vue`（移出引擎、隔离模式与 `cwd` 控件及原 `cwdInputRef`）与 `CompareArenaPage.vue`（抽屉互斥管理与全视口遮罩、Esc 监听）。<br>2. **`v-show` flush 陷阱修复（RT-24）**：抽屉使用 `v-show="experimentOpen"`，关闭抽屉（点击遮罩、关闭按钮、按 `Escape`、抽屉互斥切换）与发送前均显式调用 `experimentPanelRef.value?.flushPendingEdits()`（覆盖 `jsonSchema`、`markdownTemplate`、`sharedSystemPrompt` 及迁入抽屉的 `cwd` 草稿）。<br>3. **窄屏遮挡与无障碍（RT-28 / RT-29）**：`StatsDrawer` 在 `<= 1120px` / 嵌入态切为全视口遮罩抽屉避免遮挡底层发送/停止按钮，全抽屉/弹层/浮层补齐 `Escape` 关闭、全视口遮罩、`role="dialog" aria-modal="true"` 与焦点回归。<br>4. **必交测试更新（RT-24）**：已将 `batch2-regressions.spec.ts` Slice 1 选择器（及 `phase-a-p0-e2e.spec.ts` 对应锚点）迁移至稳定 `data-testid`，并新增 `ui-v2-slice1.spec.ts` 验证全链路。 | `pnpm --filter @workbench/plugin-harness-compare typecheck; pnpm --filter @workbench/plugin-harness-compare build; .\node_modules\.bin\vitest.cmd run plugins/harness-compare/test/batch2-regressions.spec.ts plugins/harness-compare/test/ui-v2-slice1.spec.ts` |
| **Slice 2 · 顶栏极致瘦身（✅ 已完成 · 关闭 RT-30 及 RT-24/25 Slice 2 对应项）** | 1. 按已拍板的 **6 入口方案（RT-30）** 改造 `CompareTopBar.vue`（保留 `历史`、`新对比`、`实验设置`、`+ 栏 (N)`、`统计`、`更多 ▾`，无痕/盲测态左侧附轻徽标，将 `盲测模式`、`渠道与密钥管理`、`无痕`、`记忆`、`同步滚动`、`步骤过滤` 与导出收敛至 `更多 ▾` 菜单，移除 `↗` 箭头，全量复用 `.dsh-*` 与 `--dsw-alias-*`）。<br>2. `CompareArenaPage.vue` 联动关闭 `更多` 菜单并在从菜单打开渠道弹窗关闭后把焦点归还 `更多` 按钮；`ProviderManagerModal.vue`（`<=820px`）、`ExperimentControlPanel.vue`、`StatsVerdictTab.vue` 保障 780px 抽屉/弹窗长表单单列无截断。<br>3. 已将 `batch1-regressions.spec.ts`、`batch2-regressions.spec.ts`、`phase-a-p0-e2e.spec.ts`、`ui-v2-slice1.spec.ts` 迁移至稳定 `data-testid` 与 `更多` 菜单交互路径，并新增 `ui-v2-slice2.spec.ts` 实测闭环。 | `pnpm run typecheck; pnpm run build; pnpm run test` |
| **Slice 3 · 对话极简风对比栏与原型归档（✅ 已完成 · 关闭 RT-24 / RT-25 / RT-28）** | 1. **联动范围**：`CompareColumn.vue` 栏头收敛为 1 行极简结构（移除 `.hc-col-meta` 次级行，保留模型下拉/盲测标签、`栏 A/B` 重复消歧、Token/耗时与状态微标、`hc-col-param-adapt-badge` 及中止/覆写/删栏操作）；`ColumnTurnResponse.vue` 将工具调用默认折叠为 1 行摘要胶囊 `hc-tool-capsule`（点击原地展开入参与结果明细）；`ColumnOverrideBox.vue` 防止 `Escape` 与卸载重复提交；`CompareArenaPage.vue` 接入覆写盒 `Escape` 关闭（含未失焦 `systemPrompt` 草稿落盘与焦点回归）；`CompareComposer.vue` 移除 `sticky bottom: 12px` 避免遮挡 3–4 栏横向滚动条。<br>2. **原生复用与对比度（RT-25）**：栏头操作改用 `.dsh-btn .dsh-btn-sm` 原语，次要文本改用 `--dsw-alias-text-secondary`，零平行令牌。<br>3. **测试与原型归档（RT-24 / RT-28）**：已将 `batch2-regressions.spec.ts` 栏头/流式/覆写选择器迁移至 `data-testid`，新增 `ui-v2-slice3.spec.ts` 验证 780px 4 栏横向弹性滚动不折行不重叠、胶囊折叠与 `Escape` 闭环，并将终审原型归档至 [docs/archive/harness-compare-ui-v2.html](./harness-compare-ui-v2.html)。 | `pnpm run typecheck; pnpm run build; pnpm run test` |
