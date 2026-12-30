# cc-haha 安卓网桥 APP

系统 WebView 浏览器壳，复用线上网桥与H5页面，不重写页面、不运行服务端。
默认地址 `https://111.230.136.237:8081`，Android 8.0及以上，APK兼容所有CPU架构。

## 工作机入口

连接 Code Agent Bridge 0.2.7 或更高版本后，管理页按电脑竖排显示已接入的工具。进入 Cursor 保留原选机表单，进入 Codex 打开独立的只读会话列表。Seasun-Codex 和 Codex 使用同一位置，由工作机识别当前版本。未接入的工具不占位置。旧版 Cursor 服务经身份确认后保留原入口。

## 使用

安装 APK 后点 cc-haha，首次进入设备管理（未登录时进入网桥登录页）。首次登录填账号和密码，保留页面的“记住本机登录”。成功后本机加密保存账号密码，网桥会话有效时下次直接进入；会话失效时自动填入登录表单，点登录即可，仍服从服务器的过期和撤销规则。

重开 App 会先显示最近打开的会话和阅读位置，再后台同步该工作机上的消息。有新消息时可以从原位置向下继续读。正在看的缓存产物会留在前台，主动返回后才显示实时会话。工作机离线或会话已删除时仍可滚动查看缓存。顶部“缓存”保留最近 50 条，并标明工作机。

在支持附件下载的工作机上，点会话附件的“下载”即可使用当前登录保存文件。Android 10 及以上直接保存到系统“下载”目录，Android 8、9 使用系统文件选择器。MP4 分段写入，下载时可在顶部取消。请保持在当前设备页直到保存完成，切换设备、退出账号或刷新页面会中止下载。无需额外存储权限。

顶部“管理页”返回设备列表，可以重新进入原工作机或切换电脑。退出账号会调用原网桥的退出表单，并清除本机保存的密码和会话缓存。缓存续读需要工作机端 H5 和安卓 App 都包含这项功能。 Android返回手势或返回键先关闭网页最上层的弹窗、抽屉或返回当前页面；没有可关闭的界面时才回到同一设备内的网页历史，设备首页不会被强制送回管理页或缩到后台。旧网页中的工作台返回按钮也可由手势触发；完整的逐层返回需要更新网页端。

账号密码由AndroidKeyStore生成的不可导出密钥以AES-GCM加密，仅存应用私有目录，禁止系统备份；卸载/清数据会清除。没有通用JavascriptInterface，只向固定网桥来源的主框架暴露受限消息接口；不会忽略TLS证书错误。外链交给系统浏览器。

## 本地打包

1. 安装JDK 17+（已验证环境在验收记录中）、Android命令行工具；SDK安装 `platform-tools`、`platforms;android-35`、`build-tools;35.0.0`。SDK、Gradle、下载和模拟器缓存放非系统盘。
2. 在本目录运行 `./gradlew --no-daemon assembleDebug lint`，Windows使用 `gradlew.bat`。
3. Windows可运行 `./scripts/build.ps1 -SdkRoot G:/tmp/cc-haha-android/sdk`，脚本显式把缓存、临时和安卓用户目录放G盘。
4. APK路径：`app/build/outputs/apk/debug/app-debug.apk`。安装：`adb install -r <APK>`。

Gradle Wrapper固定8.10.2、安卓构建插件固定8.7.3，WebKit固定1.12.1。运行不需要安装Java/SDK，只需要系统WebView。旧WebView不支持来源受限消息时提示更新，原网桥Cookie登录仍可用。

## GitHub自动打包和应用内更新

只有main提交包含 `mobile-app/**` 变更才自动打包发布；桌面、网桥、仓库文档或工作流文件单独变化均不触发手机版更新。可显式手动运行Android APK工作流。

每次成功构建使用原固定签名发布 `android-v1.0.<构建号>` Release，附件包括 `cc-haha-android.apk`、`SHA256SUMS.txt`、`android-update.json`，同时保留Actions产物。签名配置缺失即构建失败，禁止将测试签名包发布为应用更新。

