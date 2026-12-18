# frp-kit

frps / frpc 一体、可选 Gateway 权威解析与公共 TLS 的 frp 镜像（当前 frp 版本见 `Dockerfile` 的 `ARG FRP_VERSION`）。

## 为什么需要它

家里的宽带、公司内网、云上的测试机，很多时候拿不到固定公网 IP。frp 可以用一台有公网入口的机器把请求转发到内网服务，但客户端和服务端之间仍要靠域名互相找到：

- 服务端出口 IP 变了，DDNS 会很快把新地址写进权威 DNS；
- 操作系统、路由器、运营商的递归 DNS 会按 TTL 缓存旧地址（常见 300～600 秒）；
- frpc 还拿着旧 IP 重连，服务端明明已恢复，客户端却要等 5～10 分钟。

`frp-kit` 把这类问题一起处理掉：

- **一个镜像三种角色**：`FRP_ROLE=frps` / `frpc` / `gateway`；
- **权威解析辅助**：frpc 直接用阿里云只读 AccessKey 查权威 DNS，绕过递归缓存；或接入一台 Gateway 集中查询，再通过 SSE 实时推送；
- **公共 TLS**：Gateway 与 frps 管理页统一强制 HTTPS，支持自定义证书链或自动生成本地 CA + 服务端证书；
- **三级降级**：frpc 解析来源按 Gateway → 自身阿里云直连 → 原始 `frpc.toml` 域名解析链路自动降级与恢复；
- **TOML 唯一配置**：所有业务配置放在 `frp-kit.toml`，缺失时容器启动失败。

一句话：**frp 是主角，辅助能力按需挂载。**

## 配置：`frp-kit.toml`

- 默认路径 `/etc/frp/frp-kit.toml`（可用 `FRP_KIT_CONFIG` 覆盖）；**没有该文件容器直接启动失败**，不再隐式兼容旧纯 frp 行为。
- 只保留启动级环境变量：`FRP_ROLE`（`frps` / `frpc` / `gateway`）、可选的 `FRP_KIT_CONFIG`。
- 带完整中文注释的配置模板：[`examples/frp-kit.toml`](examples/frp-kit.toml)
- 部署示例统一在 [`examples/`](examples/)：`docker-compose.yml`、`frp-kit.toml`、`.env.example`。

纯 frps / frpc 也通过 `frp-kit.toml` 表达：frpc 不写 `[ddns]`（或 `provider="off"`）即纯 frpc；frps 未配置 `webServer` 时不会启动 HTTPS 管理页。

### 配置摘要

| 配置段 | 用途 |
|---|---|
| `[tls]` / `[tls.server]` / `[tls.client]` | 公共 TLS：证书链/自动 CA+叶证书、SAN、最低版本、mTLS、客户端 CA/serverName |
| `[ddns]` | `provider = gateway \| aliyun \| off`、轮询/确认/stale 参数 |
| `[ddns.aliyun]` | 阿里云只读 AccessKey（直连查询或 Gateway 不可用时的降级） |
| `[ddns.gateway]` | Gateway URL、Bearer Token、超时、失败阈值、SSE 降级轮询间隔、恢复稳定时间 |
| `[gateway]` | Gateway 监听地址、hostname 白名单、Bearer Token 列表 |

## 角色行为

| 角色 | 行为 |
|---|---|
| `frps` | 运行 frps；若 `frps.toml` 配置了 `webServer` 管理页，启动前由公共 TLS 模块准备证书并注入运行时配置，管理页强制 HTTPS（原 `frps.toml` 不改；原文件若自带 `webServer.tls.*` 会冲突启动失败） |
| `frpc` | 不配置 `[ddns]`：直接运行 frpc；`provider=aliyun`：直连阿里云权威查询；`provider=gateway`：SSE 主通道 + `/v1/resolve` 降级轮询，Gateway 不可用时按配置降级到直连阿里云或原始 `frpc.toml`，恢复后自动切回 |
| `gateway` | 只运行 Gateway HTTPS 服务：按白名单查询阿里云权威 IP、确认防抖、失败退避、缓存，通过 `/v1/events` SSE 推送，`/v1/resolve` 提供快照，`/healthz` 提供健康状态；不启动 frp 进程 |

### Gateway API 概览

- 全部强制 HTTPS + `Authorization: Bearer <token>`（Token 来自 `[gateway].tokens` 列表，支持先加后删轮换）。
- 统一响应信封：`{ "code": 0, "msg": "ok", "data": ... }`；HTTP 状态码保留语义。
- 端点：`GET /healthz`、`GET /v1/resolve?host=...`、`GET /v1/events?host=...`（SSE）。
- 详细接口、错误码、SSE 事件、降级状态机、TLS 证书说明见 [`docs/gateway-mode.md`](docs/gateway-mode.md)。

### TLS 摘要

- Gateway 与 frps 管理页只提供 HTTPS，无关闭开关；客户端强制校验证书，无跳过校验选项。
- 未配置自定义证书时自动生成并持久化本地 CA + 服务端叶证书到 `tls.dataDir/tls/`（默认 `/var/lib/frp-kit/tls/`，建议挂载 volume）；客户端信任 `ca.pem`。
- 支持自定义完整证书链（leaf + intermediate PEM）和私钥；文件缺失/非法/不匹配/过期直接启动失败，容器不会进入 healthy。
- SAN 仅用于自动生成证书；变化后重启会用同一 CA 重签叶证书，客户端无需更换 CA；推荐使用稳定 DNS 名做 SAN。
- 证书错误/配置错误会非 0 退出并在日志中给出原因。

