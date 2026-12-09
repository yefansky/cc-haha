# cc-haha remote gateway

## 新手快速使用（源码版）

先完成“创建管理员 → 启动 → 浏览器登录”，再接入手机和 cc-haha。源码版需要已有 Python 3.11+；启动脚本会自动创建独立环境并安装固定版本依赖，首次运行需要联网，不需要手动安装数据库、代理或其他服务。

### 1. Windows：创建自己的管理员

**不想记命令：双击项目根目录的 `admin-init.cmd`。** 按提示输入用户名，核对显示的数据目录和账号，再输入 `RESET`。成功后窗口会显示一次随机初始密码并停留，请保存到密码管理器；24 小时内登录，首次登录必须修改密码。失败时窗口也会停留，便于查看提示。不要截图、录屏或把终端输出保存到公共日志。

此脚本也能找回管理员账号：再次运行并输入同一个用户名，会重置该账号密码；如果同名账号原来是普通用户，会**提升为管理员**，确认前有明确警告。账号 ID、已有 Key 和其他账号全部保留，不会清库。该账号原密码与旧登录会话失效，运行中的网关会在后续会话校验时识别，无需为此重启服务；此操作不是删除 Key 或断开设备连接。

输入空用户名、确认时不输入精确的 `RESET`、结束输入或在确认前按 `Ctrl+C` 都可取消；确认前不会创建运行数据目录或修改账号。脚本使用与 `start` 相同的默认数据目录，不从 `gateway.ini` 读取账户或数据目录配置。若原服务使用了自定义目录，必须选择同一个目录：

```powershell
.\admin-init.cmd --data-dir "D:\gateway-data"
```

Linux 在项目目录运行 `sh ./admin-init.sh`，自定义目录可用 `sh ./admin-init.sh --data-dir /实际数据目录`。用户名始终由 Python 交互读取，不作为 shell 命令执行。两个入口复用现有 bootstrap，无新增依赖；首次 bootstrap 仍可能准备虚拟环境和依赖。仅在可信的网关主机本地使用，不要把这个恢复工具开放给远程用户。

以下是已有的手动创建方式（只创建新账号，不覆盖同名账号），与上面的初始化脚本二选一：

在项目文件夹打开 **PowerShell**，逐条执行（不要复制提示符 `PS ...>`）：

```powershell
cd "G:\private_brain\实验室\cc-haha-remote-gateway"
.\start.cmd admin-add yefan
```

其他电脑请把第一行路径改成实际项目路径；`yefan` 是登录用户名，可以自行替换。看到 `Password:` 后输入密码，看到 `Confirm password:` 后再次输入。输入时不显示字符是正常的。创建成功后返回命令提示符；此命令只创建账户，不会启动网页服务。

**PowerShell 中前面的 `.\` 不能省略！** 不要输入 `start admin-add yefan`、`start.cmd admin-add yefan` 或 `start.ps1 admin-add yefan`。`start` 是 PowerShell 的 `Start-Process` 别名，不是本项目的启动器。正确写法是 `.\start.cmd ...`；也可以使用 `.\start.ps1 ...`。如果 PowerShell 禁止执行 `.ps1`，直接用 `.\start.cmd`，不必修改系统执行策略。

没有默认管理员密码，也不用在配置文件中填写密码。如果更喜欢随机密码，可用下面这条**替代**上面的创建命令，不要对同一用户名重复执行：

```powershell
.\start.cmd admin-add yefan --generate-password
```

随机密码只显示一次，请立即保存到密码管理器。服务器只存单向校验值，不能取回密码明文；不要把密码写进命令参数、Git 或截图。

### 2. 启动并在电脑上登录

```powershell
.\start.cmd
```

保持这个终端窗口打开，在浏览器访问 <http://127.0.0.1:8080/gateway/>，输入刚创建的账号和密码。按 `Ctrl+C` 停止本次前台服务；下次只需再次运行 `.\start.cmd`，无需重新创建管理员。

#### 改网页端口和设备连接端口：编辑 gateway.ini

工程根目录的 [`gateway.ini`](gateway.ini) 已填好默认值，直接用文本编辑器修改并保存为 UTF-8。两个端口用途不同：

| 用途 | 默认地址 | 填在哪里 |
| --- | --- | --- |
| 网页登录、账号管理、远程使用 | `http://127.0.0.1:8080/gateway/` | 浏览器地址栏 |
| cc-haha 设备连接 | `http://127.0.0.1:8081` | cc-haha 的网关地址，配合接入密钥(Key) |

