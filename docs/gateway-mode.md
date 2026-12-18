# Gateway 模式使用指南

Gateway 角色用于把多个 frpc 客户端的权威 IP 查询集中到一台机器：Gateway 使用只读阿里云 AccessKey 查询权威 DNS，客户端通过 HTTPS + Bearer Token + SSE 获取权威 IP，不再各自调用阿里云 API。

## 1. 角色与拓扑

```
                    HTTPS + Bearer Token + SSE
frpc-m ─┐
        ├──────────────► gateway ──只读 AccessKey──► 阿里云 DNS API
frpc-s ─┘                  │
                       /v1/resolve
                       /v1/events (SSE)
                       /healthz

frpc 解析来源优先级：
  gateway ──不健康──► aliyun 直连（若配置）──失败──► 原始 frpc.toml（系统 DNS）
     ▲                                                │
     └────────────── 恢复稳定后自动切回 ◄──────────────┘
```

- `FRP_ROLE=gateway` 只运行 Gateway，不启动 frps/frpc；
- `FRP_ROLE=frpc` 根据 `[ddns].provider` 决定行为；
- `FRP_ROLE=frps` 不参与 Gateway/DDNS 逻辑，仅在配置了 `webServer` 时复用公共 TLS 模块提供 HTTPS 管理页。

## 2. 配置

所有配置都在 `/etc/frp/frp-kit.toml`，模板见 [`../examples/frp-kit.toml`](../examples/frp-kit.toml)。没有该文件容器会直接启动失败。

### Gateway 最小配置示例

```toml
[tls]
dataDir = "/var/lib/frp-kit"

[tls.server]
# 留空自动生成 CA + 服务端证书；自定义证书时填写完整链与私钥
certFile = ""
keyFile = ""
# 客户端用域名访问写 DNS:xxx；用 IP 访问写 IP:x.x.x.x
san = ["DNS:gateway.lan"]

[ddns]
pollSeconds = 5
confirmPolls = 2
staleSeconds = 30

[ddns.aliyun]
accessKeyId = "LTAI..."
accessKeySecret = "..."

[gateway]
listen = "0.0.0.0:7443"
hosts = ["home.example.com", "frp.example.com"]
tokens = ["replace-with-strong-random-token"]
```

### frpc 接入 Gateway（可选直连降级）

```toml
[tls.client]
# Gateway 使用自动生成证书时，把 Gateway 的 /var/lib/frp-kit/tls/ca.pem 挂载到这里
caFile = "/etc/frp/tls/ca.pem"

[ddns]
provider = "gateway"
pollSeconds = 5
confirmPolls = 2
staleSeconds = 30

[ddns.gateway]
url = "https://gateway.lan:7443"
token = "replace-with-strong-random-token"
timeoutMs = 2000
failThreshold = 2
pollFallbackSeconds = 5
recoverStableSeconds = 5
heartbeatTimeoutMs = 30000

[ddns.aliyun]
# 可选：Gateway 不健康时降级为直连权威查询；留空则降级到原始 frpc.toml
accessKeyId = ""
accessKeySecret = ""
```

## 3. TLS 证书

- Gateway 与 frps 管理页强制 HTTPS，无关闭开关；客户端强制校验证书，无跳过校验选项。
- **自动生成**（推荐起步）：`[tls.server]` 的 `certFile/keyFile` 留空时，容器在 `tls.dataDir/tls/` 生成并持久化：
  - `ca.pem`：本地 CA 证书，供客户端 `tls.client.caFile` 信任；
  - `ca-key.pem`：CA 私钥（600）；
  - `server-chain.pem` / `server-key.pem`：服务端证书与私钥；
  - `state.json`：CA/叶证书指纹、SAN、配置指纹等幂等状态。
  - 建议把 `/var/lib/frp-kit` 挂载到 volume，避免容器重建换证书。
  - SAN 不配置时默认 `DNS:localhost`、`IP:127.0.0.1`、`IP:::1`；局域网跨机访问必须配置匹配的 `DNS:xxx` 或 `IP:x.x.x.x`。
  - SAN 变化或叶证书临近过期时，用同一 CA 重签叶证书，客户端无需更换 CA。
- **自定义证书链**：`certFile` 指向 leaf + intermediate 完整链 PEM，`keyFile` 指向私钥；文件缺失、格式错误、私钥不匹配或过期会直接启动失败，不会覆盖用户文件。自定义模式下 `san` 不生效，以证书自身 SAN 为准。
- **mTLS（可选）**：`[tls.server].clientCaFile` 配置信任的客户端 CA，`[tls.client].certFile/keyFile` 配置客户端证书。
- **frps 管理页**：`FRP_ROLE=frps` 且 `frps.toml` 存在 `webServer` 时，启动前自动生成/校验 TLS 证书并写入运行时 `frps.toml` 副本（注入 `webServer.tls.certFile/keyFile`），原 `frps.toml` 不被修改。若原 `frps.toml` 里已经写了 `webServer.tls.*` 会因冲突启动失败，请改到 `frp-kit.toml` 统一配置。
- **客户端 CA**：Gateway 自动生成证书时，把 `ca.pem` 复制到客户端容器并挂载为 `[tls.client].caFile`；URL 用 IP 访问时也可用 `[tls.client].serverName` 指定证书校验名。

