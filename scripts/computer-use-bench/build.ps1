param([Parameter(Mandatory=$true)][string]$OutputDir)
$ErrorActionPreference = 'Stop'
if (-not [IO.Path]::IsPathRooted($OutputDir)) { throw 'OutputDir must be absolute' }
if (-not (Test-Path -LiteralPath $OutputDir -PathType Container)) { throw 'Create isolated output directory first' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$output = Join-Path $OutputDir 'BenchWindow.exe'
if (Test-Path -LiteralPath $output) { throw 'Refusing to overwrite output' }
function Resolve-Gac([string]$name) {
    $root=Join-Path $env:WINDIR "Microsoft.NET\assembly\GAC_MSIL\$name"
    $found=Get-ChildItem -LiteralPath $root -Recurse -Filter "$name.dll" | Select-Object -First 1 -ExpandProperty FullName
    if (-not $found) { throw "Missing system assembly: $name" }
    return $found
}
$refs=@('UIAutomationProvider','UIAutomationTypes','WindowsBase') | ForEach-Object { '/reference:'+(Resolve-Gac $_) }
$sources=@((Join-Path $PSScriptRoot 'BenchWindow.cs'),(Join-Path $PSScriptRoot 'TestInvokeHost.cs'))
& $compiler /nologo /target:winexe /langversion:5 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll "/out:$output" $refs $sources
if ($LASTEXITCODE -ne 0) { throw "Compiler failed: $LASTEXITCODE" }
Write-Output $output
