# Workbench Protocol v2 — 外部接口契约

> **规范源码**：[packages/protocol/src/](../packages/protocol/src/index.ts)（SSOT）  
> **协议版本**：`2.0.0`

---

## 1. 节点清单与信任级别（`NodeManifest`）

- `protocolVersion`: `'2.0.0'`（主版本号必须匹配）
- `nodeId` / `name` / `version`
- `trustTier`:
  - `'owner-inproc'`: 本机宿主显式授信同进程原子（仅可由宿主侧 `registerLocalNode` 注册，远端或 `stdio` 握手声明此级别将被 `TRUST_TIER_FORBIDDEN` 拒绝）
  - `'isolated-proc'`: 本机 `stdio` 隔离原子子进程
  - `'remote-node'`: 跨机 / 跨语言 / 远端 WebSocket 节点
- `provides`: `CapabilityDescriptor[]`
  - `id`: 稳定能力标识（如 `sensor.read`、`demo.echo`）
  - `kind`: `'command' | 'state' | 'event' | 'stream'`
  - `exposeToAgent`: `boolean`（默认 `false`；为 `true` 时仍须命中 `allowAgentTools` 白名单方可暴露给大模型）
  - `sideEffects`: `'none' | 'read' | 'write' | 'physical'`

---

## 2. 四通道线协议帧（`WireFrame`）

| 通道 | 帧类型 | 说明 |
| :--- | :--- | :--- |
| **握手** | `hello` / `hello:ack` | 节点声明 `manifest`（及可选 `authToken`）；网关校验信任级别与 `nodeId` 唯一性后返回 `grantedCapabilities` |
| **RPC 命令** | `rpc:req` / `rpc:res` | 请求/响应调用，携带 `id`、`targetNodeId`、`method`、`params` |
| **共享状态** | `state:sub` / `state:unsub` / `state:snapshot` / `state:patch` | 带递增 `version` 的状态订阅与推送 |
| **有序事件** | `event:pub` / `event:resume` / `event:ack` | 携带 `channelId`、`seq`、`idempotencyKey`、`topic`、`sourceNodeId`、`ts`、`payload` |
| **高频实时流** | `stream:data` / `stream:ctrl` | 支持 `json` / `utf8` / `base64` 编码及 `open`/`close`/`pause`/`resume` 控制，不落盘 |
| **心跳** | `ping` / `pong` | 链路保活 |

---

## 3. 访问控制与单调守卫契约

1. **默认拒绝（`evaluateAccess`）**：
   - `owner-inproc` 静态放行（仍受单调守卫约束）。
   - `isolated-proc` 与 `remote-node` 默认返回 `{ kind: 'deny', reason: 'no-allow' }`，仅当 `AccessRule.allowActions` 显式精确匹配或单段尾部通配符（`rpc:demo.*` / `rpc:demo/*`）命中时才放行；裸 `*` 默认禁用。
2. **大模型工具双白名单与主体隔离（`DshToolBridge`）**：
   - 仅当 `cap.kind === 'command' && cap.exposeToAgent === true` **且** `AccessRule.allowAgentTools` 显式匹配时返回 `true`。
   - `DshToolBridge` 严禁使用 `owner-inproc` 主体，默认以独立 `isolated-proc` 主体（`{ nodeId: 'dsh-agent', trustTier: 'isolated-proc' }`）调用 `bus.invoke`，必须**同时**命中目标节点 `allowAgentTools` **与** `dsh-agent` 的 `allowActions`，且全程经过单调守卫。
3. **单调守卫（`runMonotonicGuards`）**：
   - 守卫签名：`(req: GuardContext) => { kind: 'deny'; reason: string } | { kind: 'abstain' }`。
   - 按注册顺序执行，首个 `'deny'` 立即短路，后续任何守卫无法将其逆转为放行。
4. **`rpc:req` 与 `rpc:res` 严格校验**：
   - `rpc:req` 必须显式携带 `targetNodeId`（否则返回 `INVALID_TARGET`）；网关在探查目标节点存在前先执行鉴权与守卫（确保守卫可见真实 `targetNodeId`），并校验目标节点声明了对应 `command` 能力（否则返回 `METHOD_NOT_FOUND`）。
   - `rpc:res` 必须来自原 `targetNodeId`，跨节点伪造响应直接丢弃；`event:pub` 的 `sourceNodeId` 必须与连接身份一致。
