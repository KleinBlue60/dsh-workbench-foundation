> [!WARNING]
> **已归档 / 已推翻（勿按本文实施）**：本文是 `2026-12-21` 的早期未拍板调研草稿。正式方案已由唯一活跃主文档 [2026-12-21-dsh-task-board-design.md](../plans/2026-12-21-dsh-task-board-design.md)（§6 决策演进日志第 1 条）拍板取代：**明确否决 Flock 外部总线依赖**，改为 **DSH 原生事件流 + 标准 MCP / HTTP / SSE（零外部总线、零 CLI 强绑）**。

# 跨项目多 Harness 派单流：Flock v0.3.1 实测与 DSH 原生前端调研交接稿

> **生成日期**：`2026-12-21`  
> **状态**：**仅汇总事实与候选方案，尚未做最终决策**（供新开会话讨论拍板）  
> **参考走查**：`C:\Users\win10\.gemini\antigravity\brain\026c9b21-9878-43d5-acb4-2322b874eb3d\walkthrough.md`（Phase 0 GitHub Issues × `dsh headless` 闭环实测）

---

## 1. 背景与仓库基线快照

- **目标仓库**：`KleinBlue60/dsh-workbench-foundation`（`D:\项目文件\antigravity\工作台\工作台基座`）
- **Git 状态（截至本文生成，未做任何业务代码修改）**：
  - 远端 `origin/main` 停在 `74b6c76`；
  - 本地 `main`（`HEAD` = `a88aaf5`）领先远端 **3 个未推送提交**（含 V2-M3 `transport-iroh`、`nodes/android-adb` 与 `dsh-gateway` 验收记录）；
  - 当前主工作区另有 **26 个未提交的 V2-M4 改动**（18 个 modified + 8 个 untracked，含多租户隔离、`workbench/tcp-tunnel/v1`、`docs/relay-deployment.md` 等）。
- **协作骨架现状与命名冲突**：
  - 仓内尚无 `AGENTS.md`、`.github/` 模板（Issue/PR）与 `tests/contracts/`；
  - 受保护文件 `.devflow/config.json` 使用旧版标签（`agent:ready` / `agent:in-progress` / `agent:pr-open`）与 `devflow/` 分支前缀，与参考走查 `walkthrough.md` 的 Phase 0 实测标准（`agent-ready` / `in-progress` / `needs-review` + `agent/issue-<N>-<slug>`）存在冲突。
- **DSH 内置代码管理评估结论（仅作事实记录）**：
  - 本机 DSH Desktop 已激活官方扩展 `dsh-experimental-forge-bundle`；标准 Git / Forge 操作的是当前工作区的 Git 仓库（`commit` 写本地，触发 `push`/PR 才同步到 `origin`）。
  - 但直接将多 Harness 派单流绑定到 DSH 代码管理 UI 存在跨 Harness 通用性差、易误混主工作区未提交改动的问题；底层统一走 `git` + `gh` CLI + 独立 `git worktree` 更利于跨 Harness 复用和外部机械核验。

---

## 2. 本机 Flock `v0.2.5 → v0.3.1` 升级与运行基线

- **安装与校验**：已彻底卸载旧版 `0.2.5`（旧目录完全清空并清理残留空插件目录），下载并静默安装最新正式版 **`v0.3.1`**（发布于 `2026-12-20`）至 `D:\04-软件\CC的软件\Flock`；安装包 `Flock_0.3.1_x64-setup.exe` 的 SHA-256 与官方 `SHA256SUMS.txt` 完全匹配（`0e21d41dbef68621fae6aaa705006729cc430ad51baf5fa1700a7d1041a78ed6`）。
- **旧配置备份**：`C:\Users\win10\.gemini\antigravity\brain\a397d1e6-4c7e-4db3-93ca-421e2838d2fb\scratch\flock-backup-0.2.5`（不含本仓代码）。
- **适配器与体检状态**：
  - `flock apply all` 已完成 8 个已安装 Harness 的重接（`antigravity`、`dsh_desktop`、`claude`、`grok`、`codebuddy_cn`、`zcode`、`kimi`、`chatgpt`），全程零干扰（未改动各端模型、凭证、代理）；
  - 已通过 `explorer.exe` 常驻启动 `flock-desktop.exe` 与 `flock.exe`；
  - `flock doctor`：**`daemon_reachable: true`，`42/42 OK`，`0 FAIL`**；
  - 联邦与 Iroh 侧车：`enabled=false`、`listen_mode=loopback_only`、`iroh.installed=false`（按需可通过 `flock federation iroh install` 或桌面端安装，检测到最新模块版本 `0.3.1`）。