APP启动每天至多后台检查一次，也可在顶部更多菜单选择“检查更新（当前版本）”。有新版时选择“下载安装”，查看进度；首次由系统要求允许cc-haha安装应用，授权返回后继续打开系统安装确认。可以取消检查提示、取消下载、取消安装。更新覆盖安装保留应用数据；安卓要求本人确认，不能静默安装。

安卓固定发现入口为[android-latest](https://github.com/yefansky/cc-haha/releases/tag/android-latest)，仅维护安卓更新清单，清单指向具体版本的APK。桌面版的GitHub Latest保持原样，应用不会读取或下载桌面安装包。下载使用HTTPS，验证长度、SHA-256、包名、新版本号及当前签名；失败不启动安装。APK放私有缓存，FileProvider仅授权安装器读取更新子目录，不申请存储权限。

## 本地模拟器验收

测试使用真实 `bridge` 网桥服务端和全新隔离账号，不连生产账号；只在debug构建接受 `-PtestGatewayOrigin=http://127.0.0.1:18765`，生成包名 `.testgateway` 并通过 `adb reverse tcp:18765 tcp:18765` 接入。release固定线上HTTPS，不读取测试地址。

运行 `python scripts/emulator_smoke.py --help` 查看测试流程。测试日志不能记录密码/Cookie/页面正文；截图仅使用测试数据。上线APK另单独核验线上登录页、证书与布局。

### 固定发布签名

正式包构建：`./scripts/build.ps1 -SdkRoot <SDK目录> -Release -SigningConfig <本机私有签名JSON>`。JSON字段为 `keystore`（密钥文件绝对路径）、`storePassword`、`alias`、`keyPassword`；不要提交密钥或该JSON，也不要把值写到命令行/日志。没有密钥时先用JDK的 `keytool -genkeypair -keyalg RSA -keysize 3072 -validity 10000 -storetype PKCS12 -alias cc-haha -keystore <非系统盘私有目录>/cc-haha-release.p12` 交互生成，并保管好备份。

GitHub加密Secrets配置四项：`ANDROID_KEYSTORE_BASE64`（密钥文件原始字节的Base64）、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。四项对应同一固定密钥；工作流在临时目录还原后打release APK。任一签名信息错误会构建失败，不回退到其他签名。正式发布工作流要求全部签名配置齐备，未配置时失败；本地仍可独立构建debug测试包。

复测顺序：运行 `scripts/emulator.ps1` 启动模拟器；构建测试包 `gradlew.bat assembleDebug -PtestGatewayOrigin=http://127.0.0.1:18765`；`adb install -r app/build/outputs/apk/debug/app-debug.apk`；Python环境安装桥的依赖和 `websocket-client` 后运行 `python scripts/emulator_smoke.py --adb <adb绝对路径> --output <G盘隔离证据目录>`。该测试使用原始bridge服务端、独立账号、两台隧道测试上游，自动验证15项，不使用生产账号。再构建正式包并 `adb install -r app/build/outputs/apk/release/app-release.apk` 核验线上登录页；两个包名不同，不相互覆盖。

官方技术依据：[安卓构建插件8.7兼容表](https://developer.android.com/build/releases/agp-8-7-0-release-notes)、[来源受限WebView消息接口与WebKit版本](https://developer.android.com/jetpack/androidx/releases/webkit)、[SDK和模拟器目录环境变量](https://developer.android.com/tools/variables)。

### 更新回归

- `python -m unittest discover -s tests -v`：目录触发、独立安卓发布、发布顺序与旧构建防回退。
- `gradlew.bat connectedDebugAndroidTest -PtestGatewayOrigin=http://127.0.0.1:18765`：在独立测试包执行更新来源、元数据和FileProvider授权边界。
- 更新UI故障场景可在debug测试包追加 `-PtestUpdateRelease=true`，只连接本机 `127.0.0.1:18766` 的测试Release；release固定GitHub入口，不能被此参数覆盖。
- 真实更新验收从低版本启动“检查更新”→Release清单→签名/哈希校验→来源权限→系统安装。原H5和账号流程继续用既有emulator_smoke.py回归。
