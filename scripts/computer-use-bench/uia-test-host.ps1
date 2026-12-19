param(
    [Parameter(Mandatory=$true)][string]$Fixture,
    [Parameter(Mandatory=$true)][string]$ReceiverLog,
    [ValidateSet('standard','skip','slow','stable','board_b','narrow','cancel')][string]$Scenario='standard'
)
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
if (-not [IO.Path]::IsPathRooted($Fixture) -or -not [IO.Path]::IsPathRooted($ReceiverLog)) { throw 'Absolute fixture and log paths required' }
if (Test-Path -LiteralPath $ReceiverLog) { throw 'Refusing to overwrite receiver log' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type 'using System;using System.Runtime.InteropServices;public static class BenchHostForeground { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); }'
$foreground=[BenchHostForeground]::GetForegroundWindow()
if ($foreground -eq [IntPtr]::Zero) { throw 'Foreground unavailable; refusing to start' }
$proc=Start-Process -FilePath $Fixture -ArgumentList @('"'+$ReceiverLog+'"',$Scenario) -WindowStyle Hidden -PassThru
try {
    $root=[System.Windows.Automation.AutomationElement]::RootElement
    $cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,$proc.Id)
    $window=$null
    for($i=0;$i -lt 50 -and -not $window;$i++) {
        if($proc.HasExited){throw 'Fixture exited'}
        $window=$root.FindFirst([System.Windows.Automation.TreeScope]::Children,$cond)
        if(-not $window){ Start-Sleep -Milliseconds 100 }
    }
    if(-not $window -or $window.Current.ProcessId -ne $proc.Id){throw 'Owned fixture identity unavailable'}
    $windowId='test-window-'+$proc.Id
    $script:serial=0; $script:refs=@{}; $script:safeRefs=@{}; $script:current=''
    function Assert-Owned {
        if($proc.HasExited -or $window.Current.ProcessId -ne $proc.Id){throw 'Owned fixture identity changed'}
        if([BenchHostForeground]::GetForegroundWindow() -ne $foreground){throw 'Foreground changed'}
    }
    function Read-Tree($element, [int]$depth) {
        if($depth -gt 40){throw 'Test snapshot depth exceeded'}
        $current=$element.Current
        $role=$current.ControlType.ProgrammaticName.Replace('ControlType.','').ToLowerInvariant()
        if($role -eq 'edit'){$role='textfield'}
        $node=@{role=$role;name=$current.Name;states=@($(if($current.IsEnabled){'enabled'}else{'disabled'}))}
        $id=$current.AutomationId
        if($id){$node.native_id=@{kind='uia_automation_id';value=$id}}
        if($role -eq 'button') {
            $ref='@'+$script:current+':e'+($script:refs.Count+1)
            $script:refs[$ref]=$element; $node.ref_id=$ref
            if($id -like 'action-*' -or $id -in @('other-board','other-scale')){$script:safeRefs[$ref]=$true}
        }
        if($role -eq 'textfield') {
            $pattern=$null
            if($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) { $node.value=$pattern.Current.Value }
        }
        $walker=[System.Windows.Automation.TreeWalker]::ControlViewWalker
        $child=$walker.GetFirstChild($element); $children=New-Object System.Collections.ArrayList
        while($child){ if($children.Count -ge 500){throw 'Test snapshot sibling limit'}; [void]$children.Add((Read-Tree $child ($depth+1))); $child=$walker.GetNextSibling($child) }
        if($children.Count){$node.children=@($children.ToArray())}
        return $node
    }
    function Respond($value){ [Console]::Out.WriteLine(($value|ConvertTo-Json -Compress -Depth 80)); [Console]::Out.Flush() }
    Respond @{kind='ready';windowId=$windowId;backend='test-uia'}
    while($null -ne ($line=[Console]::In.ReadLine())) {
        try {
            $request=$line|ConvertFrom-Json; Assert-Owned
            if($request.op -eq 'observe') {
                $script:serial++; $script:current='s'+$script:serial; $script:refs=@{}; $script:safeRefs=@{}
                $tree=Read-Tree $window 0; Assert-Owned
                Respond @{kind='observed';observation=@{observationId=('obs-'+$script:serial);windowId=$windowId;focus='confirmed';snapshot=@{window=@{id=$windowId};complete=$true;snapshot_id=$script:current;ref_count=$script:refs.Count;tree=$tree}}}
            } elseif($request.op -eq 'assess') {
                if(-not $script:safeRefs.ContainsKey([string]$request.ref)){Respond @{kind='unknown'};continue}
                $target=$script:refs[[string]$request.ref]; $pattern=$null
                $ok=$target.Current.IsEnabled -and $target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)
                Assert-Owned; Respond @{kind=$(if($ok){'actionable'}else{'unknown'})}
            } elseif($request.op -eq 'batch') {
                $receipts=New-Object System.Collections.ArrayList; $failed=$false
                foreach($ref in @($request.refs)) {
                    Assert-Owned
                    if(-not $script:safeRefs.ContainsKey([string]$ref)){ $failed=$true; break }
                    $target=$script:refs[[string]$ref]; $pattern=$null
                    if(-not $target.Current.IsEnabled -or -not $target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){$failed=$true;break}
                    try { $pattern.Invoke(); [void]$receipts.Add(@{index=$receipts.Count;delivery='delivered';effect='not_verified'}) }
                    catch { [void]$receipts.Add(@{index=$receipts.Count;delivery='unknown';effect='not_verified'}); $failed=$true; break }
                }
                Respond @{kind='allowed';result=@{ok=(-not $failed);receipts=@($receipts.ToArray())}}
            } elseif($request.op -eq 'close') { Respond @{kind='closed'}; break }
            else { Respond @{kind='error';reason='unknown_operation'} }
        } catch { Respond @{kind='stopped';reason='test_host_unavailable';delivery='unknown'} }
    }
} finally { if(-not $proc.HasExited){Stop-Process -Id $proc.Id} }
