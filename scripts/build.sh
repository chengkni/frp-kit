#!/usr/bin/env bash
#
# frp-kit 本地交互式构建脚本
# - 自动检测 package manager（npm / pnpm）并完成依赖安装与测试
# - 交互式填写镜像标签、frp 版本、npm 源、是否启用缓存
# - 支持 --dry-run / --yes 非交互模式
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  BOLD=$'\033[1m'
  GREEN=$'\033[32m'
  YELLOW=$'\033[33m'
  RED=$'\033[31m'
  DIM=$'\033[2m'
  RESET=$'\033[0m'
else
  BOLD='' GREEN='' YELLOW='' RED='' DIM='' RESET=''
fi

info() { echo "${GREEN}==>${RESET} $*"; }
warn() { echo "${YELLOW}[提示]${RESET} $*"; }
die() { echo "${RED}[错误]${RESET} $*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：
  ./scripts/build.sh [选项]

说明：
  本地交互式构建 frp-kit 镜像（默认 chengkni/frp:ddns）。
  不带参数运行时逐项询问配置；脚本会自动完成本机依赖安装与测试，
  再调用 docker buildx 构建并加载到本机 Docker。

选项：
  -t, --tag TAG             镜像名:标签（默认 chengkni/frp:ddns）
  -f, --frp-version VER     上游 frp 版本，x.y.z（默认读取 Dockerfile）
  -r, --registry URL        npm / pnpm 包源（默认国内镜像 https://registry.npmmirror.com）
      --alpine-mirror URL   Alpine apk 镜像源（默认 https://mirrors.aliyun.com/alpine）
  -p, --platform PLATFORM   目标平台（默认当前宿主架构，如 linux/amd64）
      --frp-base URL        frp Release 下载基址（默认读取 Dockerfile）
      --frp-cache-dir DIR   本地 frp tarball 缓存目录（默认 .cache/frp）
      --pm auto|npm|pnpm    包管理器（默认 auto：按 lockfile 检测）
      --no-test             跳过本机依赖安装与单元测试
      --cache               启用 Docker 构建缓存（默认关闭，全量重建）
      --no-cache            显式关闭 Docker 构建缓存（默认行为）
  -y, --yes                 非交互模式，直接使用当前参数/默认值
  -n, --dry-run             只打印构建计划与命令，不执行
  -h, --help                显示本帮助

示例：
  ./scripts/build.sh
  ./scripts/build.sh --tag chengkni/frp:ddns --frp-version 0.72.1
  ./scripts/build.sh --yes --no-test
  ./scripts/build.sh --yes --no-test --registry https://registry.npmjs.org --alpine-mirror https://cdn.alpinelinux.org/alpine
EOF
}

# ---------------------------------------------------------------- 参数解析
tag="${FRP_IMAGE:-chengkni/frp:ddns}"
frp_version=""
registry="${NPM_REGISTRY:-}"
registry_set=0
[[ -n "$registry" ]] && registry_set=1
alpine_mirror="${ALPINE_MIRROR:-}"
alpine_mirror_set=0
[[ -n "$alpine_mirror" ]] && alpine_mirror_set=1
platform=""
frp_base="${FRP_DOWNLOAD_BASE:-}"
cache_dir="${FRP_CACHE_DIR:-}"
pm="auto"
run_tests=1
use_cache=0
assume_yes=0
dry_run=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    -t|--tag)
      [[ $# -ge 2 ]] || die "--tag 需要一个参数"
      tag="$2"; shift 2 ;;
    --tag=*) tag="${1#*=}"; shift ;;
    -f|--frp-version)
      [[ $# -ge 2 ]] || die "--frp-version 需要一个参数"
      frp_version="$2"; shift 2 ;;
    --frp-version=*) frp_version="${1#*=}"; shift ;;
    -r|--registry)
      [[ $# -ge 2 ]] || die "--registry 需要一个参数"
      registry="$2"; registry_set=1; shift 2 ;;
    --registry=*) registry="${1#*=}"; registry_set=1; shift ;;
    --alpine-mirror)
      [[ $# -ge 2 ]] || die "--alpine-mirror 需要一个参数"
      alpine_mirror="$2"; alpine_mirror_set=1; shift 2 ;;
    --alpine-mirror=*) alpine_mirror="${1#*=}"; alpine_mirror_set=1; shift ;;
    -p|--platform)
      [[ $# -ge 2 ]] || die "--platform 需要一个参数"
      platform="$2"; shift 2 ;;
    --platform=*) platform="${1#*=}"; shift ;;
    --frp-base)
      [[ $# -ge 2 ]] || die "--frp-base 需要一个参数"
      frp_base="$2"; shift 2 ;;
    --frp-base=*) frp_base="${1#*=}"; shift ;;
    --frp-cache-dir)
      [[ $# -ge 2 ]] || die "--frp-cache-dir 需要一个参数"
      cache_dir="$2"; shift 2 ;;
    --frp-cache-dir=*) cache_dir="${1#*=}"; shift ;;
    --pm)
      [[ $# -ge 2 ]] || die "--pm 需要一个参数"
      pm="$2"; shift 2 ;;
    --pm=*) pm="${1#*=}"; shift ;;
    --no-test) run_tests=0; shift ;;
    --cache) use_cache=1; shift ;;
    --no-cache) use_cache=0; shift ;;
    -y|--yes) assume_yes=1; shift ;;
    -n|--dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（使用 --help 查看用法）" ;;
  esac
