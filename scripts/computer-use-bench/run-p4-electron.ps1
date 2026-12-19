param([Parameter(Mandatory=$true)][string]$RunName,[Parameter(Mandatory=$true)][string]$FreezeManifest)
$ErrorActionPreference='Stop'
if ($RunName -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid run name' }
$base='G:\tmp\cc-haha-cu-bench-20261219'
$baseReal=(Resolve-Path -LiteralPath $base).Path
$manifestReal=(Resolve-Path -LiteralPath $FreezeManifest).Path
if(-not $manifestReal.StartsWith($baseReal+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Manifest outside task root'}
$freeze=Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestReal | ConvertFrom-Json -AsHashtable
$keys=@('src/utils/computerUse/recipes/runtime.ts','src/utils/computerUse/recipes/snapshot.ts','src/utils/computerUse/recipes/validate.ts','src/utils/computerUse/recipes/schema.ts','src/utils/computerUse/recipes/protection.ts','src/utils/computerUse/recipes/repair/discover.ts','src/utils/computerUse/recipes/repair/engine.ts','src/utils/computerUse/recipes/repair/variant.ts','src/utils/computerUse/recipes/repair/orchestrate.ts','src/utils/computerUse/recipes/repair/replan.ts')
function Test-Frozen {foreach($key in $keys){if(-not $freeze.ContainsKey($key) -or (Get-FileHash -LiteralPath $key -Algorithm SHA256).Hash.ToLowerInvariant() -ne $freeze[$key]){throw "Frozen input changed: $key"}}}
Test-Frozen
$run=Join-Path $baseReal $RunName
if(Test-Path -LiteralPath $run){throw 'Run directory already exists'}
New-Item -ItemType Directory -Path $run | Out-Null
$testFiles=@('scripts/computer-use-bench/run-p4-electron.ps1','scripts/computer-use-bench/p4-electron-page.ts','scripts/computer-use-bench/p4-electron-fixture.cjs','src/utils/computerUse/recipes/web/host.ts','src/utils/computerUse/recipes/web/observer.ts')
$testHashes=@{};foreach($f in $testFiles){$testHashes[$f]=(Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash}
$testHashes | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $run 'test-hashes.json')
$env:TEMP=$run;$env:TMP=$run;$env:BUN_INSTALL_CACHE_DIR=Join-Path $run 'bun-cache'
try {
 bun build scripts/computer-use-bench/p4-electron-page.ts --target=browser --outfile "$run\web-bundle.js"
 if($LASTEXITCODE -ne 0){throw 'Build failed'}
 Test-Frozen
 $exe=(Resolve-Path 'desktop/node_modules/electron/dist/electron.exe').Path
 $fixture=(Resolve-Path 'scripts/computer-use-bench/p4-electron-fixture.cjs').Path
 $proc=Start-Process -FilePath $exe -ArgumentList @($fixture,$run) -WindowStyle Hidden -Wait -PassThru
 Test-Frozen
 foreach($f in $testFiles){if((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash -ne $testHashes[$f]){throw "Test input changed: $f"}}
 if($proc.ExitCode -ne 0){throw "Fixture failed: $($proc.ExitCode); see $run"}
 Get-Content -Raw -Encoding UTF8 (Join-Path $run 'result.json')
} finally {
 foreach($name in @('user','session','cache','temp')){$target=Join-Path $run $name;if(Test-Path -LiteralPath $target){$resolved=(Resolve-Path -LiteralPath $target).Path;if(-not $resolved.StartsWith($run+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid cleanup path'};Remove-Item -LiteralPath $resolved -Recurse -Force}}
}