```ini
[web]
host = 127.0.0.1
port = 8080

[device]
enabled = true
host = 127.0.0.1
port = 8081

[security]
allow_insecure_http = false
tls_cert =
tls_key =
```

只想换端口就修改对应的 `port`，例如网页改为 `9000`、设备改为 `9001`，然后运行 `.\restart.cmd`（Linux 为 `./restart.sh`）。网页和 cc-haha 中的地址也要跟着改。`127.0.0.1` 只允许服务器本机访问，不会因为改端口就向其他电脑开放；内网访问设置见下方。

#### public_origin 是什么？本机测试不需要填

它的意思是“使用者实际访问这个服务的地址”，格式为 `协议://IP或域名:端口`，例如 `http://192.168.1.20:8080`。不要加 `/gateway/` 等页面路径。名字中的 public 不表示必须公网，也不是自动开放端口的开关。

- `host` 决定服务器在哪些本机网卡上接收连接；`port` 决定监听端口。
- `public_origin` 指定允许使用的访问地址，并帮助生成正确的设备连接地址。网页登录还用它核对请求的 Host 和 Origin，作为地址校验和跨站请求防护的一部分；它不能替代密码、Key 或 CSRF 校验。
- **默认 `127.0.0.1` 本机测试无需这个配置。** 程序从实际监听地址自动确定，改 `port` 后自动采用新端口。默认 INI 已省去两条空的 `public_origin`，无需补回。
- 访问地址会严格匹配。默认请使用 `127.0.0.1`，不要随意替换成 `localhost`；这个配置不是允许多个域名的列表。HTTPS 使用 `0.0.0.0` 等通配监听时，同样应明确填写实际域名/IP，不能把通配地址当成访问地址。
- 手机或其他电脑访问时，`host = 0.0.0.0` 只表示“监听所有 IPv4 网卡”，不是可以填进手机浏览器的地址。程序不能据此猜出你要使用哪个网卡 IP 或域名；请按下方内网示例，在 `[web]` 和 `[device]` 分别添加实际访问地址。目前非本机 HTTP 模式要求显式填写它并开启 `allow_insecure_http`。

例如网页端口改为 `9000`、设备端口改为 `9001`，且手机通过 `192.168.1.20` 访问，就分别填写 `http://192.168.1.20:9000` 和 `http://192.168.1.20:9001`。**手工填写后再改端口，也要同步修改这里的端口**；本机省略此配置时没有这份重复设置。使用域名、端口映射或 HTTPS 时也需要核对实际访问地址，具体支持边界见部署指南。

两个监听共用原有账号、Key 和设备连接状态，不需要重新创建账号。设备端口只接受健康检查和设备隧道，不提供登录、管理或远程 H5 页面；分离模式的网页端口不接受设备隧道。设备连通性检查使用 `/gateway/healthz`；网页的认证接口 `/gateway/client-config` 返回设备连接地址。

配置使用 Python 标准库 `configparser` 严格解析；未知分节/选项、重复配置、非法端口、冲突监听或不匹配的 TLS 设置会报错。布尔值写 `true` 或 `false`。端口通常用 `1` 到 `65535`；`0` 仅供测试时分配随机端口。不要在文件中放用户名、密码或 Key。

**source 启动优先级：** 显式 CLI 参数 > 指定的 INI > INI 默认值。`.\start.cmd --port 9000` 仍读取根目录 INI，只覆盖网页端口，设备端口保留。`start.ps1`、`start.sh` 规则相同。用 `.\start.cmd --config "D:\配置\gateway.ini"` 或 `./start.sh --config /实际路径/gateway.ini` 可选择另一份文件。restart 会重新读取首次启动记录的文件，保留当时明确传入的 CLI 覆盖项；要让某字段完全改由 INI 控制，请停止后重新 start，并去掉该 CLI 覆盖项。TLS 相对路径以 INI 文件目录为准。

