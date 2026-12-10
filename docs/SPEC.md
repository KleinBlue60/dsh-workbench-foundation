# DSH Workbench Foundation（工作台基座）· 项目总规范（Master SPEC）

> **需求状态**：需求确认已完结 · 一期定稿 & 远期四阶段蓝图确立（`2026-12-09`）  
> **终局定位**：独立于 DSH 自成完整 Harness，作为大模型通用装甲部署于电脑、手机、边缘设备、机器人、机器狗等智能终端  
> **当前基线**：Stage I（DSH 寄生孵化）`M0–M5`（`Phase A / B / C`）已全量验收通过 · Spec v3.3 契约落地 · `DESIGN.md` v2.0 · `harness-compare` UI v2 原型（6 入口）已定稿归档  
> **DSH 宿主兼容基线**：本机实证 `v0.2.2-rc.5`，前向对齐官方 `v0.2.3-alpha.4`（Node `^24.22.3 || >=26.13.1`、React 19 & `ui-slots` 隔离、`SessionStore`/`SessionData`、`enter_worktree`、Cordis 4.2）  
> **快速导航**：[TODO.md](../TODO.md)（任务排期与缺陷台账） · [README.md](../README.md) · [architecture.md](./architecture.md) · [interfaces.md](./interfaces.md) · [pitfalls.md](./pitfalls.md)

---

## 1. 产品定位与四阶段演进蓝图

### 1.1 双重定位与四条核心设计哲学
本项目当前依托 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 孵化，但**终局并不依附于 DSH**：

- **远期终局（独立于 DSH 的泛平台大模型装甲 / Independent Harness）**：工作台最终脱离 DSH 独立运行，自成一套完整 Harness——作为大模型连接数字世界与物理世界的**通用装甲（Exoskeleton）**（统一承接感知输入 → 鉴权与数字/物理安全护栏 → 持久记忆与事件同步 → 工具/执行器调度 → 多设备群体协同），可部署于**电脑、手机、边缘计算盒、机器人、机器狗**等任意智能设备。
- **一期孵化策略（先在 DSH 中寄生迭代）**：不在第一天空想重造整个生态，先以极薄微内核寄生在 DSH 桌面端高频实战中，打磨好传输底座、增量同步日志、隔离沙箱、权限代数与原子组件契约，同时以 `C9` 死守内核与能力层对 DSH 的零耦合，确保未来平滑脱壳。

始终贯彻四条设计哲学：
1. **外观 100% 跟随宿主**：嵌入 DSH 时直接消费 `--dsw-alias-*` 令牌与 `body[data-ds-dark-theme]`，不造主题开关；独立态跟随系统 `prefers-color-scheme`，色彩仅留给 Harness 头像辨识色与语义状态色。
2. **原生能力绝不重造**：DSH 已提供的对话框、原生审批弹窗、离线 `SenseVoice` 语音输入与原生 `Worktree Review` 100% 直接复用；日常主交互以轻 React 组件挂入 DSH 原生 Slots，不塞主对话 iframe、不造第二套主输入框。
3. **万物皆最小原子组件**：所有能力以 `ComponentManifest`（含 `layer` 与 `runtime` 物理进程归属）声明装配，核心基础设施与上层业务严格解耦。
4. **分级强制物理隔离**：默认即以独立会话 + Git Worktree（或受控非 Git 临时副本）防覆盖串台，外部 CLI 接入同步阻断拦截，高危/对抗及具身物理执行交由确定性硬护栏隔离。

### 1.2 四阶段演进蓝图（Stage I → Stage IV）

