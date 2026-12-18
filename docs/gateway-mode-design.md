# frp-kit Gateway 模式与公共 TLS 设计

日期：2026-12-18
状态：待评审（评审通过后拆分为实施任务）

## 1. 背景与目标

frp-kit 当前已支持：

- `FRP_ROLE=frps` / `FRP_ROLE=frpc` 的统一镜像；
- frpc 侧使用阿里云只读 AccessKey 直接查询权威 DNS，绕过递归 DNS 缓存；
- 新权威 IP 确认防抖、查询失败指数退避、运行时配置原子替换、异常重启回滚等可靠性能力。

本次设计要完成一次较大的架构升级：

1. 新增 `FRP_ROLE=gateway`：一台机器集中查询阿里云权威记录，通过 HTTPS 向多个 frpc 客户端提供权威 IP，减少重复 API 调用和 Key 分发。
2. 抽取公共 TLS 模块：同时服务 Gateway 服务端、frpc 客户端校验，以及 frps 管理页（`webServer`）HTTPS。
3. 配置全面改为 TOML（`frp-kit.toml`），一刀切移除历史环境变量/密钥文件兼容，只保留显式配置文件模式。
4. 鉴权简化为 TOML 中的 Bearer Token 列表，支持列表式轮换。
5. 所有 HTTP/SSE JSON 响应统一为 `{code, msg, data}` 结构。
6. Gateway 使用 SSE 主动推送权威 IP 变更；客户端保留 `/v1/resolve` 作为 SSE 异常时的降级轮询，不依赖高频常态轮询。
7. frpc 支持三级解析来源与自动降级：
   - Gateway（SSE 主通道，HTTP `/v1/resolve` 降级轮询）
   - frpc 自身阿里云只读 Key 直连权威查询
   - 原始 `frpc.toml` 域名解析链路（最终兜底，可能受递归 DNS TTL 影响）

### 1.1 非目标

- frps 不参与 Gateway 解析、降级或管理逻辑；frps 仅复用公共 TLS 模块为自己的 `webServer` 管理页提供 HTTPS。
- Gateway 不写 DNS 记录，只做权威 IP 查询与缓存/推送。
- 不实现多 Gateway 集群/HA 同步；必要时依靠客户端降级链兜底。
- 不提供历史环境变量配置的兼容层。

## 2. 关键规则（不可变约束）

1. **角色选择**：仍通过环境变量 `FRP_ROLE` 选择 `frps`、`frpc`、`gateway`；仅保留 `FRP_ROLE` 与可选的 `FRP_KIT_CONFIG`（默认 `/etc/frp/frp-kit.toml`）两个启动级环境变量。其他配置全部来自 `frp-kit.toml`。
2. **TOML 唯一配置入口，一刀切**：
   - 缺少 `frp-kit.toml` 时，容器直接启动失败并打印清晰错误；不再自动退化到历史纯 frp 镜像的隐式行为。
   - 纯 frps/frpc 也通过 `frp-kit.toml` 表达（例如 frpc 不配置 `[ddns]` 即不启用解析辅助）。
   - 移除旧 `ALIYUN_ACCESS_KEY_*`、`ALIYUN_ACCESS_KEY_FILE`、`DDNS_*` 环境变量和 `etc/secrets` 密钥文件逻辑。
3. **TLS 强制开启（配置存在时）**：
   - Gateway 角色只监听 HTTPS。
   - frps 角色：只要 `frps.toml` 配置了 `webServer` 管理页，就必须通过公共 TLS 模块启用 HTTPS；不提供关闭开关。
   - frpc 访问 Gateway 强制校验证书；不提供跳过证书校验的配置项。
4. **证书失败即启动失败**：
   - 用户显式指定的证书文件不存在、格式非法、证书链不完整、私钥不匹配或已过期 → 启动失败（进程非 0 退出），容器不能进入 healthy 状态。
   - 自动生成目录中的证书/状态文件损坏或不匹配 → 同样启动失败，不静默覆盖用户数据。