如需旧单端口模式，设置 `[device] enabled = false`，或使用 `.\start.cmd --single-port` / `./start.sh --single-port`；此时网页与 cc-haha 都填网页地址。底层 `python -m cc_haha_gateway server --host 127.0.0.1 --port 9000 --data-dir ...` 未指定 `--config` 时保留旧单端口兼容；需要读 INI 时显式传 `--config`。不带监听 CLI 参数且根目录有 INI 时，底层入口也会读取它。

#### 关停与重新启动（Windows / Linux 源码版）

在另一个终端进入同一工程目录后操作：

| 操作 | Windows PowerShell | Linux / WSL |
| --- | --- | --- |
| 启动 | `.\start.cmd` | `./start.sh` |
| 安全关停 | `.\stop.cmd` | `./stop.sh` |
| 重新读取配置并重启 | `.\restart.cmd` | `./restart.sh` |
| 预览环境重置 | `.\reset.cmd --dry-run` | `./reset.sh --dry-run` |
| 备份旧环境并重置 | `.\reset.cmd` | `./reset.sh` |

关停会请求对应实例正常退出，等待两个监听、连接和数据库清理，不按进程名批量杀 Python。使用 INI 启动的实例会先重新读取并校验该文件、预检 TLS 和运行环境，再停止服务并按新配置重启；配置非法或文件丢失时不会先停服务。重启不重建账号、不换 Key。重启后服务在**执行 restart 的终端前台运行**，请保持窗口打开；它不是开机自启或系统服务安装命令。

自定义数据目录必须在各个命令中保持一致，例如：

```powershell
.\stop.cmd --data-dir "G:\private_brain\实验室\gateway-my-data"
.\restart.cmd --data-dir "G:\private_brain\实验室\gateway-my-data"
```

Linux 使用对应的 `./stop.sh --data-dir /实际数据目录` 和 `./restart.sh --data-dir /实际数据目录`。不同数据目录代表不同实例；管理脚本不会猜测你想操作哪个实例。

**升级时注意：** 旧代码已经运行的实例没有新管理记录，请先在原终端手动 `Ctrl+C`，然后用新版 `start` 启动一次。没有保存过启动配置的新环境（或刚刚 reset 的环境）也应先使用 `start`，不能凭空恢复旧配置。停止超时或记录不可信时会报错，不会强杀或继续启动第二个实例。

默认等待关停 15 秒，可用 `--timeout 30` 调整。超时表示尚未确认退出，并不撤销已送出的停止请求；原实例仍可能随后正常退出。遇到超时先检查原服务终端，不要立即并发启动或重置。

**首次升级到 INI 双端口版：** 旧管理记录如果没有 INI 路径，`restart` 仍沿用原 CLI 参数，不会擅自改变旧实例的端口。采用新配置时，请自行停止原实例，再运行新版 `start.cmd` / `start.sh` 一次；之后修改 INI 并 restart 才会生效。无需 reset，也无需重建账号或 Key。不要把修改运行状态 JSON 当作迁移方法。

`stop/restart/reset` 管理逻辑只使用 Python 标准库；重启实际服务器仍使用源码工程已准备好的运行环境。上述脚本已加入源码工程，旧原生发行包不会自动拥有这些入口。

### 3. 添加用户、改密码和申请 Key

