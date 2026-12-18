# Gateway 模式与公共 TLS 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 frp-kit 增加 `FRP_ROLE=gateway`、公共 TLS 模块、TOML 唯一配置（含 `{code,msg,data}` API/SSE 推送、Token 列表鉴权）以及 frpc 的 Gateway → 直连阿里云 → 原始 frpc 配置三级降级。

**Architecture:** 新增公共 `tls` 模块（证书校验/自动 CA+leaf 生成/客户端 TLS options）、TOML 配置加载校验模块、Gateway HTTPS 服务（resolve/SSE/healthz + token 鉴权）、Gateway 客户端来源（SSE + `/v1/resolve` 降级轮询），并把 supervisor 改造成来源链状态机。frps 仅复用 TLS 模块为 `webServer` 管理页生成 TLS 运行时配置。

**Tech Stack:** Node.js 22 (`node:https`, `node:tls`, `node:crypto`, `node:test`), `smol-toml` (TOML 解析), `openssl` (自动证书生成，运行时 Alpine 包), Alpine, Docker.

**Spec:** `docs/gateway-mode-design.md`

## Global Constraints

- 不挂载 `frp-kit.toml`（且 `FRP_KIT_CONFIG` 未指向有效文件）时，所有角色启动失败；一刀切移除旧 env/密钥文件配置。
- 仅保留 `FRP_ROLE`、`FRP_KIT_CONFIG` 作为启动级环境变量（以及 Docker/TZ 等通用变量）。
- Gateway 与 frps 管理页强制 TLS；无 HTTP 降级开关；无跳过证书校验开关。
- 自定义证书链/私钥缺失、格式非法、不匹配、过期，或自动生成目录文件损坏 → 启动失败（非 0 退出）。
- 所有 HTTP 与 SSE JSON payload 使用 `{ code, msg, data }`。
- Gateway Token 为 TOML 列表 + 客户端单 token；恒定时间比较，日志不打印密钥/token。
- frpc 来源优先级：Gateway → 自身阿里云直连（若配置）→ 原始 `frpc.toml`；Gateway 恢复后自动切回。
- Gateway 已确认 IP 推送后，客户端不重复 `confirmPolls` 确认；直连来源继续使用客户端确认。
- 非 root（65534）与 read_only rootfs + tmpfs `/run/frp` 的既有安全模式保持可用。
- 提交使用 Conventional Commits，描述用中文；文档与测试中只使用 `example.com` 等占位值，不引入私有域名/凭据。

## Review Focus

- 没有 `frp-kit.toml` 时 frps/frpc/gateway 均 fail-fast，错误信息清晰。
- TLS 自定义证书校验覆盖：文件不存在、证书非 PEM、证书链缺失、私钥不匹配、证书过期；自动模式 SAN/配置变化重签叶证书且保留 CA；目录损坏时不覆盖。
- frps.toml 中存在 `[webServer]`/`webServer.*` 时正确注入运行时 TLS 配置并保持原文件不变；原 frps.toml 已含 `webServer.tls.*` 时启动失败。
- Gateway 鉴权缺失/错误/多 token 任一匹配；`{code,msg,data}` 在成功、400/401/404/503/500、SSE 事件中一致；白名单外 host 返回 404。
- SSE 心跳/断线/慢客户端不影响 Gateway；客户端 SSE 断开时能切换到 `/v1/resolve` 降级轮询，Gateway 不可用时正确降级并自动恢复。
- 推送 IP 与当前配置一致时不重启 frpc；IP 不同/处于 original 配置时正确切换；来源切换不重复确认、不混用 pending IP。
- 降级到 original 时回退到原始配置；恢复时原子更新运行时配置并重启；frpc 异常退出和坏配置回退能力不退化。

---

### Task 1: TOML 配置加载与校验

**Files:**
- Modify: `package.json`, `package-lock.json`（添加 `smol-toml` 依赖）
- Create: `ddns/config.js`
- Create: `examples/frp-kit.toml`
- Test: `test/config.test.js`