- **已踩并已修复的本机真实冲突**：
  - `v0.3.1` 首次 `apply` 将 `# >>> flock-managed >>>` 块追加在 `C:\Users\win10\.dsh\profiles\desktop\cordis.patch.yml` 末尾 `llm-pi-ai # magpie` 之后；运行中的 `magpie` 文件监听会立即改写该处缩进（加 8 个前导空格）或在加空行后直接删除开头标记，导致 `flock doctor` 报 `dsh_cordis_patch` / `dsh_partial_install` 失败。
  - 修复方式：将该受管块移回 `maxParallelToolCalls: 99` 与 `- id: llm-pi-ai # magpie` 之间（原 `v0.2.5` 位置），等待复检稳定且 `flock doctor` 全绿。
  - **注意**：今后再次执行 `flock apply dsh` 时，需留意是否再次把受管块追加到 `magpie` 区块下方。
- **生效状态**：重启 DSH Desktop 后，`dsh` 已上线（`online=true`、`active_sessions=1261`、`busy=false`）；若 Antigravity 尚未重启，建议新开会话/重启以确保完全加载 `0.3.1` 插件。

---

## 3. Flock `v0.3.1` 隔离实测报告（文档声称 vs 本机真实行为）

> 实验目录：`C:\Users\win10\.gemini\antigravity\brain\a397d1e6-4c7e-4db3-93ca-421e2838d2fb\scratch\flock-lab`（完全隔离，零污染工作区）。

### 3.1 节点真实可用性矩阵（「名义在线」≠「真能派单」）

| 节点 | `flock_roster` 状态 | 入站方式 | 实测结论 | 实测根因 / 备注 |
| :--- | :--- | :--- | :--- | :--- |
| **`antigravity`** | `online=true` | `push_gui` | ✅ **已通** | 主控发起方，原生 `flock_wait_inbox` 后台唤醒正常 |
| **`dsh`** | `online=true` | `push_gui` | ✅ **真通（极快）** | 单次 `cwd` 隔离往返 **`10s`**；2 步 Goal DAG 全程 **`17.2s`**，磁盘产物已独立核验 |
| **`claude`** | `online=true` | `push_cli` | ❌ **假在线（失败）** | `claude CLI failed: Not logged in · Please run /login` |
| **`chatgpt`**（`codex`） | `online=true` | `push_cli` | ❌ **假在线（失败）** | `codex app-server failed: 401 Unauthorized`（其自身配置的 API Key 无效，端点为 `https://api.deepseek.com/responses`） |
| **`grok`** | `online=true` | `push_cli` | ⚠️ **未实测** | 同为检测到 CLI 二进制即标 `online`，派单前需实测鉴权 |
| **`codebuddy_cn`** | `online=true` | `pull_inbox` | ⚠️ **不可主动推送** | `can_push_inbound: false`，`doctor` 提示旧版 wrapper 缺 headless `--cli` |
| **`kimi` / `zcode`** | `online=false` | `pull_inbox` | ⏸️ **离线** | 无 CLI 或未配置 headless 凭证 |
| **`qoder`** | `online=false` | `push_cli` | ⏸️ **未安装** | 本机未检测到 Qoder |

