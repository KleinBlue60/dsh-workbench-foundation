# 模型对比台（`@workbench/plugin-harness-compare`）基线与 UI 精简 Spec（SSOT）

> **文档状态**：基线定稿 + 红队校准修订 + UI v2 精简目标态（待原型拍板并解除阻断项后按切片实施）  
> **插件位置**：`plugins/harness-compare/`（已注册于 `workbench.yml`）  
> **可交互原型**：[harness-compare-ui-v2.html](./prototypes/harness-compare-ui-v2.html)  
> **红队审查依据**：[redteam-review.md](./reviews/redteam-review.md)

---

## 1. 现状能力基线（已通过 39/39 回归验证，含红队校准边界）

### 1.1 双执行引擎能力矩阵与公平控制边界

> 以下矩阵严格按代码现状描述，并明确标注跨引擎 / 跨协议的未对齐边界与目标契约。

#### 1.1.1 双执行引擎能力矩阵（RT-05、RT-06、RT-19）

| 能力维度 | `dsh-headless`（DSH CLI + `file:///` Hook） | `api-harness`（内置多协议循环） | 差异说明与目标契约 |
| :--- | :--- | :--- | :--- |
| **基础工具：`fs` / `search` / `shell`** | 支持（映射为 `tool-fs`、`tool-fs-search`、`tool-bash`/`tool-pwsh`/`tool-jobs`，见 `dsh-headless.ts:64-66`） | 支持（`list_dir`/`read_file`/`write_file`、`search_text`、`run_command`，见 `api-harness.ts:317-384`） | 双引擎均已实现，`read-only` 策略下拦截写盘与命令执行 |
| **扩展工具：`web` / `subagent` / `planning`** | 支持（映射为 `tool-web`、`tool-subagent*`/`tool-workflow`、`tool-todo`/`tool-goal`/`tool-skill` 等，见 `dsh-headless.ts:67-69`） | **未实现**（`buildToolDefinitions` 在 `api-harness.ts:313-414` 从未读取 `toolsCfg.web`/`subagent`/`planning`，UI 切换静默无效） | **RT-05**：仅 `dsh-headless` 生效。**目标契约（未实现，跟踪 RT-05）**：在 `api-harness` 补齐对应能力，或在 UI 禁用/显式标注仅 `dsh-headless` 支持 |
| **`mcp` 工具开关** | 控制 `mcp-resources`、`lan-memory-dsh` 及用户配置 MCP/记忆插件（`dsh-headless.ts:70,327-331`） | **仅控制 `memory_search` / `memory_read_detail`**（`api-harness.ts:386-411`），不接入通用 MCP Server | **RT-05**：双引擎能力不对等，UI 需按引擎提示能力范围（**目标契约，未实现，跟踪 RT-05**） |
| **结构化输出约束（`json-schema` / `json-object` / `markdown-template`）** | 通过 Hook `structuredOutputText` 拼入提示词文本约束（`dsh-headless.ts:389-391`），无原生 schema 约束 | **OpenAI Completions / OpenAI Responses / Gemini** 走原生参数（`response_format` / `text.format` / `responseMimeType` + `responseSchema`，遇 400/422 自动删字段降级，见 `api-harness.ts:800-858,1012-1064,1460-1506`）；**Anthropic Messages** 仅拼入 system prompt 文本（`api-harness.ts:1173-1301,1749-1752`） | **RT-06**：跨协议强制力不对等，且运行后统一校验统计合规率。**目标契约（未实现，跟踪 RT-06）**：为 Anthropic/Gemini 补齐对齐约束并在 `RunMetrics` 与界面记录实际约束方式与降级原因 |
| **`reasoningEffort` 公平参数** | 通过 `normalizeReasoningEffortForRoute` 映射（`dsh-headless.ts:107-136`），`dsh-builtin` 会将 `medium->high`、`minimal->low`、`xhigh->max`，已发现 DSH 渠道会按 `supportedEfforts` 静默改写或丢弃 | **OpenAI Completions / Responses** 透传 `reasoning_effort` / `reasoning.effort`（400/422 含 `reasoning` 时删除重试）；**Anthropic Messages**（`callAnthropicMessages`）与 **Gemini**（`callGoogleGemini`）**完全未接入**（`off` 亦无效） | **RT-06**：**目标契约（未实现，跟踪 RT-06）**：为 Anthropic / Gemini 补齐思考预算接入，并在 `RunMetrics` 与界面徽标显式记录实际生效档位与静默改写/降级原因 |
| **`temperature` 公平参数** | 通过 Hook `config.temperature` 传递（`dsh-headless.ts:374-376`） | 四协议均在请求体下发；若上游返回 HTTP `400` / `422` 且错误文本匹配 `/temperature/i`，**静默删除 `temperature` 后重试**（`api-harness.ts:841-844,1041-1044,1286-1287,1491-1494`），不在遥测/UI 提示 | **RT-06**：**目标契约（未实现，跟踪 RT-06）**：触发静默删除降级时必须在 `RunMetrics` 与界面徽标显式披露降级原因 |
| **`AGENTS.md` 与运行时上下文注入** | 开启工具时启用 `agent-instructions`（加载仓库 `AGENTS.md`）并设置 `includeRuntimeContext: true`（`dsh-headless.ts:317,337-350`）；关闭工具时禁用 `agent-instructions` | **永不读取 `AGENTS.md`**；开启工具时仅注入 `Workspace cwd` 与 `Isolation mode` 两行上下文（`api-harness.ts:1742-1747`） | **RT-19**：双引擎上下文注入不对称。**目标契约（未实现，跟踪 RT-19）**：补充实验控制开关或显式对齐双引擎 `AGENTS.md` / 运行时上下文注入策略 |
| **中性化人设（`neutralPersona`）** | 设置 `includeHarnessIdentity: !neutralPersona`、`personaPrefix: 'You are a coding agent.'`（`dsh-headless.ts:340-348`） | `neutralPersona` 开启时使用 `'You are a coding agent.'`（`api-harness.ts:1737-1739`） | **待实证疑点（`#7.6`）**：`dsh-headless` 在 `tools.enabled === true && neutralPersona === true` 时设 `includeRuntimeContext: true`（`dsh-headless.ts:342`），`@deepseek-ai/dsh-headless` 内部是否会在运行时上下文中注入模型/provider 名称尚未抓包实证，待真实 DSH 环境验证 |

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
| **RT-04** | **P0** | `server/isolation.ts:60-77,138-191,411-417,655-748`、`CompareArenaPage.vue:1074` | `safeJoin` 缺 `realpathSync` 符号链接检查；`git-worktree` 子目录模式下 `parsePorcelainZ` 不过滤 `repoSubdir` 外路径，`applyToSource` 可越权写删原仓库外部文件 | **待修** |
| **RT-05** | **P0** | `runners/api-harness.ts:313-414`、`ExperimentControlPanel.vue:21-29` | `api-harness` 未实现 `web`/`subagent`/`planning`，`mcp` 仅控 `memory_*`，UI 未禁用或提示 | **Spec 已更正，代码/UI 待修** |
| **RT-06** | **P0** | `runners/api-harness.ts`、`runners/dsh-headless.ts`、`runners/dsh-hook-plugin.ts` | 结构化输出强制力不对称、Anthropic/Gemini 未接入 `reasoningEffort`、400/422 静默删除 `temperature` 无遥测提示 | **Spec 已标为目标契约，代码待修** |
| **RT-17** | **P1** | `docs/specs/harness-compare-baseline.md`、`server/db.ts:82,344` | Spec 原文遗漏 `local_secret` 未加密明文存 `.workbench-data/workbench.db` 的安全边界披露与 `env-var` 建议 | **本 Spec §1.1.2 已补充披露** |
| **RT-18** | **P1** | `server/index.ts:170-176`、`server/engine.ts:1107-1116` | 插件停用/停机清理使用 `void engine.dispose()` 未等待异步 `cleanupAll()`，隔离 Worktree 易残留在磁盘 | **待修** |
| **RT-19** | **P1** | `runners/dsh-headless.ts:317,337-350`、`runners/api-harness.ts:1737-1748` | `dsh-headless` 与 `api-harness` 的 `AGENTS.md` 与运行时上下文注入不对称 | **Spec 已更正，对齐开关待修** |
| **RT-20** | **P1** | `client/components/CompareColumn.vue:100-108,312-319,367-471` | 盲测开启时仍可展开单栏参数覆写抽屉 `.hc-override-box`，通过 `availableReasoningEfforts` 等泄露模型特征 | **待修** |
| **RT-21** | **P1** | `client/components/StatsDrawer.vue:71-88,560-578`、`CompareArenaPage.vue:820-825,893-909` | 单栏定向追问后，`StatsDrawer` 隔离 Diff 与应用入口仅看最新轮次，隐藏了未参与本轮栏位的待应用改动 | **待修** |
| **RT-22** | **P1** | `server/isolation.ts:340-341,388` | 隔离基线对 `>2MB`（`MAX_COPY_BYTES`）的脏文件与副本文件直接跳过，导致 Diff 与覆盖写盘不一致 | **待修** |
| **RT-23** | **P1** | `test/harness-compare.spec.ts`、`batch1-regressions.spec.ts`、`batch2-regressions.spec.ts` | `openai-responses` 未测工具循环与结构化输出、`api-harness` 缺细粒度工具开关单测、DSH 集成测试无 `dsh` 时跳过 | **待修（补测）** |
| **RT-34** | **P2** | `client/components/StatsDrawer.vue:458-463` | 历史排行标签输入框 `@keydown.enter` 缺少 `ev.isComposing \|\| ev.keyCode === 229` 中文 IME 护栏 | **待修** |
| **RT-35** | **P2** | `client/components/CompareComposer.vue:7,122-126`、`server/engine.ts:341-383` | `hc:run.send` 缺少服务端附件体积（>5MB）与总数量校验，仅前端拦截 | **待修** |
| **RT-36** | **P2** | `server/engine.ts:478`、`server/index.ts:28`、`server/db.ts:402-405` | `retryColumnRun` 读当前会话 `experiment` 而非 turn 快照；`countPersistedSessions` 计入临时会话；`workbenchLogger` 注入未使用 | **待修** |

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
2. **原生复用与令牌硬约束（目标契约，未实现，跟踪 RT-25 / RT-37）**：
   - **严禁将原型自建 CSS 变量或平行控件样式带入 Vue 实现**（**目标契约，未实现，跟踪 RT-25**）：Vue 组件只能复用宿主 `packages/web/src/styles/tokens.css` 与 `base.css` 提供的 `--dsw-alias-*` 语义令牌、`body[data-ds-dark-theme]` 暗色作用域以及 `.dsh-btn` / `.dsh-input` / `.dsh-select` / `.dsh-textarea` / `.dsh-switch` / `.dsh-badge` / `.dsh-card` 等原语，不得另建 `--bg-*` / `--text-*` 等平行体系。
   - **次要文本对比度说明（跟踪 RT-37）**：宿主 `packages/web/src/styles/tokens.css:34,82` 中 `--dsw-alias-text-muted`（亮色 `#8e929c` / 暗色 `#71717a`）对比度未达 WCAG AA `4.5:1`，在宿主侧保留为待修（**RT-37**）；对比台小号次要信息（如指标摘要、空态引导）在宿主修复前优先使用 `--dsw-alias-text-secondary`。