**Interfaces:**
- Produces: `loadConfig({ configPath, env? }) -> config`，返回已规范化配置对象（含默认值与角色无关字段）；`resolveConfigPath(env) -> string`；配置错误抛出带清晰中文消息的 `ConfigError`；严格校验未知字段/类型。
- Config schema 见 `docs/gateway-mode-design.md` 第 4 节（`tls.*`, `ddns.*`, `gateway.*`）。
- 角色必填校验函数：`validateForRole(config, role) -> void`（`gateway` 校验 hosts/tokens/aliyun；`frpc` provider 校验；`frps` 基础校验）。

- [ ] **Step 1: 添加依赖并写失败测试** `test/config.test.js`：合法最小/完整配置解析与默认值；缺失文件抛错；未知字段/类型错误抛错；`provider=gateway` 缺 url/token 抛错；`gateway` 角色缺 hosts/tokens/aliyun 抛错；`tls.server` 只配一半 cert/key 抛错。
- [ ] **Step 2: 运行 `npm test` 确认失败**
- [ ] **Step 3: 实现 `ddns/config.js` 与 `examples/frp-kit.toml`**（带完整中文注释，覆盖所有字段、默认值、SAN 说明、降级说明）
- [ ] **Step 4: 运行 `npm test` 通过**
- [ ] **Step 5: Commit** `feat(config): 添加 TOML 配置加载与校验`

### Task 2: 公共 TLS 模块

**Files:**
- Create: `ddns/tls.js`
- Modify: `Dockerfile`（运行时安装 `openssl`，创建 `/var/lib/frp-kit/tls` 并 chown 65534）
- Test: `test/tls.test.js`

**Interfaces:**
- Produces:
  - `prepareServerTls({ config, dataDir? }) -> Promise<{ certFile, keyFile, caFile?, options:{cert,key,ca?,minVersion,requestCert?,rejectUnauthorized?} }>`
  - `buildClientTlsOptions({ tlsClient, urlHost }) -> { ca?, cert?, key?, servername?, minVersion, rejectUnauthorized:true }`
  - `validateCustomCert({ certFile, keyFile, now? }) -> { certPem, keyPem, san, notAfter }`（失败抛出清晰错误）
  - `ensureAutoCert({ dataDir, san, minVersion, now? }) -> { certFile, keyFile, caFile }`（首次生成 CA+leaf；state 匹配复用；SAN/配置变化或临近过期同 CA 重签；损坏报错）
  - `writeFrpsRuntimeConfig({ configPath, runtimePath, certFile, keyFile }) -> Promise<void>`：仅在 frps.toml 存在 webServer 时注入 TLS；发现原生 `webServer.tls.*` 抛错；不修改原配置。
- [ ] **Step 1: 写失败测试**：测试运行时用 `openssl` 生成临时自定义证书/key；覆盖 cert/key 不匹配、过期、文件缺失、非法内容报错；自动生成首次创建文件与 state；再次调用复用；修改 san 后同 CA 重签（CA 指纹不变、leaf 指纹变化）；损坏文件报错；`buildClientTlsOptions` 强制 `rejectUnauthorized:true`；frps runtime 配置注入与原文件不变/冲突报错。
- [ ] **Step 2: 运行 `npm test` 确认失败**
- [ ] **Step 3: 实现 `ddns/tls.js`；使用 `execFile` 调 `openssl` 生成 CA/leaf（含 SAN 扩展）、文件权限 600/目录 700；实现 `state.json` 配置指纹与证书解析校验（`node:crypto` X509Certificate）**
- [ ] **Step 4: 运行 `npm test` 通过**
- [ ] **Step 5: Commit** `feat(tls): 添加公共 TLS 证书管理与客户端校验模块`

### Task 3: Gateway 记录状态与 SSE 推送服务

**Files:**
- Create: `ddns/gateway.js`
- Create: `ddns/gateway-healthcheck.js`
- Test: `test/gateway.test.js`

