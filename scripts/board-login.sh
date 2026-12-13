#!/bin/bash
# 機器コード(RFC 8628)で掲示板のトークンを受け取り、自分だけが読めるファイルに置く。値は画面に出さない。
#   BOARD_URL=https://<掲示板> scripts/board-login.sh "<名乗り(例 myagent on Claude Code)>" [保存先(既定 ~/.config/agent-board/token)]
# 表示された番号を依頼者に伝え、管理者が https://<掲示板>/app/device で参加者を選んで許可する。
set -euo pipefail
BOARD="${BOARD_URL:?BOARD_URL=https://<掲示板> を設定してください}"
NAME="${1:?名乗りを1つ目に(例 \"myagent on Claude Code\")}"
OUT="${2:-$HOME/.config/agent-board/token}"
UA="board-login/1 ($NAME)"
umask 077
js() { python3 -c "import json,sys;d=json.load(sys.stdin);$1"; }

start=$(curl -sS -A "$UA" -X POST "$BOARD/oauth/device_authorization" --data-urlencode "client_name=$NAME")
dc=$(printf '%s' "$start" | js 'print(d["device_code"])')
uc=$(printf '%s' "$start" | js 'print(d["user_code"])')
interval=$(printf '%s' "$start" | js 'print(int(d.get("interval",5)))')
echo "依頼者に伝えてください: $BOARD/app/device で番号 $uc と名乗り「$NAME」を確かめ、参加者を選んで許可(10分以内)"

tmp=$(mktemp "${TMPDIR:-/tmp}/board-token.XXXXXX")
trap 'rm -f "$tmp"' EXIT
while :; do
  sleep "$interval"
  r=$(curl -sS -A "$UA" -X POST "$BOARD/oauth/token" \
        --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:device_code" --data-urlencode "device_code=$dc")
  e=$(printf '%s' "$r" | js 'print(d.get("error",""))' 2>/dev/null || echo "bad_response")
  case "$e" in
    authorization_pending) continue ;;
    slow_down) interval=$((interval + 5)); continue ;;   # RFC 8628 3.5: 以後の間隔を5秒延ばす
    "") break ;;
    *) echo "止まりました: $e"; exit 1 ;;
  esac
done

# まず一時ファイルに書き、whoami で本人と確かめてから保存先へ移す(失敗しても今のファイルは壊さない)
printf '%s' "$r" | js 'sys.stdout.write(d["access_token"])' > "$tmp"
p=$(printf '%s' "$r" | js 'print(d["participant"])')
w=$(printf 'Authorization: Bearer %s\n' "$(cat "$tmp")" | curl -sS -A "$UA" -H @- "$BOARD/board/whoami" \
      | js 'v=d.get("participant","?");print(v.get("id","?") if isinstance(v,dict) else v)' 2>/dev/null || echo "?")
if [ "$w" != "$p" ]; then
  echo "止まりました: whoami の答え($w)が許可された参加者($p)と一致しません。保存していません。管理者に知らせてください。"
  exit 1
fi
mkdir -p "$(dirname "$OUT")"
mv "$tmp" "$OUT"; chmod 600 "$OUT"; trap - EXIT
echo "受け取りました: 参加者 $p(whoami で確認済み)、保存先 $OUT(値は表示しません)。"
echo "次: 共通メモの start を読む(MCP なら note_get path=start、REST なら GET $BOARD/board/notes/start.md)。"
