# syntax=docker/dockerfile:1
#
# frp-kit 统一镜像（多阶段构建）
#   deps    : 安装生产依赖（npm cache 走 BuildKit cache mount，不进镜像）
#   runtime : 仅保留 Alpine + Node 二进制 + frps/frpc + DDNS 辅助层
#
# 基础镜像保持同一 Alpine 版本，确保从官方 node 镜像拷贝的 node 二进制
# 与运行阶段的 musl / libstdc++ ABI 一致。
ARG NODE_IMAGE=node:22-alpine3.25
ARG ALPINE_IMAGE=alpine:3.25
# Alpine apk 镜像源（默认官方；本地构建脚本默认传国内镜像）
ARG ALPINE_MIRROR=https://cdn.alpinelinux.org/alpine

# ============================================================ Node 二进制
# 只保留 node 可执行文件，并 strip 掉符号表以减小体积
FROM ${NODE_IMAGE} AS node-bin
ARG ALPINE_MIRROR
RUN sed -i -E "s#https://(cdn|dl-cdn)\.alpinelinux\.org(/alpine)?#${ALPINE_MIRROR%/}#g" /etc/apk/repositories \
 && apk add --no-cache binutils \
 && strip --strip-all /usr/local/bin/node -o /usr/local/bin/node.stripped

# ============================================================ 依赖阶段
FROM ${NODE_IMAGE} AS deps
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm_config_registry="$NPM_REGISTRY" \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ============================================================ 运行阶段
FROM ${ALPINE_IMAGE} AS runtime
ARG FRP_VERSION=0.72.1
ARG FRP_DOWNLOAD_BASE=https://github.com/fatedier/frp/releases/download
ARG TARGETARCH

ENV TZ=Asia/Shanghai \
    FRP_VERSION=${FRP_VERSION} \
    NODE_ENV=production

WORKDIR /app

# 1) 运行时系统依赖（时区、CA 证书、Node 所需的 libstdc++）
ARG ALPINE_MIRROR
RUN sed -i -E "s#https://(cdn|dl-cdn)\.alpinelinux\.org(/alpine)?#${ALPINE_MIRROR%/}#g" /etc/apk/repositories \
 && apk add --no-cache ca-certificates tzdata libstdc++ openssl

# 2) 只拷贝精简后的 node 可执行文件，不带 npm/yarn/corepack/头文件
COPY --from=node-bin /usr/local/bin/node.stripped /usr/local/bin/node

# 运行时配置目录与 TLS 数据目录（非 root 用户需要写权限；/run/frp 也可用 tmpfs 挂载）
RUN mkdir -p /run/frp /var/lib/frp-kit/tls \
 && chown -R 65534:65534 /run/frp /var/lib/frp-kit \
 && chmod 0750 /run/frp \
 && chmod 0700 /var/lib/frp-kit /var/lib/frp-kit/tls

# 3) 下载并校验 frp release 到 BuildKit 缓存（缓存不在镜像层中）
#    构建上下文里存在对应 tarball 时优先使用，便于离线构建。
RUN --mount=type=bind,source=.,target=/ctx,readonly \
    --mount=type=cache,target=/var/cache/frp \
    <<'EOF'
set -eu
arch="${TARGETARCH:-$(uname -m)}"
case "$arch" in
  amd64|x86_64) frp_arch=amd64 ;;
  arm64|aarch64) frp_arch=arm64 ;;
  *) echo "不支持的架构：$arch" >&2; exit 1 ;;
esac

tarball="frp_${FRP_VERSION}_linux_${frp_arch}.tar.gz"
checksums="frp_sha256_checksums_${FRP_VERSION}.txt"
cache="/var/cache/frp"
mkdir -p "$cache"

verify() {
  expected=$(awk -v f="$tarball" '$2 == f {print $1}' "$1")
  actual=$(sha256sum "$2" | awk '{print $1}')
  [ -n "$expected" ] && [ "$expected" = "$actual" ]
}

