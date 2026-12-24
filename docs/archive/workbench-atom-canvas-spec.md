> [!NOTE]
> **已归档（v1 历史文档）**：本文为 v1 平行微内核与 DSH `v0.2.2–v0.2.3` 设计快照。当前活跃基座规范请查阅 [SPEC.md](../SPEC.md) 与 [architecture.md](../architecture.md)。

# 工作台基座 · 全组件化微内核与多会话/多 Harness 协作 Spec（SSOT v3.3）

> **文档状态**：定稿（SSOT v3.3 — 基于本机 DSH `v0.2.2-rc.5` 实证并前向对齐官方 `dsh-v0.2.3-alpha.4` 破坏性变更：Node `^24.22.3 || >=26.13.1`、React 19 与 `ui-slots` 隔离、`SessionStore`/`SessionData`、`enter_worktree` 与 Cordis 4.2；深度架构剖析见记忆库 `dsh-v023-architecture-deep-dive`）  
> **总规范入口**：[SPEC.md](../SPEC.md) · **任务台账**：[TODO.md](../../TODO.md)  
> **前端视觉宪法**：[DESIGN.md](../DESIGN.md)  
> **一期瘦身与切片计划**：[2026-12-05-thin-workbench-foundation.md](./2026-12-05-thin-workbench-foundation.md)  
> **底层宿主安全与停机基线**：[host-workbench-baseline.md](./host-workbench-baseline.md)

---

## 1. 第一性原理定位与不可裁剪 Constraints

1. **以「会话（Session）」为一等公民，兼容纯 DSH 与多 Harness**：
   - 日常 90% 场景仅依靠 `DS-Pro + DSH` 原生即可零负担运行单机多会话隔离接力，绝不为“多 Harness”强迫日常流程变重；
   - 遇到复杂安全盲审、配额分流或需要外部 CLI 专属工具链时，按需插拔外部 CLI 适配器（Claude Code / Codex）纳入同一套会话流。
2. **两物理进程清晰切分，严禁跨进程内存幻觉**：
   - **DSH 宿主进程**（永不迁 Rust）：仅承载薄桥接 `comp-bridge-dsh`（子进程生命周期、强鉴权本机通道、DSH 原生 React Slots 挂载）及 **`comp-adapter-dsh` 的宿主侧执行代理（Host Proxy）**（唯一能直接 `ctx.inject(...)` DSH Cordis 内存服务的模块）。
   - **独立内核进程**（`packages/kernel`）：承载领域无关基础设施底座与上层编排组件，通过**本机强鉴权 IPC/WS 协议（`HostBridgeProtocol`）**与 DSH 宿主进程双向通信，绝不在独立内核进程内假定能直接注入 DSH 宿主内存服务。
   - **DSH 可脱壳边界（DSH-Detachable）**：`comp-bridge-dsh` 仅为 Stage I 寄生孵化阶段的 DSH 宿主胶水，内核底座与 2.4 能力组件严禁引入 DSH 专属概念或耦合；Stage II 脱壳独立时，宿主胶水可平级替换为独立桌面/移动/边缘/具身宿主。
   - **终局 Rust Sidecar 替换边界**：未来稳定后，仅将 2.1 中**无状态与持久化内核底座**（`comp-transport`、`comp-sync-log`、`comp-auth-pairing`、`comp-storage`、`comp-logger`、`comp-proc-runner`）整体替换为跨平台 Rust Sidecar / 独立二进制内核，并通过固定本机 Wire Protocol（HTTP+WS JSON-RPC）对外提供服务；JS/TS 组件装配器（`comp-loader`）与宿主胶水层（`comp-bridge-dsh`）不强求迁入 Rust。
3. **对用户无感、对协议强鉴权（阻断本机跨站 WS 劫持 RCE）**：
   - 内核具备驱动代码执行 Harness 的高危权限，**严禁**本机 `127.0.0.1` 裸奔免鉴权；
   - 一期即强制落地本机一次性启动 Token（内核启动时生成 256-bit 随机密钥，经 IPC 或仅当前用户可读句柄传给 `comp-bridge-dsh`，**严禁出现在 URL Query**）；所有 HTTP API 与 WebSocket 握手均强制校验 `Bearer/Header Token + Origin 白名单 + Sec-Fetch-Site`，从根源封死恶意网页通过 `ws://127.0.0.1` 注入 prompt 触发 RCE 的路径。
