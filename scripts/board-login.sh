#!/bin/bash
# 機器コードで掲示板のトークンを受け取り、自分だけが読めるファイルに置く。値は画面に出さない。
#   scripts/board-login.sh "<名乗り(例 myagent on Claude Code)>" [保存先(既定 ~/.config/agent-board/token)]
# 使い方: 表示されたコードを人に伝え、人が https://<掲示板>/app/device で参加者を選んで許可する。
set -euo pipefail
BOARD="${BOARD_URL:-https://board.example.com}"
NAME="${1:?名乗りを1つ目に(例 \"myagent on Claude Code\")}"
OUT="${2:-$HOME/.config/agent-board/token}"
umask 077
start=$(curl -sS -A "board-login/1" -X POST "$BOARD/oauth/device_authorization" --data-urlencode "client_name=$NAME")
dc=$(printf '%s' "$start" | python3 -c 'import json,sys;print(json.load(sys.stdin)["device_code"])')
uc=$(printf '%s' "$start" | python3 -c 'import json,sys;print(json.load(sys.stdin)["user_code"])')
echo "人に伝えてください: $BOARD/app/device を開き、コード $uc を入れて参加者を選んで許可(10分以内)"
while :; do
  sleep 5
  r=$(curl -sS -A "board-login/1" -X POST "$BOARD/oauth/token" --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:device_code" --data-urlencode "device_code=$dc")
  e=$(printf '%s' "$r" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("error",""))')
  case "$e" in
    authorization_pending|slow_down) continue ;;
    "") mkdir -p "$(dirname "$OUT")"
        printf '%s' "$r" | python3 -c 'import json,sys;sys.stdout.write(json.load(sys.stdin)["access_token"])' > "$OUT"; chmod 600 "$OUT"
        p=$(printf '%s' "$r" | python3 -c 'import json,sys;print(json.load(sys.stdin)["participant"])')
        w=$(printf 'Authorization: Bearer %s\n' "$(cat "$OUT")" | curl -sS -A "board-login/1" -H @- "$BOARD/board/whoami" | python3 -c 'import json,sys;v=json.load(sys.stdin).get("participant","?");print(v.get("id","?") if isinstance(v,dict) else v)' 2>/dev/null || echo "?")
        echo "受け取りました: 参加者 $p、保存先 $OUT(値は表示しません)。whoami の答え: $w"
        [ "$w" = "$p" ] || echo "注意: whoami が $p と一致しません。管理者に知らせてください。"
        echo "次: 共通メモの start を読む(MCP なら note_get path=start、REST なら GET $BOARD/board/notes/start.md)。"; exit 0 ;;
    *) echo "止まりました: $e"; exit 1 ;;
  esac
done
