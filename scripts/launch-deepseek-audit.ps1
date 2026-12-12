[CmdletBinding()]
param(
  [string]$DataDir
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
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
# electron-dev.ts starts nested `bun` processes, which cannot resolve an npm
# PowerShell shim. Put the real executable directory on PATH for those children.
$bunDir = Split-Path -Parent $bunExe
$env:Path = "$bunDir;$env:Path"
$env:PATH = "$bunDir;$env:PATH"

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$env:CLAUDE_CONFIG_DIR = $DataDir
$env:CC_HAHA_TRACE_API_CALLS = '1'
$env:DISABLE_TELEMETRY = '1'
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
$env:no_proxy = $env:NO_PROXY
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
  Write-Host 'Checking whether the source desktop is already running...' -ForegroundColor Cyan
  # `electron:dev` leaves Vite running when its parent terminal is closed
  # unexpectedly.  Starting a second instance then fails with "Port 1420 is
  # already in use".  Match the full laboratory path before touching a
  # process: another project's Vite server must never be stopped here.
  $desktopRoot = (Join-Path $repoRoot 'desktop').TrimEnd('\')
  $viteEntry = (Join-Path $desktopRoot 'node_modules\vite\bin\vite.js')
  $allProcesses = @(Get-CimInstance Win32_Process)
  $runningDesktop = $allProcesses | Where-Object {
    $_.Name -eq 'electron.exe' -and
    -not [string]::IsNullOrWhiteSpace($_.CommandLine) -and
    $_.CommandLine.IndexOf($desktopRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  } | Select-Object -First 1
  if ($runningDesktop) {
    # Electron can outlive its Vite child after an interrupted source launch.
    # Focusing that orphan only preserves a white window, so verify both the
    # page and its real bootstrap module before using the single-instance path.
    $rendererUrl = if ([string]::IsNullOrWhiteSpace($env:ELECTRON_RENDERER_URL)) {
      'http://127.0.0.1:1420'
    } else {
      $env:ELECTRON_RENDERER_URL.TrimEnd('/')
    }
    $rendererReady = $true
    foreach ($rendererPath in @('/', '/src/main.tsx')) {
      try {
        $response = Invoke-WebRequest -Uri "$rendererUrl$rendererPath" -UseBasicParsing -TimeoutSec 2
        if ($response.StatusCode -ne 200) { $rendererReady = $false; break }
      } catch {
        $rendererReady = $false
        break
      }
    }

    if (-not $rendererReady) {
      Write-Host "Claude Code Haha renderer is unavailable; restarting the stale source desktop (PID: $($runningDesktop.ProcessId))..." -ForegroundColor Yellow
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
    # Reuse Electron's existing single-instance handler only after confirming
    # its renderer is healthy. Returning here otherwise leaves a white window.
    $electronExe = Join-Path $desktopRoot 'node_modules\electron\dist\electron.exe'
    $mainEntry = Join-Path $desktopRoot 'electron-dist\main.cjs'
    if ($env:CC_HAHA_ELECTRON_DISABLE_SINGLE_INSTANCE_LOCK -eq '1') {
      throw 'Cannot activate the running desktop while its single-instance lock is disabled.'
    }
    if (-not (Test-Path -LiteralPath $electronExe) -or -not (Test-Path -LiteralPath $mainEntry)) {
      throw 'The running source desktop cannot be activated because its Electron entry is missing.'
    }
    Start-Process -FilePath $electronExe -ArgumentList './electron-dist/main.cjs' -WorkingDirectory $desktopRoot -WindowStyle Hidden
    return
  }

  Write-Host 'Preparing locked dependencies and checking the Electron runtime...' -ForegroundColor Cyan
  & (Join-Path $PSScriptRoot 'prepare-source-desktop.ps1') -RepoRoot $repoRoot -BunExe $bunExe

  # Stale Vite host: historically `node vite.js`, now `bun run ./scripts/electron-dev.ts`
  # which embeds Vite. Match only this lab's desktop path / electron-dev entry.
  $staleVite = @($allProcesses | Where-Object {
    -not [string]::IsNullOrWhiteSpace($_.CommandLine) -and (
      (
        $_.Name -eq 'node.exe' -and
        $_.CommandLine.IndexOf($viteEntry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
      ) -or (
        $_.Name -eq 'bun.exe' -and (
          $_.CommandLine.IndexOf(($desktopRoot + '\scripts\electron-dev.ts'), [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          $_.CommandLine.IndexOf(($desktopRoot + '/scripts/electron-dev.ts'), [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
          ($_.CommandLine -like '*electron:dev*' -and $_.CommandLine.IndexOf($desktopRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
        )
      )
    )
  })
  if ($staleVite.Count -gt 0) {
    $processIds = ($staleVite | ForEach-Object { $_.ProcessId }) -join ', '
    Write-Host "Removing stale cc-haha Vite/electron-dev process (PID: $processIds) before launch..." -ForegroundColor Yellow
    foreach ($proc in $staleVite) {
      & taskkill.exe /T /F /PID $proc.ProcessId 2>$null | Out-Null
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 800
  }

  # If 1420 is still held by this lab's bun/electron-dev tree, tear it down.
  # Foreign owners still get a hard error (do not kill other projects).
  $portOwner = Get-NetTCPConnection -State Listen -LocalPort 1420 -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($portOwner) {
    $ownerProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$($portOwner.OwningProcess)" -ErrorAction SilentlyContinue
    $ownerCmd = if ($ownerProcess) { $ownerProcess.CommandLine } else { '' }
    $isOurs = $ownerProcess -and $ownerProcess.Name -in @('bun.exe', 'node.exe') -and $ownerCmd -and (
      $ownerCmd.IndexOf($desktopRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and (
        $ownerCmd -like '*electron-dev.ts*' -or
        $ownerCmd -like '*electron:dev*' -or
        $ownerCmd.IndexOf($viteEntry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
      )
    )
    if ($isOurs) {
      Write-Host "Removing stale cc-haha process still holding port 1420 (PID: $($portOwner.OwningProcess))..." -ForegroundColor Yellow
      & taskkill.exe /T /F /PID $portOwner.OwningProcess 2>$null | Out-Null
      Stop-Process -Id $portOwner.OwningProcess -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 800
      $portOwner = Get-NetTCPConnection -State Listen -LocalPort 1420 -ErrorAction SilentlyContinue | Select-Object -First 1
    }
  }
  if ($portOwner) {
    $ownerProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$($portOwner.OwningProcess)" -ErrorAction SilentlyContinue
    $ownerName = if ($ownerProcess) { "$($ownerProcess.Name) (PID: $($ownerProcess.ProcessId))" } else { "PID: $($portOwner.OwningProcess)" }
    throw "Port 1420 is occupied by $ownerName, not by a stale cc-haha Vite process. Close that application, then run startup.bat again."
  }

  $sidecarPath = Join-Path (Get-Location) 'src-tauri\binaries\claude-sidecar-x86_64-pc-windows-msvc.exe'
  $sidecarSources = @(
    (Join-Path $repoRoot 'src\services\api\traceCapture.ts'),
    (Join-Path $repoRoot 'src\server\index.ts'),
    (Join-Path $repoRoot 'src\server\staticH5.ts'),
    (Join-Path $repoRoot 'src\server\h5AccessPolicy.ts'),
    (Join-Path $repoRoot 'src\server\api\sessions.ts'),
    (Join-Path $repoRoot 'src\server\api\traces.ts'),
    (Join-Path $repoRoot 'src\server\services\traceCaptureService.ts'),
    (Join-Path $repoRoot 'src\server\services\workspaceService.ts'),
    (Join-Path $repoRoot 'src\utils\shell\bashProvider.ts'),
    (Join-Path $repoRoot 'src\utils\shell\powershellProvider.ts'),
    (Join-Path (Get-Location) 'scripts\build-sidecars.ts')
  )
  $sidecarNeedsBuild = -not (Test-Path -LiteralPath $sidecarPath)
  if (-not $sidecarNeedsBuild) {
    $sidecarWriteTime = (Get-Item -LiteralPath $sidecarPath).LastWriteTimeUtc
    $newerSource = $sidecarSources | Where-Object {
      (Test-Path -LiteralPath $_) -and (Get-Item -LiteralPath $_).LastWriteTimeUtc -gt $sidecarWriteTime
    } | Select-Object -First 1
    $sidecarNeedsBuild = $null -ne $newerSource
  }
  if ($sidecarNeedsBuild) {
    $runningSidecars = Get-CimInstance Win32_Process | Where-Object {
      $_.Name -eq (Split-Path -Leaf $sidecarPath) -and
      $_.CommandLine -like "*$sidecarPath*"
    }
    if ($runningSidecars) {
      $processIds = ($runningSidecars | ForEach-Object { $_.ProcessId }) -join ', '
      throw ("Existing cc-haha sidecar is still running (PID: $processIds). Close the Claude Code Haha window and its active session, then run startup.bat again.")
    }
    Write-Host 'Building the local desktop sidecar because its source changed...' -ForegroundColor Cyan
    & $bunExe run build:sidecars
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $sidecarPath)) {
      throw 'Desktop sidecar build failed. See the output above for details.'
    }
  }
  Write-Host 'Building the Electron development entry (not an installer package)...' -ForegroundColor Cyan
  Write-Host 'Starting Vite and waiting for the desktop interface...' -ForegroundColor Cyan
  & $bunExe run electron:dev
  if ($LASTEXITCODE -ne 0) {
    throw "Source desktop startup failed (exit $LASTEXITCODE). See the output above for details."
  }
} finally {
  Pop-Location
}
