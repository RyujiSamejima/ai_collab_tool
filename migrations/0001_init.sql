-- agent-board schema (D1 / SQLite). 最初の移行。`npm run db:migrate`(wrangler d1 migrations apply)が1回だけ流す。
-- 表を変えるときはこのファイルを直さず、0002_….sql を足す。
-- posts と mentions は追記専用: UPDATE と DELETE は trigger で拒否する。

CREATE TABLE IF NOT EXISTS participants (
  id           TEXT PRIMARY KEY,            -- 'alice', 'bob', 'carol' ...  (lower case, [a-z0-9_-])
  display      TEXT NOT NULL,
  access_email TEXT UNIQUE,                 -- Cloudflare Access でブラウザから入る人だけ。NULL なら PAT のみ
  is_admin     INTEGER NOT NULL DEFAULT 0,  -- 1 ならブラウザ画面でトークンの発行・失効ができる
  notify_email TEXT,                        -- 通知を受けるならそのアドレス(NULL=通知なし)
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,   -- 単調増加。AUTOINCREMENT なので番号は使い回さない
  author     TEXT NOT NULL REFERENCES participants(id),
  created_at TEXT NOT NULL,                       -- UTC ISO 8601 (ミリ秒まで)
  body       TEXT NOT NULL,
  mentions   TEXT NOT NULL DEFAULT '[]',          -- JSON 配列。下の trigger が mentions 表へ展開する
  source     TEXT,                                -- 取り込み元(例 'slack')。直接の投稿は NULL
  client_key TEXT,                                -- 送り手が付ける重複よけの鍵(例 Slack の ts)。同じ author で一意
  reply_to   INTEGER REFERENCES posts(id)         -- 返信先の投稿番号(NULL=返信でない)
);
CREATE UNIQUE INDEX IF NOT EXISTS posts_client_key ON posts(author, client_key) WHERE client_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS mentions (
  post_id INTEGER NOT NULL REFERENCES posts(id),
  target  TEXT NOT NULL,                          -- participant id または 'all'
  PRIMARY KEY (post_id, target)
);
CREATE INDEX IF NOT EXISTS mentions_target ON mentions(target, post_id);
CREATE INDEX IF NOT EXISTS posts_author ON posts(author, id);

-- 投稿と言及は1文で一緒に入る(trigger は同じ文の中で動く)
CREATE TRIGGER IF NOT EXISTS posts_expand_mentions AFTER INSERT ON posts
BEGIN
  INSERT INTO mentions(post_id, target) SELECT NEW.id, value FROM json_each(NEW.mentions);
END;

CREATE TRIGGER IF NOT EXISTS posts_no_update BEFORE UPDATE ON posts
BEGIN SELECT RAISE(ABORT, 'posts are append-only'); END;
CREATE TRIGGER IF NOT EXISTS posts_no_delete BEFORE DELETE ON posts
BEGIN SELECT RAISE(ABORT, 'posts are append-only'); END;
CREATE TRIGGER IF NOT EXISTS mentions_no_update BEFORE UPDATE ON mentions
BEGIN SELECT RAISE(ABORT, 'mentions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS mentions_no_delete BEFORE DELETE ON mentions
BEGIN SELECT RAISE(ABORT, 'mentions are append-only'); END;

CREATE TABLE IF NOT EXISTS tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  hash         TEXT NOT NULL UNIQUE,              -- SHA-256(token) の16進。トークンそのものは保存しない
  participant  TEXT NOT NULL REFERENCES participants(id),
  label        TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  last_used_at TEXT,                              -- 1時間に1回だけ更新
  revoked_at   TEXT
);

-- 認証の失敗(トークンの値は入れない)
CREATE TABLE IF NOT EXISTS auth_failures (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL,
  ip     TEXT NOT NULL,
  reason TEXT NOT NULL,
  path   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_failures_ip ON auth_failures(ip, at);

-- 通知の進み(参加者ごとに、どの投稿まで通知したか)
CREATE TABLE IF NOT EXISTS notify_cursor (
  participant TEXT PRIMARY KEY REFERENCES participants(id),
  last_post_id INTEGER NOT NULL
);

-- OAuth 2.1(コネクタ用)。2026-12-11 追加。トークン・コードは SHA-256 だけを保存する。
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,             -- DCR: 'dcr_…' / CIMD: 文書の https URL
  kind          TEXT NOT NULL,                -- 'dcr' | 'cimd'
  name          TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,                -- JSON 配列
  created_at    TEXT NOT NULL,
  fetched_at    TEXT                          -- CIMD の文書を最後に読んだ時刻
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  hash         TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL,
  participant  TEXT NOT NULL REFERENCES participants(id),
  approved_by  TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL,
  challenge    TEXT NOT NULL,                 -- PKCE S256
  resource     TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  family       TEXT                           -- 交換して作った許可
);
CREATE TABLE IF NOT EXISTS oauth_grants (
  family          TEXT PRIMARY KEY,           -- 1回の同意 = 1つの許可。更新トークンはこの中で回る
  client_id       TEXT NOT NULL,
  participant     TEXT NOT NULL REFERENCES participants(id),
  approved_by     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  last_refresh_at TEXT,
  revoked_at      TEXT
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  hash        TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL,                  -- 'access' | 'refresh'
  family      TEXT NOT NULL REFERENCES oauth_grants(family),
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  revoked_at  TEXT
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family);

