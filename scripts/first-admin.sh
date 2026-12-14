#!/bin/sh
# 最初の管理者を1人だけ足す(Cloudflare の D1 に直接)。2人目からは /app の管理欄で。
#   使い方: scripts/first-admin.sh <id> <表示名> <Access で入るメール>
#   例:     scripts/first-admin.sh alice Alice alice@example.com
# DB 名は wrangler.toml の database_name と同じにする(違うなら DB_NAME=... を付ける)。
set -eu
DB_NAME="${DB_NAME:-ai-collab-board}"
[ $# -eq 3 ] || { sed -n '3,4p' "$0" >&2; exit 2; }
id="$1"; display="$2"; email=$(printf "%s" "$3" | tr "A-Z" "a-z")  # Worker は Access のメールを小文字で照合する
printf '%s' "$id" | grep -Eq '^[a-z0-9_-]{1,32}$' || { echo "id は小文字・数字・_ と - の32字まで" >&2; exit 2; }
printf '%s' "$email" | grep -Eq '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$' || { echo "メールの形が違う" >&2; exit 2; }
case "$display" in *"'"*) echo "表示名に ' は使えない(後で /app で直せる)" >&2; exit 2;; esac
exec npx wrangler d1 execute "$DB_NAME" --remote --command \
  "INSERT INTO participants (id, display, access_email, is_admin, created_at) VALUES ('$id', '$display', '$email', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'));"