4. **领域无关内核原则（Domain-Agnostic Core / Opaque Payload）**：
   - 内核基础设施底座仅面向通用持久化事件信封（`SyncEventEnvelope` + `channelId` 作用域 `expectedChannelSeq` + `idempotencyKey` 唯一幂等键）、临时流式透传通道（Ephemeral Stream）、进程运行与存储契约工作，对上层业务载荷保持 **Opaque Payload**；
   - **高频流式帧（如 `text-delta`）严禁落盘 SQLite `comp-sync-log`**，仅经内存 WS 通道实时扇出；只有回合起止、审批请求/裁决、步骤切换与产物接力等持久化状态事件才追加至 `comp-sync-log`。
5. **原生能力绝不重造（对齐本机 `v0.2.2-rc.5` 并前向兼容官方 `v0.2.3-alpha.4`）**：
   - **外观 100% 跟随 DSH**：不做任何主题开关与全局颜色选择，直接消费 `--dsw-alias-*` 与 `body[data-ds-dark-theme]`；
   - **前端挂载路线拍板（路线 A · 原生 React Slots 优先，前向兼容 `0.2.3+` React 19 与插件隔离）**：
     - 经本机 `v0.2.2-rc.5` 与官方 `v0.2.3-alpha.4` 源码实证，DSH 已向插件开放完整对话区原生 React Slots，因此 DSH 内日常主交互**直接以轻 React 组件通过 `comp-bridge-dsh` 挂入原生 Slots，绝不在主对话流里塞 iframe，绝不重造第二套主聊天输入框**：
       - `conversation.input.dock`：输入框上方薄状态条（当前多步接力开关 / 活跃隔离会话指示）；
       - `conversation.input.permission`：直接复用原生 `client-ui-permission-presets`，仅在跨外部 Harness 时按需扩展；
       - `conversation.chat.turnTail`：每回合末尾挂载「薄步骤摘要卡」与「外部 Harness 接力气泡投影」（`0.2.3-alpha.4` 另新增用户消息下方操作扩展槽与可复用 `directory.browser` 槽位，按需复用）；
       - `sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`（辅以 `shell.overlay`）：按需滑出 `comp-step-chain`（步骤链）与 `comp-session-drawer`（独立隔离会话详情/追问）；
       - `settings.section` / `settings.general.item`：挂载极简设置（可用执行端、分端默认权限、原生 SVG 图标或自选头像色）；
       - `conversation.input.activity`：由本机离线 `SenseVoice`（`0.2.3-alpha.3+` 另增云端语音识别与实验性 TTS 朗读）托管，工作台一期不碰麦克风。
     - **`v0.2.3+` 前端兼容硬要求**：
       - Web 与桌面客户端已升级至 **React 19**，`ui-slots` / `ui-primitives` / `ui-dockkit` 拆分为独立插件，CSS Modules 类名格式变更且支持按包启用实验性 JS/样式隔离：`comp-bridge-dsh` 客户端产物须外置共享 `react`，严禁依赖旧槽位 DOM 层级选择器或隐式全局样式；
       - 读取会话运行状态与待交互请求时，须遵循 `dsh-client-ui-session-status` 拆分规范，在前端插件 `inject` 中显式声明 `['uiSession', 'uiSession.sessionStatus']`。
     - `packages/web` 物理清零全部 5 个旧后台页与旧 `CollabWorkbenchView.vue`，收敛为仅承载按需独立视图（`comp-compare` 多方案对比页、未来 Stage III 2D 画布）的极简静态页，经 `sidebar.panellist` + `main` 按需打开。
   - **后端原生服务实证边界（`0.2.2-rc.5 → 0.2.3-alpha.4`）**：
     - 必需注入 4 服务：`['sessionController', 'sessions', 'workspaceRegistry', 'tools']`（严禁调用 `selectModel` 或篡改模型/Provider/密钥）：
       - **`SessionStore` / `SessionData` 拆分（`0.2.3-alpha.4`）**：`ctx.sessions` 由 `@deepseek-ai/dsh-session-store` 提供；**严禁调用已弃用的 `Session.create()`**，创建/恢复/fork 统一优先经 `ctx.sessionController`，必须操作底层数据时注入 `ctx.sessionData`（`SessionStore.prepare(data, { mode })`、`data.fork()`；自定义分支须传完整历史与 `parentSource`）；
       - **工具注册表与错误语义（`0.2.3-alpha.1/.3`）**：原单一工具执行器拆分为可组合 Native/PTC 注册表，失败统一携带结构化错误名与错误码（内置不可重排绕过的 `Monotonic Guards` 单调守卫）。
     - 可选注入 3 服务：`['permissionPresets', 'worktrees', 'approval']`（`0.2.3+` 可按需探测 `sessionData` / `environments`）：
       - `permissionPresets`（`@deepseek-ai/dsh-permission-presets`）：提供 `current(session)`、`set(session, presetName)`，按会话持久化写入 `permission/preset` + `sandbox/mode` + `approval/policy`，不污染其他会话；
       - `worktrees`（`@deepseek-ai/dsh-experimental-worktree`，随 `@deepseek-ai/dsh-experimental-forge-bundle` 启用）：对齐 **`0.2.3-alpha.1/.4` 契约**——已移除旧 `working_directory` 与委派 `cwd` 参数，模型侧工具为 `enter_worktree` / `exit_worktree`，Host 服务接口为 `ctx.worktrees.{create, enter, exit, restore}`（链接工作树 Git 写操作需额外授权，归档清理受 `cleanupOf(session, revision)` 管辖）；存在时优先复用，未启用或面向外部 CLI 时由 `comp-sandbox` 自动退化为原生 `git worktree add` 兜底；
       - `approval`（`@deepseek-ai/dsh-user-approval`）：默认 fail-closed，`approval/request` 与 `user-questions/request` 中间件必须无条件 `await next()` 透传给 DSH 原生弹窗，自身只做旁路状态同步。
     - **5 项宿主调用纪律**：① `sessionController.create` 严格只传 `workspaceId` 或 `cwd` 二选一；② 向活跃 DSH 会话投递消息强制 `mode: 'queue'` + Busy-Aware 空闲防抖队列；③ 监听 `agent/assistant-stream` 仅提取 `text-delta`（剔除 `reasoning-delta` 与 `usage`），仅在 `frame.type === 'end'` 判定回合结束；④ **Node.js 强制基线**：DSH `v0.2.3-alpha.2+` 已将 `engines.node` 提升至 **`^24.22.3 || >=26.13.1`**（当前本机 `0.2.2-rc.5` 内置 `24.21.0`），`comp-bridge-dsh` 运行时探测与产物须兼容此硬基线；⑤ **Cordis 4.2 事件语义（`0.2.3-alpha.4`）**：`ctx.emit()` 会跑完全部监听器后将同步异常聚合为 `AggregateError` 抛出（异步拒绝记入各自监听器日志），宿主代理须在监听器内做好错误边界且禁止解析旧错误栈格式。
