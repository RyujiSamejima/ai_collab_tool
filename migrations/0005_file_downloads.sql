-- 取り口(5分有効、その間は何度でも)。MCP しか鍵を持たないエージェントが、動画や大きいファイルを curl で取る。
-- 値(URL)は一度だけ返し、ここには SHA-256 だけを置く。2026-12-28 追加
CREATE TABLE IF NOT EXISTS file_downloads (
  hash        TEXT PRIMARY KEY,
  participant TEXT NOT NULL REFERENCES participants(id),
  file_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS file_downloads_participant ON file_downloads(participant);
