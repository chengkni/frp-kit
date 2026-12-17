#!/bin/sh
set -eu

# docker run <镜像> <命令...>：直接执行传入命令（如 sh、frpc -v），方便临时调试
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

role="${FRP_ROLE:-frps}"
config_dir="${FRP_CONFIG_DIR:-/etc/frp}"
frps_bin="${FRPS_BIN:-/usr/local/bin/frps}"
frpc_bin="${FRPC_BIN:-/usr/local/bin/frpc}"
frps_config="${FRPS_CONFIG:-$config_dir/frps.toml}"
frpc_config="${FRPC_CONFIG:-$config_dir/frpc.toml}"
app_dir="${DDNS_APP_DIR:-/app}"

case "$role" in
  frps)
    exec "$frps_bin" -c "$frps_config"
    ;;
  frpc)
    ;;
  *)
    echo "[配置错误] 未知 FRP_ROLE=$role（支持 frps / frpc）" >&2
    exit 2
    ;;
esac

# 判断是否启用 DDNS 辅助层
ddns_enabled="${DDNS_ENABLED:-auto}"
ddns_provider="${DDNS_PROVIDER:-}"

case "$ddns_enabled" in
  0|false|no|off)
    exec "$frpc_bin" -c "$frpc_config"
    ;;
esac

if [ "$ddns_provider" = "off" ] || [ "$ddns_provider" = "none" ]; then
  exec "$frpc_bin" -c "$frpc_config"
fi

if [ -z "$ddns_provider" ]; then
  if { [ -n "${ALIYUN_ACCESS_KEY_ID:-}" ] && [ -n "${ALIYUN_ACCESS_KEY_SECRET:-}" ]; } \
     || [ -n "${ALIYUN_ACCESS_KEY_FILE:-}" ]; then
    ddns_provider="aliyun"
  fi
fi

if [ -z "$ddns_provider" ]; then
  exec "$frpc_bin" -c "$frpc_config"
fi

case "$ddns_provider" in
  aliyun)
    if [ -z "${ALIYUN_ACCESS_KEY_FILE:-}" ] \
       && { [ -z "${ALIYUN_ACCESS_KEY_ID:-}" ] || [ -z "${ALIYUN_ACCESS_KEY_SECRET:-}" ]; }; then
      echo "[配置错误] DDNS_PROVIDER=aliyun 但缺少 ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET 或 ALIYUN_ACCESS_KEY_FILE" >&2
      exit 2
    fi
    ;;
  *)
    echo "[配置错误] 不支持的 DDNS_PROVIDER=$ddns_provider" >&2
    exit 2
    ;;
esac

export DDNS_PROVIDER="$ddns_provider"
export FRP_CONFIG_PATH="$frpc_config"
export FRPC_BIN="$frpc_bin"
exec node "$app_dir/ddns/supervisor.js"