**Interfaces:**
- Produces: `createGatewayServer({ config, provider, tlsOptions?, log? }) -> { start(), stop(), getState(), address() }`；可注入 provider 用于测试。
- 内部记录管理：每 host 维护 `{ ip,type,seq,confirmed,healthy,lastAttemptAt,lastSuccessAt,lastError,pendingIp,pendingCount,failures }`；复用/抽取现有 provider 确认防抖与失败退避逻辑。
- HTTP/SSE 响应工具：`ok(data)`, `fail(code,msg,httpStatus,data?)` 统一 `{code,msg,data}`。
- 端点：`GET /healthz`、`GET /v1/resolve?host=`、`GET /v1/events?host=`（SSE）、错误码表见设计文档 6.3。
- Token 校验：`verifyToken(headerValue, tokens)` 常量时间比较；Bearer 解析。

- [ ] **Step 1: 写失败测试**（本地临时自签证书 + HTTPS 请求）：
  - 缺 token/错 token → 401 + `{code:40101,msg,data:null}`；
  - 正确 token 命中 tokens 列表任一个；
  - 未配置 host → 404/40401；缺 host → 400/40001；
  - host 未就绪 → 503/50301；
  - provider 返回新 IP 时按 `confirmPolls=2` 等待确认，确认后 `/v1/resolve` 返回 200 + 完整 data；`/healthz` 从 503 变 200；
  - SSE 连接收到 `event: snapshot`，确认 IP 变化时收到 `event: record`；status 变化收到 `event: status`；心跳注释存在（可注入心跳定时/时钟或短间隔测试）；
  - 未知路径/方法返回信封错误；stop() 关闭 SSE/HTTPS；
  - `gateway-healthcheck.js` 使用配置+CA+token 调用 `/healthz` 返回 0/1。
- [ ] **Step 2: 运行 `npm test` 确认失败**
- [ ] **Step 3: 实现 `ddns/gateway.js` 与 `gateway-healthcheck.js`**
- [ ] **Step 4: 运行 `npm test` 通过**
- [ ] **Step 5: Commit** `feat(gateway): 添加 HTTPS 网关服务、鉴权与 SSE 推送`

### Task 4: Gateway 客户端来源（SSE + resolve 降级轮询）

**Files:**
- Create: `ddns/sources/gateway.js`
- Test: `test/gateway-source.test.js`

**Interfaces:**
- Produces: `createGatewaySource({ config, log? }) -> EventEmitter/对象，接口：`
  - `start(hostname)`：建立 SSE，解析事件信封；
  - `stop()`；
  - `resolveOnce()`：HTTPS GET `/v1/resolve?host=`，校验信封与健康/新鲜度；
  - 事件：`record`（`data` 含 `{ip,type,confirmed:true,seq,source:'gateway'}`）、`unhealthy`（原因/错误）、`healthy`（恢复）；
  - 内部处理：Bearer token、`[tls.client]` CA/serverName/minVersion、超时、心跳超时、SSE 自动重连退避、SSE 断开后按 `pollFallbackSeconds` 轮询 `/v1/resolve` 并在 SSE 恢复后退出轮询模式。
- [ ] **Step 1: 写失败测试**（用 Task 3 的 Gateway 或轻量 fake HTTPS server）：
  - TLS 客户端使用 `caFile` 校验成功；错误 CA 失败；
  - SSE snapshot/record/status 解析为 record/unhealthy/healthy 事件；
  - 推送与上次相同 seq/旧 seq 被忽略；`code!=0`/`healthy:false`/`ageSeconds>staleSeconds` 视为 unhealthy；
  - SSE 断开但 `/v1/resolve` 可用时进入降级轮询并按间隔获取记录；SSE 恢复后恢复 SSE 模式；
  - token 错误 401 产生 unhealthy 事件；心跳超时产生 unhealthy。
