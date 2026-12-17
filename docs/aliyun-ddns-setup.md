# 开启阿里云 DDNS 辅助层配置指引

frp-kit 的 DDNS 辅助层只做一件事：**用只读 AccessKey 查询权威 DNS，绕过客户端递归缓存**。它不会修改 DNS 记录，真正更新记录仍由你们现有的 DDNS 更新器负责。

## 1. 什么时候会自动启用

`FRP_ROLE=frpc` 且同时满足：

- `ALIYUN_ACCESS_KEY_ID` 非空
- `ALIYUN_ACCESS_KEY_SECRET` 非空

满足以上条件就自动启用 `aliyun` provider，不需要改 `frpc.toml`，也不需要额外 `DOMAIN` / `SUBDOMAINS` 配置；辅助层会读取 `frpc.toml` 中的 `serverAddr` 作为要查询的主机名。

其他情况：

- `FRP_ROLE=frps`：不会启动辅助层；
- 两把 Key 都不配：直接运行原生 frpc，行为与普通 frp 镜像一致；
- 强制关闭：`DDNS_ENABLED=0` 或 `DDNS_PROVIDER=off`；
- 显式指定 provider：`DDNS_PROVIDER=aliyun`（此时缺 Key 会直接报配置错误退出）。

注意：`frpc.toml` 里的 `serverAddr` 必须是**域名**（例如 `frp.example.com`），不能是固定 IP，否则辅助层没有可查询的权威记录。

## 2. 创建阿里云 RAM 只读账号与 AccessKey

不要使用主账号（root）AccessKey。建议单独创建一个 RAM 用户，只授予 DNS 只读查询权限。

### 2.1 创建 RAM 用户

1. 登录阿里云控制台，进入 **访问控制 RAM** 控制台：<https://ram.console.aliyun.com/>
2. 左侧进入 **身份管理 → 用户**，点击 **创建用户**。
3. 填写用户名，例如 `frp-kit-dns-ro`。
4. **访问方式** 只勾选 **OpenAPI 调用访问**（程序访问 / 使用永久 AccessKey），不要勾选控制台密码登录。
5. 完成创建。

### 2.2 授予最小只读策略

推荐创建一条自定义策略，只允许调用本辅助层实际使用的查询接口：

1. RAM 控制台 → **权限管理 → 权限策略 → 创建权限策略**。
2. 选择 **脚本编辑**，填入：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["alidns:DescribeSubDomainRecords"],
      "Resource": "*"
    }
  ]
}
```

3. 策略名称例如 `frp-kit-dns-readonly`，保存。
4. 回到用户 `frp-kit-dns-ro` → **权限管理 → 新增授权**，选择刚才的自定义策略并授权。

> 如果不想维护自定义策略，也可以直接授予系统策略 `AliyunDNSReadOnlyAccess`（范围更大，但同样是只读）。
>
> 默认示例里 `Resource` 使用 `*`；如果控制台支持按域名精确授权，也可以进一步只允许目标域名，但不要授予任何写操作，例如 `AddDomainRecord` / `UpdateDomainRecord` / `DeleteDomainRecord`。

辅助层源码只调用 `DescribeSubDomainRecords`，不包含任何 DNS 写入调用。

### 2.3 创建 AccessKey

1. 打开用户 `frp-kit-dns-ro` 详情 → **认证管理 → AccessKey**。
2. 点击 **创建 AccessKey**。
3. 保存生成的 **AccessKey ID** 和 **AccessKey Secret**（Secret 只显示一次）；阿里云通常会导出一个 CSV 文件（`AccessKey ID,AccessKey Secret` 两列），这个文件可以直接作为后面的 `ALIYUN_ACCESS_KEY_FILE` 使用。
4. 建议定期轮换，泄露后立即在控制台禁用/删除旧 Key。

## 3. 在部署容器中配置

仓库根目录提供了 `.env.example` 模板。在部署目录（`docker-compose.yml` 所在目录）复制为 `.env` 后填写，注意不要提交到 git：

```bash
cp .env.example .env
chmod 600 .env
```

```dotenv
# .env
ALIYUN_ACCESS_KEY_ID=你的AccessKeyId
ALIYUN_ACCESS_KEY_SECRET=你的AccessKeySecret
```

`docker-compose.example.yml`/你们的 compose 通过 `${ALIYUN_ACCESS_KEY_ID}` 读取这些变量：

```yaml
services:
  frpc:
    image: chengkni/frp:ddns
    network_mode: host
    restart: unless-stopped
    environment:
      FRP_ROLE: frpc
      ALIYUN_ACCESS_KEY_ID: ${ALIYUN_ACCESS_KEY_ID}
      ALIYUN_ACCESS_KEY_SECRET: ${ALIYUN_ACCESS_KEY_SECRET}
      # 可选：轮询间隔（秒，默认 5）、新 IP 连续确认次数（默认 2）、每次查询都打日志（默认关闭）
      # DDNS_POLL_SECONDS: 5
      # DDNS_CONFIRM_POLLS: 2
      # DDNS_LOG_QUERIES: 1
    volumes:
      - ./etc/frpc.toml:/etc/frp/frpc.toml:ro
