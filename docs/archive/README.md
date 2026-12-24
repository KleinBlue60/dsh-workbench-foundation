# 文档归档索引（`docs/archive/`）

> [!IMPORTANT]
> **架构说明**：任务看板唯一活跃方案为 **DSH 原生事件流 + 标准 MCP / HTTP / SSE**（本机 loopback `runtime.json` 256-bit `x-task-board-agent-token` 鉴权，无外部总线、无外部 CLI 强绑）。

## 活跃主文档（Living SSOT）

| 文档 | 定位 |
| :--- | :--- |
| [README.md](../../README.md) | 仓库入口、构建与 DSH `0.3.0+` 接入指南 |
| [docs/SPEC.md](../SPEC.md) | Workbench Foundation v2 项目总规范 |
| [docs/architecture.md](../architecture.md) | v2 Monorepo 包分层与安全红线宪章 |
| [docs/interfaces.md](../interfaces.md) | v2 协议帧、Manifest、访问控制与单调守卫契约（V2-M4 维护中） |
| [docs/relay-deployment.md](../relay-deployment.md) | 跨网 Iroh / 中继部署说明（V2-M4 维护中） |
| [docs/DESIGN.md](../DESIGN.md) | 跨项目 UI/UX 设计宪法 v2.0 |
| [docs/pitfalls.md](../pitfalls.md) | DevFlow 踩坑录锚点 |
| [docs/plans/2026-12-21-dsh-task-board-design.md](../plans/2026-12-21-dsh-task-board-design.md) | `plugins/dsh-task-board` 唯一活跃设计主文档（原生事件流 + 标准 MCP/HTTP/SSE · Slice 0–6.1 已落地） |
| [TODO.md](../../TODO.md) | v2 里程碑与验证台账（V2-M4 维护中） |

## 已归档历史文档（仅作溯源，勿按其实施）

### 早期任务看板调研（已推翻）
- [2026-12-21-multi-harness-dispatch-flock-dsh-research.md](./2026-12-21-multi-harness-dispatch-flock-dsh-research.md) — 早期外部总线方案调研草稿（已废弃，由上方活跃主文档取代）

### v1 平行微内核与对比台时期（Stage I · 已移除/归档）
- [2026-12-05-thin-workbench-foundation.md](./2026-12-05-thin-workbench-foundation.md) — v1 超薄重构一期实施计划（Slice 1–4 已完结，已由 v2 主规范取代）
- [2026-12-10-architecture-hardening.md](./2026-12-10-architecture-hardening.md) — v1 M6 架构防呆加固台账（`AH-01`–`AH-05`）
- [harness-compare-baseline.md](./harness-compare-baseline.md) — v1 `@workbench/plugin-harness-compare` 基线 Spec（代码见 [archive/v1/harness-compare/ARCHIVED.md](../../archive/v1/harness-compare/ARCHIVED.md)）
- [host-workbench-baseline.md](./host-workbench-baseline.md) — v1 平行微内核宿主基线 Spec
- [workbench-atom-canvas-spec.md](./workbench-atom-canvas-spec.md) — v1 全组件化微内核与 DSH `v0.2.2–v0.2.3` Spec v3.3
- [architecture.md](./architecture.md) — v1 Cordis 微内核架构文档
- [collab-spec.md](./collab-spec.md) — v1 协作与共享记忆 Spec
- [harness-compare-spec.md](./harness-compare-spec.md) — v1 模型对比台早期设计 Spec
- [harness-compare-ui-v2.html](./harness-compare-ui-v2.html) — v1 模型对比台 UI 原型快照
- [redteam-review-2026-12-03.md](./redteam-review-2026-12-03.md) — v1 2026-12-03 只读红队复核报告（`RT-01`–`RT-38`）
