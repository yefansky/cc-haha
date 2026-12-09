# Run in this visible console; do not hide the one-time administrator password.
# Argument forwarding and executable paths work from any current directory.
$gatewayExecutable = Join-Path $PSScriptRoot 'cc-haha-gateway.exe'
if (-not (Test-Path -LiteralPath $gatewayExecutable -PathType Leaf)) {
    Write-Host 'Gateway executable is missing. Extract the complete release, including _internal, and keep this script beside cc-haha-gateway.exe.'
    Read-Host 'Press Enter to close'
    exit 1
}
try {
    & $gatewayExecutable @args
    $gatewayExitCode = $LASTEXITCODE
} catch {
    Write-Host 'Gateway launch failed. Check the complete release and file permissions. No Python installation is required.'
    $gatewayExitCode = 1
}
if ($gatewayExitCode -ne 0) {
    Write-Host 'Review the error above. If script execution is restricted, use start.cmd; do not change machine execution policy.'
    Read-Host 'Press Enter to close'
}
exit $gatewayExitCode
