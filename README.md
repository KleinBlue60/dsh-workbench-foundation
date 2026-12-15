# DSH Workbench Foundation（工作台基座）

当前寄生孵化于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的**全组件化极薄微内核与多会话 / 多 Harness 协作基座**；远期终局定位为**独立于 DSH 自成完整 Harness、可部署于电脑、手机、边缘设备、机器人与机器狗等智能终端的通用“大模型装甲”**。

核心设计哲学：**外观 100% 跟随宿主原生 · 原生能力绝不重造 · 万物皆最小原子组件 · 分级强制物理隔离 · DSH 可脱壳（C9）**。演进遵循四阶段蓝图（详见 [docs/SPEC.md](./docs/SPEC.md) §1.2）：一期（Stage I）已全面完成单机多会话 / 多 Harness 隔离接力、Claude Code L2 同步审批、4 处 DSH 原生 React Slots（AH-05 SSE 实时推送零轮询）、多方案对比台 UI v2 与架构防呆加固（`AH-01`–`AH-05`），可直接投入双模式完整验收。

---

## 核心文档索引（SSOT）

| 文档 | 定位 |
| :--- | :--- |
| [docs/SPEC.md](./docs/SPEC.md) | **项目总规范入口（Master SPEC）**：四阶段演进蓝图、核心约束 C1–C9、决策记录与全文档导航 |
| [TODO.md](./TODO.md) | **唯一任务排期与缺陷台账**：Stage I（`M0`–`M6`）验收记录、Stage II–IV（`M7`–`M9`）与 `RT-01`–`RT-38` 全量对账 |
| [docs/DESIGN.md](./docs/DESIGN.md) | 极简 UI/UX 设计宪法（外观全随宿主、角色原生辨识、模块自由组合） |
| [docs/architecture.md](./docs/architecture.md) · [interfaces.md](./docs/interfaces.md) · [pitfalls.md](./docs/pitfalls.md) | 工程架构宪章、CLI/IPC/HTTP/WS/RPC 外部接口契约与踩坑录（DevFlow 受保护文档） |
| [docs/specs/workbench-atom-canvas-spec.md](./docs/specs/workbench-atom-canvas-spec.md) | 4 层全组件化清单、TS 外部契约与 DSH 原生槽位融合规范（SSOT v3.2） |
| [docs/specs/host-workbench-baseline.md](./docs/specs/host-workbench-baseline.md) | 宿主安全、优雅停机、路由/缓存与嵌入桥接基线 |
| [docs/specs/harness-compare-baseline.md](./docs/specs/harness-compare-baseline.md) | 多方案并排对比组件（`harness-compare`）能力基线与 UI v2 规范 |
| [packages/dsh-bridge/README.md](./packages/dsh-bridge/README.md) | `@workbench/dsh-bridge` DSH 插件手册（4 处原生 Slots、AH-05 SSE 推送、配置项与安装指南） |

---

## Stage I 核心架构亮点

- **超薄 Cordis 微内核与 2.1 底座隔离**：强鉴权 HTTP/WS 传输（256-bit 启动 Token + 禁 Query Token + 同源/CSRF 防护）、`comp-sync-log`（`channelSeq` CAS + `idempotencyKey`）、唯一权威路径围栏 `safeJoin`（`fs-fence.ts`）与 `pnpm run check:arch` 确定性边界门禁。
- **单机多 Harness 隔离接力**：原生托管 DSH 跨进程代理（`comp-dsh-host-proxy` ↔ `comp-adapter-dsh`）与 Claude Code CLI（`comp-adapter-claude` + `PreToolUse` Hook L2 同步审批），配合 `comp-sandbox` Git Worktree 物理隔离、`comp-permission` 三层权限代数与 `comp-approval-gate` 审阅合并闭环。
- **DSH 原生 React Slots + AH-05 SSE 实时推送（零轮询）**：挂载 `conversation.input.dock`、`conversation.chat.turnTail`、`sidebar.right.pane.tab` / `shell.overlay`、`settings.section` 共 4 处原生槽位，统一通过 `/workbench-bridge/slots/events`（`X-Workbench-Bridge: 1` + 同源 CSRF）流式消费内核 `/api/slots/events` SSE 推送，彻底消除 `3s/10s` 轮询；详见 [packages/dsh-bridge/README.md](./packages/dsh-bridge/README.md)。
- **确定性前端就绪状态机与对比台 UI v2**：`@workbench/client-sdk` 暴露 `entrySyncReady` / `mountingEntries`，`PluginPendingView.vue` 实现零计时器确定性就绪/缺失判定；`harness-compare` 完整落地 6 入口极简顶栏、右侧实验设置抽屉、盲测护栏与公平参数降级披露。

---

## 目录结构

