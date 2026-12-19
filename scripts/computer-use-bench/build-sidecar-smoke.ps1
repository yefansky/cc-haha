param([Parameter(Mandatory=$true)][string]$RunName)
$ErrorActionPreference='Stop'
if($RunName -notmatch '^[a-zA-Z0-9_-]+$'){throw 'Invalid run name'}
$base=(Resolve-Path -LiteralPath 'G:\tmp\cc-haha-cu-bench-20261219').Path
$run=Join-Path $base $RunName
if(Test-Path -LiteralPath $run){throw 'Run directory already exists'}
New-Item -ItemType Directory -Path $run | Out-Null
$env:TEMP=$run;$env:TMP=$run;$env:TMPDIR=$run;$env:BUN_INSTALL_CACHE_DIR=Join-Path $run 'bun-cache'
$env:CLAUDE_CONFIG_DIR=Join-Path $run 'config';$env:USERPROFILE=Join-Path $run 'profile'
$bun='C:\Users\yefan1\AppData\Roaming\npm\node_modules\bun\bin\bun.exe'
if(-not (Test-Path -LiteralPath $bun)){throw 'Installed Bun not found'}
function Hash-Inputs {
 $paths=@(rg --files src desktop/sidecars stubs) + @('preload.ts','tsconfig.json','package.json','bun.lock','desktop/scripts/build-sidecars.ts','desktop/package.json','scripts/computer-use-bench/build-sidecar-smoke.ps1')
 $result=@{};foreach($p in ($paths | Sort-Object -Unique)){if(Test-Path -LiteralPath $p -PathType Leaf){$result[$p]=(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}}
 return $result
}
$before=Hash-Inputs
$before | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $run 'input-hashes-before.json')
$external=@('@opentelemetry/exporter-trace-otlp-grpc','@opentelemetry/exporter-trace-otlp-http','@opentelemetry/exporter-trace-otlp-proto','@opentelemetry/exporter-logs-otlp-grpc','@opentelemetry/exporter-logs-otlp-http','@opentelemetry/exporter-logs-otlp-proto','@opentelemetry/exporter-metrics-otlp-grpc','@opentelemetry/exporter-metrics-otlp-http','@opentelemetry/exporter-metrics-otlp-proto','@opentelemetry/exporter-prometheus','@aws-sdk/client-bedrock','@aws-sdk/client-sts','@anthropic-ai/bedrock-sdk','@anthropic-ai/foundry-sdk','@anthropic-ai/vertex-sdk','@azure/identity','@anthropic-ai/mcpb','fflate','sharp','react-devtools-core','@whiskeysockets/baileys','dingtalk-stream','@larksuiteoapi/node-sdk','grammy')
$arguments=@('--no-install','--no-env-file','build','desktop/sidecars/claude-sidecar.ts','--compile','--feature=TRANSCRIPT_CLASSIFIER','--minify','--compile-autoload-tsconfig','--compile-autoload-package-json','--no-compile-autoload-dotenv','--no-compile-autoload-bunfig',"--compile-executable-path=$bun","--outfile=$run\claude-sidecar.exe","--metafile=$run\metafile.json",'--windows-hide-console','--windows-title=Claude Code Sidecar','--windows-publisher=Claude Code','--windows-description=Claude Code Sidecar')
foreach($item in $external){$arguments+=@('--external',$item)}
& $bun @arguments 2>&1 | Tee-Object -FilePath (Join-Path $run 'build.log')
$buildExit=$LASTEXITCODE
$after=Hash-Inputs
$after | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 (Join-Path $run 'input-hashes-after.json')
$changed=@($before.Keys | Where-Object { -not $after.ContainsKey($_) -or $before[$_] -ne $after[$_] }) + @($after.Keys | Where-Object { -not $before.ContainsKey($_) })
if($buildExit -ne 0 -or $changed.Count -gt 0){throw "Build failed or inputs changed ($($changed.Count)); inspect $run"}
$graph=Get-Content -Raw -Encoding UTF8 (Join-Path $run 'metafile.json')
$required=@('src/entrypoints/cli.tsx','src/utils/computerUse/mcpServer.ts','src/utils/computerUse/wrapper.tsx','src/utils/computerUse/planHost.ts','src/utils/computerUse/recipes/runtime.ts','src/utils/computerUse/recipes/library/index.ts')
foreach($path in $required){if(-not $graph.Contains($path)){throw "Build graph missing $path"}}
"sidecar_sha256=$((Get-FileHash -Algorithm SHA256 (Join-Path $run 'claude-sidecar.exe')).Hash.ToLowerInvariant())"
"inputs=$($before.Count); graph modules verified; compiled executable not run; full installer not built"
