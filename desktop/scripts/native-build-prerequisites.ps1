# Validate paths only: do not launch tools, install toolchains or fetch crates.
$ErrorActionPreference = 'Stop'
$toolNames = @('CC_HAHA_NATIVE_CARGO', 'RUSTC', 'RUSTDOC')
$dirNames = @('CARGO_HOME', 'CARGO_TARGET_DIR', 'TEMP', 'TMP')
foreach ($name in ($toolNames + $dirNames)) {
  $value = [Environment]::GetEnvironmentVariable($name, 'Process')
  if ([string]::IsNullOrWhiteSpace($value) -or -not [IO.Path]::IsPathRooted($value)) {
    throw "[native-build] $name must be set to an absolute path. Supply installed real cargo/rustc/rustdoc executables and explicit existing cache, target and temporary directories; pre-fetch locked dependencies separately before the offline build. No dependencies are downloaded automatically."
  }
  $kind = if ($name -in $toolNames) { 'Leaf' } else { 'Container' }
  if (-not (Test-Path -LiteralPath $value -PathType $kind)) {
    throw "[native-build] $name must point to an existing $kind path: $value. Pre-fetch locked dependencies separately into CARGO_HOME before the offline build."
  }
}
