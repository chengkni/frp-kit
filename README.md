# frp-kit

frps / frpc 一体的 frp 镜像（当前 frp 版本见 `Dockerfile` 的 `ARG FRP_VERSION`），可选内置 **DDNS 权威解析辅助层**。

## 为什么需要它

家里的宽带、公司内网、云上的测试机，很多时候都拿不到固定公网 IP。frp 让我们可以用一台有公网入口的机器，把请求转发到内网服务；但客户端和服务端之间仍然要靠一个域名互相找到，麻烦就出在这里：

- 服务端出口 IP 变了，DDNS 一般会很快把新地址写进权威 DNS；
- 但操作系统、路由器、运营商的递归 DNS 会按 TTL 缓存旧地址（常见 300～600 秒）；
- 于是 frpc 还在拿着旧 IP 重连：服务端明明已经恢复了，客户端却要等 5～10 分钟——这就是切换时的“长时间停机”。

`frp-kit` 想解决的不只是“把 frp 打进一个镜像”，而是把 frp 在真实环境里遇到的这类问题一起处理掉：

- **一个镜像，两种角色**：同一个镜像里同时带 `frps` 和 `frpc`，用 `FRP_ROLE` 切换；固定 IP 的 VPS、内网机器、动态 IP 环境都能用，不配置额外能力时行为就是普通 frp。
- **可选的辅助层**：配置云 DNS 的只读凭据后，frpc 会直接向权威 DNS 查询最新地址，绕过本地递归缓存；IP 一变就原子更新运行时配置并重启连接，把切换停机从十分钟压到几秒。目前先实现了**阿里云 DNS 只读查询**（不写任何 DNS 记录），且只修改 frpc 的运行时配置，不动你挂载的 `frpc.toml`。
- **可扩展的格局**：辅助层按 provider 插件化——其他 DNS 厂商可以继续接入，后续也可以扩展更多 frp 辅助能力；frp 本身的用法和配置保持兼容。

一句话：**frp 是主角，辅助能力按需挂载；现在先把阿里云 DDNS 权威解析这条路走通。**

## 行为

| 场景 | 行为 |
|---|---|
| `FRP_ROLE=frps` | 直接 `exec frps -c /etc/frp/frps.toml`，辅助层不介入 |
| `FRP_ROLE=frpc`，未配置 DDNS 凭据 | 直接 `exec frpc -c /etc/frp/frpc.toml`，与原镜像一致（适合固定 IP VPS / 内网） |
| `FRP_ROLE=frpc`，配置了阿里云 key | 启动 supervisor：先用原配置拉起 frpc，后台查询权威 IP，成功后生成 `/run/frp/frpc.toml` 并重启 frpc；按 `DDNS_POLL_SECONDS` 轮询，IP 变化才重启 |
| 查询失败 | 记录日志，保持当前配置与 frpc 进程，下轮重试 |
| frpc 异常退出 | 指数退避后拉起；运行时配置连续 3 次快速退出则回退原始配置，同一 IP 不再重试，IP 变化后再试 |
| 配置含相对 `includes` | 生成运行时配置时按原配置目录改写为绝对路径 |

新 IP 默认需要连续 `DDNS_CONFIRM_POLLS=2` 次轮询（约 5 秒）一致才切换，避免上游 DDNS 某次误测导致 frpc 瞬间切到错误 IP；`serverAddr` 是裸 IP（如 `0.0.0.0`）时会自动跳过解析并打印提示。

`DDNS_PROVIDER` 预留可扩展 provider 接口：`ddns/providers/<name>.js` 导出
`create<Name>Provider() -> { name, lookup(hostname) -> Promise<{ip, type}> }`。

### 立即刷新（可选）

默认按 `DDNS_POLL_SECONDS`（5 秒）轮询；如果外部 DDNS 更新器 / 路由器脚本能在更新记录后通知容器，可以发送 `SIGHUP` 让它立刻查询权威记录，不等下一次轮询：

```bash
docker kill --signal=HUP frpc
```

