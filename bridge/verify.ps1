$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bootstrap = Join-Path $RepoRoot "scripts\bootstrap.py"
$Verify = Join-Path $RepoRoot "scripts\verify.py"
$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"

$PyLauncher = Get-Command py -ErrorAction SilentlyContinue
if ($null -ne $PyLauncher) {
    & $PyLauncher.Source -3.11 -c "import sys" 2>$null
    if ($LASTEXITCODE -eq 0) {
        & $PyLauncher.Source -3.11 $Bootstrap
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & $VenvPython $Verify
        exit $LASTEXITCODE
    }
}

$Python = Get-Command python -ErrorAction SilentlyContinue
if ($null -eq $Python) {
    Write-Error "Python 3.11 or newer was not found."
    exit 1
}
& $Python.Source $Bootstrap
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $VenvPython $Verify
exit $LASTEXITCODE