| 阶段 | 里程碑 | 核心目标与演进范围 | 阶段边界（防提前过度设计） |
| :--- | :---: | :--- | :--- |
| **Stage I · DSH 寄生孵化期（当前一期）** | `M0–M6`（`Phase A → B → C`） | 1. **基座**：Slice 1（已完）→ Slice 2（纯 DSH 跨进程代理与多会话隔离接力）→ Slice 3（Claude Code 适配器与 L2 同步审批）→ Slice 4（DSH 原生 React Slots 融合 + `comp-compare`）；<br>2. **对比台**：Phase A（P0 `RT-04`/`05`/`06` 止血）与 Phase C（UI v2 三切片 + 存量 P1/P2 与 `RT-37`）。 | 仅聚焦**单台电脑**；一期不编写独立壳、移动端或硬件控制代码，语音直用 DSH `SenseVoice`（仅预留 `VoiceProvider`），严格守住 DSH 可脱壳边界（`C9`）。 |
| **Stage II · 脱壳独立 Harness 与内核 Rust 化** | `M7`（`Phase D1`） | 1. **内核下沉**：将 2.1 无状态与持久化底座平滑替换为跨平台轻量 **Rust Sidecar / 独立二进制内核**（支持 x86_64 / ARM64 / 嵌入式 Linux）；<br>2. **自主运行时**：补齐脱离 DSH 的 **Self-Harness Runtime**（LLM 工具循环、模型路由、规则与记忆编排，可吸收演进 `api-harness`，同时保留 DSH/Claude/Codex 为可选子执行器）；<br>3. **独立端与移动端**：交付独立轻量桌面/Web 壳与手机端专项（`Tauri Mobile` + `dsh-go` + `iroh` + `sherpa-onnx`）。 | 保持 `SyncEventEnvelope`、`ComponentManifest` 与本地强鉴权 Wire Protocol 兼容；JS/TS 上层装配可继续复用或渐进下沉。 |
| **Stage III · 跨端协同与边缘无头部署** | `M8`（`Phase D2`） | 1. **跨物理机协同**：落地 `comp-adapter-device`（基于 `iroh` 与 `comp-sync-log` 实现弱网/断网断点续传与跨设备接力）；<br>2. **边缘无头运行**：提供无 UI 的 Headless Edge Daemon（借鉴 DSH `0.2.3` `ctx.environments` 分帧/取消宽限与 `env.origin` 回调模型），支持部署于树莓派、Jetson 等边缘算力板；<br>3. **空间拓扑视图**：桌面/平板大屏按需开放 2D 空间画布 `comp-canvas-view`。 | 边缘节点默认无头运行，不强制携带桌面/浏览器前端依赖。 |
| **Stage IV · 具身智能与泛设备大模型装甲** | `M9`（`Phase D3`） | 1. **感知与执行器端口**：抽象 `comp-sensor-port`（视觉/音频/IMU/雷达等传感流）与 `comp-actuator-port`（桥接 ROS2 / MAVLink / CAN / GPIO / 设备 SDK）；<br>2. **物理世界安全装甲（`L3-Physical`）**：建立独立于大模型的确定性硬护栏——融合 DSH `0.2.3` **Monotonic Guards（单调守卫，仅拒/限幅不可重排绕过）** 与 CUA **用户操作优先抑制** 机制（速度/力矩/电子围栏硬限幅、本地毫秒级 Watchdog、无条件硬件急停 E-Stop、断网本地安全降级自治）；<br>3. **异构群体协同**：跑通手机/电脑/机器狗/机器人等多终端联合协作闭环。 | **硬铁律**：大模型严禁绕过 `L3-Physical` 确定性安全层直驱物理执行器；急停与安全限幅必须在本地微内核/固件侧独立生效。 |

---

## 2. 项目文档体系与权威分层（SSOT 导航）

本项目采用**枢纽总 Spec + 专题基线 + 受保护工程宪章 + 单一任务台账**结构，避免信息重复与多头漂移：