3. **抽屉、弹层与无障碍硬约束（目标契约，未实现，跟踪 RT-29 / RT-28）**：
   - 所有抽屉（`ExperimentControlPanel`、`StatsDrawer`、`HistoryPresetsDrawer`）、模态弹层（`ProviderManagerModal`、`DiffModal`、二次确认弹窗）与气泡浮层（`Add +` 附件菜单、`更多 ▾` 菜单）**必须支持 `Escape` 关闭**（其中「实验设置」抽屉按 Esc 或点击遮罩收起前自动调用 `flushPendingEdits()`），**目前仅 `CompareTopBar` 的 `更多` 菜单已实现 Esc 关闭**（**目标契约，未实现，跟踪 RT-29**）。
   - 抽屉与弹层必须配备 **全视口遮罩**（拦截对顶栏及底层区域的点击穿透），并补充 `role="dialog"`、`aria-modal="true"`、`aria-expanded` 与可见 `:focus-visible` 焦点管理（**目标契约，未实现，跟踪 RT-29**）。
   - 窄屏（`780px`）下 `StatsDrawer` 须采用全容器遮罩抽屉或同步收窄避让，不得覆盖底层 `CompareComposer` 发送/中止按钮（**目标契约，未实现，跟踪 RT-28**）。
4. **对话极简风对比栏（参考 Google AI Studio）**：
   - 每栏顶部仅保留 **1 行极简栏头**：模型选择下拉 + 轻量 Token/耗时徽标 + 悬停/折叠操作（单栏参数覆写、删除栏）。
   - **工具步骤默认折叠为 1 行摘要胶囊**（如 `已完成 3 步工具调用 · 1.4s · 展开详情`），聚焦对比最终回复正文；点击即可原地展开完整工具入参与返回明细。
   - **全屏无双滚动条**：仅对比栏内部各自垂直滚动（支持比例同步滚动），底部悬浮精简输入框；3–4 栏扩展时保持横向弹性滚动不折行裁切（**目标契约，未实现，跟踪 RT-28**）。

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
- **原型侧已补齐（`docs/specs/prototypes/harness-compare-ui-v2.html` 已交付并经无头浏览器验收）**：
  - **RT-07 / RT-08 / RT-25**：已逐字内联宿主 `tokens.css` / `base.css` 与 `.dsh-*` 原语、切换 `body[data-ds-dark-theme]` 确保亮/暗对比度 `>= 4.5:1`，盲测弹窗零模型名泄露。
  - **RT-27**：已补齐 5 种状态流完整交互（空态回显实验约束、运行态抽屉只读锁/`Thoughts`/单栏中止、完成与盲测态模型下拉/单栏覆写禁用/删栏/合规徽标/揭晓裁决、`无痕中` 徽标、步骤过滤、工具预设及 Schema / Markdown 编辑器）。
  - **RT-28（原型侧）**：已改 `.columns-grid` 为横向弹性滚动容器（支持 3–4 栏无折行裁切），并改为全视口遮罩抽屉避免遮挡发送区。
  - **RT-29（原型侧）**：抽屉与弹窗已移至 `#viewport` 顶层全视口遮罩（阻断穿透顶栏）、接入 `Escape` 关闭与焦点回归，并补齐 `role="dialog"` / `aria-modal="true"` / `aria-expanded`。
  - **RT-30（原型侧）**：已按上述已拍板决策升级为 6 入口顶栏、`统计` 直达抽屉（3 标签 + 盲测遮蔽）、无 `↗` 箭头且抽屉 780px 单列无截断。
  - **RT-38**：`1240px 独立宽屏` 已切换为宿主独立侧边栏 + 独立页头 + 底部状态栏示意并隐藏嵌入态 `.host-bar`。