6. **分级物理隔离与诚实安全边界（不搞安全剧场）**：
   - **L1（日常 90% 默认 · 防文件覆盖与上下文污染）**：强制独立 Session + Git Worktree（分支统一前缀 `wb/<sessionId>`；支持可声明依赖复用策略，如 `node_modules` 目录联接 / 白名单 `.env` 复制 / 可选 `setupCommand`，避免全新 Worktree 跑单测缺依赖；启动期执行孤儿 Worktree 清理以应对 Windows 句柄锁定）+ 隔离端口环境变量。
     - **非 Git 普通目录退化策略**：强制套用默认忽略清单（排除 `node_modules`、`.venv`、`.git`、`target`、`dist` 与超过阈值的大二进制文件）创建临时副本沙箱，超限时拒绝盲拷并提示用户；完成后由 `comp-handoff` 生成内置只读 Diff 确认回写（不假定存在 DSH Worktree Review）。
   - **L2（外部 CLI 工具层防误操作拦截 · 诚实界定为协议/Hook 级尽力而为）**：针对 Claude Code 等外部 CLI，必须接入其**同步阻断式工具拦截协议**才能实现路径围栏校验与 `comp-approval-gate` 同步放行/拒绝；**2026-12-07 拍板口径**：暂定以 **`PreToolUse` Hook 为首选同步阻断路径**（`--permission-prompt-tool` MCP 审批通道仅作备选降级），并在 Slice 3 阶段 0 对本机 Claude Code CLI 进行实证复核。明确声明：**L2 仅防模型误操作与非对抗越界，无法阻断恶意脚本在同用户进程权限下的 OS 级系统调用绕过**。
   - **L3（高危命令 / 对抗级强隔离）**：必须使用 OS 级沙箱（如 DSH `dsh-sandbox-windows-acl` / Windows AppContainer / Linux Bubblewrap）、容器或独立远端物理机。

---

## 2. 全组件化清单（单一职责 · 物理进程归属明确）

> 所有组件共享统一 `ComponentManifest` 声明契约，按进程边界严格划分，禁止跨进程直接共享内存对象引用。

