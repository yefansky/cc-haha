# 本机隔离产品验收入口

此入口运行当前工作区实际 `GatewayApp` 源码，保留已有未提交修改，不安装依赖、不调用模型、不联网到外部服务、不启动 tunnel 或 H5 替身。依赖现有 Python 3.11+ 与 aiohttp。它是独立 Python 脚本，不是无需 Python 的独立二进制。

## 启动与停止

Windows，在仓库目录执行：

```powershell
& .venv/Scripts/python.exe scripts/product_acceptance.py start
```

Linux，使用已具备依赖的解释器：

```sh
.venv/bin/python scripts/product_acceptance.py start
```

默认绑定 `127.0.0.1:18082`；若端口绑定失败则尝试同一回环地址的系统分配端口。`--port 0` 可直接使用空闲端口；不接受其他端口，不提供任意 host、数据库或数据目录参数。不修改应用或生产策略绕过。

成功后终端只输出 URL、凭据文件路径、停止命令和源码摘要。浏览器请严格使用输出 URL，不替换成 localhost：网关核对准确 Host/Origin。

Cookie 按 host 而非 port 隔离，同一浏览器上下文内 127.0.0.1 的匹配 Cookie 可跨端口共享。为验收建立独立浏览器 profile，账号间使用独立上下文或退出后再登录，避免覆盖其他本机网关的登录状态。打开改密页面不等于提交改密通过，浏览器验收应分别记录展示与提交结果。

每次在仓库的父目录创建全新的 `cc-haha-product-acceptance-runs/run-*`，位于源码目录之外。目录包含数据库/服务密钥、`credentials.json`、`manifest.json`。Windows 在写入凭据前去除 run 目录继承 ACL，只授予当前用户与 SYSTEM 完全控制；子文件继承该 ACL。POSIX 使用目录 0700、文件 0600 与 umask 077。禁止把凭据内容加入报告、截图或提交。

前台运行可 Ctrl-C；后台运行请使用程序输出的 stop 命令。PowerShell 需在引号包裹的解释器路径前加 `&`：

```powershell
& .venv/Scripts/python.exe scripts/product_acceptance.py stop --run-dir '实际的run目录绝对路径'
```

stop 只在经过路径校验的验收目录写入 STOP 文件，不按 PID 杀进程。服务每 250ms 检查该文件并关闭 GatewayApp；`stopped.json` 表示清理已结束。证据和凭据保留，不自动删除。若启动失败且未生成 manifest，不视为就绪；诊断只显示异常类型，避免泄密。

## 账号与证据边界

| 账号 | 状态 | 用途 |
|---|---|---|
| accept_admin | 管理员，CLI fixture 已改密 | 管理页面与用户列表 |
| accept_alice | 普通用户，CLI fixture 已改密 | 独立离线设备列表 |
| accept_bob | 普通用户，CLI fixture 已改密 | 与 Alice 不同的离线设备 |
| accept_initial | 第三个普通用户，仍需首次改密 | 初始改密截图，随机建议新密码在凭据文件 |

账号由 `GatewayApp.create_user` 创建；已改密状态通过真实 `GatewayStore.change_password` 准备。以上是 CLI/Store fixture，**不等于浏览器创建用户或浏览器改密通过**。强制改密用户临时密码有效期为 24 小时；生成后应及时验收。

每个普通用户有单独的离线 key 记录。没有真实 cc-haha 上游，也没有假 H5 页面，Alice/Bob 未共享任何真实上游。启动自检通过真实回环 HTTP 检查健康页、4 个账号登录、强制改密跳转与页面、普通用户仅能读取自己的设备、管理员页角色边界。自检不能证明真实 H5 业务数据隔离、浏览器交互、浏览器创建/改密或生产部署安全。

`start --port 0 --self-test` 在新隔离环境运行这些 HTTP 检查并立即退出。manifest 保存 Python/aiohttp/系统版本、源文件及此脚本的 SHA-256 聚合摘要、PID、路径和检查结果；源码发生变化后应新起实例，运行中进程不会自动加载新代码。

## 现有部署入口检查（2026-09-09）

| 入口 | 静态检查结果 | 本轮限制 |
|---|---|---|
| 根目录 start.ps1 / start.cmd | 查找 Python，转 scripts/bootstrap.py --start 并透传参数 | 未运行，bootstrap 会创建 venv 并执行联网 pip 安装 |
| 根目录 start.sh | sh 入口选择 python3/python，设置 umask，转 bootstrap | 同上；未在原生 Linux 运行 |
| scripts/bootstrap.py | Python 3.11+、固定依赖与 hash 安装、数据默认置于用户数据目录 | 不是离线入口；未安装或触碰默认数据库 |
| scripts/release/start.ps1 / start.cmd | 调用同目录 Windows exe，检查文件缺失，透传参数 | 只读代码，未启动 release 二进制或构建包 |
| scripts/release/start.sh | Bash 检查 Linux 可执行文件并 exec，支持前台信号 | 未在 Linux 验证二进制、权限或系统兼容性 |

本轮 Windows 上使用现有 Python 3.11.9 / aiohttp 3.14.3 实测本脚本；不以历史发布记录代替本轮部署测试。Stage 1 E2E 两项通过，但其中 H5 是测试 fixture，明确属于模拟上游集成测试，不是真实 cc-haha/H5 浏览器验收。

## 安全验收边界

本仓库的自动测试不构成整个部署的安全认证。配套 cc-haha fork 的控制接口曾在独立审计中发现路径规范化与权限检查不一致的问题；该上游修复不包含在本次网关提交中。不得因为当前透传层另有保留路径过滤，就省略上游自身的鉴权修复与实际客户端产物验收。

本机 HTTP 验收不能证明传输保密性；部署到非回环网络时应使用经过证书校验的 HTTPS/WSS。本次没有完成流量不可区分性盲测，不宣称零知识、无流量特征或无法识别。