| 层级 | 文档 | 权威职责（SSOT 分工） |
| :--- | :--- | :--- |
| **总规范枢纽** | `docs/SPEC.md`（本文档） | 全局定位、四阶段蓝图、C1–C9 核心约束、Decision Log 与全文档索引 |
| **进度与缺陷台账** | [TODO.md](../TODO.md) | 唯一里程碑排期（Phase A → B → C → D1/D2/D3）、切片清单与 `RT-01`–`RT-38` 全量对账 |
| **视觉交互宪法** | [DESIGN.md](./DESIGN.md)（v2.0） | 原生融入原则、Token 映射、字号/圆角/间距标尺与 AI 生成红线 |
| **工程宪章（DevFlow 受保护）** | [architecture.md](./architecture.md) · [interfaces.md](./interfaces.md) · [pitfalls.md](./pitfalls.md) | 技术栈、两物理进程与 8 条 `archRules` 依赖约束；CLI/IPC/HTTP/WS/RPC 外部契约；实证踩坑沉淀 |
| **组件架构与外部契约** | [workbench-atom-canvas-spec.md](./specs/workbench-atom-canvas-spec.md)（v3.3） | 4 层全组件化清单、TS 外部契约（源码对齐 [contracts.ts](../packages/shared/src/contracts.ts) 与 [protocol.ts](../packages/shared/src/protocol.ts)）、DSH `0.2.3+` 兼容边界、三层权限矩阵与 Slots 规范 |
| **宿主安全与停机基线** | [host-workbench-baseline.md](./specs/host-workbench-baseline.md) | `packages/{kernel,web,dsh-bridge,client-sdk,shared}` 已落地安全/停机/路由/缓存基线与剩余 `RT-37` |
| **对比台基线与 UI v2** | [harness-compare-baseline.md](./specs/harness-compare-baseline.md) · [harness-compare-ui-v2.html（已归档）](./archive/harness-compare-ui-v2.html) | `@workbench/plugin-harness-compare` 双引擎能力矩阵、隔离/安全边界、UI v2 已落地规范与归档原型、稳定 `data-testid` 契约与 UI Slices 1–3 |
| **一期重构实施计划** | [2026-12-05-thin-workbench-foundation.md](./plans/2026-12-05-thin-workbench-foundation.md) | 基座一期 Stage 0 硬边界实证、Slice 1（已完）及 Slice 2–4 切片设计 |
| **历史归档** | [docs/archive/](./archive/) | 早期演进文档、2026-12-03 红队快照 [redteam-review-2026-12-03.md](./archive/redteam-review-2026-12-03.md) 与已归档 UI v2 原型 [harness-compare-ui-v2.html](./archive/harness-compare-ui-v2.html) |

---

## 3. 不可裁剪核心约束（C1–C9）

