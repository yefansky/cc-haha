param([Parameter(Mandatory=$true)][string]$RunName)
$ErrorActionPreference = 'Stop'
if ($RunName -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid run name' }
$base = (Resolve-Path -LiteralPath 'G:\tmp\cc-haha-cu-bench-20261219').Path
$run = Join-Path $base $RunName
if (Test-Path -LiteralPath $run) { throw 'Run directory already exists' }
New-Item -ItemType Directory -Path $run | Out-Null
$env:TEMP=$run; $env:TMP=$run; $env:TMPDIR=$run
$typeRoot = Join-Path $base 'bun-types-1.3.14'
$configs = @('tsconfig-original.json', 'tsconfig-null.json')
$tsc = (Resolve-Path -LiteralPath 'desktop/node_modules/typescript/bin/tsc').Path
function Hash-Inputs {
  $paths = @(rg --files src desktop/sidecars stubs) + @('tsconfig.json','package.json','bun.lock','scripts/computer-use-bench/typecheck-frozen.ps1')
  $out = @{}
  foreach ($p in ($paths | Sort-Object -Unique)) { if (Test-Path -LiteralPath $p -PathType Leaf) { $out[$p] = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() } }
  foreach ($p in @(Get-ChildItem -LiteralPath (Join-Path $typeRoot 'types') -File -Recurse)) { $out[$p.FullName] = (Get-FileHash -LiteralPath $p.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
  foreach ($p in $configs) { $file = Join-Path $typeRoot $p; $out[$file] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }
  return $out
}
$before = Hash-Inputs
$before | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $run 'before.json')
$results = @()
foreach ($name in $configs) {
  $config = Join-Path $typeRoot $name
  $out = Join-Path $run ($name + '.diagnostics.txt')
  & node $tsc --project $config --pretty false *> $out
  $code = $LASTEXITCODE
  $lines = @(Get-Content -Encoding utf8 -LiteralPath $out)
  $target = @($lines | Where-Object { $_ -match '^src[\\/]utils[\\/]computerUse[\\/]' })
  $results += @{ config=$name; exitCode=$code; allDiagnosticLines=$lines.Count; targetDiagnosticLines=$target.Count; targetDiagnostics=$target }
}
$after = Hash-Inputs
$after | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $run 'after.json')
$changed = @($before.Keys | Where-Object { -not $after.ContainsKey($_) -or $before[$_] -ne $after[$_] }) + @($after.Keys | Where-Object { -not $before.ContainsKey($_) })
$summary = @{ sourceStable=($changed.Count -eq 0); changed=$changed; results=$results }
$summary | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $run 'summary.json')
$summary | ConvertTo-Json -Depth 8
if ($changed.Count -gt 0) { throw 'Inputs changed; typecheck evidence invalid' }