- [ ] **Step 2: 运行 `npm test` 确认失败**
- [ ] **Step 3: 实现 `ddns/sources/gateway.js`（使用 `node:https`，不引入 WS/SSE 库；注意流式响应解析与连接清理）**
- [ ] **Step 4: 运行 `npm test` 通过**
- [ ] **Step 5: Commit** `feat(gateway-client): 添加 SSE 客户端来源与 resolve 降级轮询`

### Task 5: frpc 来源链与降级状态机

**Files:**
- Modify: `ddns/supervisor.js`
- Create: `ddns/source-chain.js`
- Test: `test/source-chain.test.js`（扩展 `test/supervisor.test.js`）

**Interfaces:**
- Produces: `createSourceChain({ gatewaySource?, aliyunProvider?, config, log? })` 或等价状态机，输出事件：`record(ip,type,source)` / `fallbackOriginal(reason)` / `healthy(source)`；提供给 supervisor 统一处理：
  - `createSupervisor` 扩展支持 `sources`：gateway（SSE 推送）、aliyun（轮询+确认+退避）、original 回退；
  - 保留 `refresh()`/`tick()`/`getState()`/`stop()`，SIGHUP 刷新对 Direct/Gateway resolve 仍可触发；
  - 新增 `switchToOriginalConfig()`/`switchToRuntimeConfig(ip)` 原子切换 frpc 子进程。
- 关键规则：gateway 记录不重复确认；aliyun 保留 `confirmPolls`/失败退避；相同 IP/同配置不重启；不同 IP 或 original↔runtime 才重启；降级/恢复有阈值与稳定时间；来源切换重置 pending。

- [ ] **Step 1: 写失败测试**：
  - gateway 推送新 IP → 写运行时配置并切换；推送相同 IP → 不重启；
  - gateway 持续失败达到 failThreshold 且有 aliyun → 立即切直连（触发立即 lookup，确认后切换）；无 aliyun → 切回原始配置（子进程使用 configPath）；
  - gateway 失败且直连也失败达到阈值 → 降级 original；gateway 恢复 snapshot → `recoverStableSeconds` 后切回（同 IP 不重启；不同 IP/original 状态重启）；
  - SSE 断开但 resolve 可用：不降级，继续更新；resolve 也失败才降级；
  - 状态切换期间不混用确认次数，origin 配置切换后原配置未被修改；
  - 既有 supervisor 测试（确认防抖、退避、异常退出重启、坏配置回退、stop 等）适配后全部通过。
- [ ] **Step 2: 运行 `npm test` 确认失败**
- [ ] **Step 3: 实现 `ddns/source-chain.js` 与重构 `ddns/supervisor.js`**
- [ ] **Step 4: 运行 `npm test` 通过**
- [ ] **Step 5: Commit** `feat(supervisor): 添加 Gateway 来源链与三级降级状态机`

### Task 6: 入口脚本、frps 管理页 TLS 与配置一刀切

**Files:**
- Modify: `entrypoint.sh`, `Dockerfile`, `examples/docker-compose.yml`, `.env.example`, `package.json`（复制 `examples/frp-kit.toml` 到镜像或文档）
- Test: `test/entrypoint.test.js`, `test/lib.test.js`（移除旧 `parseAccessKeyFile` 如不再需要）
- Create: `ddns/init.js`（统一配置校验/TLS 初始化/角色模式输出，供 entrypoint 调用）