| 编号 | 约束名称 | 硬性规定与技术边界 |
| :---: | :--- | :--- |
| **C1** | **两物理进程边界** | **DSH 宿主进程**（永不迁 Rust）运行 `packages/dsh-bridge`（`comp-bridge-dsh` + `comp-dsh-host-proxy`），是**唯一**能 `ctx.inject(...)` DSH 内存服务（必需 4 服务 `sessionController`/`sessions`（`0.2.3+` 由 `dsh-session-store` 提供）/`workspaceRegistry`/`tools` + 可选 `permissionPresets`/`worktrees`/`approval` 及 `0.2.3+` `sessionData`）的进程；**禁用已弃用的 `Session.create()`**，底层会话数据操作须经 `ctx.sessionController` 或 `ctx.sessionData`（自定义 fork 需传完整历史与 `parentSource`）；`ctx.worktrees` 对齐 `create`/`enter`/`exit`/`restore`（模型侧 `enter_worktree`/`exit_worktree`）；前端读取运行态须显式注入 `['uiSession', 'uiSession.sessionStatus']`。**独立内核进程**（`packages/kernel`）仅经强鉴权 `HostBridgeProtocol` 调用宿主代理，禁止跨进程注入幻觉。 |
| **C2** | **领域无关内核底座** | 2.1 内核底座（`comp-transport`、`comp-sync-log`、`comp-auth-pairing`、`comp-storage`、`comp-logger`、`comp-proc-runner`）对业务载荷保持 **Opaque Payload**。高频 `text-delta` 仅经 `ephemeral:stream` WS 帧扇出，**严禁落盘 SQLite `sync_events`**；状态事件须受 `channelId` 级 `expectedChannelSeq` CAS 与 `(channelId, idempotencyKey)` 唯一索引保护。 |
| **C3** | **一期本机强鉴权与安全基线** | 内核启动生成 256-bit 随机 `launchToken` 经 IPC 下发，**严禁入 URL Query**（命中返 `400 TOKEN_IN_QUERY_FORBIDDEN`）。HTTP API（除 `/api/health`）、`/mcp*` 与 `/ws` 强校验 Token（Header / `HttpOnly; SameSite=Strict` Cookie / WS 子协议 `wb-token.<token>`）+ Loopback `Origin` + `Sec-Fetch-Site`；HTML 强制 `CSP frame-ancestors`；`/workbench-bridge/restart` 仅允许 `POST` + 同源校验 + `X-Workbench-Bridge: 1`；静态入口做 URL 解码与 `realpathSync` 前缀校验。 |
| **C4** | **分级物理隔离与诚实边界** | **L1（日常默认）**：独立 Session + Git Worktree（`wb/<sessionId>` 前缀、依赖复用/`setupCommand`、启动期孤儿清理，非 Git 退化为受控忽略清单临时副本）+ 独立端口变量；**L2（外部 CLI 协议/Hook 拦截）**：诚实界定为防模型误操作的尽力而为拦截，**不伪装为 OS 硬隔离**；**L3（高危/对抗）**：须用 OS 级沙箱或远端容器。 |
| **C5** | **三层权限代数与防静默提权** | 权限严格序 `readonly (0) < ask (1) < auto (2)`。存在人类显式 `SessionPermissionGrant` 时 `sessionCeiling = grant.level`（不被 `globalDefault` 倒锁），否则 `min(globalDefault, sessionRequested ?? globalDefault)`；单步执行恒受 `stepEffective = min(sessionCeiling, step.permission)` 钳制，AI 生成超限步骤强制降档标黄。严禁插件调用 `selectModel` 或篡改宿主模型/Provider/密钥。 |
| **C6** | **DSH 原生能力复用与路线 A** | 主对话交互走 **路线 A（DSH 原生 React Slots）**：`conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab` / `shell.overlay`、`settings.section`；**前向兼容 `0.2.3+` React 19、`ui-slots` 独立插件化及包级 JS/样式隔离**（客户端组件外置共享 `react`，禁止硬编码旧槽位 DOM 层级选择器）。复用原生 `permissionPresets`、`SenseVoice` / `0.2.3+` 云端语音与 TTS（`conversation.input.activity`）及 `Worktree Review`；`approval/request` 与 `user-questions/request` 中间件须无条件 `await next()` 透传；遵循 Cordis 4.2 `ctx.emit()` 聚合抛 `AggregateError` 语义并自带监听器错误边界。`packages/web` 仅承接 `comp-compare` 等按需独立视图。 |
| **C7** | **对比台公平性与安全边界** | 1. 隔离回写须经 `realpathSync` 路径围栏并严格限制在 `repoSubdir` 内（`RT-04`）；<br>2. `api-harness` 缺 `web`/`subagent`/`planning` 与通用 MCP 时在 UI 显式禁用标注，不重造平行工具链（`RT-05`）；<br>3. 结构化输出/`reasoningEffort`/`temperature` 的静默降级或改写须写入 `RunMetrics` 并在 UI 显式披露（`RT-06`）；<br>4. `local-secret` 明文落盘 `.workbench-data/workbench.db` 须持续向用户提示并推荐 `env-var`（`RT-17`）；<br>5. 盲测态严禁在栏头、覆写抽屉、应用确认框或导出中泄露模型身份（`RT-08`/`RT-20`）。 |
| **C8** | **可逆生命周期、运行基线与 Windows 优雅停机** | 插件全部路由、RPC、入口、插槽、定时器与子进程必须挂载于 `ctx.effect(...)`。仓库当前最低运行基线为 Node.js `>= 22.0.0`，**面向 DSH `v0.2.3-alpha.2+` 强制要求 Node.js `^24.22.3 \|\| >=26.13.1`**（`packages/dsh-bridge` 运行时探测须前向支持校验此下限）。`dsh-bridge` 在 Windows 上禁止向内核发 `SIGTERM`，须经 IPC 发 `workbench:shutdown`；`ServerService.stop()` 先调用 `closeAllConnections()`；桥接等待上限 `7000ms`（严格大于 `cli.ts` `6000ms` fail-safe）；超时兜底 `taskkill /T /F` + CIM 进程树清理，并严禁误杀 `external` 外部实例（对其 `/restart` 返回 `409`）。 |
| **C9** | **DSH 可脱壳红线与防提前膨胀** | 全部 DSH 专属胶水严格收口于 `packages/dsh-bridge`（`HostBridge` 层），`packages/shared`、`packages/kernel` 与 2.4 能力组件**严禁引入 DSH 专属概念或直接耦合**，确保 Stage II 可将宿主平级替换为独立桌面/移动/边缘/具身宿主；同时**一期严禁为 Stage II–IV 提前引入硬件/移动端重依赖**。 |