日志会打印 `收到 SIGHUP，立即刷新权威记录`，若 IP 已变化会立即重启 frpc。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `FRP_ROLE` | `frps` | `frps` 或 `frpc`（与原自制镜像默认值一致） |
| `DDNS_ENABLED` | `auto` | `0`/`false`/`off` 强制关闭辅助层 |
| `DDNS_PROVIDER` | 自动 | `aliyun`；配置阿里云 key 时自动选择；`off` 强制关闭 |
| `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET` | — | 只读阿里云 AccessKey |
| `ALIYUN_ACCESS_KEY_FILE` | — | 从一个只读凭据文件读取 AccessKey（支持阿里云导出的 CSV、`id,secret` 单行或两行文本；直接环境变量为空时生效，更推荐） |
| `DDNS_CONFIRM_POLLS` | `2` | 新权威 IP 需连续多少次轮询一致才切换，降低上游 DDNS 瞬态错误 IP 的影响 |
| `DDNS_POLL_SECONDS` | `5` | 权威记录轮询间隔（秒，最低 1；每次轮询 1 次 `DescribeSubDomainRecords`；连续失败会指数退避 5→10→20→30s 封顶） |
| `DDNS_LOG_QUERIES` | `0` | `1` 时每次轮询成功都打印查询日志（默认仅在首次解析/IP 变化/失败时打印，避免刷屏） |
| `DDNS_TIMEOUT_MS` | `10000` | 阿里云 API 超时（毫秒） |
| `FRP_CONFIG_DIR` | `/etc/frp` | 默认配置目录 |
| `FRPC_CONFIG` / `FRPS_CONFIG` | `$FRP_CONFIG_DIR/frpc.toml` / `frps.toml` | 配置文件路径 |
| `FRPC_BIN` / `FRPS_BIN` | `/usr/local/bin/frpc` / `/usr/local/bin/frps` | 二进制路径 |
| `DDNS_RUNTIME_CONFIG` | `/run/frp/frpc.toml` | 运行时配置写入路径 |

`docker-compose.example.yml` 已为 frps/frpc 配置 `json-file` 日志轮转，可用 `LOG_MAX_SIZE`（默认 `20m`）、`LOG_MAX_FILE`（默认 `7`）调整，避免长期运行日志无限增长。

## 本地构建

使用带交互的本地构建脚本（自动处理依赖、测试和 `docker buildx`）：

```bash
./scripts/build.sh
```

脚本是 5 步向导，每一步都会明确显示默认值和说明：
1. 镜像标签（默认 `chengkni/frp:ddns`）
2. 上游 frp 版本（默认读取 `Dockerfile` 的 `ARG FRP_VERSION`，`git pull` 后自动用 Action 更新后的版本）
3. 下载源（**默认国内源**：npm/pnpm 用 `https://registry.npmmirror.com`，Alpine apk 用 `https://mirrors.aliyun.com/alpine`；也可选官方源或自定义）
4. 是否先在本机安装依赖并跑测试（默认是）
5. 是否启用 Docker 构建缓存（**默认否**，即传 `--no-cache` 全量重建，更干净；可选是复用缓存加速）

确认后构建并加载到本机 Docker。

常用非交互用法：

```bash
./scripts/build.sh --help
./scripts/build.sh --yes --no-test --tag chengkni/frp:ddns --frp-version 0.72.1
./scripts/build.sh --dry-run --yes --no-test        # 只查看构建计划和命令
# 需要官方源时：
./scripts/build.sh --yes --no-test \
  --registry https://registry.npmjs.org \
  --alpine-mirror https://cdn.alpinelinux.org/alpine
```

脚本做了什么：

- **自动处理 npm / pnpm**：检测到 `pnpm-lock.yaml` 用 pnpm，否则用 npm（也可 `--pm npm|pnpm` 指定）；默认先在宿主机安装生产依赖并运行单元测试，再用 `docker buildx build --load` 构建当前宿主架构镜像。
- **友好的参数与校验**：检查镜像标签、frp 版本格式、平台、源地址；非交互环境要求 `--yes`，避免误触发构建。
- **利用缓存**：Dockerfile 拆分了系统依赖、frp 下载、frp 安装、依赖安装、应用代码等层；npm 和 frp 下载使用 BuildKit cache mount，某一步失败只需重试失败步骤。
- **frp 本地缓存**：脚本第一次构建时会把 `frp_<版本>_linux_<arch>.tar.gz` 和校验文件下载到仓库的 `.cache/frp/`（已 gitignore）；以后 frp 版本不变时只做 sha256 校验并复用，**即使勾选禁用 Docker 构建缓存 / 传 `--no-cache` 也不会重新下载**。升级 frp 版本会下载新版本文件；想强制重新下载可删除 `.cache/frp/`。缓存目录可用 `--frp-cache-dir` 或 `FRP_CACHE_DIR` 指定。
- **离线兜底**：也可以把 `frp_<版本>_linux_<arch>.tar.gz` 放到仓库根目录（可选再放 `frp_sha256_checksums.txt`），构建时会自动优先使用本地文件并校验。
- **可换源**：默认就是国内源（npm/pnpm `https://registry.npmmirror.com`，Alpine `https://mirrors.aliyun.com/alpine`）；需要官方源或自定义时用 `--registry` / `NPM_REGISTRY`、`--alpine-mirror` / `ALPINE_MIRROR`；`--frp-base` / `FRP_DOWNLOAD_BASE` 可切换 frp 下载源或把 tarball 放本地。
- **缓存开关**：默认每次传 `--no-cache` 全量重建；想复用构建层加快速度时加 `--cache`（交互模式下第 5 步选是）。

