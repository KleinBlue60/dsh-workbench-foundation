# Workbench Foundation v2（工作台基座）· 项目总规范（Master SPEC）

> **版本**：v2.0（`2026-12-15` 定稿）  
> **核心定位**：**纯无头通用设备接口基座** —— 停止与 DeepSeek Harness（`dsh 0.3.0+`）重复造平行微内核，电脑端直接复用 DSH `0.3.0` 作为主控与插件装配底座；本仓只保留「零 DSH 依赖的跨语言设备能力接口协议 + 设备端接入 SDK + 极薄 DSH 0.3.0 接入插件」。  
> **v1 历史存档**：Stage I 全量代码（含 `plugins/harness-compare`）已完整保留在 Git Tag `archive/v1-stage1` 及 [archive/v1/harness-compare/](../archive/v1/harness-compare/ARCHIVED.md)。

---

## 1. 为什么转向 v2（第一性原理）

DSH `0.3.0` 已在官方内核中成熟落地了 Cordis 万物皆插件、`Profile / Bundle / cordis.patch.yml` 叠层配置、`isolate` 隔离域、`dsh-sandbox`、`dsh-exec-host` 与 `dsh-api-remote-access`。继续维护平行微内核（旧 `packages/kernel`）与平行前端壳（旧 `packages/web`）属于重复造轮子。

而 DSH 生态当前的真正空白在于：**缺少面向任意设备、任意语言、可脱离 DSH 独立演进的原子能力总线协议**（现有远程插件仅服务于手机遥控电脑上的 DSH UI，且 `dsh-exec-host` 强绑 Node `v8` 序列化）。

因此 v2 严格收敛为三件极薄的核心资产：
1. **`@workbench/protocol`（零依赖叶子协议包）**：定义跨语言、跨设备的能力发现、4 类通用通道、3 层诚实信任边界、方法级默认拒绝（Fail-Closed）访问控制与单调安全守卫（Monotonic Guards）。
2. **`@workbench/node-sdk`（设备端接入 SDK）**：内置 `stdio`（本机隔离进程，零端口暴露）与强鉴权 `WebSocket`（跨设备远程接入）双传输实现，传输层抽象可插拔，未来可无缝扩展 Zenoh / iroh / Rust / 移动端 SDK。
3. **`@workbench/dsh-gateway`（DSH 0.3.0 原生 Cordis 插件 Bundle）**：将本机隔离进程与远程设备节点映射进 DSH 能力总线；仅对显式声明 `exposeToAgent: true` 且命中本机白名单的命令按需投影为 DSH `ctx.tools`（默认 `lazy` 目录发现，防工具膨胀）。

---

## 2. 不可违背的架构边界

### 2.1 四类通用能力通道
- **Channel 1 · 命令调用（`rpc:req` / `rpc:res`）**：跨节点请求/响应控制。
- **Channel 2 · 共享状态（`state:sub` / `state:unsub` / `state:snapshot` / `state:patch`）**：带版本号的按需订阅与增量更新。
- **Channel 3 · 可续传有序事件（`event:pub` / `event:resume` / `event:ack`）**：带 `channelId`、`seq` 与 `idempotencyKey` 幂等去重的可断点重放事件流。
- **Channel 4 · 高频实时流（`stream:data` / `stream:ctrl`）**：面向传感器、音频、实时日志等高频非落盘流。

### 2.2 三层诚实安全边界（对齐 DSH 0.3.0）
1. **本机同进程授信区（`owner-inproc`）**：沿用 DSH Profile / Bundle / `cordis.patch.yml`（已安装 ≠ 已启用），明确声明为 Owner 显式授信区，不伪装同进程防恶意代码。
2. **本机独立隔离进程（`isolated-proc`）**：通过 `stdio` 接入的本机子进程，父进程环境自动剥离 `DSH_*`、`*_API_KEY`、`*_TOKEN`、`*_SECRET`、`*_PASSWORD` 等敏感环境变量，Windows 停机使用 `taskkill /PID <pid> /T /F` 清理进程树，禁止该通道声明 `owner-inproc` 越权身份。
3. **跨机 / 跨设备远程节点（`remote-node`）**：通过强鉴权 WebSocket（256-bit 随机 Token，`Authorization: Bearer` 或 `wb-token.<token>` 子协议，严禁 URL Query 传 Token，严格校验 `Origin`）接入，禁止声明 `owner-inproc` 或 `isolated-proc`。
4. **网关硬拦截与单调守卫**：所有 `isolated-proc` 与 `remote-node` 发起的 RPC、状态订阅与事件发布全部经过 **Fail-Closed 默认拒绝（`no-allow`）** 校验及不可绕过的 **Monotonic Guards（仅可 `deny` 或 `abstain`）**；DSH HTTP 端点严格执行 Fail-Closed `connection.admit`（显式判别 `{ rejection: 401 | 403 }` 真值对象陷阱）。

### 2.3 大模型工具按需暴露规则
- 接入总线的能力全部供 DSH 插件自由组合；
- **严禁全量自动注入大模型上下文**：仅当能力满足 `kind === 'command' && exposeToAgent === true` **且** 命中规则中 `allowAgentTools` 显式白名单时，才允许被 `DshToolBridge` 暴露或调用（默认 `lazy` 模式提供 `device__list_capabilities` 与 `device__invoke`）。

---

## 3. 关联文档导航

- [architecture.md](./architecture.md) — v2 包分层与依赖门禁规则
- [interfaces.md](./interfaces.md) — v2 协议帧格式、Manifest、访问控制与单调守卫契约
- [TODO.md](../TODO.md) — v2 演进里程碑与验证台账
- [README.md](../README.md) — 快速构建、架构检查与跨语言测试指南
