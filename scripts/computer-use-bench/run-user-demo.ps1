param([string]$PlanPath,[string]$EvidenceRoot='G:\tmp\cc-haha-cu-bench-20261219')
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -lt 7){throw '需要 PowerShell 7，请使用 pwsh -NoProfile -File 运行'}
$repo=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$caller=(Get-Location).Path
$defaultPlans=@((Join-Path $PSScriptRoot 'user-demo/跳过前三步.json'),(Join-Path $PSScriptRoot 'user-demo/执行全部步骤.json'),(Join-Path $PSScriptRoot 'user-demo/重复键反例.json'))
if($PlanPath){$candidate=if([IO.Path]::IsPathRooted($PlanPath)){$PlanPath}else{Join-Path $caller $PlanPath};$plans=@((Resolve-Path -LiteralPath $candidate).Path)}else{$plans=@($defaultPlans | ForEach-Object {(Resolve-Path -LiteralPath $_).Path})}
$base=[IO.Path]::GetFullPath($EvidenceRoot)
if(-not $base.StartsWith('G:\tmp\',[StringComparison]::OrdinalIgnoreCase)){throw '证据目录必须位于 G:\tmp 下'}
New-Item -ItemType Directory -Path $base -Force | Out-Null
$baseReal=(Resolve-Path -LiteralPath $base).Path
$electron=Join-Path $repo 'desktop/node_modules/electron/dist/electron.exe'
$fixture=Join-Path $PSScriptRoot 'user-demo-electron.cjs'
if(-not (Test-Path -LiteralPath $electron)){throw '未找到仓库现有 Electron，未下载依赖'}
$run=Join-Path $baseReal ('user-demo-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run -ErrorAction Stop | Out-Null
$resolvedRun=(Resolve-Path -LiteralPath $run).Path
if(-not $resolvedRun.StartsWith($baseReal+'\',[StringComparison]::OrdinalIgnoreCase)){throw '临时目录越界'}
function Quote-Arg([string]$value){return '"'+$value+'"'}
function Invoke-OwnedProcess([string]$file,[string[]]$arguments,[int]$timeout,[string]$output,[string]$error){
 $process=Start-Process -FilePath $file -ArgumentList ($arguments | ForEach-Object {Quote-Arg $_}) -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $output -RedirectStandardError $error -PassThru
 if(-not $process.WaitForExit($timeout)){$process.Kill($true);$process.WaitForExit();throw '自有示例进程超时，已停止进程树'}
 if($process.ExitCode -ne 0){throw "自有示例退出码 $($process.ExitCode)，请查看 $error"}
}
$environmentNames=@('USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','TMPDIR','BUN_INSTALL_CACHE_DIR','CLAUDE_CONFIG_DIR')
$environmentBefore=@{};foreach($name in $environmentNames){$environmentBefore[$name]=[Environment]::GetEnvironmentVariable($name,'Process')}
try {
 $env:USERPROFILE=Join-Path $resolvedRun 'profile';$env:APPDATA=Join-Path $resolvedRun 'appdata';$env:LOCALAPPDATA=Join-Path $resolvedRun 'localappdata'
 $env:TEMP=$resolvedRun;$env:TMP=$resolvedRun;$env:TMPDIR=$resolvedRun;$env:BUN_INSTALL_CACHE_DIR=Join-Path $resolvedRun 'bun-cache';$env:CLAUDE_CONFIG_DIR=Join-Path $resolvedRun 'config'
 $bunConfig=Join-Path $resolvedRun 'bunfig.toml';Set-Content -Encoding utf8 -LiteralPath $bunConfig -Value ''
 $bunOutput=& bun --no-install --no-env-file "--config=$bunConfig" -e 'console.log(process.execPath)'
 if($LASTEXITCODE -ne 0 -or -not $bunOutput){throw '未找到本机 Bun'}
 $bun=($bunOutput | Select-Object -First 1).Trim()
 if(-not (Test-Path -LiteralPath $bun)){throw '未找到本机 Bun'}
 $summaries=@();$bundleHash=$null
 $fixed=@{};foreach($f in @($fixture,(Join-Path $PSScriptRoot 'user-demo-preload.cjs'))){$fixed[$f]=(Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash}
 for($i=0;$i -lt $plans.Count;$i++){
  $item=Get-Item -LiteralPath $plans[$i];if($item.PSIsContainer -or $item.Length -gt 262144){throw '计划必须是 262144 字节以内的文件'}
  $case=Join-Path $resolvedRun ("case-$i");New-Item -ItemType Directory -Path $case | Out-Null
  $env:TEMP=$case;$env:TMP=$case;$env:TMPDIR=$case;$env:BUN_INSTALL_CACHE_DIR=Join-Path $case 'bun-cache'
  $inputCopy=Join-Path $case 'plan.json';Copy-Item -LiteralPath $item.FullName -Destination $inputCopy
  $hash=(Get-FileHash -Algorithm SHA256 -LiteralPath $inputCopy).Hash.ToLowerInvariant()
  try {
   Invoke-OwnedProcess $bun @('--no-install','--no-env-file',"--config=$bunConfig",'build',(Join-Path $PSScriptRoot 'user-demo-page.ts'),'--target=browser',"--outfile=$case\web-bundle.js") 60000 (Join-Path $case 'build-out.txt') (Join-Path $case 'build-err.txt')
   $currentBundle=(Get-FileHash -LiteralPath (Join-Path $case 'web-bundle.js') -Algorithm SHA256).Hash
   if($bundleHash -and $currentBundle -ne $bundleHash){throw '三轮执行器构建不一致，已停止'}
   $bundleHash=$currentBundle
   foreach($f in $fixed.Keys){if((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash -ne $fixed[$f]){throw '固定页面宿主文件发生变化'}}
   Invoke-OwnedProcess $electron @($fixture,$case) 30000 (Join-Path $case 'process-out.txt') (Join-Path $case 'process-err.txt')
   $outer=Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $case 'result.json') | ConvertFrom-Json
   $inner=$outer.report | ConvertFrom-Json
   if($outer.blocked.Count -ne 0 -or $outer.nodeVisible -ne 'undefined'){throw '隔离检查失败'}
   $summaries+=@{plan=(Split-Path -Leaf $item.FullName);sha256=$hash;kind=$inner.kind;outcome=$inner.outcome;reason=$inner.reason;nodeId=$inner.nodeId;stack=@($inner.stack | Where-Object { $null -ne $_ });received=@($inner.received);visible=$inner.visible;actions=$inner.actions;batches=$inner.batches;receipts=@($inner.receipts | Where-Object { $null -ne $_ });error=$inner.error;bundleSha256=$bundleHash.ToLowerInvariant()}
  } finally {
   foreach($name in @('user','session','cache','temp')){$target=Join-Path $case $name;if(Test-Path -LiteralPath $target){if(((Get-Item -Force -LiteralPath $target).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw '拒绝清理重解析点'};$resolved=(Resolve-Path -LiteralPath $target).Path;if(-not $resolved.StartsWith($case+'\',[StringComparison]::OrdinalIgnoreCase)){throw '清理路径越界'};Remove-Item -LiteralPath $resolved -Recurse -Force}}
   if(Test-Path -LiteralPath $inputCopy){Remove-Item -LiteralPath $inputCopy -Force}
   $bundle=Join-Path $case 'web-bundle.js';if(Test-Path -LiteralPath $bundle){Remove-Item -LiteralPath $bundle -Force}
  }
 }
 if(-not $PlanPath){
  $first=Get-Content -Raw -Encoding UTF8 -LiteralPath $plans[0] | ConvertFrom-Json -AsHashtable
  $second=Get-Content -Raw -Encoding UTF8 -LiteralPath $plans[1] | ConvertFrom-Json -AsHashtable
  if($first.root.nodes.start.condition.equals.literal -ne 'ready' -or $second.root.nodes.start.condition.equals.literal -ne 'not-ready'){throw '示例分支条件不符'}
  $second.root.nodes.start.condition.equals.literal='ready'
  if(($first | ConvertTo-Json -Compress -Depth 100) -ne ($second | ConvertTo-Json -Compress -Depth 100)){throw '两份示例除单个条件外存在其他差异'}
  $wantSkip=@(4..10 | ForEach-Object {"步骤 $_"});$wantAll=@(1..10 | ForEach-Object {"步骤 $_"})
  if($summaries[0].outcome -ne 'success' -or $summaries[0].visible -ne '已完成' -or $summaries[0].actions -ne 7 -or ($summaries[0].received -join '|') -ne ($wantSkip -join '|') -or @($summaries[0].receipts | Where-Object {$_.delivery -ne 'delivered' -or $_.effect -ne 'verified'}).Count -ne 0 -or $summaries[1].outcome -ne 'success' -or $summaries[1].visible -ne '已完成' -or $summaries[1].actions -ne 10 -or ($summaries[1].received -join '|') -ne ($wantAll -join '|') -or @($summaries[1].receipts | Where-Object {$_.delivery -ne 'delivered' -or $_.effect -ne 'verified'}).Count -ne 0 -or $summaries[2].kind -ne 'invalid_plan' -or $summaries[2].received.Count -ne 0){throw '默认示例的独立接收或负例未通过'}
 }
 $summaries | ConvertTo-Json -Depth 10 | Set-Content -Encoding utf8 (Join-Path $resolvedRun 'summary.json')
 "示例证据目录：$resolvedRun"
 foreach($item in $summaries){
  $reason=if($item.error){$item.error}else{$item.reason}
  Write-Output ("计划：{0}；结果：{1}；原因：{2}；节点：{3}" -f $item.plan,$item.outcome,$reason,$item.nodeId)
  Write-Output ("接收：{0}；可见结果：{1}；动作/分段：{2}/{3}" -f ($item.received -join ' → '),$item.visible,$item.actions,$item.batches)
  if($item.stack.Count){Write-Output ("调用栈：{0}" -f ($item.stack -join ' / '))}
 }
 if($PlanPath -and ($summaries[0].kind -ne 'run' -or $summaries[0].outcome -ne 'success')){throw '自定义计划未完成；请查看上述原因、节点和调用栈'}
} finally {
 try {
 if(Test-Path -LiteralPath $bunConfig){Remove-Item -LiteralPath $bunConfig -Force}
 foreach($name in @('profile','appdata','localappdata','bun-cache','config')){$target=Join-Path $resolvedRun $name;if(Test-Path -LiteralPath $target){if(((Get-Item -Force -LiteralPath $target).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw '拒绝清理重解析点'};$resolved=(Resolve-Path -LiteralPath $target).Path;if(-not $resolved.StartsWith($resolvedRun+'\',[StringComparison]::OrdinalIgnoreCase)){throw '清理路径越界'};Remove-Item -LiteralPath $resolved -Recurse -Force}}
 } finally {
  foreach($name in $environmentNames){[Environment]::SetEnvironmentVariable($name,$environmentBefore[$name],'Process')}
  Set-Location -LiteralPath $caller
 }
}
