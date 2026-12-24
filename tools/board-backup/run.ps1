# 写しを動かす。鍵を開いて環境変数で渡し、結果を記録に残す。
#   powershell -ExecutionPolicy Bypass -File run.ps1 backup | ledger [final | rebuild] | verify [世代] | extract <世代> <フォルダ> [full]
$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot # この道具は <置き場>\app に置く
$Sec = Join-Path $Root 'secrets'
function Open-Secret($name) { (New-Object Net.NetworkCredential('', (Get-Content (Join-Path $Sec $name) | ConvertTo-SecureString))).Password }
$c = Get-Content -Raw (Join-Path $Root 'config.json') | ConvertFrom-Json
$env:BACKUP_ROOT = Join-Path $Root 'data'
$env:CF_ACCOUNT_ID = $c.account_id; $env:D1_ID = $c.d1_id; $env:BOARD_BASE = $c.board_base; $env:ALARM_TO = $c.alarm_to
$env:BACKUP_KEY = Open-Secret 'key.txt'
$env:CF_D1_TOKEN = Open-Secret 'cf-d1.txt'
$env:BOARD_TOKEN = Open-Secret 'board.txt'
$log = Join-Path $Root 'backup.log'
if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item -Force $log "$log.1" }
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Continue' # 5.1 は node の標準エラーを例外にしてしまう
$node = Join-Path $Root 'node\node.exe'; if (-not (Test-Path $node)) { $node = 'node' }
$out = & $node --no-warnings (Join-Path $PSScriptRoot 'board-backup.mjs') @args 2>&1 | ForEach-Object { "$_" }
$code = $LASTEXITCODE
$out
Add-Content -Encoding UTF8 $log ("{0} {1} 終了 {2}`r`n{3}" -f (Get-Date -Format s), $args[0], $code, ($out -join "`r`n"))
exit $code