```

也可以直接把环境变量写进 compose 的 `environment` 或使用 `env_file: .env`；关键是不要把真实 Key 写进 `frpc.toml` 或提交到仓库。

### 更安全：使用只读凭据文件（可选）

环境变量在 `docker inspect` 中可见。镜像支持从**单个凭据文件**读取 Key（阿里云导出的是一个 `AccessKey.csv`，不是两个文件），直接环境变量留空、设置 `ALIYUN_ACCESS_KEY_FILE` 即可。

把阿里云导出的 `AccessKey.csv`（或按下面格式手写的文件）放到部署目录，例如 `etc/secrets/aliyun_access_key.csv`：

```text
AccessKey ID,AccessKey Secret
LTAI5t示例ID,示例Secret
```

也支持以下格式：

- 单行 CSV：`LTAI5t示例ID,示例Secret`
- 两行纯文本：第一行 ID，第二行 Secret
- 带 UTF-8 BOM、CRLF、字段两侧引号均可
- 以 `#` 开头的行会被忽略

`.env` 中保留文件路径（不要同时填 `ALIYUN_ACCESS_KEY_ID/SECRET`，直接环境变量为空时才会读文件）：

```dotenv
ALIYUN_ACCESS_KEY_FILE=/run/secrets/aliyun_access_key.csv
```

compose 示例：

```yaml
services:
  frpc:
    image: chengkni/frp:ddns
    read_only: true
    tmpfs:
      - /run/frp:rw,noexec,nosuid,size=1m,mode=0750,uid=65534,gid=65534
    environment:
      FRP_ROLE: frpc
      ALIYUN_ACCESS_KEY_FILE: /run/secrets/aliyun_access_key.csv
    volumes:
      - ./etc/frpc.toml:/etc/frp/frpc.toml:ro
      - ./etc/secrets/aliyun_access_key.csv:/run/secrets/aliyun_access_key.csv:ro
```

镜像默认以 nobody（65534）运行，凭据文件需要对它可读（例如 `chmod 444`，目录 `chmod 700`）；`frpc.toml` 也需要可读。如确实需要 root（绑定 `<1024` 端口或读取 root-only 文件），可在 compose 中设置 `user: "0:0"`。

## 4. 启动并验证

```bash
docker compose up -d
docker compose logs -f frpc
```

正常情况下日志应出现类似内容：

```text
DDNS 辅助已启用：provider=aliyun，目标=frp.example.com，轮询间隔=5000ms
启动 frpc：/usr/local/bin/frpc -c /etc/frp/frpc.toml
frp.example.com 权威 IP：1.1.1.10，切换 frpc 到运行时配置
```

