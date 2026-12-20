[CmdletBinding()]
param(
  [string]$DataDir,
  [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$diagnosticDirectory = Join-Path $repoRoot '.runtime'
$diagnosticLog = Join-Path $diagnosticDirectory "source-launch-$PID.jsonl"
$startupStage = 'initialization'
function Write-StartupEvent([string]$Stage, [string]$Status, [string]$Reason = '') {
  try {
    New-Item -ItemType Directory -Force -Path $diagnosticDirectory -ErrorAction Stop | Out-Null
    $event = @{ time = [DateTime]::UtcNow.ToString('o'); pid = $PID; stage = $Stage; status = $Status; reason = $Reason }
    Add-Content -LiteralPath $diagnosticLog -Value ($event | ConvertTo-Json -Compress) -Encoding UTF8 -ErrorAction Stop
  } catch { Write-Warning "Cannot write startup diagnostic log: $diagnosticLog" }
}

function Stop-StaleCcHahaProcesses {
  param([string]$RepositoryRoot)

  # A failed build can leave the launcher shell, Bun/Node test runner, or a
  # native sidecar alive without an Electron window. Those processes can keep
  # the next sidecar build's Windows files locked. Only inspect command lines
  # rooted in this checkout, and never include the current launcher chain.
  $processes = @(Get-CimInstance Win32_Process)
  $parentById = @{}
  foreach ($process in $processes) { $parentById[[int]$process.ProcessId] = [int]$process.ParentProcessId }
  $protectedIds = @{}
  $cursor = $PID
  while ($cursor -and -not $protectedIds.ContainsKey($cursor)) {
    $protectedIds[$cursor] = $true
    if (-not $parentById.ContainsKey($cursor)) { break }
    $cursor = $parentById[$cursor]
  }

  $root = $RepositoryRoot.TrimEnd('\')
  $targets = @($processes | Where-Object {
    $id = [int]$_.ProcessId
    $name = [string]$_.Name
    $commandLine = [string]$_.CommandLine
    $protectedIds.ContainsKey($id) -eq $false -and
      $name -in @('cmd.exe', 'powershell.exe', 'pwsh.exe', 'bun.exe', 'node.exe', 'electron.exe', 'claude-sidecar-x86_64-pc-windows-msvc.exe', 'cu-helper.exe') -and
      -not [string]::IsNullOrWhiteSpace($commandLine) -and
      $commandLine.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and
      ($commandLine -match 'startup\.bat|launch-deepseek-audit|source-build|build-sidecars|electron-dist|claude-sidecar|agent-desktop|cu-helper')
  })

  foreach ($target in $targets) {
    Write-Host "Stopping stale cc-haha process PID $($target.ProcessId) ($($target.Name))..." -ForegroundColor Yellow
    & taskkill.exe /T /F /PID ([int]$target.ProcessId) 2>$null | Out-Null
  }
  if ($targets.Count -gt 0) {
    Start-Sleep -Milliseconds 500
    Write-StartupEvent 'stale-process-cleanup' 'success' ("stopped=$($targets.Count)")
  } else {
    Write-StartupEvent 'stale-process-cleanup' 'skipped' 'none-found'
  }
}

Write-StartupEvent $startupStage 'start'
Write-Host "Startup diagnostic log: $diagnosticLog"
if ([string]::IsNullOrWhiteSpace($DataDir)) {
  $DataDir = Join-Path $repoRoot '.cc-haha-audit'
}

if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'desktop\package.json'))) {
  throw "Claude Code Haha repository was not found at: $repoRoot"
}
$bunCommand = Get-Command bun -ErrorAction SilentlyContinue
$bunExe = if ($bunCommand -and $bunCommand.CommandType -eq 'Application') {
  $bunCommand.Source
} else {
  @(
    (Join-Path $env:APPDATA 'npm\node_modules\bun\bin\bun.exe'),
    (Join-Path $env:USERPROFILE '.bun\bin\bun.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}
if (-not $bunExe -or -not (Test-Path -LiteralPath $bunExe -PathType Leaf)) {
  throw 'Bun was not found. Install Bun or add bun.exe to PATH before launching the source desktop app.'
}
# Build scripts start nested `bun` processes; use the executable directory
# rather than the npm PowerShell shim.
$bunDir = Split-Path -Parent $bunExe
$env:Path = "$bunDir;$env:Path"
$env:PATH = "$bunDir;$env:PATH"

# One source-build implementation owns both freshness and cache placement.
$sourceBuildScript = Join-Path $repoRoot 'desktop\scripts\source-build.ts'
$buildEnvironmentJson = & $bunExe run $sourceBuildScript --environment
if ($LASTEXITCODE -ne 0) { throw 'Could not determine source build environment.' }
$buildEnvironment = $buildEnvironmentJson | ConvertFrom-Json
foreach ($property in $buildEnvironment.PSObject.Properties) {
  [Environment]::SetEnvironmentVariable($property.Name, [string]$property.Value, 'Process')
}


New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$env:CLAUDE_CONFIG_DIR = $DataDir
$env:CC_HAHA_TRACE_API_CALLS = '1'
$env:DISABLE_TELEMETRY = '1'
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
$env:no_proxy = $env:NO_PROXY
# Daily source launches load the compiled interface. Vite is explicit electron:dev only.
Remove-Item Env:ELECTRON_RENDERER_URL -ErrorAction SilentlyContinue
# Make new Python-based tool output UTF-8 in both the PowerShell and Git Bash
# tool paths.  This prevents avoidable Chinese-text corruption before auditing.
if ([string]::IsNullOrWhiteSpace($env:PYTHONIOENCODING)) {
  $env:PYTHONIOENCODING = 'utf-8'
}
if ([string]::IsNullOrWhiteSpace($env:PYTHONUTF8)) {
  $env:PYTHONUTF8 = '1'
}

Write-Host 'Starting Claude Code Haha with API Trace enabled.' -ForegroundColor Cyan
Write-Host "Isolated data directory: $DataDir" -ForegroundColor DarkCyan
Write-Host 'Configure DeepSeek in Settings > Providers > Add Provider, then select the built-in DeepSeek preset.' -ForegroundColor DarkCyan

Push-Location (Join-Path $repoRoot 'desktop')
try {
  $startupStage = 'running-instance-check'
  Write-StartupEvent $startupStage 'start'
  Write-Host 'Checking whether the source desktop is already running...' -ForegroundColor Cyan
  $desktopRoot = (Join-Path $repoRoot 'desktop').TrimEnd('\')
  $allProcesses = @(Get-CimInstance Win32_Process)
  $runningDesktop = $allProcesses | Where-Object {
    $_.Name -eq 'electron.exe' -and $_.CommandLine -notmatch '--type=' -and
    -not [string]::IsNullOrWhiteSpace($_.CommandLine) -and
    $_.CommandLine.IndexOf($desktopRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  } | Select-Object -First 1
  if ($runningDesktop) {
    $startupStage = 'activate-existing-window'
    Write-StartupEvent $startupStage 'start'
    $runtimeStartedAt = $runningDesktop.CreationDate.ToUniversalTime().ToString('o')
    $sourceStateJson = & $bunExe run $sourceBuildScript --status --running-since $runtimeStartedAt
    if ($LASTEXITCODE -ne 0) { throw 'Source freshness check failed; refusing to reuse the old instance.' }
    $sourceState = $sourceStateJson | ConvertFrom-Json
    if ($sourceState.buildLocked) {
      throw 'Source build lock is present or cannot be verified. The existing desktop was kept running; wait for the build or inspect the lock.'
    }
    if (-not $sourceState.fresh -or $BuildOnly) {
      Write-Host "Claude Code Haha source build is stale or a rebuild was requested; restarting the source desktop (PID: $($runningDesktop.ProcessId))..." -ForegroundColor Yellow
      $launcherProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$($runningDesktop.ParentProcessId)" -ErrorAction SilentlyContinue
      $restartTarget = if ($launcherProcess -and $launcherProcess.Name -eq 'bun.exe' -and $launcherProcess.CommandLine -match 'electron-dev\.ts') {
        $launcherProcess
      } else {
        $runningDesktop
      }

      if ($restartTarget.ProcessId -eq $runningDesktop.ProcessId) {
        $windowProcess = Get-Process -Id $runningDesktop.ProcessId -ErrorAction SilentlyContinue
        if ($windowProcess) { [void]$windowProcess.CloseMainWindow() }
        Start-Sleep -Milliseconds 1200
        $stillRunning = Get-CimInstance Win32_Process -Filter "ProcessId=$($runningDesktop.ProcessId)" -ErrorAction SilentlyContinue
        if ($stillRunning) {
          & taskkill.exe /T /F /PID $runningDesktop.ProcessId 2>$null | Out-Null
        }
      } else {
        & taskkill.exe /T /F /PID $restartTarget.ProcessId 2>$null | Out-Null
      }

      $deadline = (Get-Date).AddSeconds(10)
      do {
        Start-Sleep -Milliseconds 250
        $runningDesktop = Get-CimInstance Win32_Process | Where-Object {
          $_.Name -eq 'electron.exe' -and
          -not [string]::IsNullOrWhiteSpace($_.CommandLine) -and
          $_.CommandLine.IndexOf($desktopRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        } | Select-Object -First 1
      } while ($runningDesktop -and (Get-Date) -lt $deadline)

      if ($runningDesktop) {
        throw "Could not close the stale Claude Code Haha window (PID: $($runningDesktop.ProcessId)). Close it, then run startup.bat again."
      }
      $allProcesses = @(Get-CimInstance Win32_Process)
    }
  }

  if ($runningDesktop) {
    Write-Host "Claude Code Haha is already running (PID: $($runningDesktop.ProcessId))." -ForegroundColor Yellow
    # The compiled renderer is covered by the successful source-build receipt.
    # Reuse Electron's existing single-instance handler for the current build.
    $electronExe = Join-Path $desktopRoot 'node_modules\electron\dist\electron.exe'
    $mainEntry = Join-Path $desktopRoot 'electron-dist\main.cjs'
    if ($env:CC_HAHA_ELECTRON_DISABLE_SINGLE_INSTANCE_LOCK -eq '1') {
      throw 'Cannot activate the running desktop while its single-instance lock is disabled.'
    }
    if (-not (Test-Path -LiteralPath $electronExe) -or -not (Test-Path -LiteralPath $mainEntry)) {
      throw 'The running source desktop cannot be activated because its Electron entry is missing.'
    }
    Start-Process -FilePath $electronExe -ArgumentList './electron-dist/main.cjs' -WorkingDirectory $desktopRoot -WindowStyle Hidden
    Write-StartupEvent $startupStage 'requested'
    return
  }

  # Clean up orphaned source/test processes before any build. A process can
  # survive without an Electron window and still lock the sidecar output.
  Stop-StaleCcHahaProcesses -RepositoryRoot $repoRoot

  $startupStage = 'prepare-dependencies'
  Write-StartupEvent $startupStage 'start'
  Write-Host 'Preparing locked dependencies and checking the Electron runtime...' -ForegroundColor Cyan
  & (Join-Path $PSScriptRoot 'prepare-source-desktop.ps1') -RepoRoot $repoRoot -BunExe $bunExe
  Write-StartupEvent $startupStage 'success'

  $startupStage = 'source-build'
  Write-StartupEvent $startupStage 'start'
  if ($BuildOnly) {
    Write-Host 'Rebuilding the complete source desktop (not an installer)...' -ForegroundColor Cyan
    & $bunExe run source:build
    if ($LASTEXITCODE -ne 0) { throw 'Source build failed. No old version was launched.' }
    return
  }
  Write-Host 'Checking the complete source build; unchanged code skips compilation...' -ForegroundColor Cyan
  & $bunExe run $sourceBuildScript
  if ($LASTEXITCODE -ne 0) { throw 'Source build failed. No old version was launched.' }
  Write-StartupEvent $startupStage 'success'
  $electronExe = Join-Path $desktopRoot 'node_modules\electron\dist\electron.exe'
  Write-Host 'Starting the source desktop with the compiled interface...' -ForegroundColor Cyan
  $startupStage = 'start-desktop'
  Write-StartupEvent $startupStage 'start'
  Start-Process -FilePath $electronExe -ArgumentList './electron-dist/main.cjs' -WorkingDirectory $desktopRoot -WindowStyle Hidden
  Write-StartupEvent $startupStage 'requested'
} catch {
  Write-StartupEvent $startupStage 'failed' 'see-console-and-source-build-log'
  throw
} finally {
  Pop-Location
}