### 2.1 内核持久化与传输底座（独立内核进程 · 终局整体迁 Rust Sidecar）
| 组件 ID | 单一职责 | 进程归属 | 一期定位 |
| :--- | :--- | :--- | :--- |
| `comp-transport` | 强鉴权 HTTP / WS 通道、Ephemeral 流式扇出与静态资源分发 | 独立内核（Rust 目标） | 一期必做 |
| `comp-sync-log` | 跨端持久化增量事件流（`channelId` 级 `expectedChannelSeq` CAS + `idempotencyKey` 唯一幂等，Opaque Payload） | 独立内核（Rust 目标） | 一期定死契约并落盘 |
| `comp-auth-pairing` | 一期：本机启动 Token + `Origin` / `Sec-Fetch-Site` 强鉴权；二期：局域网/公网设备配对 | 独立内核（Rust 目标） | 一期必做（本机强鉴权） |
| `comp-storage` | 底层持久化存储（当前 SQLite WAL） | 独立内核（Rust 目标） | 一期必做 |
| `comp-logger` | 终端结构化日志输出（对应现有 `logger.ts`） | 独立内核（Rust 目标） | 一期必做 |
| `comp-proc-runner` | 纯子进程拉起、超时管控与 Windows 进程树优雅回收（含 Job Object/WMI 兜底） | 独立内核（Rust 目标） | 一期必做 |

### 2.2 宿主侧胶水与原生代理组件（运行于 DSH 宿主进程内 · 永不迁 Rust）
| 组件 ID | 单一职责 | 进程归属 | 一期定位 |
| :--- | :--- | :--- | :--- |
| `comp-bridge-dsh` | DSH 桌面端薄桥接：拉起/重启内核（前向适配 Node `^24.22.3 \|\| >=26.13.1` 探测）、下发一次性启动 Token、维护强鉴权本机 RPC/WS 通道、挂载兼容 React 19 与 `ui-slots` 包级隔离的 DSH 原生 React Slots（`packages/dsh-bridge`） | DSH 宿主进程 | 一期必做（含 P0 加固） |
| `comp-dsh-host-proxy` | `comp-adapter-dsh` 的宿主侧半边：在 DSH 进程内注入原生必需服务 + 可选服务（`permissionPresets`/`worktrees`/`approval`/`sessionData`），遵循 `0.2.3+` `SessionStore`/`SessionData`（禁 `Session.create`）、`ctx.worktrees.{create,enter,exit,restore}` 与 Cordis 4.2 `AggregateError` 语义，经 `HostBridgeProtocol` 向内核暴露操控与事件流 | DSH 宿主进程 | **一期 Stage 1A 核心** |

### 2.3 组件运行时与执行端适配组件（独立内核进程 JS/TS 运行时）
| 组件 ID | 单一职责 | 进程归属 | 分阶段归属 |
| :--- | :--- | :--- | :--- |
| `comp-loader` | JS/TS 组件声明解析、依赖装配与可逆生命周期（当前基于 Cordis；终局通过 Wire Protocol 连 Rust Sidecar） | 独立内核（JS 运行时） | 一期必做 |
| `comp-adapter-dsh` | `HarnessAdapter` 的内核侧薄客户端，经 `HostBridgeProtocol` 调用 `comp-dsh-host-proxy` | 独立内核 | **一期 Stage 1A 核心** |
| `comp-adapter-claude` | Claude Code CLI 进程托管、会话恢复、L2 同步拦截（暂定 `PreToolUse` Hook 首选，阶段 0 实证；`--permission-prompt-tool` MCP 备选）与围栏映射（实现 `HarnessAdapter`） | 独立内核 | **一期 Stage 1B 验证** |
| `comp-adapter-codex` | Codex CLI 适配器 | 独立内核 | 按需插拔 |
| `comp-adapter-mcp` | MCP 工具通道暴露与消费 | 独立内核 | 按需插拔 |
| `comp-adapter-device` | 局域网 / 公网跨物理机节点代理 | 独立内核 | 二期（手机/跨机专项） |