```text
.
├── packages/
│   ├── shared/          # 跨端共享协议、Spec v3.2 契约与 WorkbenchRpcRegistry
│   ├── kernel/          # 超薄领域无关 Cordis 微内核（强鉴权 HTTP/WS/SSE、SyncLog、SQLite、适配器与能力组件）
│   ├── dsh-bridge/      # DSH 原生桥接插件（子进程托管、IPC Token、SSE 槽位反代与 4 处原生 React Slots）
│   ├── client-sdk/      # 前端插件作用域与强类型 WS/RPC 客户端 SDK（零 any）
│   └── web/             # 极简按需独立视图容器（StandbyHomeView、PluginPendingView 与主题同步）
├── plugins/             # 可插拔扩展（harness-compare 多方案对比台、默认禁用的 collab-legacy）
├── scripts/
│   ├── check-arch.mjs       # 架构边界、清单一致性与 maxFileLines <= 800 门禁脚本
│   └── dsh-plugin-setup.mjs # DSH 插件打包校验、状态探测与幂等安装/卸载 CLI
├── docs/                # 总规范 SPEC、设计宪法、架构/接口契约、专题基线与计划归档
├── TODO.md              # 唯一里程碑排期与缺陷台账
└── workbench.yml        # 声明式组件/插件清单
```

---

## 快速开始（双模式即刻测试）

环境要求：Node.js `>= 22.0.0`（对接 DSH `v0.2.3+` 上游版本请关注 Node `^24.22.3 || >=26.13.1`）、pnpm `>= 9.0.0`。

> Windows PowerShell 5.1 请使用 `;` 分隔命令（勿用 `&&`）。

```powershell
# 安装依赖与完整质量门禁（可选）
pnpm install
pnpm run check:arch; pnpm run typecheck; pnpm run build; pnpm run test
```

### 模式 A：独立运行模式（Standalone Mode）

适合直接测试工作台微内核、`StandbyHomeView`、`PluginPendingView` 与多方案对比台（`harness-compare`）：

```powershell
pnpm run build; pnpm run start
```

启动后在浏览器访问：
- `http://127.0.0.1:3090/` — 工作台待机入口页（支持 `?theme=light` / `?theme=dark`）
- `http://127.0.0.1:3090/plugins/harness-compare` — 多方案对比台 UI v2（支持 `?embed=1&theme=dark` 嵌入预览）
- `http://127.0.0.1:3090/plugins/non-existent` — 验证 `PluginPendingView` 零计时器秒级提示「未找到插件页面」

开发热重载模式可使用 `pnpm run dev`。

### 模式 B：DSH 宿主插件模式（DSH Host Plugin Mode）

将 `@workbench/dsh-bridge` 挂载到本机 DeepSeek Harness（自动识别 `~/.dsh/profiles/{desktop,web}` 或自定义 `--dsh-home`）：

```powershell
# 1. 核验构建产物、Node 运行时、package.json exports/files 与 cordis.patch.yml 完整性
node scripts/dsh-plugin-setup.mjs verify

# 2. 只读检查当前 DSH 目录（$DSH_HOME 或 ~/.dsh）挂载状态
node scripts/dsh-plugin-setup.mjs status

# 3. 安全预览安装动作（默认 --dry-run，不修改磁盘）
node scripts/dsh-plugin-setup.mjs install --dry-run

# 4. 正式幂等挂载（可重复执行，保留已有用户配置与其它插件）
node scripts/dsh-plugin-setup.mjs install --apply

# 如需卸载还原（先 --dry-run 预览，再 --apply 执行）
node scripts/dsh-plugin-setup.mjs uninstall --apply
```

安装完成后重启 DSH 客户端，DSH 会自动托管工作台内核并在侧边栏与对话区加载全部原生 Slots。

---

## Stage I 人工验收清单

- [ ] **发布打包自检**：运行 `node scripts/dsh-plugin-setup.mjs verify`，确认 4 项生产构建产物、Node 运行时、`@workbench/dsh-bridge` `exports`/`files` 及 `cordis.patch.yml` 全部 PASS。
- [ ] **独立模式亮/暗主题与入口**：访问 `http://127.0.0.1:3090/?theme=light` 与 `?theme=dark`，`StandbyHomeView` 正常连接内核且控制台零报错。
- [ ] **对比台 UI v2 与嵌入态**：访问 `/plugins/harness-compare` 与 `/plugins/harness-compare?embed=1&theme=dark`，验证 6 入口顶栏、右侧实验设置抽屉、盲测护栏与主题切换正常。
- [ ] **确定性缺失页判定（AH-05）**：访问 `/plugins/non-existent-plugin`，页面在 `< 500ms` 内直接呈现「未找到插件页面」（无 1800ms 盲等、不强制跳回首页）。
- [ ] **DSH 宿主 4 处原生 Slots 与 SSE 零轮询（AH-05）**：在 DSH 中确认左侧「工作台基座」图标、对话输入坞（`conversation.input.dock`）、轮次尾卡（`conversation.chat.turnTail`）、右侧步骤链（`sidebar.right.pane.tab`）与设置页「多端协作」（`settings.section`）均遵循宿主主题；打开 DevTools Network 面板确认存在 `GET /workbench-bridge/slots/events`（`text/event-stream`），**无**每 `3s`/`10s` 循环拉取 `/workbench-bridge/slots/state`。
- [ ] **优雅停机与卸载还原**：退出 DSH 或 `Ctrl+C` 停止独立模式后无残留 `cli.js` 孤儿进程；对临时目录运行 `install --apply` / `uninstall --apply` 幂等且不破坏既有配置。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

当前已完成四阶段蓝图中的 **Stage I（DSH 寄生孵化期 · M0–M5 与架构加固 AH-01–AH-05）** 并进入发布验收就绪状态；后续将按 [TODO.md](./TODO.md) 推进仓库收尾（**M6**）及 **Stage II–IV（M7–M9）** 脱壳独立 Harness、跨端协同与具身智能演进。