**镜像体积与构建质量**：采用多阶段构建，最终镜像只包含 Alpine + Node 可执行文件 + 生产依赖 + `frps`/`frpc` 二进制 + 辅助层，不包含 npm/yarn/corepack、构建缓存、源码测试或临时文件；基础镜像固定为 `node:22-alpine3.25` / `alpine:3.25` 保证 ABI 一致。GitHub Actions 会构建多架构镜像并推送 `ghcr.io/<owner>/frp:ddns`（例如 `ghcr.io/chengkni/frp:ddns`）。

## 使用

参考 `docker-compose.example.yml`。将现有 frpc 配置的 `frpc.toml` 按原方式挂载：

```yaml
services:
  frpc:
    image: chengkni/frp:ddns
    network_mode: host
    restart: always
    environment:
      FRP_ROLE: frpc
      ALIYUN_ACCESS_KEY_ID: ${ALIYUN_ACCESS_KEY_ID}
      ALIYUN_ACCESS_KEY_SECRET: ${ALIYUN_ACCESS_KEY_SECRET}
    volumes:
      - ./etc/frpc.toml:/etc/frp/frpc.toml:ro
```

本地构建用 `chengkni/frp:ddns`，GHCR 镜像为 `ghcr.io/chengkni/frp:ddns`。不配置 key（或设置 `DDNS_ENABLED=0`）即回到纯 frp 行为。

镜像默认以非 root 用户 `65534:65534`（nobody）运行，DDNS 运行时配置目录 `/run/frp` 已授权给该用户；`docker-compose.example.yml` 还示意了 `read_only: true` + `tmpfs: /run/frp` 的加固方式。需要绑定 `<1024` 端口或读取 root-only 配置文件时，可在 compose 中设置 `user: "0:0"`。

镜像入口也支持直接执行临时命令，便于调试：

```bash
docker run --rm -it chengkni/frp:ddns sh          # 进入容器 shell
docker run --rm chengkni/frp:ddns frpc -v          # 查看 frp 版本
```

## 开启 DDNS 辅助（阿里云只读 Key）

只需要在 frpc 容器里配置这两个环境变量（都非空即自动启用 `aliyun` provider，无需改 `frpc.toml`）。部署目录可直接复制仓库根目录的 `.env.example` 为 `.env` 后填写（`.env` 已被忽略，不会提交）：

- `ALIYUN_ACCESS_KEY_ID`
- `ALIYUN_ACCESS_KEY_SECRET`

`FRP_ROLE=frpc` 且两把 Key 都非空时，立即启用辅助层；`frps` 角色不会启用；`DDNS_ENABLED=0` 或 `DDNS_PROVIDER=off` 可强制关闭。`serverAddr` 需要是域名（例如 `frp.example.com`），不能是裸 IP。

**完整的开通指引**（RAM 子账号创建、最小只读策略 JSON、AccessKey 生成、`.env`/compose 配置、启动日志验证、常见报错排查、安全建议）见：

- [`docs/aliyun-ddns-setup.md`](docs/aliyun-ddns-setup.md)

核心只读策略为 `alidns:DescribeSubDomainRecords`；辅助层代码只调用这个只读接口，不包含任何 DNS 写入调用。

## GitHub Actions / 自动升级

- **测试**：push、PR、定时任务都会先跑 `npm test`、JS/入口脚本/构建脚本语法检查。
- **构建指纹**：`应用版本 + frp 版本 + package-lock 哈希 + 源码哈希 + Dockerfile 哈希 + node:22-alpine3.25 / alpine:3.25 digest`。
  指纹没变且 Release 完整时跳过构建；每天定时探测基础镜像 digest 与上游 frp 最新 Release。
- **frp 新版本自动跟进**：每日定时任务通过 GitHub API 查询 `fatedier/frp` 最新 Release；
  发现比 `Dockerfile` 中 `ARG FRP_VERSION` 新的版本时，本次 workflow 直接按新版本构建、推送并归档，
  成功后由 `bump-frp` job 把 `Dockerfile` 的 `ARG FRP_VERSION` 更新回默认分支。
- **镜像**：多架构 `linux/amd64` + `linux/arm64` 推送到 `ghcr.io/<owner>/frp`，标签包括
  `ddns`（便利标签）、`frp-<frp版本>`（便利标签）、`fp-<指纹>`（不可变）、`build-<run>`、`sha-<提交>`、`latest`。
- **离线归档**：每次构建把两个架构的镜像保存为 `.tar.gz` + `.sha256` 附到 GitHub Release
  `frp-<frp版本>-fp-<指纹>`。
- **依赖升级**：`.github/dependabot.yml` 每周检查 npm（阿里云 SDK 分组）与 GitHub Actions；
  minor / patch PR 由 Dependabot auto-merge 自动合并，major 留给人工。
- 需要在仓库 Settings 中：允许 auto-merge；若给默认分支设了分支保护，需允许
  `github-actions[bot]` 推送（`bump-frp` 用 `GITHUB_TOKEN` 提交版本更新），且 Workflow permissions 允许读写。

## 测试

```bash
npm install
npm test
```
