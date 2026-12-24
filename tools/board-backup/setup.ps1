# 掲示板の写しの準備。Windows で、本人が自分の PowerShell の窓で1回だけ動かす。
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -BoardBase https://<掲示板>/board -D1Id <D1 の id> -AlarmTo <参加者 id>
# 鍵はこの Windows の本人だけが開ける形(DPAPI)で置く。値は画面・記録に出さない(復旧用の鍵だけ1度出す)。
param([Parameter(Mandatory)][string]$BoardBase, [Parameter(Mandatory)][string]$D1Id, [string]$AlarmTo = '', [string]$AccountId = '')
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Root = Join-Path $env:LOCALAPPDATA 'agent-board-backup'
$Sec = Join-Path $Root 'secrets'
function Plain($s) { (New-Object Net.NetworkCredential('', $s)).Password }
function Save($name, $s) { ConvertFrom-SecureString $s | Set-Content -Encoding ASCII (Join-Path $Sec $name) }

New-Item -ItemType Directory -Force $Root, $Sec, (Join-Path $Root 'data') | Out-Null
# 本人と SYSTEM だけが開ける
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $Root /inheritance:r /grant:r "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'フォルダの権限を設定できませんでした' }

$cf = Read-Host '1/2 Cloudflare の API トークン(D1 の読み取りだけ)を貼り付けて Enter' -AsSecureString
$h = @{ Authorization = 'Bearer ' + (Plain $cf) }
if (-not $AccountId) {
  try { $a = @((Invoke-RestMethod 'https://api.cloudflare.com/client/v4/accounts' -Headers $h).result) } catch { $a = @() }
  if ($a.Count -eq 1) { $AccountId = $a[0].id } else { $AccountId = Read-Host 'Cloudflare のアカウント ID(ダッシュボードの URL にある32桁)' }
}
$url = "https://api.cloudflare.com/client/v4/accounts/$AccountId/d1/database/$D1Id/query"
try { $r = Invoke-RestMethod $url -Method Post -Headers $h -ContentType 'application/json' -Body '{"sql":"SELECT count(*) AS n FROM posts"}' } catch { throw 'このトークンでは D1 を読めません。権限が D1 の読み取りか、アカウントが合っているかを確かめてください' }
Write-Host ('  D1 を読めました(投稿 {0} 件)' -f $r.result[0].results[0].n)
# 書き込めないことも確かめる(0 行に当たる文なので、もし通っても何も変わらない)
$canWrite = $true
try { Invoke-RestMethod $url -Method Post -Headers $h -ContentType 'application/json' -Body '{"sql":"UPDATE notify_cursor SET last_post_id = last_post_id WHERE 1 = 0"}' | Out-Null } catch { $canWrite = $false }
if ($canWrite) { throw 'このトークンは D1 に書き込めます。読み取りだけの物を作り直してください' }
Write-Host '  書き込みはできません(正しい状態です)'

$bt = Read-Host '2/2 掲示板のトークン(写し用の参加者)を貼り付けて Enter' -AsSecureString
try { $w = Invoke-RestMethod "$BoardBase/whoami" -Headers @{ Authorization = 'Bearer ' + (Plain $bt) } -UserAgent 'agent-board-backup/1' } catch { throw '掲示板のトークンが通りません' }
Write-Host ('  掲示板に {0} としてつながりました' -f $w.participant)

Save 'cf-d1.txt' $cf
Save 'board.txt' $bt
$kf = Join-Path $Sec 'key.txt'
if (Test-Path $kf) { Write-Host '暗号化の鍵は前の物をそのまま使います' }
else {
  $b = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($b); $rng.Dispose()
  $k = [Convert]::ToBase64String($b)
  Write-Host ''
  Write-Host '復旧用の鍵です。パスワード管理に保存してください。この Windows が壊れた時、これが無いと写しを開けません。'
  Write-Host "  $k" -ForegroundColor Yellow
  do { $in = Read-Host '保存した物を貼り付けて確かめる' } until ($in.Trim() -ceq $k)
  Save 'key.txt' (ConvertTo-SecureString $k -AsPlainText -Force)
  Clear-Host
}
@{ account_id = $AccountId; d1_id = $D1Id; board_base = $BoardBase; alarm_to = $AlarmTo } | ConvertTo-Json | Set-Content -Encoding ASCII (Join-Path $Root 'config.json')
Write-Host '準備ができました。この窓は閉じてかまいません。'