5. **TLS 公共模块**：
   - 支持自定义完整证书链（leaf + intermediate PEM）和私钥；
   - 未指定自定义证书时，容器自动生成本地 CA + 服务端叶证书，持久化在 `dataDir`；SAN 变化或临近过期用同一 CA 重签叶证书，客户端无需更换 CA；
   - 服务端和客户端逻辑统一实现（服务端证书材料/验证；客户端 CA、serverName、可选客户端证书 mTLS）。
6. **响应信封**：所有 HTTP JSON 和 SSE `data:` 均为 `{ "code": number, "msg": string, "data": any|null }`。
7. **无版本迁移框架**：不做历史版本兼容或迁移注册表；每次启动执行幂等初始化/校验即可。

## 3. 角色与拓扑

```
                    HTTPS + Bearer Token + SSE
frpc-m ─┐
        ├──────────────► gateway ──只读 AccessKey──► 阿里云 DNS API
frpc-s ─┘                  │
                       /v1/resolve
                       /v1/events (SSE)
                       /healthz

frps ── 独立运行；仅复用公共 TLS 模块为 webServer dashboard 提供 HTTPS
        （不参与 gateway / 解析降级逻辑）

frpc 解析来源优先级：
  gateway  ──健康失败──►  aliyun 直连（若配置）  ──失败──►  原始 frpc.toml（系统 DNS）
    ▲                                                         │
    └──────────────── 健康恢复后自动切回（有稳定确认） ◄────────┘
```

### 3.1 角色边界

| 角色 | 职责 |
|---|---|
| `frps` | 运行 frps；若配置了 `webServer`，使用公共 TLS 模块生成/校验证书并注入运行时配置，强制管理页 HTTPS |
| `frpc` | 运行 frpc；可选的 DDNS supervisor 负责来源链、降级、运行时配置生成和 frpc 子进程管理 |
| `gateway` | 只运行 Gateway HTTPS 服务：按白名单查询阿里云权威 IP、确认防抖、失败退避、缓存、SSE 推送、健康检查 |

## 4. 配置：`frp-kit.toml`

默认路径 `/etc/frp/frp-kit.toml`（可用 `FRP_KIT_CONFIG` 覆盖）。文件只读挂载；包含密钥，部署时应限制权限（例如目录 700、文件对容器 uid 65534 可读的 0440/0444，或由部署方自行管理权限）。

### 4.1 配置示例（带注释模板 `examples/frp-kit.toml` 的基准）

