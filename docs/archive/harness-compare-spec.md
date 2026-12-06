# DSH 工作台基座 · 同 Harness 多模型对比与多维统计插件规格（`harness-compare-spec`）

> 本文档完整沉淀针对 `@workbench/plugin-harness-compare` 的多轮需求访谈（`/grill-me`）、基座架构勘察与最终工程设计共识。

---

## 1. 产品定位与核心共识决策

### 1.1 一句话定位
作为一个 **100% 零侵入纯外挂 Cordis v4 插件**（`plugins/harness-compare`）装配在工作台基座之上，提供类似 Google AI Studio Compare 的多栏并排流式交互工作台与右侧三页签统计抽屉，专注于评测**同一个 Harness 框架下多个模型在「思考过程、操作步骤、工具调用、工具失败率、耗时与输出质量」上的多维差异**，并与 `lan-memory` 记忆系统形成双向闭环。

### 1.2 核心设计原则
1. **严格零侵入基座源码**：不修改 `packages/kernel`、`packages/web`、`packages/shared`、`packages/client-sdk` 与 `packages/dsh-bridge` 的任何源码；全部能力通过 `ctx.workbench`、`ctx.storage`、`ctx.server`、`ctx.collab`、`client.addPage`、`client.addSlot` 与 `client.addCommand` 装配，支持在「插件管理」中随时热启停与零泄漏卸载。
2. **双引擎可插拔架构（`CompareHarnessRunner`）**：
   - **主引擎 `dsh-headless`**：并发调用本机 `dsh --profile headless --patch <tmpPatch.yml> --json --permission-mode <mode> --approval-policy never -`（注意：`--patch` 属于 DSH 启动器参数，必须置于 `--json` 等 headless 应用参数之前），通过临时 patch 覆写 `agent-default-model`、按实验开关禁用对应 `tool-*` 插件及可选中性化 `system-prompt.personaPrefix`，保证系统提示词、工具集、沙箱与压缩策略 100% 同构；
   - **副引擎 `api-harness`**：插件内置基于 Node 22 原生 `fetch` 的轻量多协议 SSE 流式 Agent Loop（支持 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`），统一挂载文件只读/写盘工具与 `lan-memory` 检索工具，用于无 DSH 渠道或纯 API 快速基准对比。
6. **实验公平性与可控变量（`ExperimentConfig`）**：
   - **工具层开关（`tools`）**：支持一键关闭全部工具（纯对话对比）或按 7 大分组（`fs` / `search` / `shell` / `web` / `subagent` / `planning` / `mcp`）精细开关；
   - **结构化输出控制（`structuredOutput`）**：支持关闭 / `json-object` / `json-schema` / `markdown-template`（含内置预设与自定义 Schema/模板），同时注入协议原生参数与系统约束，并在运行完成后自动校验输出合规率；
   - **公平性锁定（`fairness`）**：支持锁定全栏统一引擎、System Prompt、Temperature、Reasoning Effort、记忆状态与最大工具步数，并可开启 DSH 中性人设（移除 `{{model}}` 名称暗示）。
3. **三档工作目录与副作用隔离策略**：
   - `read-only`（默认）：共享原项目目录只读探索，零拷贝零风险；任何写盘尝试返回 `permission_denied` 并纳入工具失败率统计；
   - `isolated-worktree`：Git 仓库自动为每个对比栏建立 `git worktree add --detach`（非 Git 或无 HEAD 时自动降级为跳过依赖目录的轻量临时副本）；运行后可对比各栏文件改动 Diff、一键应用胜出改动回原目录及清理；
   - `shared-cwd`：所有栏共享同一工作目录（适合无状态外部工具）。
4. **`lan-memory` 双向闭环复用**：
   - 高频逐次遥测与 Tool Call 明细存本地 SQLite（复用 `ctx.storage.rawDb` 建独立 `hc_*` 前缀表）；
   - 运行前支持一键为各栏统一注入/开启 `lan-memory`（支持单栏覆写做「有/无记忆」A/B 对照）；
   - 运行后在右侧统计抽屉一键生成模型踩坑（`pitfall`）或优选结论（`decision` / `verified`）草稿，经 `ctx.collab.commitMemory` 沉淀到 `lan-memory`（NAS 离线时安全降级返回 `offline` 状态）。
5. **密钥零泄露红线**：
   - API Key 仅支持「引用环境变量名（`env:VAR_NAME`）」或「本地 SQLite 存储（RPC 对外永久脱敏掩码）」，**绝不明文写入 `workbench.yml`、DSH 临时 `--patch` YAML 或日志**；传递到 `dsh` 子进程时统一通过进程环境变量 `HC_RUN_API_KEY` + YAML 内 `apiKeyEnv: HC_RUN_API_KEY` 注入。

---

## 2. 分层模块架构

```text
plugins/harness-compare/
├── package.json
├── tsconfig.server.json
├── tsconfig.client.json
├── vite.config.ts               # external: ['vue', 'vue-router', '@workbench/client-sdk'] + inlineCssPlugin
├── src/
│   ├── server/
│   │   ├── index.ts             # Cordis 插件入口: name, inject, Config Schema, apply(), RPC & HTTP 路由
│   │   ├── types.ts             # 后端与协议共用领域类型
│   │   ├── db.ts                # CompareDatabase: 复用 ctx.storage.rawDb 管理 hc_* 表 + 无痕会话内存存储
│   │   ├── telemetry.ts         # 失败归因分类、重复循环检测、指标聚合、行级 Diff、记忆沉淀草稿构建
│   │   ├── isolation.ts         # WorkspaceIsolationManager: read-only / isolated-worktree / shared-cwd
│   │   ├── dsh-discovery.ts     # 本机 DSH 可用性探测与安全只读模型发现（不触碰 .env 明文）
│   │   ├── engine.ts            # CompareEngine: 并发调度、40ms Delta 节流广播、中止与生命周期清理
│   │   └── runners/
│   │       ├── types.ts         # CompareHarnessRunner 接口契约
│   │       ├── dsh-headless.ts  # DSH Headless --patch + NDJSON 流式解析器
│   │       └── api-harness.ts   # 内置多协议 SSE 流式 ReAct/Tool-Calling 执行器 + 模型拉取/探活
│   └── client/
│       ├── index.ts             # defineClientPlugin 注册页面、3 个插槽与命令面板指令
│       ├── env.d.ts
│       ├── types.ts
│       ├── utils/markdown.ts    # 零依赖 XSS 安全 Markdown 渲染与代码块复制/折叠增强
│       ├── CompareArenaPage.vue # 主对比台（负边距铺满视口 + 协作台 URL 参数自动绑定）
│       └── components/
│           ├── CompareTopBar.vue
│           ├── CompareColumn.vue
│           ├── CompareComposer.vue
│           ├── StatsDrawer.vue
│           ├── ProviderManagerModal.vue
│           ├── DiffModal.vue
│           ├── HistoryPresetsDrawer.vue
│           ├── WorkspaceCompareAction.vue  # slot: workspace.header.actions
│           ├── CompareDashboardWidget.vue  # slot: dashboard.widgets
│           └── CompareStatusBadge.vue      # slot: statusbar.right
└── test/
    └── harness-compare.spec.ts