**Interfaces:**
- `FRP_ROLE=gateway`：调用 `init.js` 初始化配置/TLS → `exec node /app/ddns/gateway.js`；
- `FRP_ROLE=frps`：读取 `frp-kit.toml`（缺失即失败）；若 `frps.toml` 有 `webServer`，调用 TLS 模块准备证书并用 `writeFrpsRuntimeConfig` 写 `/run/frp/frps.toml` 后 `exec frps -c /run/frp/frps.toml`；无 webServer 直接原配置；
- `FRP_ROLE=frpc`：读取配置（缺失即失败）；`[ddns] provider=gateway/aliyun` 启动 supervisor；`provider=off`/无 `[ddns]` 直接 `exec frpc -c /etc/frp/frpc.toml`；
- 删除旧 `ALIYUN_ACCESS_KEY_*`、`DDNS_*` env 逻辑、旧 `_FILE` 读取逻辑与旧密钥文件支持；仅保留 `FRP_ROLE`、`FRP_KIT_CONFIG`。
- Dockerfile 增加 `openssl`、smol-toml 生产依赖；创建 `/var/lib/frp-kit/tls` 权限 65534；compose example 增加 gateway profile、frp-kit.toml 挂载、TLS 数据卷、healthcheck；`.env.example` 清理为仅 compose 通用变量。

- [ ] **Step 1: 更新/新增入口测试**：缺 `frp-kit.toml` 三角色均失败；纯 frpc 配置直接 exec frpc；frpc provider=gateway 启动 supervisor；gateway 角色启动 gateway；frps 有 webServer 时生成运行时配置并传入 TLS 路径、无 webServer 不变；frps 原生 TLS 冲突失败；旧 env 不再生效。
- [ ] **Step 2: 运行 `npm test` 确认失败**
- [ ] **Step 3: 实现 `ddns/init.js`、更新 `entrypoint.sh`/`Dockerfile`/compose/`.env.example`，移除旧配置读取**
- [ ] **Step 4: 运行 `npm test`、`sh -n entrypoint.sh`、`npm run build`/脚本语法检查；重新构建镜像做冒烟**
- [ ] **Step 5: Commit** `feat: TOML 配置一刀切并接入 Gateway/frps TLS 初始化`

### Task 7: 文档、示例与回归验收

**Files:**
- Create/Update: `README.md`, `docs/gateway-mode.md`（Gateway/Token/SSE/降级/TLS 操作指南）, `docs/aliyun-ddns-setup.md`（TOML 化更新）, `examples/frp-kit.toml`, `examples/docker-compose.yml`
- Test: 全套 `npm test`、镜像构建、本地 smoke（gateway + frpc + frps dashboard TLS + 断 Gateway 降级）

- [ ] **Step 1: 更新 README 与 docs**：TOML 配置说明（带注释示例）、TLS 自签/自定义证书链/SAN/IP 变化、把原文件错误会启动失败、Token 列表轮换、`{code,msg,data}` 接口说明、SSE + resolve 降级、三级降级矩阵、frps 管理页 TLS、升级使用镜像 tag + `up -d`、不再兼容旧 env 的说明。
- [ ] **Step 2: 清理旧文档中的环境变量/密钥文件描述，确保无私有域名/凭据（仅 `example.com`/示例 token）**
- [ ] **Step 3: 运行全套测试与构建**：`npm test`、`bash -n scripts/build.sh`、`sh -n entrypoint.sh`、`./scripts/build.sh --yes --no-test --cache`（验证镜像构建）
- [ ] **Step 4: 镜像 smoke**：启动 gateway（自签/自定义证书、token 列表、SSE 推送、/healthz）、frpc 接 gateway 并断开 gateway 验证直连/原配置降级、frps 配置 webServer 验证 HTTPS 管理页、无 `frp-kit.toml` 启动失败。
- [ ] **Step 5: Commit** `docs: 补充 Gateway 模式、公共 TLS 与 TOML 配置文档`

---

## 实施前说明

- 当前仓库已有 `docs/gateway-mode-design.md`；实现时如果测试/接口细节与计划不一致，以设计文档的约束为准并在计划/文档中同步修正。
- 现有本地部署的迁移（TOML 化、删除旧密钥文件挂载）可在代码合入后单独执行，不混入本仓库提交。
- 旧的本地 `ddns/lib.js` 中 `parseAccessKeyFile` 仅服务于旧的独立 AccessKey 文件配置；一刀切后如无其他用途，应移除及移除对应测试。