```toml
# ============================================================
# frp-kit 配置文件
# 角色由环境变量 FRP_ROLE 决定：frps / frpc / gateway
# 本文件缺失时容器启动失败（一刀切，不隐式回退）
# ============================================================

# ---------------- 公共 TLS（服务端 + 客户端） ----------------
[tls]
# 自动生成证书/状态持久化目录，建议挂载 volume
dataDir = "/var/lib/frp-kit"

[tls.server]
# 留空 = 自动生成并持久化本地 CA + 服务端证书
# 指定路径 = 自定义完整证书链（leaf + intermediate PEM）+ 私钥
# 指定后文件缺失/非法/不匹配/过期 => 启动失败
certFile = ""
keyFile = ""

# 仅自动生成证书时生效：
# - 不配置时默认 DNS:localhost、IP:127.0.0.1、IP:::1
# - 客户端通过域名访问写 DNS:xxx；通过 IP 访问写 IP:x.x.x.x
# - 配置的 SAN 变化后重启会用同一 CA 重签叶证书
san = ["DNS:gateway.lan"]

# 最低 TLS 版本：TLSv1.2 / TLSv1.3
minVersion = "TLSv1.2"

# 可选 mTLS：要求客户端证书时填写信任的客户端 CA 文件；留空只用 Bearer Token
clientCaFile = ""

[tls.client]
# 信任的服务端 CA/证书链；留空使用系统 CA
caFile = "/etc/frp/tls/ca.pem"
# URL 使用 IP 时，可指定用于证书身份校验的 DNS 名称
serverName = ""
# 可选 mTLS 客户端证书/私钥
certFile = ""
keyFile = ""
minVersion = "TLSv1.2"

# ---------------- DDNS / 解析辅助（frpc 角色） ----------------
[ddns]
# gateway = 使用 Gateway 为主，配置了 [ddns.aliyun] 时自动直连兜底
# aliyun  = 只使用自己的阿里云只读 Key 直连权威查询
# off     = 不启用解析辅助（纯 frpc）
provider = "off"
# 权威记录轮询间隔（秒，frpc 直连与 gateway 服务端共用语义）
pollSeconds = 5
# 新权威 IP 需连续一致次数（Gateway 服务端确认与 frpc 直连各自使用）
confirmPolls = 2
# 记录/数据过期阈值（秒），超过则认为 stale/unhealthy
staleSeconds = 30
# 调试：每次轮询成功都打印日志
logQueries = false

[ddns.aliyun]
# 只读阿里云 AccessKey；仅 provider=aliyun 或 gateway 直连降级时使用
accessKeyId = ""
accessKeySecret = ""
timeoutMs = 10000

[ddns.gateway]
# Gateway HTTPS 地址
url = "https://gateway.lan:7443"
# 与 Gateway tokens 之一匹配的 Bearer Token
token = ""
timeoutMs = 2000
# 连续失败多少次判定 Gateway 不健康并触发降级
failThreshold = 2
# 保底：SSE 不可用但 /v1/resolve 仍可用时的降级轮询间隔（秒）
pollFallbackSeconds = 5
# Gateway 恢复后连续健康多久才切回主来源（秒）
recoverStableSeconds = 5
# SSE 无数据/无心跳超时（毫秒）
heartbeatTimeoutMs = 30000

# ---------------- Gateway 角色配置 ----------------
[gateway]
# 监听地址；默认仅本机回环，局域网部署改为 0.0.0.0:7443 并结合防火墙/TLS/Token
listen = "127.0.0.1:7443"
# 允许查询的权威 hostname 白名单
hosts = ["home.example.com", "frp.example.com"]
# Bearer Token 列表；支持轮换：先加新 token，再更新客户端，最后移除旧 token
tokens = ["change-me-to-strong-random-token"]
```

### 4.2 配置规则

- **解析**：使用轻量 TOML 解析库（如 `smol-toml`）解析；未知字段给出警告或错误（建议严格校验，避免拼写错误静默失效）；类型错误启动失败。
- **默认值**：`tls.dataDir="/var/lib/frp-kit"`、`tls.server.minVersion="TLSv1.2"`、`tls.server.san` 默认 `["DNS:localhost","IP:127.0.0.1","IP:::1"]`、`gateway.listen="127.0.0.1:7443"`、`ddns.pollSeconds=5`、`ddns.confirmPolls=2`、`ddns.staleSeconds=30`、`ddns.gateway.*` 同上。
- **必填校验按角色**：
  - `gateway`：`gateway.hosts` 非空、`gateway.tokens` 非空且无空字符串、`[ddns.aliyun]` ID/Secret 非空、TLS 初始化成功；
  - `frpc` + `provider=gateway`：`ddns.gateway.url` 与 `token` 非空；若同时有 `gateway` 与 `aliyun` 配置，aliyun 作为自动降级；
  - `frpc` + `provider=aliyun`：`[ddns.aliyun]` ID/Secret 非空；
  - `frps`：校验 frp-kit 配置合法；TLS 初始化在存在 `webServer` 管理页时执行。
