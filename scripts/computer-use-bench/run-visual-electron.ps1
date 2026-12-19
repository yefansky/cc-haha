param([Parameter(Mandatory=$true)][string]$RunName)
$ErrorActionPreference='Stop'
if ($RunName -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid run name' }
$base='G:\tmp\cc-haha-cu-bench-20261219'
$run=Join-Path (Resolve-Path -LiteralPath $base).Path $RunName
if (Test-Path -LiteralPath $run) { throw 'Run directory already exists' }
New-Item -ItemType Directory -Path $run | Out-Null
$env:TEMP=$run; $env:TMP=$run; $env:BUN_INSTALL_CACHE_DIR=Join-Path $run 'bun-cache'
try {
  bun build scripts/computer-use-bench/visual-canvas-page.ts --target=browser --outfile "$run\web-bundle.js"
  if ($LASTEXITCODE -ne 0) { throw "Build failed: $LASTEXITCODE" }
  $exe=(Resolve-Path 'desktop/node_modules/electron/dist/electron.exe').Path
  $fixture=(Resolve-Path 'scripts/computer-use-bench/visual-electron-fixture.cjs').Path
  $proc=Start-Process -FilePath $exe -ArgumentList @($fixture,$run) -WindowStyle Hidden -Wait -PassThru
  if ($proc.ExitCode -ne 0) { throw "Fixture failed: $($proc.ExitCode); see $run" }
  Get-Content -Raw -Encoding UTF8 (Join-Path $run 'result.json')
} finally {
  foreach($name in @('user','session','cache','temp')) {
    $target=Join-Path $run $name
    if(Test-Path -LiteralPath $target) {
      $resolved=(Resolve-Path -LiteralPath $target).Path
      if(-not $resolved.StartsWith($run+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid cleanup path' }
      Remove-Item -LiteralPath $resolved -Recurse -Force
    }
  }
}