- 个人接入按三步操作：填写电脑名称 → 生成接入密钥（Key）并复制 → 在 cc-haha 填入网关地址和 Key，再回到设备列表连接。
- 新 Key 页面提供“一键复制”，成功后显示复制结果。如果内网 HTTP 或浏览器限制自动复制，会选中文本并提示手动复制；未成功时不会显示“已复制”。离开生成页面后无法再次查看明文，列表中的 Key 编号不是完整密钥。
- 不再使用的 Key 可以点击“删除并断开”：立即失效并关闭对应绑定连接，旧 Key 不能重新连接；其他 Key 和用户不受影响。删除后需重新创建 Key 并重新绑定，不能恢复原密钥。服务端保留已失效记录用于审计，不保留可恢复的密钥明文。
- 管理员也是一个个人账号：登录后与普通用户一样进入“账号与接入 Key”，可以创建、查看和撤销自己的 Key、绑定自己的设备；额外的“用户管理”入口用于管理账户。管理员不会因此看到其他用户的 Key 明文，也不能通过个人 Key 接口撤销别人的 Key。
- 管理员登录后，在用户管理页面新增普通用户，指定初始密码或生成随机初始密码。
- 普通用户用初始密码登录，按页面要求先修改密码，再创建自己的 Key。临时密码有效期为 24 小时。
- 忘记密码时，管理员可在用户管理页面重置为新的随机临时密码；无法查看旧密码。
- Key 创建成功时只显示一次明文，复制后妥善保存；之后只能查看元数据或撤销。丢失时撤销旧 Key，再创建新 Key。

也可以在另一个 PowerShell 窗口进入同一项目目录，创建普通用户：

```powershell
.\start.cmd user-add alice --generate-password
```

### 4. 手机内网访问与 cc-haha 绑定

假设服务器电脑的局域网 IP 是 `192.168.1.20`，修改 `gateway.ini` 为下面的可信内网实验配置，再执行 restart；首次采用 INI 的旧实例按上方升级说明先停止再 start：

```ini
[web]
host = 0.0.0.0
port = 8080
public_origin = http://192.168.1.20:8080

[device]
enabled = true
host = 0.0.0.0
port = 8081
public_origin = http://192.168.1.20:8081

[security]
allow_insecure_http = true
tls_cert =
tls_key =
```

把示例 IP 换成实际地址（Windows 可运行 `ipconfig` 查看当前网卡的 IPv4 地址）。电脑和手机都用 `http://192.168.1.20:8080/gateway/` 登录，不要在手机上用 `127.0.0.1` 或 `0.0.0.0`。手机应与服务器处于可互通的内网；若被防火墙拦截，只为所需私有网络放行该服务端口，不要关闭整个防火墙。

在支持网关接入的 cc-haha fork 的 H5/网关设置中，填写设备地址 `http://192.168.1.20:8081` 和刚申请的 Key，启用连接并检查连接状态。网页仍使用 `8080`，不要混填。设备在线后，在手机网关页面选择自己账户下的设备，进入 H5。当前配套 fork 的本机目录是 `G:\private_brain\实验室\cc-haha`；只有服务端代码不能代替桌面端接入组件。

**HTTP 不加密，只用于可信内网实验。** 密码、Key 和 H5 内容可能被网络观察者读取；外网必须使用 HTTPS/WSS。自研应用协议不等于加密，也不能保证流量无法识别。证书配置见下方和[部署指南](docs/DEPLOYMENT.md)。

### 5. Linux / WSL

进入 Linux 下的独立源码目录后，逐条执行：

```sh
./start.sh admin-add yefan
./start.sh
```

随后在服务器本机浏览器访问 `http://127.0.0.1:8080/gateway/`，cc-haha 填设备地址 `http://127.0.0.1:8081`。其他设备访问时，与 Windows 一样按上节编辑 INI 中两组监听地址、端口及公共地址。WSL 的网络映射可能还需要宿主机网络配置，不保证手机能直接访问 WSL 内部 IP。

Windows 与 Linux **不要共用 `.venv`**；使用独立源码副本。更多已验证版本和限制见 [WSL / Linux 验收说明](docs/WSL_TESTING.md)。完整原生包和源码启动入口不同，不要把本节的管理子命令直接套用到原生发行包。

### 数据在哪里？遇到错误怎么办？

默认数据目录：Windows 为 `%LOCALAPPDATA%\cc-haha-remote-gateway`；Linux 为 `$XDG_DATA_HOME/cc-haha-remote-gateway`，未设置时为 `$HOME/.local/share/cc-haha-remote-gateway`。账号、密码校验值和 Key 校验值保存在运行数据中，不在 README 或源代码里。不要删除数据目录或提交它到 Git。

