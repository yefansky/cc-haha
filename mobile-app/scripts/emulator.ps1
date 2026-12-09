param([string]$CacheRoot = 'G:\tmp\cc-haha-android', [switch]$Show)
$ErrorActionPreference = 'Stop'
$env:ANDROID_HOME = Join-Path $CacheRoot 'sdk'
$env:ANDROID_USER_HOME = Join-Path $CacheRoot 'android-home'
$env:ANDROID_EMULATOR_HOME = Join-Path $CacheRoot 'emulator-home'
$env:ANDROID_EMULATOR_DISCOVERY_DIR = Join-Path $CacheRoot 'emulator-discovery'
$env:ANDROID_TMP = Join-Path $CacheRoot 'emulator-temp'
$env:ANDROID_AVD_HOME = Join-Path $CacheRoot 'avd'
$env:GRADLE_USER_HOME = Join-Path $CacheRoot 'gradle-home'
$env:TEMP = Join-Path $CacheRoot 'temp'; $env:TMP = $env:TEMP
$env:JAVA_TOOL_OPTIONS = "-Djava.io.tmpdir=$($env:TEMP) -Duser.home=$(Join-Path $CacheRoot 'home')"
New-Item -ItemType Directory -Force $env:TEMP, $env:ANDROID_USER_HOME, $env:ANDROID_AVD_HOME, $env:ANDROID_EMULATOR_HOME, $env:ANDROID_TMP, $env:ANDROID_EMULATOR_DISCOVERY_DIR | Out-Null
$sdkmanager = Join-Path $env:ANDROID_HOME 'cmdline-tools/latest/bin/sdkmanager.bat'
& $sdkmanager --sdk_root=$env:ANDROID_HOME 'platform-tools' 'platforms;android-35' 'build-tools;35.0.0' 'emulator' 'system-images;android-30;default;x86_64'
if ($LASTEXITCODE -ne 0) { throw 'SDK组件安装失败' }
$avdmanager = Join-Path $env:ANDROID_HOME 'cmdline-tools/latest/bin/avdmanager.bat'
if (-not (Test-Path (Join-Path $env:ANDROID_AVD_HOME 'cc-haha-test.ini'))) {
    'no' | & $avdmanager create avd --name cc-haha-test --package 'system-images;android-30;default;x86_64' --device pixel_2
    if ($LASTEXITCODE -ne 0) { throw '模拟器创建失败' }
}
$arguments = @('-avd','cc-haha-test','-no-snapshot','-no-boot-anim','-no-audio','-gpu','swiftshader_indirect')
if (-not $Show) { $arguments += '-no-window' }
$emulatorLocalData = Join-Path $CacheRoot 'emulator-localappdata'
New-Item -ItemType Directory -Force $emulatorLocalData | Out-Null
Start-Process -Environment @{ LOCALAPPDATA = $emulatorLocalData } -FilePath (Join-Path $env:ANDROID_HOME 'emulator/emulator.exe') -ArgumentList $arguments -WindowStyle Hidden -RedirectStandardOutput (Join-Path $CacheRoot 'emulator.log') -RedirectStandardError (Join-Path $CacheRoot 'emulator-error.log')
Write-Output '模拟器已启动。用 adb wait-for-device，待 sys.boot_completed=1 后安装APK；验证完使用 adb emu kill 关闭。'