- **源码侧仍待按后续切片实现**：源码内的 **RT-28**（`StatsDrawer` 窄屏避让/多栏滚动）、**RT-29**（Vue 抽屉/弹窗 `Escape` 与全视口遮罩/ARIA）、**RT-30**（Slice 2 6 入口顶栏与窄屏抽屉单列）将在下方 Slice 1–3 落地；宿主 **RT-09 / RT-26** 在前置 Slice 0 落地，**RT-37** 在宿主 `tokens.css` 跟踪修复。

---

## 3. UI v2 实施切片（待原型终审确认后按顺序推进）

> **前置阻断提示**：在实施切片前，须先完成宿主前置 **Slice 0**（RT-09 / RT-26），并在各切片内同步遵循约定 `data-testid` 契约与测试选择器迁移（RT-24）。

### 3.1 稳定 `data-testid` 契约与受影响测试选择器清单（RT-24）

为避免顶栏瘦身、文案调整与 DOM 结构重构反复打碎 E2E 测试，各切片必须使用稳定 `data-testid` 作为自动化锚点，严禁依赖按钮中文文案或内部样式类名定位：

| 目标区域 | 约定 `data-testid`（目标契约，未实现，跟踪 RT-24） |
| :--- | :--- |
| **顶栏入口** | `hc-btn-history`、`hc-btn-new-session`、`hc-btn-persist-temp`、`hc-btn-experiment`、`hc-btn-blind`、`hc-btn-add-col`、`hc-btn-providers`、`hc-btn-stats`、`hc-btn-more`、`hc-more-popover` |
| **实验设置抽屉** | `hc-experiment-drawer`、`hc-exp-backdrop`、`hc-exp-close`、`hc-select-engine`、`hc-select-isolation`、`hc-input-cwd`、`hc-switch-tools`、`hc-switch-structured`、`hc-switch-fairness`、`hc-temp-btn-<val>` |
| **对比栏与栏头** | `hc-col-<index>`、`hc-col-model-select`、`hc-col-override-btn`、`hc-col-override-box`、`hc-col-status-badge`、`hc-col-dup-badge`、`hc-col-abort`、`hc-col-retry`、`hc-tool-capsule` |
| **导出与附件** | `hc-export-md`、`hc-export-json`、`hc-composer-add-btn`、`hc-composer-file-input` |