### 2.4 能力与交互组件（彻底单一职责，按需自由组合）
| 组件 ID | 单一职责 | 承载形态 | 分阶段归属 |
| :--- | :--- | :--- | :--- |
| `comp-sandbox` | 分级物理目录隔离（L1 Git Worktree / 依赖复用 / 孤儿 GC / 受控忽略清单的非 Git 副本，L2 路径规则校验） | 独立内核 | 一期必做 |
| `comp-permission` | 三层权限判定（全局默认 / 会话显式授权 / 单步钳制）、防 AI 静默提权与跨端权限能力矩阵映射 | 独立内核 | 一期必做 |
| `comp-harness-profile` | 纯声明元数据：各 Harness 显示名、启用态、原生 SVG 图标或自选头像色 | 独立内核（声明） | 一期必做 |
| `comp-session-router` | 会话注册表、多会话路由、回合追踪（`turnId`）、定向 `@` 转发与 Busy-Aware 空闲防抖队列 | 独立内核 | 一期必做 |
| `comp-approval-gate` | 外部 CLI L2 同步审批拦截与 Worktree 合并确认（调用 `comp-sync-log` `idempotencyKey` 防重复提交，并回写 `respondApproval`） | 独立内核 | 一期必做 |
| `comp-handoff` | 跨隔离区白名单产物接力（`inline-summary` 或写入 `.git/info/exclude` 忽略的 `.workbench-handoff/` 防污染 Diff）与非 Git 回写 Diff | 独立内核 | 一期必做 |
| `comp-rule-pack` | 纯声明 YAML/JSON/MD 规则与流程模板（AI 可生成、Schema 校验与分享） | 独立内核（声明） | 一期必做 |
| `comp-step-chain` | Apple 快捷指令式竖向步骤链（DSH 内挂 `sidebar.right.pane.tab` / `shell.overlay` 轻 React 组件） | DSH 原生 React Slot | 一期必做 |
| `comp-session-drawer` | 点头像按需滑出的独立隔离会话详情与单独追问抽屉（DSH 内挂右侧栏/浮层轻 React 组件） | DSH 原生 React Slot | 一期必做 |
| `comp-voice-port` | 抽象 `VoiceProvider` 接口（桌面一期不经此接口，直用 DSH 原生 `SenseVoice`；二期手机端实现） | 接口预留 | 一期仅定契约 |
| `comp-compare` | 多方案并排对比裁决（封装现有 `harness-compare` 核心，按需在独立面板/浏览器打开） | 独立极简视图 | 按需复用 |
| `comp-trace-recorder` | 纯步骤轨迹采集与本地时间线记录 | 独立内核 | 可选插拔 |
| `comp-memory-lan` | `lan-memory` 外部记忆桥接 | 独立内核 | 可选插拔 |
| `comp-canvas-view` | 桌面 / 平板专属按需 2D 空间拓扑画布（手机端不启用） | 独立极简视图 | 二期扩展 |

---

## 3. 最小外部契约（TypeScript 接口 · 落盘 `packages/shared`）

### 3.1 统一原子组件声明清单（`ComponentManifest`）
```ts
export type ComponentLayer = 'kernel' | 'host-bridge' | 'adapter' | 'capability' | 'ui'
export type ComponentRuntime = 'kernel' | 'dsh-host' | 'renderer'

export interface ComponentManifest {
  id: string                        // 唯一标识，如 'comp-sandbox' | 'comp-rule-pack'
  name: string
  version: string
  kind: 'declarative' | 'code'
  layer: ComponentLayer
  runtime: ComponentRuntime         // 强制标明物理运行归属，防止跨进程误装配
  provides: string[]
  requires: string[]                // 强依赖（循环依赖加载期 fail-fast 报错）
  optionalRequires?: string[]       // 可选依赖（如 DSH 'worktrees'）
  entry?: string                    // 仅 kind === 'code' 时存在
  body?: Record<string, unknown> | string // 仅 kind === 'declarative' 时存在
}
```

### 3.2 内核 ↔ DSH 宿主进程强鉴权桥接协议（`HostBridgeProtocol`）
```ts
export interface HostBridgeAuthHandshake {
  token: string                     // 内核启动生成的 256-bit 一次性随机密钥（严禁置入 URL）
  hostCapabilities: {
    hasPermissionPresets: boolean   // 实证 DSH ctx.permissionPresets 是否就绪
    hasWorktrees: boolean           // 实证 DSH ctx.worktrees（0.2.3+ 提供 create/enter/exit/restore）是否就绪
    hasVoiceInput: boolean          // 实证 SenseVoice / 云端语音原生输入是否就绪
    availableSlots: string[]        // 宿主前端实测可用槽位列表（0.2.3+ 含 React 19 / ui-slots 隔离）
    // 注：向后兼容预留，后续可在 packages/shared 非破坏性追加可选字段如 dshVersion? / hasSessionData?
  }
}

export type HostBridgeRpcMethod =
  | 'dsh.sessions.list'
  | 'dsh.sessions.create'           // 宿主侧走 ctx.sessionController 或 ctx.sessionData，严禁调已弃用 Session.create()
  | 'dsh.sessions.prompt'
  | 'dsh.sessions.cancel'
  | 'dsh.sessions.dispose'
  | 'dsh.sessions.setPermission'
  | 'dsh.worktrees.create'          // 0.2.3+ 映射至 ctx.worktrees.create / enter（模型侧为 enter_worktree）
  | 'dsh.worktrees.cleanup'         // 0.2.3+ 结合 ctx.worktrees.exit 与归档 cleanupOf 策略执行
```

