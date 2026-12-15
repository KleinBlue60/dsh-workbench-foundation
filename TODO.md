# Workbench Foundation v2 · TODO 与演进台账

> **更新时间**：`2026-12-15`  
> **总规范**：[docs/SPEC.md](./docs/SPEC.md) · **架构宪章**：[docs/architecture.md](./docs/architecture.md) · **接口契约**：[docs/interfaces.md](./docs/interfaces.md)

---

## v1 归档说明

- Stage I 完整工作成果已提交并打标签 `archive/v1-stage1`（commit `85c00b6`）。
- 原 `plugins/harness-compare` 已移至 [archive/v1/harness-compare/ARCHIVED.md](./archive/v1/harness-compare/ARCHIVED.md)，日常多模型代码对比直接使用 DSH 社区插件（如 `dsh-agent-arena`）。
- 原平行内核 `packages/{shared,kernel,client-sdk,web,dsh-bridge}` 与 `plugins/collab-legacy` 已从活跃工作区移除，停止与 DSH `0.3.0` 重复建设。

---

## v2 里程碑排期

| 里程碑 | 目标摘要 | 状态 | 验收命令 |
| :---: | :--- | :---: | :--- |
| **V2-M1** | 零依赖 `@workbench/protocol` + `@workbench/node-sdk`（`stdio` / WS）+ `@workbench/dsh-gateway`（DSH 0.3.0 Bundle）+ Python 跨语言验证节点与全套测试 | ✅ 已完成 | `pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test` |
| **V2-M2** | 已挂载至本机真实 `dsh 0.3.0-rc.2` `web` 与 `desktop` Profile；实测 `dsh web` 下 `demo-stdio-echo`（`stdio`）、`py-sensor-node`（`websocket`）与真实手机桥接节点 `@workbench/node-android-adb`（`stdio`）在线接入；`dsh headless --json` 完成插件挂载（因本机 `127.0.0.1:3425` 代理未启动停在模型连接） | ✅ 已完成 | `dsh --profile web --patch ...` + `GET /api/workbench-gateway/nodes` |
| **V2-M3** | 扩展真实设备节点（已完成 `@workbench/node-android-adb` + 本地官方 `adb.exe`）与跨端 SDK（Rust / 移动端 / Eclipse Zenoh / iroh P2P 传输适配器与实体设备安全限幅守卫） | 🔄 进行中 | `pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test` |
