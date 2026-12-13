#!/bin/sh
# 甲-6a-2：生产启动入口。--inspect-brk / --inspect-wait 会在应用代码执行前开启调试监听，
# 所以必须在 Node 启动之前拦截；server.ts 的运行时检查保留作第二道防线。
# 参数原样作为 node 选项转发。开发环境和回环地址（含只给端口、缺省主机）放行，其余一律拒绝。
set -f
if [ "$NODE_ENV" != development ]; then
  for flag in $NODE_OPTIONS "$@"; do
    case "$flag" in
      --inspect=* | --inspect-brk=* | --inspect-wait=*) ;;
      *) continue ;;
    esac
    case "${flag#*=}" in
      *[!0-9]*) ;;
      *) continue ;;
    esac
    case "${flag#*=}" in
      127.0.0.1 | 127.0.0.1:* | localhost | localhost:* | '[::1]' | '[::1]:'* | :*) ;;
      *)
        echo '非开发环境禁止在所有网络接口开启调试监听' >&2
        exit 1
        ;;
    esac
  done
fi
exec node "$@" "${0%/*}/dist/server.js"