---

## 4. 已拍板需求与架构决策记录（Decision Log）

| 决策 ID | 日期 | 拍板结论 | 理由、边界与否决项 |
| :---: | :---: | :--- | :--- |
| **D-01** | 2026-12-07 | **双主线推进顺序锁定为 `Phase A → Phase B → Phase C → Phase D`** | 先止血当前默认启用插件（[workbench.yml](../workbench.yml)）`harness-compare` 的 3 项 P0 缺陷（`RT-04` 越权写删、`RT-05`、`RT-06`），再集中打通工作台基座 Slice 2–4 主线闭环，之后实施对比台 UI v2（Slices 1–3）与存量 P1/P2 收尾，最后另开会话推进二期移动端/Rust Sidecar。 |
| **D-02** | 2026-12-07 | **UI v2 原型（6 入口）终审定稿与归档；`RT-05` 采用「UI 显式禁用标注」** | [harness-compare-ui-v2.html](./archive/harness-compare-ui-v2.html) 已补齐全部 5 种状态流与宿主 `--dsw-alias-*` 令牌并验收通过（UI v2 Slice 1–3 全部源码落地后已归档至 `docs/archive/`）。`api-harness` 不重造 `web`/`subagent`/`planning` 与通用 MCP 工具，而是在 `ExperimentControlPanel.vue` 显式禁用并标注仅 `dsh-headless` 支持（`mcp` 注明仅控 `memory_*`）。 |
| **D-03** | 2026-12-07 | **文档采用枢纽模式；历史红队快照迁入归档** | 新建 `docs/SPEC.md` + 根目录 `TODO.md`；保留 `docs/specs/*` 与 DevFlow 受保护文档（`docs/{architecture,interfaces,pitfalls}.md`）不破坏既有代码/文档相对引用；`docs/specs/reviews/redteam-review.md` 归档至 `docs/archive/redteam-review-2026-12-03.md`。 |
| **D-04** | 2026-12-07 | **基座 Slice 3 Claude Code L2 同步阻断暂定 `PreToolUse` Hook 首选** | 首选 `PreToolUse` Hook 避免常驻 MCP 桥接进程开销（`--permission-prompt-tool` MCP 作为备选降级）；**Slice 3 阶段 0** 先对本机 Claude Code CLI 实证复核协议细节后再冻结实现。 |
| **D-05** | 2026-12-06 ~ 07 | **既有基线治理与已否决方案红线** | 1. `plugins/collab-legacy` 保持默认禁用作过渡参考，Slice 2–3 稳定后评估退役；<br>2. `.devflow/audit/2026-12-07-health.md` 报出的 12 个超 800 行文件随各自所在切片渐进拆分（`packages/dsh-bridge/index.js` 在 Slice 2 拆出 `comp-dsh-host-proxy` 时拆分）；<br>3. **严禁回退的已否决方案**：不在生产链路强绑 `flockd`；不本机免鉴权裸奔；不在主对话塞 iframe 或重造输入框/审批/语音；不现阶段从零用 Rust 重写整个仓库。 |
| **D-06** | 2026-12-09 | **确立四阶段远期蓝图：DSH 寄生孵化 → 泛平台独立大模型装甲** | 明确终局定位为独立于 DSH 自成 Harness、可部署于电脑/手机/边缘设备/机器人/机器狗等智能终端的通用大模型装甲；一期坚持先在 DSH 内寄生迭代打磨内核与组件生态，严守 `C9` 可脱壳边界，按 `Stage I → II → III → IV` 分步演进，不打破既有 `Phase A → B → C` 一期节奏。 |
| **D-07** | 2026-12-09 | **DSH 宿主基线前向对齐官方 `v0.2.3-alpha.4` 破坏性变更** | 本机当前已装 `v0.2.2-rc.5`，但 Slice 2–4 的 `comp-dsh-host-proxy` 与原生 React Slots 从设计期直接对齐 `v0.2.3-alpha.4`（Node `^24.22.3 \|\| >=26.13.1`、React 19 & `ui-slots` 隔离、`SessionStore`/`SessionData`、`ctx.worktrees.{create,enter,exit,restore}` & `enter_worktree`、Cordis 4.2 `AggregateError` 及 `uiSession.sessionStatus`），防止刚实现即被上游升级破坏；详细实证剖析沉淀于记忆库 `dsh-v023-architecture-deep-dive`。 |