done

dockerfile_value() {
  local key="$1"
  sed -n "s/^ARG ${key}=//p" "$ROOT_DIR/Dockerfile" | head -n 1
}

[[ -n "$frp_version" ]] || frp_version="$(dockerfile_value FRP_VERSION)"
[[ -n "$frp_base" ]] || frp_base="$(dockerfile_value FRP_DOWNLOAD_BASE)"
[[ -n "$frp_base" ]] || frp_base="https://github.com/fatedier/frp/releases/download"
[[ -n "$cache_dir" ]] || cache_dir="$ROOT_DIR/.cache/frp"
[[ "$cache_dir" == /* ]] || cache_dir="$ROOT_DIR/$cache_dir"

if [[ -z "$platform" ]]; then
  case "$(uname -m)" in
    x86_64|amd64) platform="linux/amd64" ;;
    aarch64|arm64) platform="linux/arm64" ;;
    *) platform="linux/$(uname -m)" ;;
  esac
fi

detect_pm() {
  case "$pm" in
    npm|pnpm) echo "$pm" ;;
    auto)
      if [[ -f "$ROOT_DIR/pnpm-lock.yaml" ]]; then
        echo "pnpm"
      else
        echo "npm"
      fi
      ;;
    *) die "--pm 只支持 auto / npm / pnpm：$pm" ;;
  esac
}

download_file() {
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 10 --retry 2 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    return 1
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

checksum_matches() {
  local file="$1" sumfile="$2" name="$3" expected actual
  [[ -f "$file" && -f "$sumfile" ]] || return 1
  expected=$(awk -v f="$name" '$2 == f {print $1; exit}' "$sumfile")
  actual=$(sha256_file "$file") || return 1
  [[ -n "$expected" && "$expected" == "$actual" ]]
}

ensure_frp_cache() {
  [[ -n "$frp_arch" ]] || return 0
  local name="frp_${frp_version}_linux_${frp_arch}.tar.gz"
  local sumname="frp_sha256_checksums_${frp_version}.txt"

  # 仓库根目录手动放置的本地 tarball：沿用原有兜底逻辑
  if [[ -f "$ROOT_DIR/$name" ]]; then
    info "使用仓库根目录本地 tarball：$name（跳过缓存下载）"
    return 0
  fi

  local tar="$cache_dir/$name"
  local sumfile="$cache_dir/$sumname"
  local base="${frp_base%/}/v${frp_version}"
  mkdir -p "$cache_dir"

  if [[ -f "$tar" ]]; then
    if [[ ! -f "$sumfile" ]]; then
      local tmpsum
      tmpsum=$(mktemp)
      if download_file "$base/frp_sha256_checksums.txt" "$tmpsum"; then
        mv "$tmpsum" "$sumfile"
      else
        rm -f "$tmpsum"
        warn "本地 frp tarball 缺少校验文件且无法获取校验文件，删除后由 Docker 重新下载"
        rm -f "$tar"
      fi
    fi
    if [[ -f "$tar" ]]; then
      if checksum_matches "$tar" "$sumfile" "$name"; then
        info "复用本地 frp 缓存（sha256 校验通过）：$tar"
        return 0
      fi
      warn "本地 frp 缓存校验失败，重新下载：$tar"
      rm -f "$tar"
    fi
  fi

  info "下载 frp ${frp_version}（linux/${frp_arch}）到本地缓存..."
  local tmp
  tmp=$(mktemp -d "$cache_dir/.tmp.XXXXXX")
  if ! download_file "$base/$name" "$tmp/$name"; then
    rm -rf "$tmp"
    warn "本机下载 frp 失败，将继续由 Docker 构建阶段尝试下载"
    return 0
  fi
  if ! download_file "$base/frp_sha256_checksums.txt" "$tmp/frp_sha256_checksums.txt"; then
    rm -rf "$tmp"
    warn "本机下载 frp 校验文件失败，将继续由 Docker 构建阶段尝试下载"
    return 0
  fi
  if ! checksum_matches "$tmp/$name" "$tmp/frp_sha256_checksums.txt" "$name"; then
    rm -rf "$tmp"
    die "frp tarball sha256 校验失败：$name"
  fi
  mv "$tmp/$name" "$tar"
  mv "$tmp/frp_sha256_checksums.txt" "$sumfile"
  rm -rf "$tmp"
  info "frp 已缓存并通过 sha256 校验：$tar"
}

run_preflight() {
  local manager="$1"
  command -v "$manager" >/dev/null 2>&1 \
    || die "未找到 $manager 命令，请先安装（Node.js >= 20）"
  info "使用 $manager 安装依赖并运行测试（registry=$registry）"
  (
    cd "$ROOT_DIR"
    case "$manager" in
      npm)
        npm ci --ignore-scripts --no-audit --no-fund --registry "$registry"
        npm test
        ;;
      pnpm)
        pnpm install --frozen-lockfile --ignore-scripts --registry "$registry"
        pnpm test
        ;;
    esac
  )
  info "依赖安装与测试通过"
}

resolved_pm="$(detect_pm)"

ask_value() {
  local title="$1" default="$2" hint="${3:-}" answer
  echo >&2
  echo "${BOLD}${title}${RESET}" >&2
  echo "  默认：${default}" >&2
  [[ -n "$hint" ]] && echo "  说明：${hint}" >&2
  read -r -p "  直接回车使用默认值，或输入新值: " answer || true
  REPLY="${answer:-$default}"
}

ask_yes_no() {
  local title="$1" default="$2" hint="${3:-}" answer mark
  echo >&2
  echo "${BOLD}${title}${RESET}" >&2
  if [[ "$default" == "y" ]]; then
    echo "  默认：是（直接回车 = 是）" >&2
    mark="[Y/n]"
  else
    echo "  默认：否（直接回车 = 否）" >&2
    mark="[y/N]"
  fi
  [[ -n "$hint" ]] && echo "  说明：${hint}" >&2
  read -r -p "  请选择 $mark: " answer || true
  answer="${answer:-$default}"
  [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]
}

choose_sources() {
  local choice
  echo >&2
  echo "${BOLD}[3/5] 选择下载源${RESET}" >&2
  echo "  1) 国内源（默认）" >&2
  echo "     npm/pnpm : https://registry.npmmirror.com" >&2
  echo "     Alpine   : https://mirrors.aliyun.com/alpine" >&2
  echo "  2) 官方源" >&2
  echo "     npm/pnpm : https://registry.npmjs.org" >&2
  echo "     Alpine   : https://cdn.alpinelinux.org/alpine" >&2
  echo "  3) 自定义（分别输入 npm/pnpm 源和 Alpine 源）" >&2
  echo "  默认：1（国内源）" >&2
  read -r -p "  请选择（直接回车使用默认值）: " choice || true
  case "${choice:-1}" in
    1)
      registry="https://registry.npmmirror.com"
      alpine_mirror="https://mirrors.aliyun.com/alpine"
      ;;
    2)
      registry="https://registry.npmjs.org"
      alpine_mirror="https://cdn.alpinelinux.org/alpine"
      ;;
    3)
      ask_value "  npm / pnpm 包源" "https://registry.npmmirror.com" "例如 https://registry.npmjs.org 或 https://registry.npmmirror.com"
      registry="$REPLY"
      ask_value "  Alpine apk 镜像源" "https://mirrors.aliyun.com/alpine" "不带 /v3.25/main 后缀的镜像根地址"
      alpine_mirror="$REPLY"
      ;;
    *)
      registry="https://registry.npmmirror.com"
      alpine_mirror="https://mirrors.aliyun.com/alpine"
      ;;
  esac
}

interactive=0
if [[ -t 0 && -t 1 ]]; then
  interactive=1
fi

if [[ "$assume_yes" -eq 0 && "$dry_run" -eq 0 && "$interactive" -eq 0 ]]; then
  die "非交互环境请加 --yes 确认构建（或使用 --dry-run 仅查看命令）"
fi

if [[ "$interactive" -eq 1 && "$assume_yes" -eq 0 ]]; then
  echo
  echo "${BOLD}frp-kit 本地构建向导${RESET}（共 5 步，每一步都会显示默认值）"

  ask_value "[1/5] 镜像标签" "$tag" "构建完成后在本机 Docker 中的镜像名，例如 chengkni/frp:ddns"
  tag="$REPLY"

  ask_value "[2/5] 上游 frp 版本" "$frp_version" "默认读取 Dockerfile 的 ARG FRP_VERSION；GitHub Actions 探测到上游新版并构建成功后会自动提交更新，git pull 后默认值即为新版"
  frp_version="$REPLY"

  if [[ "$registry_set" -eq 0 && "$alpine_mirror_set" -eq 0 ]]; then
    choose_sources
  elif [[ "$registry_set" -eq 0 ]]; then
    ask_value "[3/5] npm / pnpm 包源" "https://registry.npmmirror.com" "例如 https://registry.npmjs.org 或 https://registry.npmmirror.com"
    registry="$REPLY"
  elif [[ "$alpine_mirror_set" -eq 0 ]]; then
    ask_value "[3/5] Alpine apk 镜像源" "https://mirrors.aliyun.com/alpine" "不带 /v3.25/main 后缀的镜像根地址"
    alpine_mirror="$REPLY"
  else
    echo >&2
    echo "${BOLD}[3/5] 下载源${RESET}" >&2
    echo "  npm / pnpm 已指定：${registry}" >&2
    echo "  Alpine 已指定：${alpine_mirror}" >&2
  fi

  if ask_yes_no "[4/5] 构建前在本机安装依赖并运行测试？" "$([[ $run_tests -eq 1 ]] && echo y || echo n)" "会执行 ${resolved_pm} 依赖安装和单元测试；失败会中止构建"; then
    run_tests=1
  else
    run_tests=0
  fi

  if ask_yes_no "[5/5] 启用 Docker 构建缓存？" "$([[ $use_cache -eq 1 ]] && echo y || echo n)" "默认否：传 --no-cache 全量重建，更干净但更慢；选是则复用已构建层，速度更快"; then
    use_cache=1
  else
    use_cache=0
  fi
fi

[[ -n "$registry" ]] || registry="https://registry.npmmirror.com"
[[ -n "$alpine_mirror" ]] || alpine_mirror="https://mirrors.aliyun.com/alpine"

# ---------------------------------------------------------------- 参数校验
[[ -n "$tag" ]] || die "镜像标签不能为空"
[[ "$tag" != *" "* ]] || die "镜像标签不能包含空格：$tag"
[[ "$frp_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || die "frp 版本不合法：$frp_version（需要 x.y.z，例如 0.72.1）"
[[ "$platform" != *,* ]] \
  || die "本地构建一次只能加载一个平台；多架构推送请使用 GitHub Actions"
[[ "$registry" == http://* || "$registry" == https://* ]] \
  || die "包源必须是 http(s) URL：$registry"
[[ "$alpine_mirror" == http://* || "$alpine_mirror" == https://* ]] \
  || die "Alpine 镜像源必须是 http(s) URL：$alpine_mirror"
[[ "$frp_base" == http://* || "$frp_base" == https://* ]] \
  || die "frp 下载基址必须是 http(s) URL：$frp_base"

frp_arch=""
case "$platform" in
  linux/amd64) frp_arch="amd64" ;;
  linux/arm64) frp_arch="arm64" ;;
esac
frp_cache_status=""
if [[ -n "$frp_arch" ]]; then
  frp_name="frp_${frp_version}_linux_${frp_arch}.tar.gz"
  if [[ -f "$ROOT_DIR/$frp_name" ]]; then
    frp_cache_status="仓库根目录本地文件：$frp_name"
  elif [[ -f "$cache_dir/$frp_name" ]]; then
    if [[ -f "$cache_dir/frp_sha256_checksums_${frp_version}.txt" ]]; then
      frp_cache_status="命中本地缓存（构建前校验复用）：$cache_dir/$frp_name"
    else
      frp_cache_status="命中 tarball 但缺校验文件（构建前补齐）：$cache_dir/$frp_name"
    fi
  else
    frp_cache_status="未命中（构建前下载并校验到 $cache_dir）"
  fi
fi

# ---------------------------------------------------------------- 构建计划
echo
echo "${BOLD}本地构建计划${RESET}"
echo "  镜像标签    : $tag"
echo "  frp 版本    : $frp_version"
echo "  目标平台    : $platform"
echo "  包管理器    : $resolved_pm"
echo "  npm/pnpm 源 : $registry"
echo "  Alpine 源   : $alpine_mirror"
echo "  frp 下载源  : $frp_base"
echo "  构建前测试  : $([[ $run_tests -eq 1 ]] && echo "是（$resolved_pm ci + test）" || echo "否")"
echo "  Docker 缓存 : $([[ $use_cache -eq 1 ]] && echo "启用" || echo "禁用")"
if [[ -n "$frp_cache_status" ]]; then
  echo "  frp 缓存    : $frp_cache_status"
fi

if [[ "$interactive" -eq 1 && "$assume_yes" -eq 0 ]]; then
  if ! ask_yes_no "确认按以上计划开始构建？" "y" "选否则退出，不执行任何构建"; then
    echo "已取消"
    exit 0
  fi
fi

# ---------------------------------------------------------------- 组装命令
if [[ "$dry_run" -eq 1 ]]; then
  build_cmd=(docker buildx build --load)
else
  command -v docker >/dev/null 2>&1 || die "未找到 docker 命令"
  docker info >/dev/null 2>&1 || die "Docker daemon 不可用：请确认 Docker 已启动且当前用户有权限"
  if docker buildx version >/dev/null 2>&1; then
    build_cmd=(docker buildx build --load)
  else
    die "未找到可用的 docker buildx。本镜像 Dockerfile 使用 BuildKit 特性（cache mount / heredoc），必须安装 docker buildx 插件；Debian/Ubuntu 可执行 sudo apt-get install -y docker-buildx-plugin，其他平台见 https://docs.docker.com/go/buildx"
  fi
fi

build_cmd+=(
  --platform "$platform"
  --tag "$tag"
  --build-arg "FRP_VERSION=$frp_version"
  --build-arg "NPM_REGISTRY=$registry"
  --build-arg "ALPINE_MIRROR=$alpine_mirror"
  --build-arg "FRP_DOWNLOAD_BASE=$frp_base"
)
if [[ "$use_cache" -eq 0 ]]; then
  build_cmd+=(--no-cache)
fi
build_cmd+=("$ROOT_DIR")

print_cmd() {
  local out=() arg
  for arg in "$@"; do
    if [[ "$arg" =~ ^[A-Za-z0-9_./:=+-]+$ ]]; then
      out+=("$arg")
    else
      out+=("$(printf '%q' "$arg")")
    fi
  done
  printf '%s\n' "${out[*]}"
}

if [[ "$dry_run" -eq 1 ]]; then
  echo
  echo "${DIM}执行命令：${RESET}"
  print_cmd "${build_cmd[@]}"
  exit 0
fi

if [[ "$run_tests" -eq 1 ]]; then
  echo
  run_preflight "$resolved_pm"
fi

echo
ensure_frp_cache

echo
echo "${DIM}执行命令：${RESET}"
print_cmd "${build_cmd[@]}"
echo
info "开始构建镜像 $tag ..."
"${build_cmd[@]}"

size_bytes="$(docker image inspect "$tag" --format '{{.Size}}' 2>/dev/null || true)"
if [[ "$size_bytes" =~ ^[0-9]+$ ]]; then
  info "构建完成：$tag（约 $((size_bytes / 1024 / 1024)) MB）"
else
  info "构建完成：$tag"
fi
echo "  下一步：docker compose up -d（先参考 examples/docker-compose.yml 准备配置）"