```

---

## 3. 核心契约与数据模型

### 3.1 `CompareHarnessRunner` 抽象与事件归一化
所有执行引擎统一实现：
```ts
export interface CompareHarnessRunner {
  readonly engine: 'dsh-headless' | 'api-harness'
  run(input: RunnerExecuteInput, hooks: RunnerEventHooks): Promise<RunnerExecuteResult>
}
```
流式回调 `RunnerEventHooks` 统一归口以下事件：
- `onThinkingDelta(delta: string)`
- `onTextDelta(delta: string)`
- `onToolStart(event: { callId: string; toolName: string; argsPreview: string; argsJson?: string })`
- `onToolEnd(event: { callId: string; toolName: string; ok: boolean; resultPreview: string; errorText?: string; durationMs: number; exitCode?: number })`
- `onUsage(usage: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; cacheReadTokens?: number })`
- `onExternalSessionId(extSessionId: string)`

### 3.2 工具失败归因分类（`FailureCategory`）
`telemetry.ts` 对每条失败的 Tool Call 按以下枚举自动归类，驱动实时统计与长期排行榜：
- `none`（成功）
- `schema_error`（参数格式错误、JSON 解析失败、缺少必填字段、类型校验失败）
- `permission_denied`（只读模式拦截写盘、路径越界、拒绝审批）
- `timeout`（单次命令/请求超时）
- `repeat_loop`（连续 3 次或同轮 4 次以上相同工具+归一化参数死循环）
- `exec_error`（命令非零退出码、文件不存在、工具运行时异常）
- `provider_error`（模型上游 API 限流/鉴权/网络中断）
- `aborted`（用户主动中止或插件卸载中止）

### 3.3 SQLite Schema（`hc_*` 前缀，建于 `ctx.storage.rawDb`）
> **重要约束**：`rawDb` 生命周期归基座 `StorageService` 所有，插件停用时**不得调用 `rawDb.close()`**。

| 表名 | 用途 | 核心字段 |
| :--- | :--- | :--- |
| `hc_providers` | 模型渠道配置 | `id, name, protocol, base_url, auth_mode, env_var, encrypted_or_local_secret, models_json, is_builtin, updated_at` |
| `hc_sessions` | 对比会话元数据 | `id, title, workspace_id, cwd, default_engine, isolation_mode, memory_enabled, blind_mode, tags_json, columns_json, created_at, updated_at` |
| `hc_turns` | 每轮用户输入与上下文 | `id, session_id, turn_index, prompt, attachments_json, memory_context, target_column_id, created_at` |
| `hc_runs` | 单栏单轮执行遥测快照 | `id, turn_id, session_id, column_id, column_label, engine, provider_id, model_id, reasoning_effort, status, external_session_id, thinking_text, output_text, error_text, metrics_json, diff_summary_json, started_at, finished_at` |
| `hc_steps` | 思考/工具/输出时间线明细 | `id, run_id, seq, kind, tool_name, call_id, args_json, result_text, ok, failure_category, duration_ms, created_at` |
| `hc_verdicts` | 人工裁决与记忆沉淀记录 | `id, session_id, turn_id, winner_column_id, ratings_json, notes, memory_commit_status, memory_commit_id, created_at` |
| `hc_presets` | 复测模板（Prompt Presets） | `id, name, description, prompt, attachments_json, tags_json, isolation_mode, memory_enabled, updated_at` |

### 3.4 隔离模式状态机（`WorkspaceIsolationManager`）
1. **`read-only`**：直接返回原 `cwd`；DSH 引擎传 `--permission-mode read-only --approval-policy never`，API 引擎禁用写盘工具并在模型调用写工具时显式返回 `permission_denied`。
2. **`isolated-worktree`**：
   - 若源目录为有效 Git 仓库且存在 `HEAD`：执行 `git worktree add --detach <tmpRoot>/<sessionId>/<columnId> HEAD`；
   - 否则（非 Git 目录或空仓库无 HEAD）：创建隔离目录并拷贝源目录文件，跳过 `node_modules`、`.git`、`dist`、`.workbench-data`、`target`、`__pycache__` 等构建/依赖目录，同时生成基线 SHA-256 清单；
   - 运行结束后可按 `(sessionId, columnId)` 计算 `FileDiffSummary[]`，支持**一键应用胜出栏改动回原 `cwd`**（严格做 `safeJoin` 路径越界检查）与**一键清理隔离工作区**；插件卸载时自动清理全部未回收的隔离工作区。
3. **`shared-cwd`**：所有栏直接共享原 `cwd` 执行。

---

## 4. 控制面通信契约（RPC / WS / HTTP）

### 4.1 响应式 State & 流式广播
- **State Key**：`hc:status`（实时推送活跃运行数、DSH 可用状态、渠道数量、记忆桥接在线状态）
- **WS Event Push**：`event: 'hc:event'`，载荷按 `type` 区分：
  - `run:started` / `run:completed` / `run:aborted`
  - `run:delta`（40ms 批处理节流携带 `thinkingDelta` / `textDelta` 与最新轻量指标）
  - `step:start` / `step:end`（工具调用起止即时推送）
  - `session:updated`（会话状态/裁决变化）

### 4.2 RPC 方法（`hc:*`）
- **环境与渠道**：`hc:bootstrap`、`hc:providers.list`、`hc:providers.save`、`hc:providers.delete`、`hc:providers.test`、`hc:providers.fetchModels`
- **会话与执行**：`hc:sessions.list`、`hc:sessions.create`、`hc:sessions.get`、`hc:sessions.update`、`hc:sessions.delete`、`hc:sessions.persistTemp`、`hc:run.send`、`hc:run.retryColumn`、`hc:run.abort`
- **统计与排行**：`hc:stats.leaderboard`
- **Diff 与隔离工作区**：`hc:diff.text`、`hc:diff.workspace`、`hc:isolation.applyWinner`、`hc:isolation.cleanup`
- **裁决与记忆闭环**：`hc:verdict.save`、`hc:memory.search`、`hc:memory.commitSummary`
- **复测模板与附件**：`hc:presets.list`、`hc:presets.save`、`hc:presets.delete`、`hc:fs.readContextFile`、`hc:workspaces.list`

### 4.3 可逆 HTTP 路由（插件停用自动 404）
- `GET /api/plugins/harness-compare/health`：返回插件状态、DSH 可用性、活跃运行数与记忆状态；
- `GET /api/plugins/harness-compare/export/:sessionId?format=md|json`：导出单次对比完整 Markdown 报告或原始 JSON 遥测数据。

---

## 5. 前端装配与 UI 规范

1. **挂载入口**：
   - 主页面 `/plugins/harness-compare`（`title: '模型对比台'`, `icon: 'cpu'`, `order: 15`）
   - 协作台顶栏插槽 `workspace.header.actions`：渲染「模型对比」按钮，点击自动携带 `?workspaceId=<id>&cwd=<cwd>` 跳转；
   - 概览插槽 `dashboard.widgets`：展示累计对比次数、平均工具失败率与快捷入口；
   - 状态栏插槽 `statusbar.right`：实时显示当前运行中对比任务状态。
2. **主视图自适应布局**：
   - `.hc-arena-root` 使用 `margin: -20px -24px; height: calc(100% + 40px);`（嵌入态自动匹配 `-18px -24px`）无侵入铺满宿主 `.dsh-content`；
   - 严格使用 `--dsw-alias-*` 令牌与 `.dsh-*` 基础控件类，完美适配浅色/深色主题与 `?embed=1` 模式。

---

## 6. 测试与验收标准

1. `tsc` 服务端与客户端全量类型检查 0 错误；
2. `vite build` 成功输出内联样式的独立 ESM 前端入口；
3. Vitest 单元与 Cordis 集成测试覆盖：
   - 8 类失败归因与重复循环检测、指标汇总、行级 Diff；
   - `read-only`、`isolated-worktree`（Git worktree + Diff + 应用 + 清理）与非 Git `temp-copy` 降级；
   - DSH `--patch` 构建（零明文密钥）与 NDJSON 解析；
   - 完整基座内核加载插件 → Mock SSE 双栏并发工具调用对比 → WS 流式事件 → 失败率统计 → 排行榜 → 无痕转永久 → 记忆沉淀 → 插件停用路由 404 零泄漏清理；
4. 生产模式实盘启动内核并探活 HTTP/客户端入口资源。
