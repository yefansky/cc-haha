# 用 Docker 部署 cc-haha 远程网关

镜像把三样东西打包进去：应用源码、固定哈希的运行时依赖、以及一个精简的 `entrypoint.sh`（负责根据环境变量拼装监听参数）。**镜像不要求应用依赖 Docker**——网关还是那条 `python -m cc_haha_gateway server` 命令。

## 端口与数据卷

| 项目 | 值 |
| --- | --- |
| 默认网页/管理端口 | `8080` |
| 默认设备监听端口 | `8081` |
| 本部署采用的单端口 | `8081`（网页登录、管理、绑定、邀请与设备隧道共用） |
| 数据卷 | `/data`（账号、密钥校验值、session/csrf secret、SQLite 全在这） |

数据全部落在 `/data`，务必把宿主机目录或 Docker 卷挂载到它，否则容器删掉数据就没了。

## 前提

腾讯云轻量服务器装上 Docker CE：

```sh
# 安装后确认
docker --version
docker compose version
sudo systemctl enable docker
sudo systemctl start docker
```

安全组只放行实际需要的 `8081`，并按业务限定来源；本部署将网页、管理、绑定、邀请与设备隧道合并到同一个 `8081` 监听器，不需要开放 `8080`。

### 单端口部署（当前生产配置）

要让浏览器地址、绑定地址和邀请链接都使用同一个 `https://<公网IP>:8081`，需启用应用的单端口模式。网页与设备路由由同一个监听器提供，`CC_HAHA_GATEWAY_PUBLIC_ORIGIN` 和 `CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN` 必须相同；设置 `CC_HAHA_GATEWAY_SINGLE_PORT=true`，入口不会再启动第二个设备监听器。

```sh
-p 8081:8081 \\
-e CC_HAHA_GATEWAY_WEB_PORT=8081 \\
-e CC_HAHA_GATEWAY_SINGLE_PORT=true \\
-e CC_HAHA_GATEWAY_PUBLIC_ORIGIN=https://<公网IP>:8081 \\
-e CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN=https://<公网IP>:8081
```

单端口会让原本分离在网页端口的管理界面也可通过设备端口访问。更新防火墙/安全组规则前，应确认管理页面只对可信来源开放，或配置额外的访问控制。

## 首次部署

服务器上用固定数据目录。假设放在 `/opt/gateway/data`：

```sh
sudo mkdir -p /opt/gateway/data
# 容器内以 uid 10001(appuser) 运行，务必让该目录可写：
sudo chown 10001:10001 /opt/gateway/data
```

### 推荐：首启自动引导管理员

无需先手动建管理员。首次启动服务时，入口会自动创建管理员并把**随机临时密码打印到控制台/日志**（`docker logs` 可见，仅服务器后端能看到），并**强制首次登录改密**。账号名默认 `admin`，可用 `CC_HAHA_GATEWAY_ADMIN_USERNAME` 覆盖：

```sh
sudo docker run -d --name gateway --restart unless-stopped \
  -p 8081:8081 \
  -v /opt/gateway/data:/data \
  -e CC_HAHA_GATEWAY_WEB_PORT=8081 \
  -e CC_HAHA_GATEWAY_SINGLE_PORT=true \
  -e CC_HAHA_GATEWAY_PUBLIC_ORIGIN=https://gateway.example.com:8081 \
  -e CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN=https://gateway.example.com:8081 \
  -e CC_HAHA_GATEWAY_ADMIN_USERNAME=admin \
  <镜像:latest>

# 浏览器登录后，用这条看临时密码（仅显示一次，改密后请忽略）：
sudo docker logs gateway | grep -A1 "Administrator bootstrap"
```

> 安全提示：首次引导的临时密码会出现在 `docker logs`（登录改密后就不再需要）。改密后建议清理日志，避免明文残留：
> `sudo docker logs --until <改密时间> gateway 2>&1 | grep -va "temporary password"`，或直接 `sudo journalctl --vacuum` 级别的清理；密钥/密码只存哈希，日志清理属纵深防御。

### 备选：手动建管理员

不依赖自动引导时，可先手动创建（随机密码只显示一次）：

```sh
sudo docker run --rm -it -v /opt/gateway/data:/data \
  <镜像:latest> admin-add admin --generate-password
```