- **纯 frps/frpc**：仍然需要挂载 `frp-kit.toml`；frpc 不写 `[ddns]`（或 `provider="off"`）即纯 frpc；frps 不配置 `webServer` 时不会启动 HTTPS 接口。
- **路径**：`certFile`/`keyFile` 为空表示自动生成；只配置其中一个或 `tls.client` 只配置 cert/key 其中一个 → 配置错误启动失败。

## 5. 公共 TLS 模块

### 5.1 模块职责

公共 TLS 能力同时提供服务端与客户端所需逻辑：

- **服务端**
  - 加载并校验证书链/私钥（自定义模式）；
  - 自动生成/续签本地 CA + 服务端叶证书（自动模式）；
  - 生成 Node `https` 服务端 TLS options（`cert`、`key`、`ca`、`requestCert`、`minVersion`、`ciphers` 默认安全配置）；
  - 输出证书材料文件路径给外部进程（frps dashboard）。
- **客户端**
  - 生成 `https.request` / TLS 连接 options：`ca`（自定义 CA 链或系统 CA）、`servername`（`serverName` 或 URL host）、可选客户端 cert/key、强制 `rejectUnauthorized: true`、`minVersion`；
  - 不提供跳过校验的选项。
- **证书生命周期**
  - 自动生成目录结构（建议，均在 `dataDir/tls/` 下）：
    - `ca.pem`（本地 CA 证书，供客户端信任）
    - `ca-key.pem`（CA 私钥，权限 600）
    - `server-chain.pem`（服务端证书链，leaf，可含中间证书）
    - `server-key.pem`（服务端私钥，权限 600）
    - `state.json`（必要元数据：自动生成标记、CA 指纹、叶证书 SAN/过期时间、TLS 配置指纹）
  - 自动模式启动逻辑：
    1. 无文件/无 state：生成 CA（长期，例如 10 年）与叶证书（例如 90 天），SAN 来自 `tls.server.san`；
    2. 已有文件 + state 匹配：校验证书/key 可用且未过期；
    3. 配置指纹变化（SAN/minVersion 等）或叶证书临近过期（< 7 天）：使用同一 CA 重签叶证书，更新 state，CA 不变；
    4. 文件存在但解析失败/与 state 不匹配/私钥不匹配：启动失败（不静默覆盖）。
  - 自定义模式：只校验和读取，绝不修改/重写用户文件；`san` 配置不用于改写自定义证书（自定义证书自身的 SAN 生效），可在日志中输出证书实际 SAN/有效期供核对。自定义证书过期/无效直接失败。
  - 证书生成依赖运行时 `openssl` CLI（加入镜像），使用 `execFile` 调用，私钥文件权限设 600，目录 700/750。
  - `state.json` 只用于幂等初始化与变更检测，不承担历史版本迁移。

### 5.2 SAN 说明

- SAN（Subject Alternative Name）决定客户端校验时证书必须匹配的域名/IP：
  - 客户端请求 `https://gateway.lan:7443` → 证书需包含 `DNS:gateway.lan`；
  - 客户端请求 `https://192.168.1.20:7443` → 证书需包含 `IP:192.168.1.20`（或客户端配置 `tls.client.serverName="gateway.lan"` 且证书含该 DNS SAN）。
- `san` 仅作用于自动生成证书；不配置时默认 `DNS:localhost`、`IP:127.0.0.1`、`IP:::1`，局域网跨机访问必须显式配置匹配的 DNS/IP。
- **SAN 配置变化后重启**：自动模式检测到 SAN 变化，用原 CA 重签叶证书，客户端继续信任原 CA；自定义证书模式不修改文件，需用户自行替换证书。
- **IP 变化**：推荐使用稳定 DNS 名作为 SAN；若使用 IP SAN 且 IP 变化，需要更新 `san` 并重启重签叶证书，否则客户端证书主机名校验失败。

### 5.3 frps 管理页 TLS

