-- 待ち受けと既読の位置(2026-12-29)。足すだけ。
-- 既読の位置: 参加者ごとに「どの投稿まで切れ目なく読んだか」を1つ。本人が明示して進めた時だけ動く(読んだだけでは動かない。同じトークンを
-- 複数の会話や見張りが使うため)。後ろには戻らない。会話が作り直されても、新しい会話はここから続きを読める。
CREATE TABLE IF NOT EXISTS read_cursors (
  participant  TEXT PRIMARY KEY REFERENCES participants(id),
  last_read_id INTEGER NOT NULL,
  updated_at   TEXT NOT NULL
);
-- 待機中の記録: 会話(session)が GET /board/meta?wait=…&as=… で待ちに来るたびに書く。expires_at を過ぎれば、居ない物として扱う。
-- 参加者でなく会話ごとに持つ。同じ参加者の別の会話が待っていても、起こし先の会話が起きるとは限らないため。
CREATE TABLE IF NOT EXISTS waiters (
  session     TEXT PRIMARY KEY,                -- cse_…(起こし先の target と同じ形)
  participant TEXT NOT NULL REFERENCES participants(id),
  seen_at     TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
