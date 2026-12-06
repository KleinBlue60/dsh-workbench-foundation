# DSH Workbench Foundation（工作台基座）

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的**全组件化极薄微内核与多会话 / 多 Harness 协作基座**。

核心设计哲学：**外观 100% 跟随宿主原生 · 原生能力绝不重造 · 万物皆最小原子组件 · 分级强制物理隔离**。一期聚焦单台电脑的多会话与多 Harness 隔离接力协作，预留跨端同步（`seq`）与语音（`VoiceProvider`）契约，后续逐步扩展移动端并向 Rust Sidecar 内核演进。

---

## 核心文档索引（SSOT）

| 文档 | 定位 |
| :--- | :--- |
| [docs/specs/workbench-atom-canvas-spec.md](./docs/specs/workbench-atom-canvas-spec.md) | 架构、全组件化清单、外部契约与 DSH 原生槽位融合规范（SSOT v3.2） |
| [docs/DESIGN.md](./docs/DESIGN.md) | 极简 UI/UX 设计宪法（外观全随宿主、角色原生辨识、模块自由组合） |
| [docs/plans/2026-12-05-thin-workbench-foundation.md](./docs/plans/2026-12-05-thin-workbench-foundation.md) | 一期瘦身重构与 4 切片实施计划 |
| [docs/specs/host-workbench-baseline.md](./docs/specs/host-workbench-baseline.md) | 宿主安全、优雅停机与嵌入桥接基线 |
| [docs/specs/harness-compare-baseline.md](./docs/specs/harness-compare-baseline.md) | 多方案并排对比组件（`harness-compare`）能力基线 |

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
│   ├── DESIGN.md        # 设计宪法
│   ├── specs/           # 权威规范与基线（SSOT）
│   ├── plans/           # 分切片实施计划
│   └── archive/         # 历史早期演进文档归档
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

当前已完成 [2026-12-05-thin-workbench-foundation.md](./docs/plans/2026-12-05-thin-workbench-foundation.md) 中的 **Slice 1**（存量旧后台与 Demo 插件清零、超薄微内核底座纯化、Spec v3.2 契约落地、本机强鉴权与宿主 P0/P1 安全加固），后续将按计划推进 Slice 2–4。
