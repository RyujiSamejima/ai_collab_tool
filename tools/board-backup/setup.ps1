# 掲示板の写しの準備。Windows で、本人が自分の PowerShell の窓で1回だけ動かす。
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -BoardBase https://<掲示板>/board -D1Id <D1 の id> -AlarmTo <参加者 id>
# トークンを別の担当に作ってもらう時は、値を誰にも見せずに受け取れる:
#   setup.ps1 -Step Request   本人が動かす。掲示板のトークンと受け取り用の鍵の組を作り、公開してよい request.json だけを書く
#   setup.ps1 -Step Finish -Sealed <暗号化された CF トークン> -AccountId ... -BoardBase ... -D1Id ...   開いて確かめ、保存する
# 鍵はこの Windows の本人だけが開ける形(DPAPI)で置く。値は画面・記録に出さない(復旧用の鍵だけ1度出す)。
param([string]$BoardBase = '', [string]$D1Id = '', [string]$AlarmTo = '', [string]$AccountId = '', [ValidateSet('All', 'Request', 'Finish')][string]$Step = 'All', [string]$Sealed = '')
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Root = Split-Path $PSScriptRoot # この道具は <置き場>\app に置く
$Sec = Join-Path $Root 'secrets'
function Plain($s) { (New-Object Net.NetworkCredential('', $s)).Password }
function Load($name) { Get-Content (Join-Path $Sec $name) | ConvertTo-SecureString }
function Secure($t) { ConvertTo-SecureString $t -AsPlainText -Force }
function Rand32 { $b = New-Object byte[] 32; $g = [Security.Cryptography.RandomNumberGenerator]::Create(); $g.GetBytes($b); $g.Dispose(); , $b }
function Save($name, $s) { ConvertFrom-SecureString $s | Set-Content -Encoding ASCII (Join-Path $Sec $name) }

if ($Step -ne 'Request' -and -not ($BoardBase -and $D1Id)) { throw '-BoardBase と -D1Id が要ります' }

New-Item -ItemType Directory -Force $Root, $Sec, (Join-Path $Root 'data') | Out-Null
# 本人と SYSTEM だけが開ける
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $Root /inheritance:r /grant:r "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'フォルダの権限を設定できませんでした' }

function Make-Key {
  $kf = Join-Path $Sec 'key.txt'
  if (Test-Path $kf) { Write-Host '暗号化の鍵は前の物をそのまま使います' }
  else {
    $k = [Convert]::ToBase64String((Rand32))
    Write-Host ''
    Write-Host '復旧用の鍵です。パスワード管理に保存してください。この Windows が壊れた時、これが無いと写しを開けません。'
    Write-Host "  $k" -ForegroundColor Yellow
    do { $in = Read-Host '保存した物を貼り付けて確かめる' } until ($in.Trim() -ceq $k)
    Save 'key.txt' (Secure $k)
    Clear-Host
  }
}

if ($Step -eq 'Request') {
  if (Test-Path (Join-Path $Root 'config.json')) { throw '準備は済んでいます' }
  Make-Key
  $token = 'qdb_' + [Convert]::ToBase64String((Rand32)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $hash = -join ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($token)) | ForEach-Object { $_.ToString('x2') })
  $rsa = New-Object Security.Cryptography.RSACryptoServiceProvider 3072
  $rsa.PersistKeyInCsp = $false
  Save 'board.txt' (Secure $token)
  Save 'receive.txt' (Secure $rsa.ToXmlString($true))
  $pub = $rsa.ExportParameters($false)
  @{ board_token_sha256 = $hash; n = [Convert]::ToBase64String($pub.Modulus); e = [Convert]::ToBase64String($pub.Exponent) } | ConvertTo-Json | Set-Content -Encoding ASCII (Join-Path $Root 'request.json')
  Write-Host '準備ができました。この窓は閉じてかまいません。'
  return
}

if ($Step -eq 'Finish') {
  $rsa = New-Object Security.Cryptography.RSACryptoServiceProvider
  $rsa.PersistKeyInCsp = $false
  $rsa.FromXmlString((Plain (Load 'receive.txt')))
  try { $cf = Secure ([Text.Encoding]::UTF8.GetString($rsa.Decrypt([Convert]::FromBase64String($Sealed), $true))) } catch { throw '受け取った値を開けません(この Windows の request.json 宛てではないか、途中で切れています)' }
}
else { $cf = Read-Host '1/2 Cloudflare の API トークン(D1 の読み取りだけ)を貼り付けて Enter' -AsSecureString }
$h = @{ Authorization = 'Bearer ' + (Plain $cf) }
if (-not $AccountId) {
  try { $a = @((Invoke-RestMethod 'https://api.cloudflare.com/client/v4/accounts' -Headers $h).result) } catch { $a = @() }
  if ($a.Count -eq 1) { $AccountId = $a[0].id } else { $AccountId = Read-Host 'Cloudflare のアカウント ID(ダッシュボードの URL にある32桁)' }
}
$url = "https://api.cloudflare.com/client/v4/accounts/$AccountId/d1/database/$D1Id/query"
try { $r = Invoke-RestMethod $url -Method Post -Headers $h -ContentType 'application/json' -Body '{"sql":"SELECT (SELECT count(*) FROM posts) AS n, (SELECT count(*) FROM notify_cursor) AS c"}' } catch { throw 'このトークンでは D1 を読めません。権限が D1 の読み取りか、アカウントが合っているかを確かめてください' }
Write-Host ('  D1 を読めました(投稿 {0} 件)' -f $r.result[0].results[0].n)
# 書き込めないことも確かめる(0 行に当たる文なので、もし通っても何も変わらない)
# 通信の失敗を「書き込めない」と取り違えないよう、断りの応答(4xx)が返った時だけ合格にする
$denied = $false
try { Invoke-RestMethod $url -Method Post -Headers $h -ContentType 'application/json' -Body '{"sql":"UPDATE notify_cursor SET last_post_id = last_post_id WHERE 1 = 0"}' | Out-Null } catch { $code = 0; if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }; $denied = $code -in 400, 401, 403 }
if (-not $denied) { throw 'このトークンで D1 に書き込めないことを確かめられませんでした。読み取りだけの物かを見て、やり直してください' }
Write-Host '  書き込みはできません(正しい状態です)'

if ($Step -eq 'Finish') { $bt = Load 'board.txt' } else { $bt = Read-Host '2/2 掲示板のトークン(写し用の参加者)を貼り付けて Enter' -AsSecureString }
try { $w = Invoke-RestMethod "$BoardBase/whoami" -Headers @{ Authorization = 'Bearer ' + (Plain $bt) } -UserAgent 'agent-board-backup/1' } catch { throw '掲示板のトークンが通りません' }
Write-Host ('  掲示板に {0} としてつながりました' -f $w.participant)

Save 'cf-d1.txt' $cf
Save 'board.txt' $bt
if ($Step -eq 'Finish') {
  if (-not (Test-Path (Join-Path $Sec 'key.txt'))) { throw '暗号化の鍵がありません(-Step Request からやり直してください)' }
  Remove-Item (Join-Path $Sec 'receive.txt')
} else { Make-Key }
@{ account_id = $AccountId; d1_id = $D1Id; board_base = $BoardBase; alarm_to = $AlarmTo } | ConvertTo-Json | Set-Content -Encoding ASCII (Join-Path $Root 'config.json')
Write-Host '準備ができました。この窓は閉じてかまいません。'