local_tar=""
local_sums=""
for dir in /ctx/.cache/frp /ctx; do
  if [ -f "$dir/$tarball" ]; then
    local_tar="$dir/$tarball"
    if [ -f "$dir/frp_sha256_checksums_${FRP_VERSION}.txt" ]; then
      local_sums="$dir/frp_sha256_checksums_${FRP_VERSION}.txt"
    elif [ -f "$dir/frp_sha256_checksums.txt" ]; then
      local_sums="$dir/frp_sha256_checksums.txt"
    fi
    break
  fi
done

if [ -n "$local_tar" ]; then
  echo "使用构建上下文中的本地 tarball：$local_tar"
  cp "$local_tar" "$cache/$tarball"
  if [ -n "$local_sums" ]; then
    cp "$local_sums" "$cache/$checksums"
    if ! verify "$cache/$checksums" "$cache/$tarball"; then
      echo "本地 tarball sha256 校验失败" >&2
      rm -f "$cache/$tarball"
      exit 1
    fi
    echo "本地 tarball sha256 校验通过"
  else
    echo "提示：未找到校验文件，本地 tarball 跳过校验"
  fi
  exit 0
fi

if [ -f "$cache/$tarball" ] && [ -f "$cache/$checksums" ] \
   && verify "$cache/$checksums" "$cache/$tarball"; then
  echo "复用缓存中的 $tarball"
  exit 0
fi

base="${FRP_DOWNLOAD_BASE}/v${FRP_VERSION}"
echo "下载 ${base}/${tarball}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
wget -qO "$tmp/$tarball" "${base}/${tarball}"
wget -qO "$tmp/frp_sha256_checksums.txt" "${base}/frp_sha256_checksums.txt"
expected=$(awk -v f="$tarball" '$2 == f {print $1}' "$tmp/frp_sha256_checksums.txt")
actual=$(sha256sum "$tmp/$tarball" | awk '{print $1}')
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  echo "frp tarball sha256 校验失败（expected=${expected:-<缺失>} actual=$actual）" >&2
  exit 1
fi
mv "$tmp/$tarball" "$cache/$tarball"
mv "$tmp/frp_sha256_checksums.txt" "$cache/$checksums"
echo "frp tarball sha256 校验通过"
EOF

# 4) 从缓存解压并安装 frps/frpc（临时目录在本层清理，不进入镜像）
RUN --mount=type=cache,target=/var/cache/frp \
    <<'EOF'
set -eu
arch="${TARGETARCH:-$(uname -m)}"
case "$arch" in
  amd64|x86_64) frp_arch=amd64 ;;
  arm64|aarch64) frp_arch=arm64 ;;
  *) echo "不支持的架构：$arch" >&2; exit 1 ;;
esac

tarball="/var/cache/frp/frp_${FRP_VERSION}_linux_${frp_arch}.tar.gz"
[ -f "$tarball" ] || { echo "缓存中缺少 $tarball" >&2; exit 1; }

tmp="/tmp/frp-extract"
rm -rf "$tmp"
mkdir -p "$tmp"
tar -xzf "$tarball" -C "$tmp"
dir="$tmp/frp_${FRP_VERSION}_linux_${frp_arch}"
cp "$dir/frps" /usr/local/bin/frps
cp "$dir/frpc" /usr/local/bin/frpc
chmod 0755 /usr/local/bin/frps /usr/local/bin/frpc
rm -rf "$tmp"
echo "已安装 frp ${FRP_VERSION}（linux/${frp_arch}）"
EOF

# 5) 应用代码（变化频率高的放最后，最大化缓存命中）
COPY --from=deps /app/node_modules ./node_modules
COPY ddns/ ./ddns/
COPY --chmod=755 entrypoint.sh ./entrypoint.sh

# 默认以 nobody 运行；如需绑定 <1024 端口或读取 root-only 配置可自行覆盖 user
USER 65534:65534
ENTRYPOINT ["/app/entrypoint.sh"]
