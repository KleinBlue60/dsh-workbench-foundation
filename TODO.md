# Workbench Foundation v2 · TODO 与演进台账

> **更新时间**：`2026-12-21`  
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
| **V2-M3** | 已完成 `@workbench/dsh-gateway` 4 项 P0 安全缺陷修复与回归测试；已完成零外部子进程原生 Rust `napi-rs`（`iroh v1.7.0` + `napi v3.17.0`）`@workbench/transport-iroh` 及 `IrohGatewayBridge` 集成；已修复 `revokePeer` TOCTOU 绕过、`sendFrame→closeConnection` 帧丢失竞态、client `close_reason` 覆写、`irohBridge.start` 静默吞错与可选依赖解析（方案 A）；本机全量 33/33 单测、双进程纯公网 n0 Relay、`dsh web 0.3.0-rc.4` 真实挂载，以及**真双机跨网实测**（小米 13 Ultra / Android 16 / `aarch64` / 蜂窝 CGNAT `rmnet_data3` ↔ Windows PC 经 `euc1-1.relay.n0.iroh.link` 纯中继票据 `addrs: []`）全部通过 | ✅ 已完成 | `pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test` |
| **V2-M4** | **已完成**：三态中继（`default` / `custom` + `relayUrls` Fail-Closed / `disabled`）+ `tenantId` 协议/总线硬隔离与 `createTenantIsolationGuard` + `peerTenants` 密码学绑定 + [relay-deployment.md](./docs/relay-deployment.md)；独立 ALPN `workbench/tcp-tunnel/v1` 双向端口隧道（仅转 `127.0.0.1:<tenantPort>` 防 SSRF、每 Peer 并发流上限/空闲超时、`revokePeer` 同步断流、客户端断线重连）+ `TenantWebManager` 每租户独立 `DSH_HOME` 进程隔离与 `peerTenants.tunnelTargetPort` 路由；已通过全量 **44/44** 单测与小米 13 Ultra（Android 16 / `aarch64` / 纯蜂窝 `rmnet_data3`）经 `euc1-1.relay.n0.iroh.link` 纯中继票据（`addrs: []`）+ `workbench/tcp-tunnel/v1` 打开真实 `dsh web`（`mark.via` 加载完成「预览版说明」、多 MB JS 分片传输、Cookie 鉴权 401/303/200、Host 防护 401、`revokePeer`→`allowPeer` 同端口自愈、4G/5G↔WiFi 切换不断流迁移；注：HyperOS 默认拦截 `adb input tap` 故 DOM 点击未自动化） | ✅ 已完成 | `pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test` |

---

## 第一性原理对齐与 0 代码验证门禁（2026-12-15）

- **目标校准**：终局为去中心化设备网格（平等直连、互为主从），近期里程碑为单中枢星型（协议层保持对称身份与双向能力）。
- **存在必要性原则**：先用现成方案验证，能满足就不自造，只在现成工具真卡脖子的缺口上写代码。
- **1 个月唯一真刚需（场景 1）**：出门用手机 4G/5G 给家里电脑的 DSH 发任务、看进度、拿结果、做确认审批。
- **预留接口方向（场景 2–6，暂不提前编码）**：
  - 场景 2：手机传照片/文本/文件给电脑 DSH
  - 场景 3：手机操作电脑其他桌面软件
  - 场景 4：多机/多硬件协同
  - 场景 5：电脑反向读/控手机（已保留 `nodes/android-adb` 作为参考实现）
  - 场景 6：跨 AI 工具/脚本自由拼装
- **当前验证方案**：私有加密组网（Tailscale 或 EasyTier）+ `dsh web --no-open --host <虚拟内网IP> --port 3080`。
- **1 周实测观察清单（4 项）**：
  - [ ] 4G/5G 切网/锁屏恢复时，私有组网 + `dsh web` 稳定性与重连摩擦；
  - [ ] 手机竖屏发任务、看输出/diff、点高危审批是否够顺手；
  - [ ] 缺少任务完成/等待审批的系统推送通知是否构成硬痛点；
  - [ ] 真实使用中是否频繁冒出场景 2–6 的刚需。
- **1 周后决策分支**：无痛则继续 0 代码使用并将本仓保持为干净协议基座；若卡在竖屏体验/通知则复用组网仅补薄壳；若卡在第三方组网依赖或触发多机协同再重启 `V2-M3`。