#### 一条命令重置实验环境（源码版）

先停止网关，在工程目录中执行。Windows PowerShell：

```powershell
.\reset.cmd --dry-run
.\reset.cmd
```

第一条只预览，不改数据，也会执行安全检查，检查不通过时拒绝继续；第二条显示目标目录，要求输入 `RESET` 才会把旧数据整体改名备份。取消或直接回车不会重置。无需安装新依赖，不会自动创建账号、停止服务或删除备份。

Linux / WSL：

```sh
./reset.sh --dry-run
./reset.sh
```

自定义数据目录必须显式指定，例如：

```powershell
.\reset.cmd --data-dir "G:\private_brain\实验室\gateway-my-data"
```

脚本使用与源码启动器相同的默认目录规则；如果曾用其他启动方式设置数据目录，请明确传 `--data-dir`，不要猜测。重置成功后重新执行 `.\start.cmd admin-add yefan`、`.\start.cmd`（Linux 使用 `./start.sh`），自定义目录仍需在这两条命令中传入。

安全限制：脚本会保守检查网关进程，发现其他网关实例也会拒绝重置；请自行安排停服，不会替你杀进程。检查失败、目录中含未知文件或链接、目标为源码/用户主目录等危险路径时同样拒绝。进程检查不是服务管理锁，操作期间不要同时启动另一个网关。此入口只加入源码工程，旧原生包不会自动增加该功能。

#### 手工重置与备份恢复

重置会移除该实例的所有账号（包括管理员）、密码校验值、Key、登录会话及其他持久化记录，已有 cc-haha 绑定也会失效。只想改密码请使用账号管理功能，不必清空环境。

1. 先在服务终端按 `Ctrl+C`，确认使用该数据目录的网关已停止，避免 SQLite 仍在写入。不要误停其他隔离实例。
2. 确认启动命令是否带 `--data-dir`；有则使用指定目录，没有则使用上面的默认目录。Windows 可按 `Win+R` 输入 `%LOCALAPPDATA%\cc-haha-remote-gateway` 打开默认目录。
3. 推荐将**整个实例数据目录**重命名为备份目录（例如 `cc-haha-remote-gateway-backup-20260909`；如已存在请换名字），不要只删某个 `.secret` 文件。备份仍包含敏感认证数据，应妥善保管、不上传。
4. 按本教程重新执行 `admin-add` 和启动命令，使用与之前相同的数据路径；服务将创建一套全新的数据。重新登录、创建 Key，并在 cc-haha 中替换旧 Key。

目录内的 `gateway.sqlite3` 保存账号和密码哈希、Key 校验值等；`key.secret`、`session.secret`、`csrf.secret` 是服务端校验用秘密，不是账号密码。运行时还可能出现 `gateway.sqlite3-wal`、`gateway.sqlite3-shm`，应与数据库作为同一套数据处理。密码不能通过打开数据库恢复。确认不再需要备份后，你可自行删除那个**已确认的备份目录**；不要删除源码工程或整个实验室文件夹。若需恢复，先停服务，再完整恢复原数据目录；恢复旧备份也可能恢复旧 Key/会话的有效性。

新版源码服务还会在数据目录内创建 `gateway.runtime.lock`、`gateway.runtime.json`，操作中可能出现 `gateway.runtime.tmp` 和 `gateway.stop.json`，用于本地运行锁、启动配置与停止请求，不保存账号密码或接入 Key。不要在服务运行时手工删除这些文件；重置脚本已识别它们并检查运行锁，备份时与整个数据目录一起保留。

创建账户与启动服务必须使用**同一数据目录**。如果想用自定义目录，每条命令都显式传入同一个 `--data-dir`，且目录应位于源码目录之外，例如：

```powershell
.\start.cmd admin-add yefan --data-dir "G:\private_brain\实验室\gateway-my-data"
.\start.cmd server --data-dir "G:\private_brain\实验室\gateway-my-data"
```

