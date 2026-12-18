# 开启阿里云 DDNS 辅助层配置指引

frp-kit 的 DDNS 辅助层只做一件事：**用只读 AccessKey 查询权威 DNS，绕过客户端递归缓存**。它不会修改 DNS 记录，真正更新记录仍由现有 DDNS 更新器负责。

所有配置都在 `/etc/frp/frp-kit.toml`（带中文注释模板见 [`../examples/frp-kit.toml`](../examples/frp-kit.toml)）。配置文件缺失时容器直接启动失败；旧的 `ALIYUN_ACCESS_KEY_*`、`DDNS_*` 环境变量和单独密钥文件方式已移除。

## 1. 启用方式

在 `frp-kit.toml` 中配置：

```toml
[ddns]
# 直连阿里云只读查询（适合单个 frpc 或不需要 Gateway 的场景）
provider = "aliyun"

[ddns.aliyun]
accessKeyId = "LTAI..."
accessKeySecret = "..."
timeoutMs = 10000
```

- `FRP_ROLE=frpc` 且 `provider="aliyun"` 时启动解析辅助；`frpc.toml` 的 `serverAddr` 必须是**域名**（如 `frp.example.com`），不能是裸 IP；
- `provider="gateway"` 时优先使用 Gateway，并可在 `[ddns.aliyun]` 配置同样的只读 Key 作为 Gateway 不可用时的第二级降级（详见 [`gateway-mode.md`](gateway-mode.md)）；
- `provider="off"` 或删除 `[ddns]` 段：纯 frpc，不启用解析辅助；
- `FRP_ROLE=frps` 不使用阿里云 Key，只复用公共 TLS 模块为 `webServer` 管理页提供 HTTPS。

## 2. 创建阿里云 RAM 只读账号与 AccessKey

不要使用主账号（root）AccessKey。建议单独创建 RAM 用户，只授予 DNS 只读查询权限。

### 2.1 创建 RAM 用户

1. 登录阿里云控制台，进入 **访问控制 RAM** 控制台：<https://ram.console.aliyun.com/>
2. 左侧进入 **身份管理 → 用户**，点击 **创建用户**。
3. 填写用户名，例如 `frp-kit-dns-ro`。
4. **访问方式** 只勾选 **OpenAPI 调用访问**（使用永久 AccessKey），不要勾选控制台密码登录。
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

> 也可以直接授予系统策略 `AliyunDNSReadOnlyAccess`（范围更大，但同样是只读）。不要授予任何写操作（如 `AddDomainRecord` / `UpdateDomainRecord` / `DeleteDomainRecord`）。

辅助层源码只调用 `DescribeSubDomainRecords`，不包含任何 DNS 写入调用。

### 2.3 创建 AccessKey

1. 打开用户 `frp-kit-dns-ro` 详情 → **认证管理 → AccessKey**。
2. 点击 **创建 AccessKey**。
3. 保存生成的 **AccessKey ID** 和 **AccessKey Secret**（Secret 只显示一次），直接填入 `frp-kit.toml` 的 `[ddns.aliyun]`。
4. 建议定期轮换，泄露后立即在控制台禁用/删除旧 Key。

## 3. 在部署容器中配置

参考 [`../examples/docker-compose.yml`](../examples/docker-compose.yml) 与 [`../examples/frp-kit.toml`](../examples/frp-kit.toml)：

1. 复制 `examples/frp-kit.toml` 为部署目录的 `etc/frp-kit.toml`，填写 `[ddns]`、`[ddns.aliyun]`（以及需要时的 `[ddns.gateway]`、`[tls]` 等）；
2. compose 挂载到 `/etc/frp/frp-kit.toml:ro`；
3. `frp-kit.toml` 含密钥，请限制权限（例如目录 700、文件对容器 uid 65534 可读的 0440/0444，或由部署方自行管理权限）；不要提交到仓库。

```yaml
services:
  frpc:
    image: chengkni/frp:ddns
    network_mode: host
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /run/frp:rw,noexec,nosuid,size=1m,mode=0750,uid=65534,gid=65534
    environment:
      FRP_ROLE: frpc
    volumes:
      - ./etc/frpc.toml:/etc/frp/frpc.toml:ro
      - ./etc/frp-kit.toml:/etc/frp/frp-kit.toml:ro
```

## 4. 启动并验证

```bash
docker compose up -d
docker compose logs -f frpc
```

正常情况下日志应出现类似内容：

```text
DDNS 辅助已启用：provider=aliyun（阿里云只读 DNS），目标=frp.example.com
frp.example.com 使用 aliyun 权威 IP：93.184.216.34
启动 frpc：/usr/local/bin/frpc -c /run/frp/frpc.toml
```

说明：

- 启动时先用原始 `/etc/frp/frpc.toml` 拉起 frpc；
- 首次查到并确认权威 IP 后生成运行配置 `/run/frp/frpc.toml`（`serverAddr` 换成 IP，并补上 `transport.tls.serverName = 原域名`），然后重启 frpc；
- 新权威 IP 默认需要连续 `confirmPolls=2` 次轮询一致才切换；`confirmPolls=1` 可立即切换；
- 直连查询失败会指数退避（5→10→20→30 秒封顶）；连续失败达到阈值时降级到原始 `frpc.toml`（系统 DNS），恢复后自动切回；
- 原始挂载的 `/etc/frp/frpc.toml` 不会被修改。

## 5. 常见问题

| 现象/日志 | 原因与处理 |
|---|---|
| `无法读取配置文件 /etc/frp/frp-kit.toml` | 未挂载 `frp-kit.toml`；所有角色都必须提供 |
| `未知配置项` / `配置文件解析失败` | TOML 语法错误或字段拼写错误，按错误提示修正 |
| `ddns.provider` 相关配置错误 | `provider=aliyun` 需要同时填 `accessKeyId/accessKeySecret`；`provider=gateway` 需要 `[ddns.gateway]` 的 url/token |
| `InvalidAccessKeyId.NotFound` | AccessKey ID 写错、已删除或复制时多了空格 |
| `InvalidAccessKeyId.Inactive` / `Forbidden.RAM` / `Forbidden` | Key 被禁用，或 RAM 用户没有挂载 `DescribeSubDomainRecords` 只读权限 |
| 查询不到公网记录 | `serverAddr` 不是域名、记录不存在/被禁用，或记录值是私网/保留地址（辅助层会拒绝私网 IP） |
| 使用了固定 IP 的 `serverAddr` | 辅助层只对域名有意义，启动时会跳过解析并打印提示 |
| 修改配置后未生效 | 配置在容器启动时读取，修改后需 `docker compose up -d --force-recreate` |

## 6. 安全建议

- 只使用 RAM 子账号的只读 Key，权限仅限 `alidns:DescribeSubDomainRecords`；
- `frp-kit.toml` 只读挂载并限制权限，不提交到仓库；
- 定期轮换 AccessKey；不需要 DDNS 辅助时将 `provider` 设为 `off` 即可回退纯 frpc；
- Gateway 模式额外需要 HTTPS + Bearer Token，详见 [`gateway-mode.md`](gateway-mode.md)。
