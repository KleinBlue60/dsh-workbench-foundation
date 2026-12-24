# 自建共享 `iroh-relay` 部署与三态中继配置指南

> **适用版本**：Workbench Foundation v2（`V2-M4` 起）  
> **核心原则**：终端用户**不需要**各自自建中继。默认开箱即用；若面向多人运营或追求低延迟（20–50ms），只需运营者部署 **1 台** `iroh-relay` 即可供全部设备零配置共享。

---

## 1. 三态中继模式对照（`relayMode`）

| 模式 | `relayUrls` | 适用场景 | 隐私与延迟 |
| :--- | :--- | :--- | :--- |
| **`default`**（默认） | 留空 | 个人起步 / 零服务器测试 | 复用官方免费 n0 公共中继；端到端 TLS 1.3 加密；国内走欧洲节点实测 RTT ~400ms |
| **`custom`** | **必填**（`https://` 或 `http://` 列表） | 运营者自建 1 台共享中继 / 企业私有化 | **Fail-Closed**：仅连接指定中继，**绝不静默回退**至公共 n0 中继；国内/香港节点实测典型 RTT 20–50ms |
| **`disabled`** | 禁止设置 | 同一局域网 / 已有公网直连 IP | 零中继依赖，纯 IP 直连（跨运营商 CGNAT 无法打洞） |

> **安全特性**：`iroh-relay` 只做 QUIC TLS 1.3 **密文转发** 与打洞信令牵线，中继服务器**无法解密**任何业务帧、会话内容、代码或密钥；打洞成功后业务流量自动切换为端到端 P2P 直连，中继带宽成本极低。

---

## 2. 快速部署 1 台共享 `iroh-relay`

### 前置条件
- 一台带公网 IP 的轻量云主机（1C1G 即可承载数十上百台设备并发信令与中继兜底）。
- 一个解析到该主机的域名（如 `relay.example.com`）。
- 防火墙放行端口：
  - `TCP 443`（HTTPS / WebSocket 中继通道）
  - `TCP 80`（ACME 自动申请 Let's Encrypt 证书）
  - `UDP 3478`（STUN 地址探测，辅助 P2P 打洞）

### 方式 A：官方二进制 + `systemd`（推荐，内存占用极低）

1. 下载并安装官方 `iroh-relay` 二进制至 `/usr/local/bin/iroh-relay`（版本与本仓 `iroh 1.7.x` 兼容）。
2. 创建配置 `/etc/iroh-relay/relay.toml`：

```toml
enable_relay = true
enable_stun = true
http_bind_addr = "0.0.0.0:80"
https_bind_addr = "0.0.0.0:443"
stun_bind_addr = "0.0.0.0:3478"

[tls]
cert_mode = "lets_encrypt"
hostname = "relay.example.com"
contact = "admin@example.com"
prod_tls = true
```

3. 注册 `systemd` 服务 `/etc/systemd/system/iroh-relay.service`：

```ini
[Unit]
Description=Iroh Relay Server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/iroh-relay --config-path /etc/iroh-relay/relay.toml
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

4. 启动并检查：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now iroh-relay
sudo systemctl status iroh-relay
```

### 方式 B：Docker Compose 部署

```yaml
services:
  iroh-relay:
    image: ghcr.io/n0-computer/iroh-relay:latest
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "3478:3478/udp"
    volumes:
      - ./relay.toml:/etc/iroh-relay/relay.toml:ro
      - iroh-certs:/root/.cache/iroh-relay
    command: ["--config-path", "/etc/iroh-relay/relay.toml"]

volumes:
  iroh-certs:
```

---

## 3. 在 `@workbench/dsh-gateway` 与客户端启用 `custom` 中继

### 宿主机 `dsh-gateway` 配置示例（`cordis.patch.yml`）

```yaml
- id: workbench-device-gateway
  config:
    wsEnabled: false
    agentToolMode: lazy
    iroh:
      enabled: true
      relayMode: custom
      relayUrls:
        - "https://relay.example.com/"
      peerTenants:
        "<alice-64-hex-endpoint-id>":
          tenantId: alice
          allowedNodeIds:
            - alice-phone
            - alice-laptop
        "<bob-64-hex-endpoint-id>":
          tenantId: bob
          allowedNodeIds:
            - bob-phone
```

### `@workbench/transport-iroh` 客户端代码接入

```ts
import { IrohClientTransport } from '@workbench/transport-iroh'

const client = new IrohClientTransport({
  ticket: hostTicket,
  secretKeyPath: './device.key',
  relayMode: 'custom',
  relayUrls: ['https://relay.example.com/'],
})
await client.open()
```

> **Fail-Closed 保障**：客户端启用 `relayMode: 'custom'` 时，会**忽略票据内携带的任意第三方 `relayUrls`**，仅向你显式配置的 `relayUrls` 发起中继连接；若 `relayUrls` 为空或协议非法（非 `http://` / `https://`），构造阶段直接抛错拒绝启动。