---

## 5. 各切片开工前轻前置核验（非需求缺口）

以下 4 项属**工程实证或局部增量 UI 设计补全**，不阻塞需求定稿与 Phase A/Slice 2 启动：

1. **Slice 2 / Slice 4（DSH `v0.2.3+` 实机升级复核）**：若本机 DSH 从 `0.2.2-rc.5` 升级至 `0.2.3+`，Slice 2 编码前实测 `ctx.sessionData` 与 `ctx.worktrees.{create,enter,exit,restore}` 运行时签名；Slice 4 编码前实测 React 19 + `ui-slots` 包级隔离下 4 处目标槽位及 `uiSession.sessionStatus` 注入表现。
2. **Slice 3 阶段 0（Claude Code L2 协议实证）**：动手编码 `comp-adapter-claude` 前，实测本机 Claude Code CLI 版本对 `PreToolUse` Hook stdin/stdout JSON 同步阻断与退出码的真实行为（若与预期不符则按 D-04 切换 `--permission-prompt-tool` MCP）。
3. **Slice 4 阶段 1（DSH 原生 Slots 局部线框）**：按 `dev-workflow-guard` 规则，4 处原生 Slots（`conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab` / `shell.overlay`、`settings.section`）属「宿主原生槽位局部增量 UI」，编码前补充 `≤15 行 ASCII 线框 + 关键状态表` 即可。
4. **Phase C（`#7.6` 中性人设抓包实证 — ✅ 已实证）**：已在真实 DSH CLI + mock 上游抓包实证 `tools.enabled && neutralPersona` 时 `includeRuntimeContext: true` 不会在系统提示词或 `<system-reminder>` 中泄露模型/provider 名称，且可通过新增 `injectRuntimeContext` 开关彻底关闭。

---

## 6. 全局基线验证与架构门禁

全仓当前包含 **7 个 Workspace 包**（5 个 `packages/*` + 2 个 `plugins/*`）与 **6 个 Vitest 测试套件**；本地开发最低要求 Node.js `>= 22.0.0`（对接 DSH `v0.2.3-alpha.2+` 宿主目标基线为 **`^24.22.3 || >=26.13.1`**）。任何功能切片完成均须通过以下全部命令，且不得违反 [architecture.md](./architecture.md) §3.2 与 `.devflow/config.json` 中定义的 8 条 `archRules` 与单文件 `<= 800` 行约束：

```powershell
# 全仓类型检查（含 vue-tsc）
pnpm run typecheck

# 全仓生产构建
pnpm run build

# 全仓回归测试（6 个测试套件）
pnpm run test
```