### 3.2 核心机制实测结论

| 机制 / 文档宣称 | 本机实测表现 | 结论与真实摩擦点 |
| :--- | :--- | :--- |
| **`flock_send` + `new` 会话 `cwd` 隔离** | `dsh` 新建会话后 `pwd` 精确落在 `scratch\flock-lab`，读出 `FLOCK_LAB_NONCE=ANTIGRAVITY-FLOCK-031-20261221`，**`10s`** 完成回信，零回声 | ✅ **核心可用** |
| **`v0.3.1` 入站消息头带 `message_id`** | DSH 实际回复称：入站消息头仅有 `[Flock room ...]`，**未直接附带 `message_id`**，是其自查 `flock_room_history` 补的，且 `reply_to` 为 `null` | ⚠️ **与发布说明存在差异**（至少 DSH 插件侧未注入 `message_id`） |
| **`flock_goal` 2 步串行 DAG（无 `verify_cmd`）** | `step1` **`8.6s`** 写 `step1.txt`（`STEP1_OK`）并主动调 `report(done)` → 自动解锁 `step2` → **`8.6s`** 读 `step1.txt` 写 `step2.txt`（`STEP2_READ_STEP1_OK`）并 `report(done)` → `completed`（磁盘已独立核验） | ✅ **超预期稳定**（实测写文件未卡弹窗；注意无 `verify_cmd` 时仍采信 worker 自报） |
| **`flock_wait_inbox(goal_id=...)` 唤醒粒度** | 每次内部 `flock-goal` 系统事件都会触发唤醒（`create` 后 `100ms` 即唤醒返回 `Dispatching task [step1]`），调用方必须手动推进 `after_message_id` 并重挂等待 | ⚠️ **噪声偏多**，编排脚本须循环推进游标 |
| **`flock_wait_inbox` 失败感知延迟** | `claude` 与 `chatgpt` 投递失败后，**未提前唤醒**，死等满 **`60s`** 超时才在 `status_snapshot.unresolved_deliveries` 返回报错 | ⚠️ **明显坑点**（长超时下会白等） |
| **`verify_cmd` 人工审批防作弊门禁** | 带 `verify_cmd` 创建的 Goal 停在 `pending_approval` 未执行；`antigravity` 尝试自调 `control(approve)` 与 `control(skip_verify)` 均被硬拒绝（`only human/admin may ...`），已清理取消 | ✅ **防作弊硬门禁真实生效**（AI 无法自批或跳过验收） |
| **`flock_sessiongraph` 跨端检索** | 索引 `2121` 会话 / `99146` 条目 / `136` 工作区（约 `114 MiB`），中文检索 `"工作台基座"` 秒回 `115` 条 | ✅ **开箱可用** |
| **Windows 升级写入 `cordis.patch.yml`** | 如第 2 节所述，默认追加在 `magpie` 块之后会被实时改写/删标记 | ⚠️ **本机真实环境冲突** |

---

## 4. 现成方案对标与「前端放进 DSH」可行性分析

### 4.1 关键实证：`dsh-plugin-flock` 无前端
- 检查 `D:\04-软件\CC的软件\Flock\adapters\dsh-plugin-flock\package.json` 与 `lib/host.d.ts`：当前仅导出后端 `./lib/host.js`（连接 `flockd` WS + 注册 10 个 Agent 工具），**无 `dsh.client`、无任何 UI Slot**，因此默认仍需另开独立桌面窗 `flock-desktop.exe`。