## 4. Bearer Token 鉴权与轮换

- 服务端：`[gateway].tokens = ["token1", "token2"]`，请求头 `Authorization: Bearer <token>` 命中任一 token 即通过；
- 客户端：`[ddns.gateway].token = "..."`；
- 服务端使用常量时间比较，日志不输出 token；
- 轮换顺序：在 Gateway 的 `tokens` 列表中添加新 token → 重建 Gateway 容器 → 更新客户端 token → 重建客户端容器 → 移除旧 token → 再重建 Gateway；
- 配置修改后需要重建容器（`docker compose up -d --force-recreate`）。

## 5. API 与响应结构

所有接口（包括 `/healthz`）都需要 HTTPS + Bearer Token。统一 JSON 信封：

```json
{ "code": 0, "msg": "ok", "data": {} }
```

| code | HTTP | 含义 |
|---:|---:|---|
| 0 | 200 | 成功 |
| 40001 | 400 | 请求参数错误 |
| 40101 | 401 | Bearer Token 无效或缺失 |
| 40401 | 404 | host 不在 Gateway 白名单 |
| 40501 | 405 | 方法不支持 |
| 50301 | 503 | host 未就绪、数据过期或不健康 |
| 50001 | 500 | 内部错误 |

### 端点

- `GET /healthz`：所有配置 host 都健康且未过期返回 200/`code=0`，否则 503/`code=50301`；`data.hosts` 包含每个 host 的状态、最后成功时间、错误摘要（无密钥）。
- `GET /v1/resolve?host=home.example.com`：返回当前已确认记录：
  ```json
  {
    "code": 0,
    "msg": "ok",
    "data": {
      "hostname": "home.example.com",
      "ip": "93.184.216.34",
      "type": "A",
      "confirmed": true,
      "healthy": true,
      "seq": 12,
      "lastSuccessAt": "2026-12-18T09:00:00.000Z",
      "ageSeconds": 1.2,
      "staleSeconds": 30
    }
  }
  ```
- `GET /v1/events?host=home.example.com`（SSE）：
  - 连接后立即收到 `event: snapshot`；
  - 确认 IP 变化时收到 `event: record`；
  - 健康状态变化时收到 `event: status`；
  - 每 10 秒发送 `: ping` 心跳；
  - `data:` 为同一 `{code,msg,data}` 信封。

## 6. frpc 客户端行为

- **SSE 主通道**：建立 `/v1/events` 长连接；收到推送后如果 IP 与当前运行时配置一致且 frpc 正在运行，直接丢弃不重启；否则原子写入 `/run/frp/frpc.toml` 并立即重启 frpc。
- **不重复确认**：Gateway 已在服务端完成 `confirmPolls` 确认，客户端对 Gateway 推送结果不再二次确认。
- **SSE 异常兜底轮询**：SSE 断线后按退避重连；同时尝试 `/v1/resolve`，若 resolve 仍健康则进入降级轮询模式（按 `pollFallbackSeconds`），后台继续尝试恢复 SSE；resolve 一旦成功会立即触发一次 SSE 重连并重置退避；若 resolve 也失败/过期/鉴权失败，则判定 Gateway 不健康。
- **三级降级**：
  1. Gateway 不健康且有 `[ddns.aliyun]` 凭据 → 立即切到直连阿里云权威查询（客户端按 `confirmPolls` 确认）；
  2. 无直连凭据，或直连也连续失败达到阈值 → 回退原始 `/etc/frp/frpc.toml`（系统 DNS 解析，可能受 TTL 缓存影响，但可最终恢复）；
  3. Gateway 恢复后连接稳定达到 `recoverStableSeconds` 自动切回；若 IP 与当前一致只切来源，不重启 frpc。
- **日志**：`Gateway 不健康`、`降级到原始配置`、`使用 gateway 权威 IP` 等会明确输出，不打印 token/key。

## 7. 健康检查

- Gateway 进程启动失败（配置/TLS 错误）会非 0 退出，容器不健康。
- 运行中可用内置健康检查脚本（compose 示例已配置）：

```yaml
healthcheck:
  test: ["CMD", "node", "/app/ddns/gateway-healthcheck.js"]
  interval: 10s
  timeout: 5s
  retries: 3
  start_period: 10s
```

脚本读取 `frp-kit.toml`，使用 TLS + 第一个 token 访问 `/healthz`；所有 host 就绪且未过期才返回 0。若使用自定义证书且无法用系统 CA/自动 `ca.pem` 校验，请在 `[tls.client].caFile` 配置对应 CA。

## 8. 升级与排错

- 升级：修改 compose 镜像 tag 后 `docker compose up -d`；若 tag 不变则 `docker compose pull && docker compose up -d`。启动时会重新执行配置/TLS 校验，无历史版本迁移。
- 配置错误/TLS 错误：查看容器日志中的 `[配置错误]`，修正 `frp-kit.toml` 或证书文件后重建容器。
- `401`：检查 Gateway `tokens` 列表与客户端 token。
- TLS 证书主机名错误：检查 `tls.server.san` 是否包含客户端 URL 使用的 DNS/IP，或客户端 `tls.client.serverName`。
- Gateway 不健康：查看 `/healthz` 返回的 `data.hosts[].lastError`（可能是阿里云只读 Key、权限或网络问题）。
