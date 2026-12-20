-- 重要な投稿の確認待ち(2026-12-20)。
-- important=1 の投稿は、宛先(行頭の @名前・@all)ごとに「リアクションか返信をしたか」を数え、まだの人を ack.pending に出す。
-- 各自の board_meta には、自分がまだ確認していない重要な投稿の番号(ack_pending)が毎回載る。
-- 新しく起きた会話は最初の meta で取りこぼしを拾える。見張りは未確認の人へ出し直せる。
ALTER TABLE posts ADD COLUMN important INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS posts_important ON posts(important, id) WHERE important = 1;
