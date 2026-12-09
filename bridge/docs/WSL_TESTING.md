# WSL / Linux 本机验收

本说明用于 Linux 本机实验，不是公网部署或所有 Linux 发行版兼容认证。

## 选择正确的目录和发行包

- 原生 Linux x64 发行包是 `.tar.gz`，不是 Windows `.exe`/`.zip`。完整解压目录，保留 `_internal`、许可证及脚本。运行原生包无需安装 Python、pip、数据库或 Nginx。
- 在 WSL 的 Linux 文件系统中解压和保存测试数据，不直接在 `/mnt/c`、`/mnt/g` 的 Windows checkout 中复用 `.venv`。虚拟环境与本机平台绑定；Windows 与 Linux 应各有独立源码目录和数据目录。
- 当前验证平台为 Ubuntu 24.04.1 x86_64 / WSL2 / glibc 2.39。旧 glibc、Alpine/musl、ARM 和其他发行版需另行构建验证，不应替换系统 glibc 强行运行。

## 原生发行包启动

在完整解压后的 `cc-haha-gateway` 目录执行：

```bash
./start.sh
```

这是 Bash 入口，不要用 `sh start.sh` 执行。它以前台 `exec` 启动服务；Ctrl-C 停止前台程序。测试时使用独立回环端口及专用数据目录，例如：

```bash
./start.sh --host 127.0.0.1 --port 18090 --data-dir /absolute/private/gateway-test-data
```

首次空库非交互回环启动会提供短时初始化令牌；按控制台的 URL 打开初始化页面。令牌或临时密码不要复制到报告、命令历史或公共日志。后续启动复用同一数据目录，不清空数据库或重新建号。数据目录应为 0700，数据库与校验秘密文件应为 0600。

WSL 内回环访问通过不等于手机能直接访问。这里不自动调整 Windows 防火墙、WSL 网络、端口转发或代理；需要 LAN/公网访问时按 [DEPLOYMENT.md](DEPLOYMENT.md) 单独配置和验收。

## 源码方式

源码入口需要 Python 3.11+，不要与原生免安装包混淆。仓库根目录的 `start.sh` 会准备独立 `.venv`、安装 SHA256 锁定的官方 wheel，再进入源码 CLI；首次依赖获取需要可访问官方包源。根入口与发行包内的同名脚本不是同一个接口。

在缺少 `ensurepip` 的 Ubuntu 环境，启动器会创建 without-pip 虚拟环境，复用已锁定并校验散列的官方 pip wheel 自动补齐安装工具；不会要求全局安装 pip 或运行未固定版本的网络安装脚本。已有不完整但有效的虚拟环境可以补齐 pip；发现另一平台的 `.venv` 则拒绝覆盖，需换独立 checkout。

Linux 源码入口准备完成后使用 `exec` 让服务器接管同一 PID；SIGTERM/SIGINT 会触发服务清理。Windows 保持原有子进程启动行为。

```bash
./start.sh --help
```

开发测试使用已准备好的 Linux 虚拟环境：

```bash
.venv/bin/python scripts/verify.py
.venv/bin/python scripts/product_acceptance.py start --port 0 --self-test
```

第二条命令生成独立测试账号及数据，执行隔离多账号自检后停止；凭据保存在受限目录，不要提交。此测试不连接真实 H5，不等同浏览器交互验收。

## 验收口径

应分别记录源码基线与改动、Python/系统版本、原生归档 SHA256、完整测试通过/失败/跳过、首次启动、重启持久化、文件权限及信号退出。源码通过不替代原生二进制验收；WSL 单机通过不替代真实 Linux 服务器部署验收。既有上游控制接口的权限缺陷和未完成的隐私盲测仍是独立事项，不因本轮平台测试通过而消除。