### 4.2 将多 Harness 前端放进 DSH 的架构红利
- 若保留 `flockd` 作为底层多端通信与 DAG 引擎，只在 DSH 上构建极薄原生前端插件（Host 侧经 `connection.admit()` Fail-Closed 代理本机 `127.0.0.1:47200`，浏览器不接触任何明文 Token；Client 侧挂 React 19 `sidebar.panellist`）：
  1. **零重造 9 端通信底座**：直接复用 Flock `0.3.1` 的会话发现、队列、Goal DAG、`verify_cmd` 门禁与 SessionGraph；
  2. **补齐本机实测痛点**：可在 UI/代理层增加真假在线探活、投递失败秒级标红、`git worktree` / GitHub PR 独立复核视图；
  3. **与 V2-M4 手机远程刚需合体**：`flock-desktop.exe` 是本地桌面窗口、手机无法直连；把前端放进 DSH 后，出门用手机通过 **Iroh 隧道（`workbench/tcp-tunnel/v1`）打开 `dsh web`**，即可直接派单、看多端进度并一键审批 `verify_cmd`。

### 4.3 业内与 DSH 生态参考项目清单

| 分类 | 项目 / 包名 | 关键可借鉴点 | 局限 / 与目标差距 |
| :--- | :--- | :--- | :--- |
| **DSH 官方内置** | `Agent Teams`（`@deepseek-ai/dsh-agent-team`） | 原生共享任务板（CAS 认领 + 依赖） | 仅限 DSH 内子代理、共享同一工作区目录、无 `worktree`、不跨 Antigravity |
| **DSH 官方扩展** | `@deepseek-ai/dsh-subagent-claude-code` / `@deepseek-ai/dsh-subagent-codex` | DSH 内原生委派本机 Claude Code / Codex | 不含 Antigravity 与跨机联邦 |
| **DSH 官方可选** | `dsh-experimental-tool-worktree` / `dsh-experimental-forge-bundle` | 原生 worktree 工具与仓库管理参考 | 需核实与多 Harness 外部 `gh` 流的边界 |
| **DSH 社区看板** | `alpacachen/dsh-kanban` | 共享 Kanban 面板直接嵌入 DSH Web UI | 仅管 DSH 内部会话，未对接 `flockd` |
| **DSH 社区看板** | `VictorKozachek/dsh-kanban` | 右侧栏 UI + 文件任务协议 + watcher 派发 | 同上，缺跨 Harness 与 PR 独立 `verify` |
| **DSH 社区看板** | `thomasvvugt/dsh-kanban-flow` | 严格列流转协议（`Backlog → To Do → In Progress → Review → Done`） | 同上 |
| **DSH 社区工作流** | `ruby1304/dsh-public-plugins`（`dsh-plugin-workflow-canvas`） | 结构化工作流画布插件写法 | 非多 Harness 派单控制台 |
| **独立编排标杆** | `BloopAI/vibe-kanban`（Apache-2.0，`npx vibe-kanban`） | 4 列极简看板 + 每任务独立 `git worktree` + 内置 Diff 审阅 | 独立 Web 应用，与 DSH / Antigravity 割裂 |
| **独立编排标杆** | `OrchestratorInc/agent-orchestrator` / `open-mercato/cezar` / `Claude Squad` | 单任务独立分支/`worktree` + `Working / Needs user / In review / Ready to merge` 签收流 | 独立桌面或 TUI 工具，非 DSH 原生插件 |

---

## 5. 待新会话拍板的开放决策清单（未做决定）

1. **决策 1：多 Harness 前端放在 DSH 的架构路线选哪条？**
   - **方案 A**：保留 `flockd` 底座 + 自研极薄 DSH 原生前端插件（如 `dsh-plugin-flock-console`），不动 `dsh-plugin-flock` 本体以免被 Flock 更新覆盖；
   - **方案 B**：先零代码试用 `alpacachen/dsh-kanban` / `VictorKozachek/dsh-kanban` 与 `npx vibe-kanban`，确认高频交互后再决定是否自研；
   - **方案 C**：放弃 `flockd`，在 DSH 内从零重写多 Harness 通信与 9 端适配（维护成本极高，一般不建议）。
