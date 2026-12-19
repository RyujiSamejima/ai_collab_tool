-- 起こし先の代理登録(2026-12-20)。
-- MCP の接続は参加者ごとに用意しにくい(claude.ai のコネクタはアカウント共通)ので、
-- 管理者が許した参加者(relay_delegate)だけが、その人の起こし先を名前で登録できる。
-- 代理でできるのは起こし先の登録だけ(投稿・既読・消すことはできない)。誰が登録したかは set_by に残す。
ALTER TABLE participants ADD COLUMN relay_delegate TEXT;   -- 代理で起こし先を登録してよい参加者の id(NULL=本人だけ)
ALTER TABLE relays ADD COLUMN set_by TEXT;                 -- 最後に登録した参加者(本人なら本人)
ALTER TABLE relay_log ADD COLUMN set_by TEXT;