- 当 `FRP_ROLE=frps` 且 `frp-kit.toml` 存在时：
  1. 检查 `frps.toml` 是否配置了管理页（`webServer` 顶层配置或 `[webServer]` 表）；
  2. 如果存在 `webServer.tls.certFile/keyFile` 原生配置：与 `frp-kit.toml` 统一 TLS 配置冲突 → 启动失败并提示迁移到 `frp-kit.toml`（避免两套证书来源）；
  3. 准备 TLS 证书（自动生成或校验自定义），生成运行时 `frps.toml` 副本（写入 `/run/frp/frps.toml`，不修改挂载的原文件），注入 `webServer.tls.certFile/keyFile` 指向 TLS 模块产出的 `server-chain.pem`/`server-key.pem`；
  4. `exec frps -c /run/frp/frps.toml`。
- 若 `frps.toml` 没有 `webServer` 配置，则不创建 HTTPS 管理页、不生成/注入 TLS 配置；frps 其他行为不变。
- frps 不参与 Gateway/DDNS 逻辑。

### 5.4 TLS 失败与健康

- 所有 TLS 初始化/校验失败在启动 frps/frpc/gateway 进程之前发生，进程非 0 退出，日志打印具体原因（文件不存在、解析失败、key 不匹配、过期、指纹不一致等），不会进入健康状态。
- 容器 healthcheck（Gateway）通过 HTTPS + Token 调 `/healthz`；无效配置导致的退出或 readiness 失败都会使容器不健康。

## 6. Gateway 服务

### 6.1 职责与启动

- `FRP_ROLE=gateway` 仅运行 Gateway HTTPS 服务，不启动 frpc/frps；
- 必须读取有效 `frp-kit.toml`（`[gateway]` + `[ddns.aliyun]` + `[tls.server]`）；
- 每个配置 hostname 独立维护记录状态、轮询、确认、失败退避；沿用既有 provider 查询逻辑（只读 `DescribeSubDomainRecords`）与确认/退避规则；
- 查询失败时指数退避（5→10→20→30s 封顶），成功恢复；只有确认通过的 IP 对外提供。

### 6.2 凭据与 Token

- 阿里云只读 Key 直接放在 TOML `[ddns.aliyun]`；不再读取独立 key 文件；
- Bearer Token 放在 `[gateway].tokens` 列表；客户端 `[ddns.gateway].token` 为单个 token；
- 服务端对 token 列表逐个做常量时间比较（对 token 先做 SHA-256 后使用 `crypto.timingSafeEqual`）；无/错误 token 返回 HTTP 401/`code=40101`，日志不记录 token 明文；
- Token 轮换：修改 TOML 列表并重建/重启 Gateway（可先添加新 token，再更新客户端，最后移除旧 token）；不做复杂的动态 reload 要求。

### 6.3 响应信封与错误码

统一结构：

```json
{ "code": 0, "msg": "ok", "data": {} }
```

| code | HTTP 状态 | 含义 |
|---:|---:|---|
| 0 | 200 | 成功 |
| 40001 | 400 | 请求参数错误（缺少/非法 host 等） |
| 40101 | 401 | Bearer Token 无效或缺失 |
| 40401 | 404 | host 不在 Gateway 白名单 |
| 40501 | 405 | HTTP 方法不支持 |
| 50301 | 503 | 该 host 数据未就绪、已过期或不健康 |
| 50001 | 500 | 内部错误 |

SSE 事件的 `data:` 也使用同一 JSON 信封。

### 6.4 API

- `GET /healthz`
  - Bearer 鉴权；
  - 所有配置的 host 都健康且未过期 → HTTP 200，`code=0`，`data.hosts` 返回每个 host 的 `{hostname, healthy, lastSuccessAt, ageSeconds}`；
  - 任一 host 未就绪/stale → HTTP 503，`code=50301`，`data` 返回各 host 状态与 `lastError`（不包含密钥）；
  - 供 Docker healthcheck/运维使用。