2. **决策 2：下一步启动顺序选哪个？**
   - **①** 深度拆解 `alpacachen/dsh-kanban`、`VictorKozachek/dsh-kanban`、`BloopAI/vibe-kanban` 源码/交互细节；
   - **②** 先交付 DSH 侧栏多 Harness 控制台的单页可点击静态 HTML 原型（兼顾桌面侧栏 + 手机竖屏）；
   - **③** 先在 `工作台基座` 落地跨项目派单底座（`AGENTS.md` + `.github/` Issue/PR 模板 + `scripts/dispatch-issue.mjs` 含 `verify` 防作弊核验 + `tests/contracts/`）。
3. **决策 3：`工作台基座` 派单底座落地细项（此前初步倾向 A1–A3，待新会话复核确认）**
   - 隔离策略：独立 `git worktree` 从 `origin/main` 落地并提 PR（零污染 V2-M4 未提交改动） vs 直接在主工作区修改；
   - 最小范围：仅模板+规范 vs 含 `scripts/dispatch-issue.mjs`（含 `verify`）+ 契约测试 vs 加常驻轮询守护进程；
   - 标签体系：统一对齐 Phase 0（`agent-ready`/`in-progress`/`needs-review`/`blocked` + `agent/issue-<N>-<slug>`）并同步更新 `.devflow/config.json` vs 保留旧配置；
   - 验收深度：**4A**（本地契约+架构全检+同步远端 Labels+`dry-run`） vs **4B**（额外建 1 个无害试点 Issue 真跑 `Flock → DSH worktree → PR → verify` 闭环）。
4. **决策 4：近期参与派单的 Harness 范围**
   - 近期仅以实测打通的 **`antigravity` + `dsh`** 双主力推进，还是先自行修复本机 `claude` 登录态（`/login`）与 `codex` API Key 后一并纳入？

---

## 6. 硬约束与避坑备忘（Constraints）

1. **DSH 插件原生复用（`dsh-plugin-native-first`）**：不另建平行独立 Web 壳/平行端口/重写版；复用 Cordis `ctx.inject`/`ctx.effect`/`ctx.on`、`connection`/`webServer`、UI Slots 与宿主主题变量（`--dsw-alias-*`）。
2. **极简与渐进式 UI（`ui-minimal-progressive`）**：左轻选右精读、首屏仅「标题状态 + 1 句结论 + ≤3 指标 + 1 主动作」、次级详情与 `MOCK-ONLY` 切换条默认折叠。
3. **DSH `0.3.x` 插件开发红线**：
   - `engines.dsh` 必须写 `"^0.3.0-rc.1"`（禁写 `"^0.3.0"`）；`dependencies` 保持 `{}`；
   - 严禁将可选服务写进顶层 `export const inject`（必须 `apply()` 内懒注入 + `subCtx.effect` 清理）；
   - `connection.admit()` 拒绝时返回 truthy 对象 `{ rejection: 401|403 }`，**严禁 `if (!admitted)`**，须 Fail-Closed 检查；禁调 `conn.rpc.handle`；
   - UI Slot 严禁 `<iframe>` 嵌套、严禁引用未稳定内部包（如 `@deepseek-ai/dsh-client-ui-primitives`）。
4. **Flock 与防作弊红线**：
   - 遵循 Zero-Interference，绝不通过 Flock 改写任何 Harness 模型/凭证/代理；
   - 修改 `cordis.patch.yml` 时保持 `# >>> flock-managed >>>` 在 `llm-pi-ai # magpie` 区块之外；
   - 派单脚本不得盲信 `online=true` 或仅依赖 `wait_inbox` 超时，须检查 `unresolved_deliveries.status == "failed"`；
   - 绝不轻信 Agent 的 Flock 口头回执，防作弊依赖：**独立 `git worktree` + GitHub PR 文件白名单/逃生舱/`Closes #<N>` 机械复核 + 必要时独立重跑测试 + 人类独享 Merge 权**。
5. **本仓工程边界**：任何新增改动须保持 `pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test` 全绿；不得误动当前未提交的 26 个 V2-M4 文件。