> 用法提示：运行 `admin-add` / `user-add` / `key-create` 等子命令时**不要**在镜像名后加 `--`（直接写子命令即可）。加了 `--` 会被当成参数，报 `invalid choice: '--'`。
> 本地 Windows 用 Docker Desktop 场景：主机目录 bind 挂载到 `/data` 可能写盘卡顿/无输出，本地验证建议改用**命名卷**（`-v mygatewaydata:/data`）。腾讯云 Linux 服务器上直接用主机目录挂载即可，无此问题。
> 密码安全：管理员密码**不要**放进环境变量。自动/手动引导都只把密码输出到控制台一次，服务端只存哈希、强制首登改密，不会写入镜像或仓库。

### 方式 A：公网建议 HTTPS

需要先把证书（`fullchain.pem` / `privkey.pem`）放到宿主机，再挂进容器：

```sh
sudo docker run -d --name gateway --restart unless-stopped \
  -p 8081:8081 \
  -v /opt/gateway/data:/data \
  -v /opt/gateway/certs:/certs:ro \
  -e CC_HAHA_GATEWAY_WEB_PORT=8081 \
  -e CC_HAHA_GATEWAY_SINGLE_PORT=true \
  -e CC_HAHA_GATEWAY_PUBLIC_ORIGIN=https://gateway.example.com:8081 \
  -e CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN=https://gateway.example.com:8081 \
  -e CC_HAHA_GATEWAY_TLS_CERT=/certs/fullchain.pem \
  -e CC_HAHA_GATEWAY_TLS_KEY=/certs/privkey.pem \
  <镜像:latest>
```

### 方式 B：仅可信内网实验（HTTP）

```sh
sudo docker run -d --name gateway --restart unless-stopped \
  -p 8081:8081 \
  -v /opt/gateway/data:/data \
  -e CC_HAHA_GATEWAY_WEB_PORT=8081 \
  -e CC_HAHA_GATEWAY_SINGLE_PORT=true \
  -e CC_HAHA_GATEWAY_PUBLIC_ORIGIN=http://<你的公网IP>:8081 \
  -e CC_HAHA_GATEWAY_ALLOW_INSECURE_HTTP=true \
  <镜像:latest>
```

> HTTP 明文会泄露密码、Key 和内容，只用于可信内网/临时实验。对外服务请用方式 A。

## 检查是否存活

```sh
docker ps | grep gateway
curl -fsS https://127.0.0.1:8081/gateway/healthz --insecure
```

## 常用运维

```sh
sudo docker logs -f gateway      # 看日志
sudo docker restart gateway      # 重启
sudo docker stop gateway && sudo docker rm gateway   # 停止并删除容器（数据在 /data 卷，不受影响）
```

## 镜像环境变量一览

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `CC_HAHA_GATEWAY_LISTEN` | `0.0.0.0` | 监听地址 |
| `CC_HAHA_GATEWAY_WEB_PORT` | `8080` | 网页/管理端口 |
| `CC_HAHA_GATEWAY_DEVICE_PORT` | `8081` | 设备端口 |
| `CC_HAHA_GATEWAY_PUBLIC_ORIGIN` | 无 | 网页实际访问地址（非本机必填） |
| `CC_HAHA_GATEWAY_DEVICE_PUBLIC_ORIGIN` | 无 | 设备实际访问地址 |
| `CC_HAHA_GATEWAY_SINGLE_PORT` | `false` | `true` 时网页和设备路由共用网页监听端口；生产统一端口使用 `true` |
| `CC_HAHA_GATEWAY_TLS_CERT` / `TLS_KEY` | 无 | 容器内 PEM 证书/私钥路径，配了就启用 HTTPS |
| `CC_HAHA_GATEWAY_ALLOW_INSECURE_HTTP` | 无 | 非本机 HTTP 需显式 `true` |
| `CC_HAHA_GATEWAY_ADMIN_USERNAME` | `admin` | 首启自动引导的管理员账号名；密码不从环境变量设置，见「首次部署」 |
| `CC_HAHA_GATEWAY_WEB_PATH` | 无 | 可选的 Web 界面额外前缀，例如 `/manage`。默认在根路径和 `/gateway` 都开放 Web 界面 |
