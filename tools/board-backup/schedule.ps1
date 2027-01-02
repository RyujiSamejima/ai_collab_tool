# 定期実行の登録(管理者でなくてよい)。写しは12時間ごと、台帳は1時間ごと。サインインしている間だけ動き、逃した分は次に動く。
#   powershell -ExecutionPolicy Bypass -File schedule.ps1 [-At 05:10,17:10] [-Remove]
param([string]$At = '05:10,17:10', [switch]$Remove)
$ErrorActionPreference = 'Stop'
$names = 'agent-board-backup', 'agent-board-ledger'
if ($Remove) { $names | ForEach-Object { Unregister-ScheduledTask -TaskName $_ -Confirm:$false }; return }
$run = Join-Path $PSScriptRoot 'run.ps1'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$who = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
function Act($cmd) { New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$run`" $cmd" }
$common = @{ StartWhenAvailable = $true; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; MultipleInstances = 'IgnoreNew' }
$sb = New-ScheduledTaskSettingsSet @common -ExecutionTimeLimit (New-TimeSpan -Hours 1) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 30)
$sl = New-ScheduledTaskSettingsSet @common -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -Force -TaskName $names[0] -Principal $who -Settings $sb -Action (Act 'backup') -Trigger @($At -split '[, ]+' | ForEach-Object { New-ScheduledTaskTrigger -Daily -At $_ }) | Out-Null
$hourly = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(40) -RepetitionInterval (New-TimeSpan -Hours 1)
Register-ScheduledTask -Force -TaskName $names[1] -Principal $who -Settings $sl -Action (Act 'ledger') -Trigger $hourly | Out-Null
Get-ScheduledTask -TaskName $names | Get-ScheduledTaskInfo | Select-Object TaskName, NextRunTime