### 3.3 统一执行端适配器契约（`HarnessAdapter`）
```ts
export type ExecutionPermission = 'readonly' | 'ask' | 'auto'

export type SessionRunState =
  | 'idle'
  | 'busy'
  | 'waiting_approval'
  | 'waiting_user_question'
  | 'offline'

/** 编译期强制执行 workspaceId 与 cwd 二选一互斥约束 */
export type SessionWorkspaceTarget =
  | { workspaceId: string; cwd?: never }
  | { cwd: string; workspaceId?: never }

export interface HarnessSessionRef {
  harnessId: string
  sessionId: string
  title?: string
  workspacePath?: string
  effectivePermission: ExecutionPermission
  runState: SessionRunState
  updatedAt: number
}

export type CreateSessionInput = SessionWorkspaceTarget & {
  title?: string
  permission: ExecutionPermission
  env?: Record<string, string>      // 隔离端口等环境变量
  allowedPaths?: string[]           // L2 协议/Hook 层允许访问路径白名单
  reuseNativeWorktree?: boolean     // 仅 DSH 且 hasWorktrees === true 时尝试复用
}

export interface ApprovalRequestEvent {
  sessionId: string
  requestId: string
  turnId?: string
  toolName: string
  summary: string
  targetPaths?: string[]
  command?: string
  isOutOfBounds?: boolean           // comp-sandbox 判定是否越出允许工作目录
}

export interface ApprovalDecisionInput {
  sessionId: string
  requestId: string
  decision: 'allow_once' | 'allow_session' | 'deny'
  reason?: string
}

export interface AssistantTextEvent {
  sessionId: string
  turnId: string                    // 回合关联 ID，防止队列连发错配 completed
  requestId?: string
  seq: number                       // 回合内单调递增流式帧序（Ephemeral，不落盘 sync-log）
  delta?: string
  completed?: boolean
  fullText?: string
}

export interface HarnessAdapter {
  readonly harnessId: string
  listSessions(): Promise<HarnessSessionRef[]>
  createSession(input: CreateSessionInput): Promise<HarnessSessionRef>
  setSessionPermission?(sessionId: string, permission: ExecutionPermission): Promise<void>
  enqueuePrompt(input: { sessionId: string; text: string; requestId?: string }): Promise<{ accepted: boolean; turnId: string }>
  cancelSession(sessionId: string): Promise<void>
  disposeSession(sessionId: string): Promise<void>
  respondApproval?(input: ApprovalDecisionInput): Promise<{ applied: boolean }>
  onAssistantText(handler: (ev: AssistantTextEvent) => void): () => void
  onStateChange(handler: (ev: { sessionId: string; state: SessionRunState; error?: string }) => void): () => void
  onApprovalRequest(handler: (ev: ApprovalRequestEvent) => void): () => void
  onUserQuestion?(handler: (ev: { sessionId: string; requestId: string; prompt: string }) => void): () => void
}
```

### 3.4 内核跨端持久化事件信封与并发控制（`comp-sync-log`）
```ts
/** 仅用于持久化状态事件；高频 text-delta 流式帧走 Ephemeral WS，严禁写入本表 */
export interface SyncEventEnvelope<T = unknown> {
  seq: number                       // 全局单调递增非负整数（SQLite 自增；Rust 侧 u64）
  channelSeq: number                // channelId 内单调递增序号（用于按频道 CAS）
  channelId: string                 // 逻辑频道或隔离会话 ID
  componentId: string
  type: string                      // 领域无关事件类型（内核不解释语义）
  originPlatform: 'windows' | 'linux' | 'macos' | 'android' | 'ios' | 'system'
  actorId: string                   // 如 'human:desktop' | 'harness:dsh' | 'harness:claude'
  idempotencyKey?: string           // 可选：(channelId, idempotencyKey) 唯一索引防重
  payload: T
  createdAt: number
}

export interface SyncAppendRequest<T = unknown> {
  channelId: string
  componentId: string
  type: string
  originPlatform: SyncEventEnvelope['originPlatform']
  actorId: string
  payload: T
  expectedChannelSeq?: number       // 严格限定为 channelId 作用域 CAS，消除跨频道伪冲突
  idempotencyKey?: string           // 审批裁决/网络重试首选防重原语（如 `approval:${requestId}`）
}

export type SyncAppendResult<T = unknown> =
  | { ok: true; envelope: SyncEventEnvelope<T>; deduplicated: boolean }
  | { ok: false; code: 'CONFLICT'; currentChannelSeq: number }

export interface SyncResumeRequest {
  channelId: string
  afterChannelSeq: number
  limit?: number
}
```

