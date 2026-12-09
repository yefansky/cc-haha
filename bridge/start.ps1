$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bootstrap = Join-Path $RepoRoot "scripts\bootstrap.py"

$PyLauncher = Get-Command py -ErrorAction SilentlyContinue
if ($null -ne $PyLauncher) {
    & $PyLauncher.Source -3.11 -c "import sys" 2>$null
    if ($LASTEXITCODE -eq 0) {
        & $PyLauncher.Source -3.11 $Bootstrap --start -- @args
        exit $LASTEXITCODE
    }
}

$Python = Get-Command python -ErrorAction SilentlyContinue
if ($null -eq $Python) {
    Write-Error "Python 3.11 or newer was not found."
    exit 1
}
& $Python.Source $Bootstrap --start -- @args
exit $LASTEXITCODE

