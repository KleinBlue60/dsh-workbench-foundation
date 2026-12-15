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
2. **大模型工具白名单（`isAgentToolAllowed`）**：
   - 仅当 `cap.kind === 'command' && cap.exposeToAgent === true` **且** `AccessRule.allowAgentTools` 显式匹配时返回 `true`。
3. **单调守卫（`runMonotonicGuards`）**：
   - 守卫签名：`(req: GuardContext) => { kind: 'deny'; reason: string } | { kind: 'abstain' }`。
   - 按注册顺序执行，首个 `'deny'` 立即短路，后续任何守卫无法将其逆转为放行。

---

## 4. 传输通道（`TransportChannel`）与鉴权规范

- **`stdio`**：NDJSON（每行一条 JSON `WireFrame`），最大单行默认 `4 MiB`，诊断日志严格输出至 `stderr`，禁止污染 `stdout`。
- **`WebSocket`**：鉴权 Token 仅通过 `Authorization: Bearer <token>` 或 `Sec-WebSocket-Protocol: wb-token.<token>` 传递，URL Query 携带 `token` 直接返回 `400 TOKEN_IN_QUERY_FORBIDDEN`；非回环 `Origin` 需在 `allowedOrigins` 白名单中。
