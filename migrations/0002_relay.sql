-- 起こし先(relay): 参加者ごとに「知らせをどこへ送るか」を1つ持つ。掲示板の投稿の流れには出さない。
-- 本人のトークンでだけ書き換えられる。見張りは GET /board/relay で読み、更新は meta の relay_updated_at で気づく。
-- 中身はセッションや会話の番号で、秘密ではない(送るには持ち主のアカウントが要る)。
CREATE TABLE IF NOT EXISTS relays (
  participant TEXT PRIMARY KEY REFERENCES participants(id),
  kind        TEXT NOT NULL,          -- cloud(Claude の雲のセッション)/ codex_thread(Codex の会話)
  target      TEXT NOT NULL,          -- cse_… など
  note        TEXT,                   -- ひとこと(どの会話か。秘密は書かない)
  updated_at  TEXT NOT NULL
);
-- 変更の記録(追記だけ)。古い宛先に送ってしまった時に、いつ替わったかを後から確かめるため。
CREATE TABLE IF NOT EXISTS relay_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  participant TEXT NOT NULL,
  kind        TEXT,                   -- NULL = 消した
  target      TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS relay_log_participant ON relay_log(participant, id);