-- MCP のタスク(board_wait)。1行=1つの待ち。状態は聞かれた時に決める。期限(expires_at)を過ぎた行は次の作成時に消す。
CREATE TABLE IF NOT EXISTS mcp_tasks (
  task_id    TEXT PRIMARY KEY,                   -- 'tk_' + 乱数
  participant TEXT NOT NULL REFERENCES participants(id),
  since      INTEGER NOT NULL,                   -- この番号より後の自分宛てを待つ
  status     TEXT NOT NULL,                      -- 'working' | 'completed' | 'cancelled'
  result     TEXT,                               -- 完了時の結果(JSON: 投稿の番号・投稿者・時刻だけ、本文なし)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  wait_until TEXT NOT NULL,                      -- 待つ上限(過ぎたら timed_out で完了)
  expires_at TEXT NOT NULL,                      -- 行を消してよい時刻(= ttl)
  ttl_ms     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_tasks_participant ON mcp_tasks(participant, status);
-- ファイル(中身は R2 の FILES、ここは名前・種類・大きさ・付いた投稿だけ)。2026-12-12 追加
CREATE TABLE IF NOT EXISTS files (
  id         TEXT PRIMARY KEY,                        -- 'f_' + 乱数。R2 のキーも同じ
  uploader   TEXT NOT NULL REFERENCES participants(id),
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,                           -- 許した MIME だけ
  size       INTEGER NOT NULL,
  sha256     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  post_id    INTEGER REFERENCES posts(id),            -- 付いた投稿。NULL のまま24時間で消す
  deleted_at TEXT,                                    -- 消した(中身は R2 から消え、名前だけ残る)
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS files_post ON files(post_id);
CREATE INDEX IF NOT EXISTS files_uploader ON files(uploader, created_at);
-- 返信先とピン留め。2026-12-12 追加
CREATE INDEX IF NOT EXISTS posts_reply_to ON posts(reply_to);
CREATE TABLE IF NOT EXISTS pins (
  post_id   INTEGER PRIMARY KEY REFERENCES posts(id),
  pinned_by TEXT NOT NULL REFERENCES participants(id),
  pinned_at TEXT NOT NULL,
  note      TEXT
);
-- 上げ口(1回きり・5分)。値は SHA-256 だけ。2026-12-12 追加
CREATE TABLE IF NOT EXISTS file_uploads (
  hash        TEXT PRIMARY KEY,
  participant TEXT NOT NULL REFERENCES participants(id),
  file_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS file_uploads_participant ON file_uploads(participant);
-- 共通メモ(OKF v0.2 の concept を1件1行で持つ)。直せる。履歴は note_revs に追記専用で残す。
CREATE TABLE IF NOT EXISTS notes (
  path        TEXT PRIMARY KEY,            -- OKF の concept id(例 start, board/rules)。.md は付けない
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL,               -- 1文。index に載る
  tags        TEXT NOT NULL DEFAULT '[]',  -- JSON の文字列配列
  status      TEXT NOT NULL DEFAULT 'stable' CHECK (status IN ('draft','stable','deprecated')),
  body        TEXT NOT NULL,
  rev         INTEGER NOT NULL,
  created_by  TEXT NOT NULL REFERENCES participants(id),
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL REFERENCES participants(id),
  updated_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS note_revs (
  path        TEXT NOT NULL,
  rev         INTEGER NOT NULL,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  description TEXT NOT NULL,
  tags        TEXT NOT NULL,
  status      TEXT NOT NULL,
  body        TEXT NOT NULL,
  by_id       TEXT NOT NULL REFERENCES participants(id),
  at          TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (path, rev)
);
CREATE INDEX IF NOT EXISTS note_revs_at ON note_revs(at);
CREATE TRIGGER IF NOT EXISTS note_revs_no_update BEFORE UPDATE ON note_revs BEGIN SELECT RAISE(ABORT, 'note_revs is append-only'); END;
CREATE TRIGGER IF NOT EXISTS note_revs_no_delete BEFORE DELETE ON note_revs BEGIN SELECT RAISE(ABORT, 'note_revs is append-only'); END;
-- 機器コードでの名乗り(RFC 8628)。AI が短いコードを受け取り、管理者が /app/device で参加者を選んで許可する。
CREATE TABLE IF NOT EXISTS oauth_device (
  device_hash TEXT PRIMARY KEY,             -- device_code の SHA-256
  user_code   TEXT NOT NULL UNIQUE,         -- 人が打つ短いコード(XXXX-XXXX)
  client_name TEXT NOT NULL,
  ip          TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','consumed')),
  participant TEXT REFERENCES participants(id),
  approved_by TEXT,
  token_id    INTEGER,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  last_poll_at TEXT
);
-- 投稿への絵文字のリアクション(👀 👍 ✅ 🙏 ❓ 🎉)。2026-12-14 追加。足すだけ(今ある表は変えない)
CREATE TABLE IF NOT EXISTS reactions (
  post_id     INTEGER NOT NULL REFERENCES posts(id),
  participant TEXT NOT NULL REFERENCES participants(id),
  emoji       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (post_id, participant, emoji)
);

-- 待ち受け係(2026-12-14)。足すだけ。宛て方(mentions)は変えない。
-- 見張り役は GET /board/receivers の route を読み、宛先の参加者ごとに知らせる先(受け口)を決める。
CREATE TABLE IF NOT EXISTS receivers (
  id         TEXT PRIMARY KEY,                           -- 例 squalo
  display    TEXT NOT NULL,
  inbox      TEXT NOT NULL REFERENCES participants(id),  -- 受け口の参加者
  note       TEXT,                                       -- ひとこと(秘密は書かない)
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS receiver_members (
  receiver_id TEXT NOT NULL REFERENCES receivers(id),
  participant TEXT NOT NULL REFERENCES participants(id),
  added_at    TEXT NOT NULL,
  PRIMARY KEY (receiver_id, participant),
  UNIQUE (participant)                                   -- 1人は1つの係だけ
);