- `GET /v1/resolve?host=<hostname>`
  - Bearer 鉴权；
  - host 未配置 → 404/`40401`；参数缺失 → 400/`40001`；
  - host 健康且已确认 → 200/`code=0`，`data` 包含：
    ```json
    {
      "hostname": "home.example.com",
      "ip": "59.57.162.195",
      "type": "A",
      "confirmed": true,
      "healthy": true,
      "seq": 123,
      "lastSuccessAt": "2026-12-18T...",
      "ageSeconds": 1.2,
      "staleSeconds": 30
    }
    ```
  - host 未就绪/stale → HTTP 503/`code=50301`，`data` 给出状态信息；客户端据此降级；
  - 用于 SSE 不可用时的降级轮询、启动快照和健康探测。
- `GET /v1/events?host=<hostname>`（SSE）
  - Bearer 鉴权；`Accept: text/event-stream`；
  - 响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`Connection: keep-alive`、`X-Accel-Buffering: no`；
  - 连接建立后立即发送 `event: snapshot`，`data:` 为上述 resolve 信封（若未就绪发送 `event: status` unhealthy 或等待）；
  - 后续事件：
    - `event: record`：已确认 IP 变化，body `{code:0,msg:"ok",data:{...}}`；
    - `event: status`：host 健康状态/陈旧状态变化，`data` 包含 `healthy`、`lastSuccessAt`、错误摘要；
    - `id:` 使用递增序号 `seq`；
    - 心跳注释 `: ping\n\n` 每 10 秒发送；
  - 连接断开/错误清理订阅；慢客户端避免无限缓冲（必要时断开旧连接）；
  - 同一 host 多个客户端共享一个记录状态，事件广播到所有订阅者。

### 6.5 Gateway 健康与资源

- 每 host 状态：`current`（已确认 IP/type/seq）、`lastAttemptAt`、`lastSuccessAt`、`lastError`、`consecutiveFailures`、`pending` 确认进度；
- stale 判定：`now - lastSuccessAt > ddns.staleSeconds`；stale 时 `/v1/resolve` 返回 503、`/healthz` 503，且向 SSE 订阅者推 `event: status`；
- 首次启动无已确认记录时返回 503/未就绪，不提供未确认候选 IP；
- 资源：单个 Node 进程 + HTTPS/SSE 服务；复用现有阿里云 SDK 依赖；内存预计与现有 supervisor 相当（约 50 MiB 容器统计量级，具体取决于 Node 版本）；CPU 空闲极低。

## 7. frpc 客户端解析来源链与降级

### 7.1 来源定义

1. **Gateway 来源（主）**
   - 使用 `[tls.client]` + `[ddns.gateway]` 连接 Gateway HTTPS；
   - 建立 SSE `/v1/events?host=<serverAddr>`，接收 snapshot/record/status；解析 `{code,msg,data}`；
   - 同时保留 `/v1/resolve` 客户端方法用于降级轮询和探测；
   - SSE 连接状态、心跳超时、HTTP 状态、`code`、`data.healthy`、`ageSeconds <= staleSeconds` 共同构成健康判断；
   - Gateway 已在服务端完成 `confirmPolls` 确认，客户端对 Gateway 返回的已确认记录不再重复确认。
2. **Aliyun 直连来源（第二级，可选）**
   - 配置了 `[ddns.aliyun]` 时启用；
   - 沿用现有只读 provider、`confirmPolls`、失败指数退避；
   - 仅在 Gateway 不健康时激活查询；Gateway 健康时保持休眠以节省 API 调用。
3. **原始 frpc 配置来源（最终兜底）**
   - 不查询权威 IP，直接使用挂载的原始 `/etc/frp/frpc.toml` 启动/重启 frpc，由系统 DNS 解析；
   - 仍可能受递归缓存影响（10 分钟量级），但保证最终可恢复。

### 7.2 健康检查与 SSE / 轮询关系

