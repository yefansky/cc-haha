param(
    [Parameter(Mandatory=$true)][string]$Fixture,
    [Parameter(Mandatory=$true)][string]$RunDir,
    [ValidateSet('standard','skip','slow','stable','board_b','narrow','cancel')][string]$Scenario='standard'
)
$ErrorActionPreference='Stop'
if (-not [IO.Path]::IsPathRooted($Fixture) -or -not [IO.Path]::IsPathRooted($RunDir)) { throw 'Absolute paths required' }
if (-not (Test-Path -LiteralPath $Fixture -PathType Leaf) -or -not (Test-Path -LiteralPath $RunDir -PathType Container)) { throw 'Missing fixture or run directory' }
$log=Join-Path $RunDir "$Scenario.jsonl"
$readback=Join-Path $RunDir "$Scenario-readback.txt"
if ((Test-Path -LiteralPath $log) -or (Test-Path -LiteralPath $readback)) { throw 'Refusing to overwrite evidence' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
if (-not ('BenchForeground' -as [type])) {
    Add-Type 'using System; using System.Runtime.InteropServices; public static class BenchForeground { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }'
}
$foreground=[BenchForeground]::GetForegroundWindow()
if ($foreground -eq [IntPtr]::Zero) { throw 'Foreground unavailable; refusing to start' }
$proc=Start-Process -FilePath $Fixture -ArgumentList @('"'+$log+'"',$Scenario) -WindowStyle Hidden -PassThru
try {
    $root=[System.Windows.Automation.AutomationElement]::RootElement
    $pidCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,$proc.Id)
    $window=$null
    for($i=0;$i -lt 50 -and -not $window;$i++) {
        if ($proc.HasExited) { throw 'Owned fixture exited before discovery' }
        $window=$root.FindFirst([System.Windows.Automation.TreeScope]::Children,$pidCondition)
        if(-not $window) { Start-Sleep -Milliseconds 100 }
    }
    if(-not $window -or $window.Current.ProcessId -ne $proc.Id) { throw 'Owned fixture identity not confirmed' }
    function Find-Owned([string]$id) {
        if ($proc.HasExited -or $window.Current.ProcessId -ne $proc.Id) { throw 'Fixture ownership changed' }
        $all=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
        foreach ($item in $all) { if ($item.Current.AutomationId -eq $id) { return $item } }
        return $null
    }
    $steps = if ($Scenario -eq 'stable') { @('stable_a','stable_b','stable_c') }
        elseif ($Scenario -eq 'skip') { @('scale','double','preview','info') }
        elseif ($Scenario -eq 'narrow') { @('file','more','export_menu','image','png','scope','board','scale','double','preview','info') }
        elseif ($Scenario -eq 'cancel') { @('file','cancel') }
        elseif ($Scenario -eq 'board_b') { @('file','export_menu','image','png','scope','board_b','scale','triple','preview','info') }
        else { @('file','export_menu','image','png','scope','board','scale','double','preview','info') }
    foreach ($step in $steps) {
        if ([BenchForeground]::GetForegroundWindow() -ne $foreground) { throw 'Foreground changed; stop without further input' }
        $id=if($step -eq 'board_b'){'other-board'}elseif($step -eq 'triple'){'other-scale'}elseif($step -eq 'cancel'){'cancel'}else{"action-$step"}
        $control=$null
        for($i=0;$i -lt 60 -and -not $control;$i++){ $control=Find-Owned $id; if(-not $control){ Start-Sleep -Milliseconds 100 } }
        if(-not $control) { throw "Fixture control not available: $id" }
        $control.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    }
    if ($Scenario -eq 'cancel') { Start-Sleep -Milliseconds 300 }
    if ([BenchForeground]::GetForegroundWindow() -ne $foreground) { throw 'Foreground changed; readback not accepted' }
    $status=Find-Owned 'preview-status'
    if(-not $status) { throw 'Independent status unavailable' }
    $value=$status.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
    [IO.File]::WriteAllText($readback,$value,(New-Object System.Text.UTF8Encoding($false)))
    Write-Output "Windows UIA fixture run completed: $Scenario"
} finally {
    if (-not $proc.HasExited) { Stop-Process -Id $proc.Id }
}
