#!/bin/sh
# Docker 入口：根据环境变量拼装 cc-haha 网关的运行参数。
# 数据目录通过已设好的 CC_HAHA_GATEWAY_DATA_DIR=/data 交给应用，挂载为卷即可持久化。
# 用法：docker run <镜像> server 启动；admin-add/user-add/key-create 等子命令直接透传，
#       镜像名后不要加 --（如 docker run <镜像> admin-add admin --generate-password）。
#
# 环境变量：
#   CC_HAHA_GATEWAY_LISTEN               监听地址（默认 0.0.0.0）
#   CC_HAHA_GATEWAY_WEB_PORT             网页/管理端口（默认 8080）
#   CC_HAHA_GATEWAY_DEVICE_PORT          设备监听端口（默认 8081）
#   CC_HAHA_GATEWAY_SINGLE_PORT          网页与设备接口共用网页端口（true/false，默认 false）
#   CC_HAHA_GATEWAY_PUBLIC_ORIGIN        网页实际访问地址，格式 http(s)://IP或域名:端口
#   CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN 设备实际访问地址（可选）
#   CC_HAHA_GATEWAY_TLS_CERT             容器内 PEM 证书路径（公网请用 HTTPS）
#   CC_HAHA_GATEWAY_TLS_KEY              容器内 PEM 私钥路径
#   CC_HAHA_GATEWAY_ALLOW_INSECURE_HTTP  非本机 HTTP 实验需显式设为 true
#   CC_HAHA_GATEWAY_ADMIN_USERNAME       首启引导的管理员账号名（可选，默认 admin；密码不设环境变量）
#   CC_HAHA_GATEWAY_WEB_PATH             可选的 Web 界面前缀（默认根路径与 /gateway 都可用）
#
# 管理员引导说明：数据目录尚无数据库时，首启会自动创建管理员（账号名取 CC_HAHA_GATEWAY_ADMIN_USERNAME，
# 缺省为 admin），随机临时密码只打印到控制台/日志（仅服务器后端可见），强制首次登录改密；gateway.sqlite3
# 存在后即跳过（幂等）。密码不进环境变量、不进镜像，服务端只存哈希。
set -eu

CMD="${1:-}"

# 首启引导管理员（幂等）；失败则中止，避免无管理员直接上线。
bootstrap_admin() {
    data_dir="${CC_HAHA_GATEWAY_DATA_DIR:-/data}"
    # 账号名缺省 admin；数据库已存在说明已初始化，跳过引导
    admin_user="${CC_HAHA_GATEWAY_ADMIN_USERNAME:-admin}"
    [ ! -e "$data_dir/gateway.sqlite3" ] || return 0
    # 将决定好的账号名传给引导脚本（避免在代码内插值用户输入）
    export CC_HAHA_GATEWAY_ADMIN_USERNAME="$admin_user"
    echo "[entrypoint] 首次启动：引导管理员 ${admin_user} ..." >&2
    python - <<'PY' || { echo "[entrypoint] 引导管理员失败，请检查数据目录可写（uid 10001）" >&2; exit 1; }
import asyncio, os
from cc_haha_gateway.lifecycle import validate_data_dir
from cc_haha_gateway.app import GatewayApp

user = os.environ["CC_HAHA_GATEWAY_ADMIN_USERNAME"]
data_dir = os.environ.get("CC_HAHA_GATEWAY_DATA_DIR", "/data")

async def main():
    data = validate_data_dir(data_dir, create=True)
    gw = GatewayApp(data_dir=data)
    try:
        r = await asyncio.to_thread(gw.store.initialize_admin, user)
    finally:
        await gw.stop()
    print("Administrator bootstrap: " + r.user.username)
    print("temporary password (shown once; must change on first login): " + r.temporary_password)

asyncio.run(main())
PY
    echo "[entrypoint] 管理员已引导：${admin_user}（临时密码仅上方打印一次）" >&2
}

run_server() {
    # 首启自动引导管理员（设置了 CC_HAHA_GATEWAY_ADMIN_USERNAME 时才生效）
    bootstrap_admin

    host="${CC_HAHA_GATEWAY_LISTEN:-0.0.0.0}"
    web_port="${CC_HAHA_GATEWAY_WEB_PORT:-8080}"
    device_port="${CC_HAHA_GATEWAY_DEVICE_PORT:-8081}"
    single_port="${CC_HAHA_GATEWAY_SINGLE_PORT:-false}"
    pub_origin="${CC_HAHA_GATEWAY_PUBLIC_ORIGIN:-}"
    dev_pub_origin="${CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN:-}"
    tls_cert="${CC_HAHA_GATEWAY_TLS_CERT:-}"
    tls_key="${CC_HAHA_GATEWAY_TLS_KEY:-}"
    allow_insecure="${CC_HAHA_GATEWAY_ALLOW_INSECURE_HTTP:-}"

    # 非 127.0.0.1 时必须给出 public origin，供地址校验/CSRF 与生成设备地址使用
    if [ "$host" != "127.0.0.1" ] && [ -z "$pub_origin" ]; then
        echo "error: 监听 $host 时必须设置 CC_HAHA_GATEWAY_PUBLIC_ORIGIN（如 https://gateway.example:8080）" >&2
        exit 1
    fi

    case "$single_port" in
        true)
            if [ -n "$dev_pub_origin" ] && [ "$dev_pub_origin" != "$pub_origin" ]; then
                echo "error: single-port mode requires matching web and device public origins" >&2
                exit 1
            fi
            args="server --host $host --port $web_port --single-port"
            ;;
        false)
            args="server --host $host --port $web_port --device-host $host --device-port $device_port"
            ;;
        *)
            echo "error: CC_HAHA_GATEWAY_SINGLE_PORT must be true or false" >&2
            exit 1
            ;;
    esac

    if [ -n "$tls_cert" ] || [ -n "$tls_key" ]; then
        if [ -z "$tls_cert" ] || [ -z "$tls_key" ]; then
            echo "error: HTTPS 需同时设置 CC_HAHA_GATEWAY_TLS_CERT 与 CC_HAHA_GATEWAY_TLS_KEY" >&2
            exit 1
        fi
        args="$args --tls-cert $tls_cert --tls-key $tls_key"
    else
        if [ "$host" != "127.0.0.1" ] && [ "$allow_insecure" != "true" ]; then
            echo "error: 公网部署应配置 HTTPS；若仅为可信内网实验，可设 CC_HAHA_GATEWAY_ALLOW_INSECURE_HTTP=true" >&2
            exit 1
        fi
        args="$args --allow-insecure-http"
    fi

    if [ -n "$pub_origin" ]; then
        args="$args --public-origin $pub_origin"
    fi
    if [ "$single_port" != true ] && [ -n "$dev_pub_origin" ]; then
        args="$args --device-public-origin $dev_pub_origin"
    fi

    exec python -m cc_haha_gateway $args
}

case "$CMD" in
    server)
        shift || true
        run_server
        ;;
    "")
        run_server
        ;;
    *)
        # admin-add / user-add / key-create / users-import 等透传，数据目录走已设好的环境变量
        exec python -m cc_haha_gateway "$@"
        ;;
esac