### 3.5 三层权限继承、显式授权与跨端能力矩阵（`comp-permission` / `comp-harness-profile`）
```ts
/** 仅负责权限策略（comp-permission） */
export interface HarnessPermissionRule {
  harnessId: string
  defaultPermission: ExecutionPermission
}

/** 人类显式会话级授权记录（区分“默认继承”与“显式提权”） */
export interface SessionPermissionGrant {
  sessionId: string
  harnessId: string
  level: ExecutionPermission
  grantedByHuman: true
  grantedAt: number
}

/** 仅负责显示与角色辨识元数据（comp-harness-profile，纯声明） */
export interface HarnessProfile {
  harnessId: string
  displayName: string
  enabled: boolean
  avatarIcon?: string               // 优先复用原生 SVG 图标
  avatarColor?: string              // 或用户自选克制的专属头像色
}
```
- **三层权限代数公式（修复提权自毁漏洞）**：
  - 权限严格序：`readonly (0) < ask (1) < auto (2)`。
  - **会话有效上限 `sessionCeiling`**：
    - 若存在该会话的有效 `SessionPermissionGrant`（经人类显式点击二次授权）：`sessionCeiling = grant.level`（不再被 `globalDefault` 倒锁）；
    - 否则：`sessionCeiling = min(globalDefault, sessionRequested ?? globalDefault)`。
  - **单步有效权限 `stepEffective`（防 AI 静默提权红线）**：
    - 对 AI 生成或模板导入的任意步骤：`stepEffective = min(sessionCeiling, step.permission)`；若 `step.permission > sessionCeiling`，`comp-permission` 强制自动钳制并标黄提示，除非人类显式点击逐项授权提升。
- **跨 Harness 权限语义能力矩阵（一期强制对齐）**：

| 抽象权限档 | DSH（`ctx.permissionPresets` 映射） | Claude Code（`comp-adapter-claude` 映射） | 核心红线 |
| :--- | :--- | :--- | :--- |
| `readonly` | 只读预设（无文件写入/无破坏性 Shell） | 仅允许读/检索工具 + `PreToolUse` 阻断全部写入与非只读 Shell | 禁止修改工作区任意文件 |
| `ask` | 敏感询问预设（`approval/policy = 'ask'`） | `--permission-mode default` + `PreToolUse` Hook 首选（MCP 备选）回流 `comp-approval-gate` | 写入、命令执行或越界路径均须人类确认 |
| `auto` | 自动执行预设（受当前 Worktree 与沙箱约束） | 限定当前 Worktree 目录内自动执行 + `PreToolUse` Hook 对目录外路径强制拦截转 `ask` | 即使 `auto`，跨出本会话 Worktree 仍触发 L2 拦截 |

### 3.6 语音能力预留接口（`comp-voice-port`）
```ts
/**
 * 桌面一期直用 DSH 原生对话框内置 SenseVoice（conversation.input.activity），不经过本接口。
 * 本接口仅面向二期手机端 / 独立端自采集音频转写。
 */
export interface VoiceProvider {
  readonly id: string               // 如 'mobile-sherpa-onnx' | 'mobile-native'
  isAvailable(): Promise<boolean>
  transcribe(audio: Uint8Array, mimeType: string): Promise<{ text: string; lang?: string }>
}
```

### 3.7 声明式步骤接力流与产物白名单契约（`comp-rule-pack` / `comp-handoff`）
```ts
export interface HandoffPolicy {
  mode: 'inline-summary' | 'readonly-dir' // readonly-dir 写入被 .git/info/exclude 忽略的 .workbench-handoff/
  allowGlobs?: string[]                   // 允许跨隔离区传递的文件白名单
  maxBytes?: number                       // 单次接力体积上限（默认 256KB）
}

export interface DeclarativeFlowStep {
  stepId: string
  title: string
  harnessId: string
  instruction: string                     // 必填：该步骤发给执行端的任务指令
  permission: ExecutionPermission
  isolation: 'readonly-session' | 'git-worktree' | 'temp-sandbox'
  handoffFromStepIds?: string[]           // 支持单上游接力或多上游汇合对比
  handoffPolicy?: HandoffPolicy
  rulePackIds?: string[]
  timeoutSec?: number
  onFailure?: 'abort' | 'pause' | 'continue'
  requiresMergeReview?: boolean           // 步骤完成后是否触发 Worktree Review / Diff 合并确认
}

export interface DeclarativeStepFlow {
  flowId: string
  name: string
  steps: DeclarativeFlowStep[]
}
```

