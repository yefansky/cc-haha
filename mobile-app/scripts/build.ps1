param(
    [string]$SdkRoot = $env:ANDROID_HOME,
    [string]$CacheRoot = 'G:\tmp\cc-haha-android',
    [string]$SigningConfig,
    [switch]$Release
)
$ErrorActionPreference = 'Stop'
if (-not $SdkRoot -or -not (Test-Path -LiteralPath $SdkRoot)) { throw '请传入已安装的 Android SDK 路径：-SdkRoot <路径>' }
$env:ANDROID_HOME = (Resolve-Path -LiteralPath $SdkRoot).Path
$env:ANDROID_USER_HOME = Join-Path $CacheRoot 'android-home'
$env:GRADLE_USER_HOME = Join-Path $CacheRoot 'gradle-home'
$env:TEMP = Join-Path $CacheRoot 'temp'
$env:TMP = $env:TEMP
New-Item -ItemType Directory -Force $env:TEMP, $env:ANDROID_USER_HOME, $env:GRADLE_USER_HOME | Out-Null
$env:JAVA_TOOL_OPTIONS = "-Djava.io.tmpdir=$($env:TEMP) -Duser.home=$(Join-Path $CacheRoot 'home')"
if ($SigningConfig) {
    $signing = Get-Content -Raw -LiteralPath $SigningConfig | ConvertFrom-Json
    $env:ANDROID_KEYSTORE = $signing.keystore
    $env:ANDROID_KEYSTORE_PASSWORD = $signing.storePassword
    $env:ANDROID_KEY_ALIAS = $signing.alias
    $env:ANDROID_KEY_PASSWORD = $signing.keyPassword
}
if ($Release -and (-not $env:ANDROID_KEYSTORE -or -not $env:ANDROID_KEYSTORE_PASSWORD -or -not $env:ANDROID_KEY_ALIAS -or -not $env:ANDROID_KEY_PASSWORD)) {
    throw '正式签名包需要 -SigningConfig 本机私有JSON，或四个 ANDROID_KEYSTORE/ANDROID_KEYSTORE_PASSWORD/ANDROID_KEY_ALIAS/ANDROID_KEY_PASSWORD 环境变量。签名材料不得提交Git。'
}
$task = if ($Release) { 'assembleRelease' } else { 'assembleDebug' }
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    & .\gradlew.bat --no-daemon $task lint
    if ($LASTEXITCODE -ne 0) { throw "打包失败，退出码 $LASTEXITCODE" }
} finally { Pop-Location }
