# cc-haha 安卓网桥 APP

系统 WebView 浏览器壳，复用线上网桥与H5页面，不重写页面、不运行服务端。
默认地址 `https://111.230.136.237:8081`，Android 8.0及以上，APK兼容所有CPU架构。

## 使用

安装APK后点cc-haha，自动进入设备管理（未登录由网桥进入登录页）。首次登录填账号和密码，保留页面的“记住本机登录”。成功后本机加密保存账号密码，网桥会话有效时下次直接进入；会话失效时自动填入登录表单，点登录即可，仍服从服务器的过期和撤销规则。

顶部“管理页”返回设备列表以切换电脑；更多菜单提供刷新、退出并切换账号、清除保存密码。退出会调用原网桥的退出表单并清除本机保存密码。Android返回键回到上页。

账号密码由AndroidKeyStore生成的不可导出密钥以AES-GCM加密，仅存应用私有目录，禁止系统备份；卸载/清数据会清除。没有通用JavascriptInterface，只向固定网桥来源的主框架暴露受限消息接口；不会忽略TLS证书错误。外链交给系统浏览器。

## 本地打包

1. 安装JDK 17+（已验证环境在验收记录中）、Android命令行工具；SDK安装 `platform-tools`、`platforms;android-35`、`build-tools;35.0.0`。SDK、Gradle、下载和模拟器缓存放非系统盘。
2. 在本目录运行 `./gradlew --no-daemon assembleDebug lint`，Windows使用 `gradlew.bat`。
3. Windows可运行 `./scripts/build.ps1 -SdkRoot G:/tmp/cc-haha-android/sdk`，脚本显式把缓存、临时和安卓用户目录放G盘。
4. APK路径：`app/build/outputs/apk/debug/app-debug.apk`。安装：`adb install -r <APK>`。

Gradle Wrapper固定8.10.2、安卓构建插件固定8.7.3，WebKit固定1.12.1。运行不需要安装Java/SDK，只需要系统WebView。旧WebView不支持来源受限消息时提示更新，原网桥Cookie登录仍可用。

## GitHub自动打包

见根目录 `.github/workflows/android-apk.yml`。main上 `mobile-app/**` 或该工作流变化自动运行，也可手动触发。下载Actions的 `cc-haha-android-<run>` 产物，内有可安装APK与SHA-256。不改变桌面端版本号。

默认产出测试签名APK，可直接侧载。CI缺少统一发布签名时，每轮签名可能变化，跨轮安装可能需卸载；长期分发应配置仓库发布签名后使用统一签名的release APK。签名材料不得提交Git。

## 本地模拟器验收

测试使用真实 `bridge` 网桥服务端和全新隔离账号，不连生产账号；只在debug构建接受 `-PtestGatewayOrigin=http://127.0.0.1:18765`，生成包名 `.testgateway` 并通过 `adb reverse tcp:18765 tcp:18765` 接入。release固定线上HTTPS，不读取测试地址。

运行 `python scripts/emulator_smoke.py --help` 查看测试流程。测试日志不能记录密码/Cookie/页面正文；截图仅使用测试数据。上线APK另单独核验线上登录页、证书与布局。

### 固定发布签名

正式包构建：`./scripts/build.ps1 -SdkRoot <SDK目录> -Release -SigningConfig <本机私有签名JSON>`。JSON字段为 `keystore`（密钥文件绝对路径）、`storePassword`、`alias`、`keyPassword`；不要提交密钥或该JSON，也不要把值写到命令行/日志。没有密钥时先用JDK的 `keytool -genkeypair -keyalg RSA -keysize 3072 -validity 10000 -storetype PKCS12 -alias cc-haha -keystore <非系统盘私有目录>/cc-haha-release.p12` 交互生成，并保管好备份。

GitHub加密Secrets配置四项：`ANDROID_KEYSTORE_BASE64`（密钥文件原始字节的Base64）、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。四项对应同一固定密钥；工作流在临时目录还原后打release APK。任一签名信息错误会构建失败，不回退到其他签名。未配置密钥时才输出debug测试包。

复测顺序：运行 `scripts/emulator.ps1` 启动模拟器；构建测试包 `gradlew.bat assembleDebug -PtestGatewayOrigin=http://127.0.0.1:18765`；`adb install -r app/build/outputs/apk/debug/app-debug.apk`；Python环境安装桥的依赖和 `websocket-client` 后运行 `python scripts/emulator_smoke.py --adb <adb绝对路径> --output <G盘隔离证据目录>`。该测试使用原始bridge服务端、独立账号、两台隧道测试上游，自动验证15项，不使用生产账号。再构建正式包并 `adb install -r app/build/outputs/apk/release/app-release.apk` 核验线上登录页；两个包名不同，不相互覆盖。

官方技术依据：[安卓构建插件8.7兼容表](https://developer.android.com/build/releases/agp-8-7-0-release-notes)、[来源受限WebView消息接口与WebKit版本](https://developer.android.com/jetpack/androidx/releases/webkit)、[SDK和模拟器目录环境变量](https://developer.android.com/tools/variables)。
