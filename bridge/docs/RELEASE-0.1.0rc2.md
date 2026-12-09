# 0.1.0rc2 — 内网实验候选版

Python-first 的 cc-haha H5 出站反向网关。使用自研应用层转发协议及标准 HTTPS/WSS，不自造密码算法，不承诺无法识别流量。

## 下载与启动

- Windows 11 x64：下载 gateway 的 win32-x64.zip，完整解压，双击 `start.cmd`。
- Ubuntu 24.04.1 LTS x64（glibc 2.39）：下载 gateway 的 linux-x64.tar.gz，完整解压，运行 `./start.sh`。
- 不需要安装 Python、pip、Nginx、数据库或通用穿透工具。不要只复制 EXE；保留 `_internal` 和随包文件。
- 首次启动向导初始化管理员，随机密码只显示一次，首次登录必须改密。手机访问配置的服务器地址下 `/gateway/`，创建 Key，在对应 cc-haha 的 H5 设置中绑定服务器地址和 Key。
- tunnel 包供桌面打包或开发集成使用，普通用户通过 cc-haha 的 UI 管理它，无需自行拼接命令行秘密。

cc-haha 需要配套的桌面接入改动，旧版本不会自动出现该 UI。此仓库只发布配套服务器/客户端，不自动更新用户正在运行的桌面应用。

## 验收范围

- Windows 与 Ubuntu 均执行完整原生发行包测试，子进程 PATH 无 Python；HTTP/HTTPS、WebSocket、随机管理员、改密、Key 创建及重启保留凭据通过。
- 无效证书（不受信任、主机名不匹配、过期）拒绝；正确 TLS 下错误认证被区分为 Key 错误，不关闭验证。
- 隧道在线时 Windows Ctrl-C、Linux SIGTERM 均退出码 0；Linux 数据目录权限 0700，安装目录不产生运行数据。
- 最终客户端与真实 cc-haha Electron、手机 H5 页面完成一次操作、停止、重连和在线退出；测试使用隔离的仓库 mock SDK，不依赖真实模型账号，也不改用户工作目录。
- 完整 Python 回归和独立发布脚本契约已执行。cc-haha 既有分支的历史全仓检查失败与策略审批不被本发行验收覆盖；不声称该分支 PR-ready。

## 安全与运维

密码用有盐 scrypt；Key 为随机值，服务器仅保留单向校验摘要，创建时显示一次。含多用户、管理员新增/重置、用户改密、登录次数限制/冷却、CSRF、Session 过期和 Key 吊销。账号和秘密保存在独立数据目录，升级时保留整套数据库与对应 secret 文件。

唯一直接依赖 aiohttp 已升级并锁定 3.14.3；rc1 因依赖公告核查撤回，不作为交付。详细记录见 [依赖安全检查](https://github.com/yefansky/cc-haha-remote-gateway/blob/main/docs/DEPENDENCY-SECURITY.md)。下载后对照随附 `SHA256SUMS` 校验。

HTTP 仅用于可信内网实验，会暴露凭据和正文；正式隐私访问需要有效且受信任的 HTTPS 证书。网关是可信中间节点，不是端到端加密。IP、时序和流量大小仍可观察。本候选版不等于已完成公网部署、外部安全审计、桌面安装器签名或自动更新验收。Linux 包不承诺旧 glibc、Alpine/musl 或 ARM 兼容。

完整说明见 [部署与备份指南](https://github.com/yefansky/cc-haha-remote-gateway/blob/main/docs/DEPLOYMENT.md)。