---

## 4. 一期极简交互规范（DSH 原生 React Slots 融合 · 零重复造轮子）

1. **DSH 原生主对话挂载清单（零第二套主聊天框，零主对话 iframe）**：
   - 严格遵循 [DESIGN.md](../DESIGN.md)：外观 100% 跟随 DSH（`--dsw-alias-*` + `body[data-ds-dark-theme]`），无主题开关，直接复用 DSH 原生对话框、原生审批弹窗、原生 `SenseVoice` 语音输入与原生 `Worktree Review`；
   - **Slice 4 编码前前置动作**：上述 4 处原生 Slots 属宿主局部增量 UI，进入 Slice 4 编码前须先补齐 `≤15 行 ASCII 线框 + 关键状态表`；
   - **实证槽位映射（由 `comp-bridge-dsh` 以轻 React 组件挂载）**：
     - `conversation.input.dock`：轻量会话接力状态条（显示当前会话权限与激活的外部 Harness，支持一键收紧或触发显式提权二次确认）；
     - `conversation.chat.turnTail`：多步接力任务出现 1 张薄「步骤摘要卡」（全屏唯一实心主按钮 `开始执行` + 次级 `查看步骤 ›`）以及外部 Harness 接力气泡投影（带原生 SVG 图标或自选头像色、第 2 步起顶部带 `↪ 接力自 第 N 步` 引用条，正文收起至固定行数）；
     - `sidebar.right.pane.tab` / `shell.overlay`：点「查看步骤」滑出 Apple 快捷指令式 `comp-step-chain`，点任意气泡头像滑出 `comp-session-drawer` 查看完整隔离过程或单独追问，关掉即回到干净主对话；
     - `settings.section`：极简设置页——自动扫描本机已安装执行端（DSH、Claude Code、Codex），每端仅配 3 项：启用开关、全局默认权限、原生 SVG 图标或自选头像色。
2. **独立极简视图的收敛边界（`packages/web`）**：
   - 物理清零所有旧管理后台页（概览、日志、KV 调试、插件市场、旧设置页与旧 `CollabWorkbenchView`）；
   - `packages/web` + `embed-proxy` 仅保留作为按需独立视图容器（承接 `comp-compare` 多方案并排对比页与二期桌面/平板 2D 画布，通过 `sidebar.panellist` + `main` 按需打开）。
3. **脱壳独立 Harness、跨端协同与泛设备/具身装甲终局演进预留（Stage II → IV）**：
   - **Stage II（脱壳独立 Harness 与内核 Rust 化）**：待单机多会话/多 Harness 协议稳定后，将 **2.1 内核持久化与传输底座** 平滑替换为跨平台 Rust Sidecar / 独立内核；补齐脱离 DSH 的自主 **Self-Harness Runtime**（同时兼容挂载 DSH / Claude Code / Codex 为可选子执行端）；并**另开会话**结合 `dsh-go`、`iroh`、`Tauri Mobile` 与端侧 `VoiceProvider`（`sherpa-onnx`）落地独立桌面/手机端（`SyncEventEnvelope`、`comp-auth-pairing` 与 `VoiceProvider` 契约已在 Stage I 定死）；
   - **Stage III（跨端协同与边缘无头部署）**：基于 `iroh` 与 `comp-sync-log` 落地 `comp-adapter-device` 跨物理机协同、面向树莓派/Jetson 的无头边缘 Daemon（借鉴 DSH `0.2.3` `ctx.environments` 无依赖远程守护进程、分帧取消宽限与 `env.origin` 回调模型）与桌面/平板按需 2D 空间画布 `comp-canvas-view`；
   - **Stage IV（泛设备大模型装甲与具身控制）**：抽象统一感知与执行器端口（`comp-sensor-port` / `comp-actuator-port`）对接视觉/语音/IMU/雷达与 ROS2 / MAVLink / CAN / GPIO 等硬件总线，并建立独立于大模型的确定性 **L3-Physical 物理世界安全装甲层**（融合 DSH `0.2.3` **Monotonic Guards 单调守卫** 与 CUA **用户操作优先抑制** 范式，提供硬限幅、Watchdog、急停 E-Stop 与断网本地自治），支撑电脑、手机、机器人、机器狗等智能终端协同；Stage I 仅守好架构解耦边界，**绝不提前编写 Stage II–IV 代码**。