**会被 Slice 1–3 打破的既有测试选择器（需在对应切片中同步迁移至 `data-testid` 或更新断言，跟踪 RT-24）**：
- `plugins/harness-compare/test/batch1-regressions.spec.ts:1883`（按按钮文本 `'渠道'` 查找渠道管理入口，Slice 2 迁入 `更多` 菜单后不可见/需先展开菜单）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1765`（`.hc-topbar button` 匹配 `'实验控制'`，Slice 1/2 改名或换锚点后失效）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1770`（`.hc-exp-panel .dsh-switch` 索引依赖原有开关顺序，Slice 1 抽屉重排后索引偏移）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1795`（`expect(expLayout.panelHeight).toBeLessThanOrEqual(225)` 死板断言顶部面板高度，抽屉化后必挂）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1814`（`.hc-exp-panel .hc-temp-row button` 依赖原面板容器类名）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1827`（`.hc-col-meta .dsh-badge` 依赖旧版栏头状态徽标容器）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1905`（`.hc-topbar button` 匹配 `'盲测'`，若 Slice 2 收纳进 `更多` 菜单则失效）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1939`（`.hc-streaming-hint` 依赖旧版流式提示选择器）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:1991-1992`（`button[data-export-format="md"]` / `button[data-export-format="json"]`，需先展开 `更多` 菜单或确保可交互）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:2027`（`.hc-topbar button` 匹配 `'盲测中'`，若收纳进 `更多` 菜单则失效）
- `plugins/harness-compare/test/batch2-regressions.spec.ts:2032-2058`（`.hc-col-actions button[title*="单栏参数覆写"]`、`.hc-model-select`、`.hc-override-box`、`.hc-col-meta .dsh-badge`，Slice 3 栏头极简折叠与改版后受影响）

### 3.2 分切片交付与验收清单

| 切片 | 目标、联动文件范围与必交测试更新 | 验收命令 |
| :--- | :--- | :--- |
| **Slice 0 · 宿主窄屏顶栏与入口一致性（前置依赖，RT-09 / RT-26）** | 1. 修改 `packages/web/src/components/AppShell.vue`：在 `<= 960px` 嵌入态将低频 `coreNav` 页签与设置/刷新收纳进溢出菜单，优先保障已激活插件页签完整可见（RT-26）。<br>2. 修改 `packages/web/src/views/CollabWorkbenchView.vue` 并抽取共用 `openStandalone(overviewPort)`：补齐 `/` 首页嵌入态常态「重启」按钮，修复 `openStandalone()` 切换为真实内核端口（RT-09）。 | `pnpm --filter @workbench/web typecheck; pnpm --filter @workbench/web build; .\node_modules\.bin\vitest.cmd run` |
| **Slice 1 · 实验设置右侧抽屉化（RT-24 / RT-25 / RT-28 / RT-29）** | 1. **联动范围**：同步修改 `ExperimentControlPanel.vue`（改用宿主 `--dsw-alias-*` / `.dsh-*` 原语，合入执行引擎、隔离模式、`cwd` 与 `role="dialog" aria-modal="true"`）、`CompareTopBar.vue`（移出引擎、隔离模式与 `cwd` 控件及原 `cwdInputRef`）与 `CompareArenaPage.vue`（抽屉互斥管理与全视口遮罩、Esc 监听）。<br>2. **`v-show` flush 陷阱修复（RT-24）**：若抽屉使用 `v-show` 替代 `v-if="experimentOpen"`，关闭抽屉不会触发 `onBeforeUnmount()`，必须在点击遮罩、关闭按钮与按 `Escape` 收起抽屉时**显式调用 `experimentPanelRef.value?.flushPendingEdits()`**（覆盖 `jsonSchema`、`markdownTemplate`、`sharedSystemPrompt` 及迁入抽屉的 `cwd` 草稿）。<br>3. **窄屏遮挡与无障碍（RT-28 / RT-29）**：同步修复 `StatsDrawer` 780px 下遮挡底部发送/停止按钮的问题，补齐抽屉 `Escape` 关闭与全视口遮罩。<br>4. **必交测试更新（RT-24）**：将 `batch2-regressions.spec.ts:1795` 的 `panelHeight <= 225` 断言改写为右侧全高抽屉打开后不挤压 `.hc-columns-grid` 垂直高度断言，并同步更新 `:1765,1770,1814` 选择器为稳定 `data-testid`。 | `pnpm --filter @workbench/plugin-harness-compare typecheck; pnpm --filter @workbench/plugin-harness-compare build; .\node_modules\.bin\vitest.cmd run plugins/harness-compare/test/batch2-regressions.spec.ts` |
| **Slice 2 · 顶栏极致瘦身（RT-24 / RT-25 / RT-30）** | 1. 按已拍板的 **6 入口方案（RT-30）** 改造 `CompareTopBar.vue`（保留 `历史`、`+ 新对比`、`实验设置`、`+ 栏 (N)`、`统计`、`更多 ▾`，并将 `盲测`、`渠道`、`无痕`、`记忆`、`同步滚动`、`步骤过滤` 与导出收敛至 `更多 ▾` 菜单，移除 `↗` 箭头，全量复用 `.dsh-*` 与 `--dsw-alias-*`）。<br>2. 同步将 `batch1-regressions.spec.ts:1883` 与 `batch2-regressions.spec.ts:1868,1905,1991-1992,2027` 迁移至约定 `data-testid` 与 `更多` 菜单交互路径（`统计` 保持顶栏直达 `hc-btn-stats`）。 | `pnpm run typecheck; pnpm run build; .\node_modules\.bin\vitest.cmd run plugins/harness-compare/test/batch1-regressions.spec.ts plugins/harness-compare/test/batch2-regressions.spec.ts` |
| **Slice 3 · 对话极简风对比栏（RT-24 / RT-25 / RT-28 / RT-29）** | 1. 精简 `CompareColumn.vue` 栏头（保留模型下拉、Token/耗时徽标与折叠/悬停单栏覆写、删栏），将工具调用步骤默认折叠为 1 行摘要胶囊（点击展开详情），保持多栏横向弹性滚动不折行裁切。<br>2. 同步迁移 `batch2-regressions.spec.ts:1827,1939,2032-2058` 至 `data-testid`，并补充 `780px` 无重叠与 `Escape` 关闭回归断言。 | `pnpm run typecheck; pnpm run build; .\node_modules\.bin\vitest.cmd run` |
