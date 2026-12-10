# DSH Workbench Foundation（工作台基座）

当前寄生孵化于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的**全组件化极薄微内核与多会话 / 多 Harness 协作基座**；远期终局定位为**独立于 DSH 自成完整 Harness、可部署于电脑、手机、边缘设备、机器人与机器狗等智能终端的通用“大模型装甲”**。

核心设计哲学：**外观 100% 跟随宿主原生 · 原生能力绝不重造 · 万物皆最小原子组件 · 分级强制物理隔离 · DSH 可脱壳（C9）**。演进遵循四阶段蓝图（详见 [docs/SPEC.md](./docs/SPEC.md) §1.2）：一期（Stage I）先在 DSH 内寄生迭代打磨单机多会话/多 Harness 隔离接力与对比台，预留跨端同步（`seq`）与语音（`VoiceProvider`）契约；随后按 Stage II–IV 逐步脱壳独立并向 Rust 内核、移动端、边缘计算与具身智能平台演进。

---

## 核心文档索引（SSOT）

| 文档 | 定位 |
| :--- | :--- |
| [docs/SPEC.md](./docs/SPEC.md) | **项目总规范入口（Master SPEC）**：四阶段演进蓝图、核心约束 C1–C9、决策记录与全文档导航 |
| [TODO.md](./TODO.md) | **唯一任务排期与缺陷台账**：Stage I（`Phase A–C`）与 Stage II–IV（`M7–M9`）及 `RT-01`–`RT-38` 全量对账 |
| [docs/DESIGN.md](./docs/DESIGN.md) | 极简 UI/UX 设计宪法（外观全随宿主、角色原生辨识、模块自由组合） |
| [docs/architecture.md](./docs/architecture.md) · [interfaces.md](./docs/interfaces.md) · [pitfalls.md](./docs/pitfalls.md) | 工程架构宪章、CLI/IPC/HTTP/WS/RPC 外部接口契约与踩坑录（DevFlow 受保护文档） |
| [docs/specs/workbench-atom-canvas-spec.md](./docs/specs/workbench-atom-canvas-spec.md) | 4 层全组件化清单、TS 外部契约与 DSH 原生槽位融合规范（SSOT v3.2） |
| [docs/specs/host-workbench-baseline.md](./docs/specs/host-workbench-baseline.md) | 宿主安全、优雅停机、路由/缓存与嵌入桥接基线 |
| [docs/specs/harness-compare-baseline.md](./docs/specs/harness-compare-baseline.md) | 多方案并排对比组件（`harness-compare`）能力基线与 UI v2 规范 |
| [docs/plans/2026-12-05-thin-workbench-foundation.md](./docs/plans/2026-12-05-thin-workbench-foundation.md) | 基座一期瘦身重构与 Slice 1–4 实施计划 |

---

## 目录结构

```text
.
├── packages/
│   ├── shared/          # 跨端共享协议、Spec v3.2 契约与事件信封
│   ├── kernel/          # 超薄领域无关 Cordis 微内核（强鉴权 HTTP/WS、comp-sync-log、SQLite、进程运行器）
│   ├── dsh-bridge/      # DSH 桌面端原生桥接插件（子进程托管、IPC Token、反代与槽位挂载）
│   ├── client-sdk/      # 前端插件作用域与 WS 客户端 SDK
│   └── web/             # 极简按需独立视图容器（按需承接对比页等）
├── plugins/             # 可插拔扩展与原子组件（含 harness-compare 与默认禁用的 collab-legacy）
├── docs/
│   ├── SPEC.md          # 项目总规范入口（Master SPEC）
│   ├── DESIGN.md        # 极简 UI/UX 设计宪法
│   ├── architecture.md  # 架构宪章（DevFlow 受保护）
│   ├── interfaces.md    # 外部接口契约（DevFlow 受保护）
│   ├── pitfalls.md      # 实证踩坑录（DevFlow 受保护）
│   ├── specs/           # 专题规范、基线与已定稿原型
│   ├── plans/           # 分切片实施计划
│   └── archive/         # 历史演进与红队快照归档
├── .devflow/            # 工程质量门禁配置与巡检报告
├── TODO.md              # 唯一里程碑排期与缺陷台账
└── workbench.yml        # 声明式组件/插件清单
```

---

## 快速开始

环境要求：Node.js `>= 22.0.0`（对接 DSH `v0.2.3+` 建议关注 Node `24+`）、pnpm `>= 9.0.0`。

```bash
# 安装依赖
pnpm install

# 全仓类型检查
pnpm run typecheck

# 全仓生产构建
pnpm run build

# 运行测试套件
pnpm run test

# 开发模式启动
pnpm run dev
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

当前处于四阶段蓝图中的 **Stage I（DSH 寄生孵化期）**：已完成基座 **Slice 1**（旧后台与 Demo 插件清零、超薄微内核底座纯化、Spec v3.2 契约落地、本机强鉴权与宿主 P0/P1 安全加固）及全部需求确认与蓝图建档，下一步将严格按照 [TODO.md](./TODO.md) 先推进 **M1 · Phase A**（止血 `harness-compare` 3 项 P0 缺陷 `RT-04`/`05`/`06`），随后推进基座 **Slice 2–4** 与 **Phase C**。