5. **多租户硬隔离（`tenantId` + `createTenantIsolationGuard`）**：
   - `AccessPrincipal`、`AccessRule` 与 `GuardContext` 支持可选 `tenantId`（缺省归一为 `'default'`），`evaluateAccess` 与 `isAgentToolAllowed` 均按 `(tenantId, nodeId)` 精确隔离。
   - `DeviceCapabilityBus` 内置不可卸载的 `createTenantIsolationGuard()` 单调守卫：除未绑定租户的宿主 `owner-inproc` 外，任何跨租户调用/订阅/事件访问一律硬拒绝（`cross-tenant-forbidden`）。
   - 不同租户可同时挂载同名 `nodeId` 而互不覆盖；`state` 广播与 `event:resume` 严格限制在同租户作用域内。

---

## 4. 传输通道（`TransportChannel`）与鉴权规范

- **`stdio`**：NDJSON（每行一条 JSON `WireFrame`），最大单行默认 `4 MiB`，诊断日志严格输出至 `stderr`，禁止污染 `stdout`。
- **`WebSocket`**：鉴权 Token 仅通过 `Authorization: Bearer <token>` 或 RFC 6455 子协议提议 `Sec-WebSocket-Protocol: workbench.v2, wb-token.<token>` 传递，服务端校验后在 HTTP 101 `Sec-WebSocket-Protocol` 中**仅回显 `workbench.v2`**（绝不在响应头回显明文 Token）；URL Query 携带 `token` 直接返回 `400 TOKEN_IN_QUERY_FORBIDDEN`；全路由（`/health`、`/nodes`、`/ws`）校验 `Host` 头，非回环 `Origin` 需在 `allowedOrigins` 白名单中。管理面 `adminToken` 与租户作用域 `nodeTokens` 严格分离（未配置 `nodeTokens` 时向后兼容 `authToken`）。畸形/协议相对 URL 返回 `400 INVALID_URL`。无效帧零容忍：握手前返回 `hello:ack` 错误（`INVALID_JSON` / `INVALID_FRAME`）并关闭（`1007` / `1008`），握手后直接以 `1007` / `1008`（截断至 ≤120 字节）断连。
- **`iroh`（`@workbench/transport-iroh`）**：基于 Rust `napi-rs`（`napi v3`）与 `iroh 1.x` 的零配置原生 P2P QUIC 传输通道（无 `dumbpipe` 子进程、无本地 `127.0.0.1` 回环端口）。采用 `[u32 BE len][utf8 json]` 长度前缀帧（硬限 `maxFrameBytes`，默认 `4 MiB`，分配前校验），在 Rust QUIC 接入层默认拒绝未知对端（fail-closed `EndpointId` 公钥白名单，`allowPeer`/`revokePeer` 实时生效）；无效帧遵循与 WebSocket 相同的零容忍断连语义。
  - **三态中继（`relayMode`）**：`'default'`（官方免费 n0 中继）、`'custom'`（必填 `relayUrls`，Fail-Closed 仅连指定中继且忽略票据内第三方中继地址，绝不静默回退至公共中继；部署见 [relay-deployment.md](./relay-deployment.md)）、`'disabled'`（纯直连，禁止传 `relayUrls`）。
  - **密码学租户绑定（`peerTenants`）**：`IrohGatewayConfig.peerTenants` 将已验证的 `remoteEndpointId` 绑定至 `{ tenantId, allowedNodeIds?, tunnelTargetPort? }`；启用后未映射对端一律 Fail-Closed 拒绝，且 `manifest.nodeId` 受 `allowedNodeIds` 约束（越界返 `NODE_ID_FORBIDDEN`）。
  - **独立 TCP 隧道（`workbench/tcp-tunnel/v1`）**：与控制面 `workbench/v2` 共用 `Endpoint` 但严格按 ALPN 分流；每条 QUIC 双向流以首字节 `0x01` 握手，**服务端绝不接受客户端传入目标地址/端口**，仅按已验签 `remoteEndpointId` 查表转发至硬编码 `127.0.0.1:<tenantPort>`（防 SSRF），支持每 Peer 并发流上限（默认 `64`）、空闲超时（默认 `300_000ms`）、`revokePeer` / 改绑端口同步中断流与连接；客户端 `IrohTunnelClient` 固定本地回环监听端口并在断线后指数退避自动重连。
  - **每租户 `dsh web` 隔离编排（`TenantWebManager`）**：为每个租户创建独立 `DSH_HOME` 目录（防路径逃逸与跨租户共用）并强制 `--no-open --host 127.0.0.1 --port <port>`，Windows 自动解析 `dsh.cmd` 直启（无 shell）并在停机时以 `taskkill /T /F` 回收整棵进程树、清理目录前先 `unlink` 软链/Junction；公开状态接口绝不回显启动 `token`。不同租户禁止共用同一 `tunnelTargetPort`（`DUPLICATE_TENANT_TUNNEL_PORT`）。