- 正常状态：SSE 长连接推送是唯一持续通道，不进行固定周期 `/v1/resolve` 轮询；
- 心跳超时默认 `heartbeatTimeoutMs = 30000`（或 3 次心跳周期）；SSE 读取错误、连接关闭、TLS 校验失败、HTTP 401/5xx 都视为连接异常；
- **SSE 异常兜底轮询**（保留 `/v1/resolve` 场景）：
  - SSE 断开后按退避（1s/2s/5s…）重连；
  - 同时尝试 `/v1/resolve?host=...`：
    - 若 resolve 成功且返回健康已确认数据，可进入“降级轮询模式”：按 `pollFallbackSeconds`（默认 5s）获取记录，后台继续尝试恢复 SSE；
    - 若 resolve 也连续失败达到 `failThreshold` 或返回 stale/未就绪/TLS/鉴权错误，则判定 Gateway 不健康，触发来源降级；
  - resolve 成功时若 IP 与当前运行时配置一致且 frpc 使用运行时配置运行中 → 不重启；否则更新配置并重启；
- Gateway 通过 SSE `event: status` 明确报告 unhealthy/stale，或在 resolve 中返回 503/`50301` 时，立即按 Gateway 不健康处理（不等待更多失败）；
- TLS 证书校验失败 / 401 / 403：判定 Gateway 不健康，记录清晰错误，继续按退避重试（不绕过 TLS 校验）。

### 7.3 来源状态机

状态：`gateway`（激活）、`aliyun`（激活）、`original`（frpc 使用原始配置）。当前来源和 frpc 子进程配置保持一致。

- **启动**：
  1. 先使用原始 `frpc.toml` 启动 frpc（保证立即可用），同时启动配置的来源链；
  2. 若 `provider=gateway`：连接 SSE；收到健康 snapshot/record → 按需生成运行时配置并切换；
  3. 若 `provider=aliyun`：启动直连 provider 轮询/确认，成功后生成运行时配置并切换；
  4. 未配置 `[ddns]` / `provider=off`：不启动 supervisor，直接运行纯 frpc。
- **Gateway 不健康**：
  - 若 `[ddns.aliyun]` 配置完整：立即停止依赖 Gateway，激活 Ali 直连并触发一次立即查询；直连成功确认 IP 后更新运行时配置；直连也失败达到阈值 → 降级 `original`；
  - 若未配置 Ali：立即降级 `original`（停止当前 frpc 子进程，使用原始 `frpc.toml` 启动）；
  - Gateway 后台继续按指数退避重连 SSE/探测，不阻塞 frpc 运行。
- **Ali 不健康 / 原配置**：
  - 降级 `original`，保持 frpc 用原始配置运行；
  - 继续探测 Gateway（优先）及已配置的 Ali 直连；恢复后按优先级切回（Gateway > Ali > original）。
- **Gateway 恢复**：
  - 重新连接 SSE 并收到健康 snapshot，且连接稳定达到 `recoverStableSeconds`（或连续健康确认）后切回 Gateway；
  - 切回时比较目标 IP 与当前运行配置：
    - 当前已是相同 IP 的运行时配置 → 只更新来源状态，不重启 frpc；
    - IP 不同，或当前是 `original` 原始配置 → 写运行时配置并重启 frpc。
- **推送/轮询结果去重**：
  - 收到 IP/type 与当前运行时配置一致且对应 frpc 子进程正在运行 → 丢弃，不重启；
  - frpc 异常退出仍在重启中、或当前是 original 配置、或 IP 不同 → 按新记录处理；
  - 使用 `seq`/版本忽略乱序旧事件。
- **确认防抖职责**：
  - Gateway 来源：确认在 Gateway 服务端完成（`ddns.confirmPolls`），客户端不重复确认；
  - Ali 直连来源：确认在 frpc 客户端完成（沿用现有 `ddns.confirmPolls`）；
  - 来源切换时重置未完成的 pending 状态，避免混用不同来源的候选 IP。