| 现象 | 处理方法 |
| --- | --- |
| `start` 报系统找不到文件，或 `start.cmd` 无法识别 | 确认在项目目录，改用 `.\start.cmd`，不要省略 `.\`。 |
| 提示找不到 Python 或版本太旧 | 源码版需要 Python 3.11+；无 Python 的电脑应使用对应平台的完整原生包。 |
| 用户名已存在 | 不再执行 `admin-add`；用已有账号登录，它不是重置密码命令。 |
| 创建成功却登录失败 | 核对访问端口、用户名和数据目录，避免登录到之前的隔离验收实例。 |
| 端口已占用 | 不重复启动同一实例；如需独立实例，指定其他端口，并同步修改访问地址和 `--public-origin`。 |
| 手机打不开 | 核对实际 IP、同网互通、监听地址和防火墙；默认 `127.0.0.1` 只允许本机访问。 |

---

Python-first 的 cc-haha 远程网关与出站隧道客户端。0.1.0rc2 已完成 Windows 11 x64 / Ubuntu 24.04.1 x64 的内网实验验收，包括真实 H5 操作、桌面接入 UI、多用户/管理员、首次强制改密、随机密码重置、一次性可见 tunnel key、登录冷却、Session/CSRF 和 HTML 管理界面。源码模式要求 Python 3.11 或更高版本，唯一直接运行时依赖固定为 `aiohttp==3.14.3`，间接依赖使用带 SHA-256 的锁文件。

普通用户优先使用私有 Release 中的完整原生发行包，无需安装 Python。下方根目录启动脚本属于开发者源码模式；发行包里的同名脚本直接启动随包程序。详情见 [部署指南](docs/DEPLOYMENT.md) 与 [依赖安全记录](docs/DEPENDENCY-SECURITY.md)。

本工程使用普通 HTTP(S) 与 WebSocket 语义；内网实验可以显式使用 HTTP，公网部署必须使用 HTTPS/WSS。本项目不实现用于规避审计、DPI 或流量识别的自定义隐蔽协议。

隧道应用协议由本工程自行定义并实现，包括连接认证、请求编号、多路转发、分块、四槽累计信用流控、取消和错误处理。传输隐私由标准 TLS 保护；网关在内存中处理 H5 内容，属于受信任节点。真实会话操作、常驻重连、流式转发、真实前端断线恢复和桌面 UI 已验收。部署、备份和隐私边界见 [部署指南](docs/DEPLOYMENT.md)。

## Windows

启动网关：

```powershell
.\start.ps1
```

或：

```cmd
start.cmd
```

运行验证：

```powershell
.\verify.ps1
```

或：

```cmd
verify.cmd
```

启动器会自动创建仓库内的 `.venv`、安装固定依赖、将 `PYTHONPATH` 设置为 `src`，设置 `CC_HAHA_GATEWAY_DATA_DIR`，再调用 `python -m cc_haha_gateway`。未指定子命令时默认运行 `server`，因此现有启动脚本保持兼容。运行数据写入 `%LOCALAPPDATA%\cc-haha-remote-gateway`，不会写入仓库。

## Linux

```sh
./start.sh
./verify.sh
```

Linux 启动与验证脚本使用 `umask 077`。运行数据优先写入 `$XDG_DATA_HOME/cc-haha-remote-gateway`，未设置 `XDG_DATA_HOME` 时写入 `$HOME/.local/share/cc-haha-remote-gateway`。

## 最小 CLI 用法

源码模式先确保 `src` 在 `PYTHONPATH` 中，并设置运行数据目录：

```powershell
$env:PYTHONPATH = "src"
$env:CC_HAHA_GATEWAY_DATA_DIR = "$env:LOCALAPPDATA\cc-haha-remote-gateway"

# 默认无子命令等价于 server；也可显式写 server
python -m cc_haha_gateway server --host 127.0.0.1 --port 8080

# 首次在网关主机本地创建管理员；随机密码只显示一次
python -m cc_haha_gateway admin-add admin --generate-password

