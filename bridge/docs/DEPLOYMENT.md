# 部署、备份与隐私边界

0.1.0rc2 是已完成内网实验验收的候选版，不代表已经部署到公网，也不是稳定版安全认证。

## 免安装发行包

Windows 使用原生 x64 zip，Linux 使用原生 x64 tar.gz。必须完整解压组件目录，保留 `_internal`、启动脚本和许可证；不要只复制单个可执行文件。运行发行包不需要安装 Python、数据库、Nginx 或通用穿透工具。首次下载后的运行也不需要安装依赖。

实际验收平台为 Windows 11 x64 和 Ubuntu 24.04.1 LTS x64（glibc 2.39）。Linux 包在该发行版原生构建，不承诺兼容旧 glibc、Alpine/musl 或 ARM；这些平台需要分别原生构建和验收。不要通过替换系统 glibc 运行不匹配的包。

Windows 双击 `start.cmd`，Linux 在解压目录运行 `./start.sh`。首次交互启动会询问监听地址、端口、访问地址、TLS 文件和管理员名；随机管理员密码只在当前控制台显示一次，首次登录必须修改。之后在同一数据目录再次启动会读取配置，不重新生成密码。

无人值守的首次 LAN 实验示例（将 IP 替换成实际服务器地址）：

```powershell
.\cc-haha-gateway.exe --host 0.0.0.0 --port 8080 --public-origin http://192.168.1.20:8080 --allow-insecure-http --init-admin admin
```

```bash
./start.sh --host 0.0.0.0 --port 8080 --public-origin http://192.168.1.20:8080 --allow-insecure-http --init-admin admin
```

HTTP 没有传输加密，只能使用一次性测试凭据在可信内网实验。防火墙开放和路由配置由部署者决定；程序不会自动修改系统防火墙、信任库或代理。服务器若不在手机可达网络，需要部署到手机可达的主机；cc-haha 一侧只需要出站连接，不需要开放其 H5 入站端口。

## 三步接入 H5

1. 手机打开配置的访问地址下 `/gateway/`，使用账号密码登录；首次登录先改密，然后创建一个设备 Key，并立即复制。之后只能查看元数据或撤销，不能重新读取明文。
2. cc-haha 的 H5 设置中填写服务器访问地址和 Key，保存后测试连接。测试分开报告本机服务、网关、Key 和端到端状态；连接成功不等于已经验证所有 H5 操作。
3. 启动连接；手机登录后选择在线设备，进入原有 H5。删除 Key 会撤销该设备连接。停止桌面连接或退出 cc-haha 后，设备离线。

桌面有系统安全存储时保存加密凭据；无可信安全存储时仅在当前进程内保留，并明确提示。不会以明文文件作为降级方案。

## HTTPS

```bash
./start.sh --host 0.0.0.0 --port 8443 --public-origin https://gateway.example:8443 --tls-cert /secure/fullchain.pem --tls-key /secure/privkey.pem --init-admin admin
```

使用真实证书路径替换示例。证书的域名/IP 必须与访问地址一致，证书链必须受手机和桌面客户端信任，且在有效期内。程序直接提供 HTTPS/WSS，最低 TLS 1.2；没有自动跳过证书校验、安装自签 CA 或回退 HTTP。自动申请公网证书需要域名控制和验证，不在首次 LAN 实验里静默执行。

## 数据与升级

默认数据目录与程序目录分离：Windows 为 `%LOCALAPPDATA%\cc-haha-remote-gateway`；Linux 为 `$XDG_DATA_HOME/cc-haha-remote-gateway`，或 `~/.local/share/cc-haha-remote-gateway`。也可显式使用 `--data-dir` 指定专用目录；不要放在发行目录内。

升级前停止服务器，备份整个数据目录，再解压新程序到新目录，指向同一个数据目录启动。不要只备份数据库：`gateway.sqlite3`、`key.secret`、`session.secret`、`csrf.secret` 必须成套保留；`launcher.json` 保存启动配置，不保存密码或 Key。TLS 私钥和证书若在别处，也应单独安全备份。恢复必须使用同一备份时点的整套文件，不能混用另一实例的 secret。

备份同样属于敏感资料，限制文件权限，离线加密保存，不上传公共仓库。Linux 启动器使用私有数据目录权限；Windows 数据目录应由专用用户保管。更换证书不应删除账号数据库或校验秘密。

## 安全边界

- 密码使用有盐 scrypt，不使用 MD5；随机 Key 仅保留带服务器秘密的单向校验摘要。哈希不是可解密的密码备份。
- 管理员可新增用户、设置初始密码和随机重置密码；用户自行改密。改密、重置、登出、会话过期和 Key 吊销会影响相应在线访问权限。
- 网关是受信任中间节点，能处理解密后的 H5 内容；这不是手机到 cc-haha 的端到端加密。运营服务器的人必须可信。
- TLS 隐藏应用正文，但 IP、连接时间、流量大小等元数据仍可能被观察。自定义应用协议不保证无法被识别，也不保证没有流量特征。
- 该转发仅面向配置好的本机 H5 目标，不是开放代理；不提供任意目标地址、CONNECT 或通用内网扫描能力。