- **frpc 子进程管理**：
  - 运行时配置仍写入 `/run/frp/frpc.toml`，原子写（临时文件 + rename），不改挂载原始配置；
  - 连续坏配置回退、异常退出退避重启等现有能力保留；
  - 降级到 original 时启动使用 `configPath`（原始 frpc.toml），切回运行时配置时使用 `runtimeConfigPath`。

### 7.4 延迟目标

- Gateway 确认新权威 IP 后，通过 SSE 推送应在 1 秒内到达已连接客户端；客户端立即应用（若 IP 变化，重启并登录约 60ms 量级）；
- 若 SSE 降至 `/v1/resolve` 轮询，检测延迟上限约为 `pollFallbackSeconds`；
- Gateway 服务端对阿里云的检测仍为 `pollSeconds` + `confirmPolls`；
- Gateway 不可用时，客户端按 failThreshold/超时尽快降级；最终降级到 original 后不依赖 Gateway 也能随系统 DNS TTL 恢复。

## 8. 安全与运维

### 8.1 安全

- 所有 HTTP 接口强制 TLS、强制证书校验；无裸 HTTP、无跳过证书校验；
- Gateway 仅暴露白名单 hostname，避免被用作任意域名查询代理；
- Token 列表与阿里云 Key 都只在 `frp-kit.toml`（+可选证书文件）中，文件挂载只读、权限收紧；
- 非 root 运行（uid 65534）；`/run/frp`（运行时配置）与 `/var/lib/frp-kit`（TLS 状态/自动证书）需要可写目录，可配合 read_only rootfs + tmpfs/volume；
- 日志不打印 token、AccessKey Secret、私钥；错误日志只给出原因和路径；
- 可选 mTLS：`[tls.server].clientCaFile` 与 `[tls.client].certFile/keyFile`。

### 8.2 升级方式

- 镜像按 tag 发布；更新镜像 tag 后 `docker compose up -d` 重建容器（同 tag 则 `docker compose pull && docker compose up -d`）；
- 启动初始化幂等：读取 TOML → 校验/生成 TLS → 启动对应服务；无历史版本迁移流程；
- 启动失败直接非 0 退出，容器无法进入 healthy；日志给出明确原因；
- Gateway 健康检查通过 HTTPS + Token 调 `/healthz`；compose 示例提供 healthcheck；
- TLS 自动证书保存在数据卷，重建容器不丢失 CA/叶证书；SAN/配置变化会自动用原 CA 重签叶证书；自定义证书变更由用户替换文件后重启；
- Token/Key 轮换通过更新 TOML + 重建/重启容器完成（列表式 token 支持平滑轮换顺序）。

## 9. 验收标准

1. 不挂载 `frp-kit.toml` 时任意角色启动失败并给出清晰错误；仅挂载合法 `frp-kit.toml` 时才启动。
2. 纯 frps/frpc 配置（无 `[ddns]`）行为等同于原生 frp；frps 配置了 `webServer` 时自动使用 HTTPS 管理页，证书可自动生成或自定义完整链；自定义证书错误时启动失败。
3. Gateway 只监听 HTTPS；强制 Bearer Token 列表鉴权；所有 HTTP/SSE JSON 均为 `{code,msg,data}`；`/v1/resolve`、`/v1/events`、`/healthz` 符合设计。
4. frpc 配置 `provider=gateway` 可通过 SSE 实时收到权威 IP 变更；IP 与当前一致时丢弃/不重启，IP 不同时立即切换。
5. SSE 不可用但 `/v1/resolve` 正常时客户端可降级轮询；Gateway 完全不可用时自动降级到直连阿里云（若配置）或原始 frpc 配置；Gateway 恢复后自动切回。
6. 新权威 IP 确认防抖、失败指数退避、运行时配置原子写、frpc 异常退出拉起等既有可靠性测试保持通过。
7. 相关单元测试、集成测试、镜像构建与本地/CI 流程通过；文档和示例配置带完整注释。