## 开启阿里云 DDNS 辅助

在 `frp-kit.toml` 中配置：

```toml
[ddns]
provider = "aliyun"       # 或 gateway

[ddns.aliyun]
accessKeyId = "LTAI..."
accessKeySecret = "..."
```

`serverAddr` 必须是域名（例如 `frp.example.com`），不能是裸 IP。完整的 RAM 子账号、最小只读策略、AccessKey 创建、TLS/Gateway/排错指引见：

- [`docs/aliyun-ddns-setup.md`](docs/aliyun-ddns-setup.md)
- [`docs/gateway-mode.md`](docs/gateway-mode.md)

核心只读策略为 `alidns:DescribeSubDomainRecords`；辅助层只调用只读查询接口，不写 DNS 记录。

## 本地构建

使用本地交互式构建脚本（自动处理依赖、测试与 `docker buildx`；需要 Docker 已安装可用的 buildx 插件，Debian/Ubuntu 可安装 `docker-buildx-plugin`）：

```bash
./scripts/build.sh
```

脚本是 5 步向导（镜像标签、frp 版本、下载源、是否先跑测试、是否启用 Docker 构建缓存），每一步都会显示默认值和说明。默认：
- 镜像 `chengkni/frp:ddns`
- 上游 frp 版本读取 `Dockerfile` 的 `ARG FRP_VERSION`
- 国内源：npm/pnpm `https://registry.npmmirror.com`，Alpine `https://mirrors.aliyun.com/alpine`
- 构建前运行测试；默认禁用 Docker 构建缓存（`--no-cache`），需要加速可加 `--cache`

常用参数：

```bash
./scripts/build.sh --help
./scripts/build.sh --yes --no-test --tag chengkni/frp:ddns --frp-version 0.72.1
./scripts/build.sh --dry-run --yes --no-test
./scripts/build.sh --yes --no-test \
  --registry https://registry.npmjs.org \
  --alpine-mirror https://cdn.alpinelinux.org/alpine
```

- **frp 本地缓存**：第一次构建会下载 `frp_<版本>_linux_<arch>.tar.gz` 与校验文件到 `.cache/frp/`（已 gitignore）；版本不变时后续只做 sha256 校验复用，即使 `--no-cache` 也不重复下载；删除 `.cache/frp/` 可强制重新下载。
- **离线兜底**：也可把 tarball 放仓库根目录（可选附 `frp_sha256_checksums.txt`）。
- **镜像**：多阶段构建；运行时只包含 Alpine + 精简 Node + 生产依赖 + frps/frpc + 辅助层 + openssl；基础镜像 `node:22-alpine3.25` / `alpine:3.25`。

## 使用

参考 [`examples/docker-compose.yml`](examples/docker-compose.yml) 与 [`examples/frp-kit.toml`](examples/frp-kit.toml)。将 `frp-kit.toml` 和对应的 `frps.toml`/`frpc.toml` 挂载到 `/etc/frp/`：

```yaml
services:
  frpc:
    image: chengkni/frp:ddns
    network_mode: host
    restart: always
    environment:
      FRP_ROLE: frpc
    volumes:
      - ./etc/frpc.toml:/etc/frp/frpc.toml:ro
      - ./etc/frp-kit.toml:/etc/frp/frp-kit.toml:ro
```

镜像默认以非 root 用户 `65534:65534`（nobody）运行，`/run/frp`（运行时配置）与 `/var/lib/frp-kit`（自动证书/状态）已授权给该用户；compose 示例包含 `read_only: true` + `tmpfs: /run/frp` + 数据卷。需要绑定 `<1024` 端口或读取 root-only 配置文件时可在 compose 设置 `user: "0:0"`。

镜像入口也支持直接执行临时命令，便于调试：

```bash
docker run --rm -it chengkni/frp:ddns sh
docker run --rm chengkni/frp:ddns frpc -v
```

## GitHub Actions / 自动升级

- **测试**：push、PR、定时任务都会跑 `npm test`、JS/入口脚本/构建脚本语法检查。
- **构建指纹**：`应用版本 + frp 版本 + package-lock 哈希 + 源码哈希 + Dockerfile 哈希 + node/alpine digest`；指纹不变且 Release 完整时跳过构建。
- **frp 新版本自动跟进**：每日定时任务查 `fatedier/frp` 最新 Release，发现比 `Dockerfile` `ARG FRP_VERSION` 新时直接用新版本构建并推送，成功后由 `bump-frp` 提交 Dockerfile 更新。
- **镜像**：多架构 `linux/amd64` + `linux/arm64` 推送到 `ghcr.io/<owner>/frp`，标签包括 `ddns`、`frp-<版本>`、`fp-<指纹>`、`build-<run>`、`sha-<提交>`、`latest`。
- **离线归档**：每次构建把两个架构镜像保存为 `.tar.gz` + `.sha256` 附到 Release `frp-<版本>-fp-<指纹>`。
- **依赖升级**：Dependabot 每周检查 npm 与 GitHub Actions；minor/patch 自动合并，major 留人工。
- 需要在仓库 Settings 中允许 auto-merge，并允许 `github-actions[bot]` 推送默认分支（`bump-frp` 使用 `GITHUB_TOKEN`）。

## 测试

```bash
npm install
npm test
```