# 批量导入普通用户：UTF-8 文件每行一个用户名
# 密码由服务器随机生成，整批原子创建，成功后各显示一次
python -m cc_haha_gateway users-import .\users.txt

# 安全交互输入并确认密码（不支持命令行明文密码）
python -m cc_haha_gateway user-add alice

# 或生成只显示一次的随机临时密码
python -m cc_haha_gateway user-add alice --generate-password

# 为已有用户生成只显示一次的 tunnel access key
python -m cc_haha_gateway key-create alice --label laptop
```

启动服务后访问 `http://127.0.0.1:8080/gateway/`。管理员可以在页面创建用户和随机重置密码；普通用户用临时密码登录后必须先改密，然后可以创建、查看元数据和撤销自己的 tunnel key。密码、key、Session 和 CSRF 的服务端存储均不含明文。

## 内网地址与客户端骨架

互联网部署请使用受客户端信任的证书。例如在 `gateway.ini` 设置以下 HTTPS 配置（域名和证书路径必须替换为自己的值）；两个端口共用证书，网页填 `https://gateway.example:8443`，cc-haha 填 `https://gateway.example:8444`：

```ini
[web]
host = 0.0.0.0
port = 8443
public_origin = https://gateway.example:8443

[device]
enabled = true
host = 0.0.0.0
port = 8444
public_origin = https://gateway.example:8444

[security]
allow_insecure_http = false
tls_cert = certs/fullchain.pem
tls_key = certs/privkey.pem
```

相对证书路径以 INI 所在目录为准；文件中只写路径，不写私钥内容。仅按需要放行网页、设备两端口。restart 会先校验配置、证书及运行环境，并在请求停服前复核 INI；预检期间配置发生变化则拒绝停服。本次启动使用已校验的非秘密配置快照，因此停服期间继续编辑 INI 的内容留待下次 restart 生效。证书文件、端口占用等外部条件仍可能随后变化，无法承诺重启绝不失败。

监听地址与手机访问地址分开设置。例如服务器内网地址为 `192.168.1.20`：

```powershell
.\start.cmd server --single-port --host 0.0.0.0 --port 8080 --public-origin http://192.168.1.20:8080 --allow-insecure-http
```

这是旧单端口兼容示例；Linux 的等价入口是 `./start.sh server --single-port --host 0.0.0.0 --port 8080 --public-origin http://192.168.1.20:8080 --allow-insecure-http`。仅此模式下浏览器和客户端使用同一个公共地址。默认双端口请使用前面的 INI 示例。示例 IP 必须替换为实际地址；`0.0.0.0` 只是监听地址，不是手机应访问的地址。服务器严格验证 Host/Origin，不从转发头自动推导。

源码客户端入口为 `python -m cc_haha_tunnel --gateway ORIGIN --upstream http://127.0.0.1:PORT`。key 和本机专用 forwarder token 只能从 `CC_HAHA_TUNNEL_ACCESS_KEY`、`CC_HAHA_TUNNEL_FORWARDER_TOKEN` 环境变量或一行 UTF-8 JSON stdin（字段 `access_key` 和 `forwarder_token`）交付，不能放进命令行参数。桌面集成管理凭据和随包客户端；普通用户不需要手动配置 forwarder token，此命令用于开发验收。

HTTP 实验流量中的密码、key 和 H5 内容仍可能被同网段观察者读取；自研应用协议本身不提供加密。不要在不可信网络使用 HTTP。服务端原生 HTTPS 使用 `--tls-cert` 和 `--tls-key`，不需要另装反向代理；证书必须覆盖访问域名/IP，并受客户端信任。发行包验收状态不等于已部署到公网。

`users-import` 的文件只接受用户名，不接受密码列。这样账号清单本身不携带初始密码；所有随机初始密码只会在整批数据库事务成功后输出一次。请立即通过安全渠道交付，之后服务器无法恢复明文。

三个子命令都接受显式的 `--data-dir PATH`；该参数会覆盖 `CC_HAHA_GATEWAY_DATA_DIR`。查看完整参数：

```powershell
python -m cc_haha_gateway --help
python -m cc_haha_gateway user-add --help
```
