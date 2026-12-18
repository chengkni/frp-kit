#!/bin/sh
set -eu

# docker run <镜像> <命令...>：直接执行传入命令（如 sh、frpc -v），方便临时调试
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

APP_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
role="${FRP_ROLE:-}"
if [ -z "$role" ]; then
  echo "[配置错误] 未设置 FRP_ROLE（支持 frps / frpc / gateway）" >&2
  exit 2
fi

case "$role" in
  frps)
    config_file="$(node "$APP_DIR/ddns/entry.js" frps)" || exit $?
    exec frps -c "$config_file"
    ;;
  frpc)
    mode="$(node "$APP_DIR/ddns/entry.js" frpc)" || exit $?
    case "$mode" in
      plain)
        exec frpc -c /etc/frp/frpc.toml
        ;;
      supervisor)
        exec node "$APP_DIR/ddns/supervisor.js"
        ;;
      *)
        echo "[配置错误] 未知 frpc 启动模式：$mode" >&2
        exit 2
        ;;
    esac
    ;;
  gateway)
    node "$APP_DIR/ddns/entry.js" gateway >/dev/null || exit $?
    exec node "$APP_DIR/ddns/gateway.js"
    ;;
  *)
    echo "[配置错误] 未知 FRP_ROLE=$role（支持 frps / frpc / gateway）" >&2
    exit 2
    ;;
esac