说明：

- 启动时先用原始 `/etc/frp/frpc.toml` 拉起 frpc；
- 首次查到权威 IP 后生成运行配置 `/run/frp/frpc.toml`（`serverAddr` 换成 IP，并补上 `transport.tls.serverName = 原域名`），然后重启 frpc 使用该配置；
- 新权威 IP 默认需要连续 `DDNS_CONFIRM_POLLS=2` 次轮询一致才切换，过滤上游偶发的错误 IP；设为 1 可立即切换；
- 后续按 `DDNS_POLL_SECONDS`（默认 5 秒）轮询，只有 IP 变化（且确认通过）才重启 frpc；连续查询失败会指数退避（5→10→20→30 秒封顶），成功后恢复；每次轮询调用一次 `DescribeSubDomainRecords`，想降低最坏检测延迟可设 `DDNS_POLL_SECONDS=2`（注意 API 调用频率会相应增加）；
- 也可以由外部在 DNS 记录更新后主动通知：`docker kill --signal=HUP frpc`，容器会立即刷新权威记录（日志出现 `收到 SIGHUP，立即刷新权威记录`）；
- 默认只在首次解析、IP 变化和失败时打印日志；需要每次轮询确认都在查阿里云时可设 `DDNS_LOG_QUERIES=1`，日志会出现 `查询 <域名>（provider=aliyun）成功：<IP>（A）`；
- 查询失败只记录日志并继续重试，不影响现有 frpc 运行；
- 原始挂载的 `/etc/frp/frpc.toml` 不会被修改。

可以进入容器确认运行时配置：

```bash
docker exec -it frpc sh -c 'cat /run/frp/frpc.toml | head -20'
```

应该能看到 `serverAddr = "<查到的IP>"` 和 `transport.tls.serverName = "<原域名>"`。

## 5. 常见问题

| 现象/日志 | 原因与处理 |
|---|---|
| 日志只有 frpc，没有 `DDNS 辅助已启用` | 检查 `FRP_ROLE=frpc`；两个 Key 环境变量是否都非空；`DDNS_ENABLED` 是否被设为 0；`DDNS_PROVIDER` 是否被设为 `off` |
| `无法读取 ALIYUN_ACCESS_KEY_FILE=...` / `AccessKey 文件格式无法识别` | 凭据文件不存在、nobody 无读权限，或不是 `AccessKey ID,AccessKey Secret` / `id,secret` / 两行格式 |
| `InvalidAccessKeyId.NotFound` | AccessKey ID 写错、已删除或复制时多了空格 |
| `InvalidAccessKeyId.Inactive` / `Forbidden.RAM` / `Forbidden` | Key 被禁用，或 RAM 用户没有挂载 `DescribeSubDomainRecords` 只读权限 |
| `未找到 xxx 的公网 A/AAAA 记录` | `serverAddr` 不是域名、记录不存在/被禁用，或记录值是私网/保留地址（辅助层会拒绝私网 IP） |
| 使用了固定 IP 的 `serverAddr` | 辅助层只对域名有意义；固定 IP 环境无需配置 Key |
| 修改 `.env` 后未生效 | 环境变量只在容器创建时注入，需 `docker compose up -d` 重建容器 |
| 配置了 `DDNS_PROVIDER=aliyun` 但没给 Key | 容器会以配置错误退出，这是预期行为；补全 Key 或去掉该变量 |

## 6. 安全建议

- 只使用 RAM 子账号的只读 Key，权限仅限 `alidns:DescribeSubDomainRecords`；
- `.env` 权限设为 `600`，并确保部署目录的 `.gitignore` 忽略 `.env`；
- 定期轮换 AccessKey；不需要 DDNS 辅助时直接去掉两个环境变量即可回退；
- 辅助层不监听端口、不写 DNS 记录，容器仍按原有 frp 网络方式运行。
