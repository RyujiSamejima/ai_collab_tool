// 掲示板(agent-board)の写し。本番は読むだけ。Node 22.13 以上、追加の部品なし。
//   node board-backup.mjs backup            写しを1世代取り、隔離検査に合格したら残す
//   node board-backup.mjs ledger            台帳だけ更新する(1時間ごと)
//   node board-backup.mjs ledger final      本番の書き込みを止めた後に、最後の台帳を取る(止めたことは人が確かめる)
//   node board-backup.mjs ledger rebuild    台帳が無い・壊れた・古い時に、履歴・世代・本番から作り直す
//   node board-backup.mjs verify [世代]     残してある世代をメモリの中で復元して検査する(既定は最新)
//   node board-backup.mjs extract <世代> <空のフォルダ> [full]  復元用に平文で取り出す(扱いに注意)。既定は読み取り専用・添付なし
// 環境変数: BACKUP_ROOT, BACKUP_KEY(32バイトの base64)、CF_ACCOUNT_ID, CF_D1_TOKEN(D1 の読み取りだけ), D1_ID, BOARD_BASE(https://<掲示板>/board), BOARD_TOKEN, ALARM_TO(失敗を知らせる参加者の id)
import { DatabaseSync } from "node:sqlite";
import { createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, rmSync, existsSync, appendFileSync, openSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";

const E = process.env;
const ROOT = E.BACKUP_ROOT;
const CF = E.CF_API_BASE || "https://api.cloudflare.com/client/v4";
const BOARD = E.BOARD_BASE;
const UA = "agent-board-backup/1";
const KEEP_DAYS = 30; // 世代を残す日数
const KEEP_MIN = 7; // 日数を過ぎても、正常な世代をこれだけは残す
const GEN_RE = /^\d{8}T\d{6}Z$/;
const FILE_ID_RE = /^f_[A-Za-z0-9_-]{16,40}$/;
const NAME_RE = /^[a-z_][a-z0-9_]*$/;
const P = { gen: join(ROOT || "", "gen"), blob: join(ROOT || "", "blobs"), ledger: join(ROOT || "", "ledger.json"), history: join(ROOT || "", "ledger-history.ndjson"), status: join(ROOT || "", "status.json"), lock: join(ROOT || "", "lock") };
// 復元した時に中身を空にする表(古い認証・上げ口・取り口・待ち・起こし先)。表を足したら、ここに入れるか残すかを test/board-backup.test.mjs で決める
const WIPE = ["oauth_tokens", "oauth_codes", "oauth_grants", "oauth_clients", "oauth_device", "tokens", "file_uploads", "file_downloads", "mcp_tasks", "waiters", "relays"];
const TRIGGERS = ["posts_no_update", "posts_no_delete", "note_revs_no_update", "note_revs_no_delete", "mentions_no_update", "mentions_no_delete", "posts_expand_mentions"];

class Fail extends Error {} // 投稿に載せてよい、値を含まない文だけを入れる
const sha = (b) => createHash("sha256").update(b).digest("hex");
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lit = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
const need = (...names) => { for (const n of names) if (!E[n]) throw new Fail(`環境変数 ${n} がありません`); };

// ---- 暗号化(AES-256-GCM。名前も結び付けるので、別の場所へ置き換えた物は開けない)
function key() {
  const k = Buffer.from(E.BACKUP_KEY || "", "base64");
  if (k.length !== 32) throw new Fail("BACKUP_KEY が正しくありません");
  return k;
}
function seal(name, buf) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
function open(name, buf) {
  try {
    const d = createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
    d.setAAD(Buffer.from(name));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
  } catch { throw new Fail(`写しを開けません(鍵が違うか、壊れています): ${name}`); }
}
function put(path, data) { // 途中で止まっても半端な物を残さない
  const tmp = path + ".tmp";
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}
const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
const gens = () => (existsSync(P.gen) ? readdirSync(P.gen).filter((d) => GEN_RE.test(d)).sort() : []);
const genTime = (g) => Date.parse(g.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
const blobIds = () => (existsSync(P.blob) ? readdirSync(P.blob).filter((f) => f.endsWith(".enc")).map((f) => f.slice(0, -4)).filter((id) => FILE_ID_RE.test(id)) : []);

// ---- 取得
async function http(url, opts, what) {
  for (let i = 0; ; i++) {
    let r = null;
    try { r = await fetch(url, { ...opts, headers: { "user-agent": UA, ...opts.headers }, signal: AbortSignal.timeout(120_000), redirect: "error" }); } catch {}
    if (r && r.ok) return r;
    if (r && r.status !== 429 && r.status < 500) throw new Fail(`${what}: HTTP ${r.status}`);
    if (i >= 3) throw new Fail(`${what}: ${r ? "HTTP " + r.status : "つながりません"}`);
    await sleep(Number(E.RETRY_MS || 5000) * 2 ** i);
  }
}
async function d1(sql) {
  if (!/^\s*SELECT\b/i.test(sql)) throw new Error("読み取りだけ");
  const r = await http(`${CF}/accounts/${E.CF_ACCOUNT_ID}/d1/database/${E.D1_ID}/query`, {
    method: "POST", headers: { authorization: `Bearer ${E.CF_D1_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sql }),
  }, "D1 の読み取り");
  const j = await r.json();
  if (!j.success) throw new Fail("D1 の読み取り: 失敗の応答");
  return j.result.map((x) => x.results);
}
const SCHEMA_SQL = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid";

// 全表を1回の要求で読む。前後で件数・番号・版の合計が同じ時だけ使う(読む途中の書き込みで食い違った写しを残さない)
async function snapshot() {
  for (let i = 0; i < 5; i++) {
    const [schema] = await d1(SCHEMA_SQL);
    const tables = schema.filter((o) => o.type === "table").map((o) => o.name);
    if (!tables.includes("posts") || !tables.every((t) => NAME_RE.test(t))) throw new Fail("D1 の表の形が想定と違います");
    // 指紋の副問い合わせは1つの SELECT にまとめる(1文なので、その時点で揃った値になる)
    const mark = "SELECT " + tables.map((t) => `(SELECT count(*) FROM ${t}) AS ${t}`).join(", ") +
      ", (SELECT coalesce(max(id),0) FROM posts) AS _max_post, (SELECT count(*) FROM files WHERE deleted_at IS NOT NULL) AS _deleted, (SELECT count(*) FROM files WHERE post_id IS NOT NULL) AS _attached, (SELECT coalesce(sum(rev),0) FROM notes) AS _revs";
    const res = await d1([mark, SCHEMA_SQL, "SELECT name, seq FROM sqlite_sequence", ...tables.map((t) => `SELECT * FROM ${t}`), mark].join(";\n"));
    if (res.length !== tables.length + 4) throw new Fail("D1 の応答の数が合いません");
    const [m0, schema2, seq] = res;
    const m1 = res[res.length - 1];
    const data = Object.fromEntries(tables.map((t, k) => [t, res[k + 3]]));
    if (JSON.stringify(m0) === JSON.stringify(m1) && JSON.stringify(schema) === JSON.stringify(schema2) && tables.every((t) => data[t].length === m0[0][t])) return { schema, seq, data, tables };
    await sleep(2000);
  }
  throw new Fail("読んでいる間に書き込みが続き、揃った写しが取れませんでした");
}
function toSql({ schema, seq, data, tables }) {
  const out = ["PRAGMA defer_foreign_keys=TRUE;"];
  for (const o of schema) if (o.type === "table") out.push(o.sql + ";");
  for (const t of tables) for (const r of data[t]) {
    const cols = Object.keys(r);
    out.push(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES(${cols.map((c) => lit(r[c])).join(",")});`);
  }
  out.push("DELETE FROM sqlite_sequence;");
  for (const s of seq) out.push(`INSERT INTO sqlite_sequence(name,seq) VALUES(${lit(s.name)},${lit(s.seq)});`);
  for (const o of schema) if (o.type !== "table") out.push(o.sql + ";"); // 索引と trigger は最後(先に作ると宛先が二重に入る)
  return out.join("\n") + "\n";
}

// ---- 台帳: 使った最大の番号と、消した添付。世代とは別に置き、減らさない
class LedgerProblem extends Fail {}
const EMPTY = { high_water: 0, known: [], deleted_files: [] };
const goodDeleted = (f) => f && FILE_ID_RE.test(f.id) && Number.isFinite(Date.parse(f.deleted_at));
const goodLedger = (l) => l && Number.isInteger(l.high_water) && l.high_water >= 0 && Number.isFinite(Date.parse(l.updated_at)) && Array.isArray(l.known) && l.known.every((id) => FILE_ID_RE.test(id)) && Array.isArray(l.deleted_files) && l.deleted_files.every(goodDeleted);
const goodEntry = (e) => e && Number.isInteger(e.high_water) && Array.isArray(e.deleted) && e.deleted.every(goodDeleted);
const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
const historyEntries = () => (existsSync(P.history) ? readFileSync(P.history, "utf8").split("\n").filter(Boolean).map(parse) : []);

// 台帳を読む。null は「まだ何も取っていない」時だけ。写しがあるのに台帳が無い・壊れた・古い時は、新規扱いにせず止める
function loadLedger() {
  if (!existsSync(P.ledger)) {
    if (gens().length || blobIds().length || existsSync(P.history)) throw new LedgerProblem("写しがあるのに台帳がありません(ledger rebuild で作り直してください)");
    return null;
  }
  const led = parse(readFileSync(P.ledger, "utf8"));
  if (!goodLedger(led)) throw new LedgerProblem("台帳が壊れています(ledger rebuild で作り直してください)");
  const hist = historyEntries();
  if (!hist.length || !hist.every(goodEntry)) throw new LedgerProblem("台帳の履歴が無いか、壊れています(ledger rebuild で作り直してください)");
  const del = new Set(led.deleted_files.map((f) => f.id));
  const last = gens().at(-1);
  if (hist.some((e) => e.high_water > led.high_water || e.deleted.some((f) => !del.has(f.id))) || (last && Date.parse(led.updated_at) < genTime(last))) throw new LedgerProblem("台帳が履歴か世代より古い物です(ledger rebuild で作り直してください)");
  return led;
}
function updateLedger(old, highWater, files, stopped = null) {
  const first = !old;
  old = old || EMPTY;
  if (highWater < old.high_water) throw new Fail(`投稿番号が台帳より戻っています(台帳 ${old.high_water}、本番 ${highWater})`);
  const at = nowIso();
  const del = new Map(old.deleted_files.map((f) => [f.id, f]));
  const cur = new Set(files.map((f) => f.id));
  const added = [];
  const add = (f) => { if (!del.has(f.id)) { del.set(f.id, f); added.push(f); } };
  for (const f of files) if (f.deleted_at) add({ id: f.id, deleted_at: f.deleted_at, deleted_by: f.deleted_by });
  for (const id of old.known) if (!cur.has(id)) add({ id, deleted_at: at, deleted_by: null }); // 投稿に付く前に消えた物は行ごと無くなる
  const led = { updated_at: at, high_water: highWater, known: [...cur].sort(), deleted_files: [...del.values()], ...(stopped ? { final_at: at, stopped } : {}) };
  if (first || highWater !== old.high_water || added.length) appendFileSync(P.history, JSON.stringify({ at, high_water: highWater, deleted: added }) + "\n");
  put(P.ledger, JSON.stringify(led));
  return led;
}
// 手元に残っている物を全部合わせる。本番に今ある添付は本番で分かるので、「前はあったが今は無い物」を拾えればよい
function rebuildBase() {
  const base = { high_water: 0, known: new Set(blobIds()), deleted: new Map() };
  const take = (hw, dels) => { base.high_water = Math.max(base.high_water, hw); for (const f of dels) if (goodDeleted(f) && !base.deleted.has(f.id)) base.deleted.set(f.id, f); };
  const old = existsSync(P.ledger) ? parse(readFileSync(P.ledger, "utf8")) : null;
  if (goodLedger(old)) { take(old.high_water, old.deleted_files); old.known.forEach((id) => base.known.add(id)); }
  for (const e of historyEntries()) if (goodEntry(e)) take(e.high_water, e.deleted);
  let skipped = 0;
  for (const g of gens()) {
    try { const { man } = readGen(join(P.gen, g), g); take(man.max_post_id, []); man.files.forEach((f) => base.known.add(f.id)); } catch { skipped++; }
  }
  return { skipped, old: { high_water: base.high_water, known: [...base.known], deleted_files: [...base.deleted.values()] } };
}
// 本番が止まったままかを見分ける値。どの DB の物かも入れる。1文なので同じ時点で揃う
async function stoppedMark() {
  const [rows] = await d1("SELECT (SELECT seq FROM sqlite_sequence WHERE name='posts') AS seq, (SELECT count(*) FROM files) AS files, (SELECT count(*) FROM files WHERE deleted_at IS NOT NULL) AS deleted, (SELECT count(*) FROM notes) AS notes, (SELECT coalesce(sum(rev),0) FROM notes) AS revs, (SELECT count(*) FROM reactions) AS reactions, (SELECT count(*) FROM pins) AS pins");
  return sha(E.D1_ID + JSON.stringify(rows[0]));
}
// full で取り出す直前に、最後の台帳を取った時から本番が動いていないことを確かめる。動いていたら最後の扱いを取り消す
async function assertStillStopped(led) {
  need("CF_ACCOUNT_ID", "CF_D1_TOKEN", "D1_ID");
  if (await stoppedMark() === led.stopped) return;
  const { final_at, stopped, ...rest } = led;
  put(P.ledger, JSON.stringify(rest));
  throw new Fail("最後の台帳を取った後に本番が動いています。最後の扱いを取り消しました(書き込みを止めて ledger final からやり直してください)");
}
async function ledgerOnly(mode) {
  if (mode && mode !== "final" && mode !== "rebuild") throw new Fail("使い方: ledger [final | rebuild]");
  need("CF_ACCOUNT_ID", "CF_D1_TOKEN", "D1_ID");
  let old, skipped = 0;
  if (mode === "rebuild") { key(); ({ old, skipped } = rebuildBase()); } else old = loadLedger();
  const stopped = mode === "final" ? await stoppedMark() : null; // 先に取る(この後に動けば、取り出す時に食い違う)
  // 1文で読む(番号と添付の一覧が同じ時点になる)
  const [rows] = await d1("SELECT s.seq, f.id, f.deleted_at, f.deleted_by FROM sqlite_sequence s LEFT JOIN files f ON 1=1 WHERE s.name='posts'");
  if (!rows.length) throw new Fail("投稿番号を読めません");
  const seq = rows[0].seq;
  if (mode === "rebuild") {
    if (seq < old.high_water) throw new Fail(`投稿番号が手元の記録より戻っています(手元 ${old.high_water}、本番 ${seq})`);
    const tag = ".old-" + nowIso().replace(/[-:.]/g, "");
    for (const p of [P.history, P.ledger]) if (existsSync(p)) renameSync(p, p + tag); // 前の物は消さずに横へ置く
    put(P.history, JSON.stringify({ at: nowIso(), high_water: old.high_water, deleted: old.deleted_files }) + "\n");
  }
  const led = updateLedger(old, seq, rows.filter((r) => r.id), stopped);
  console.log(`台帳 ${led.updated_at} 最大の番号 ${led.high_water} 消した添付 ${led.deleted_files.length}${skipped ? ` 開けなかった世代 ${skipped}` : ""}${led.final_at ? " 最後の台帳" : ""}`);
}

// ---- 検査: メモリの中で復元し、公開してよい形に直す SQL も試す。平文はディスクに書かない
// 参加者は全員止め、管理者・ブラウザの入口・代理も外す。使わせる人は、今の許可リストから入れ直す
function sanitizeSql(led) {
  const sql = [...WIPE.map((t) => `DELETE FROM ${t};`), "UPDATE participants SET active = 0, is_admin = 0, access_email = NULL, notify_email = NULL, relay_delegate = NULL;"];
  for (const f of led.deleted_files) {
    sql.push(`UPDATE files SET deleted_at = ${lit(f.deleted_at)}, deleted_by = ${lit(f.deleted_by)} WHERE id = ${lit(f.id)} AND post_id IS NOT NULL AND deleted_at IS NULL;`);
    sql.push(`DELETE FROM files WHERE id = ${lit(f.id)} AND post_id IS NULL;`);
  }
  sql.push(`UPDATE sqlite_sequence SET seq = max(seq, ${Number(led.high_water)}) WHERE name = 'posts';`);
  return sql.join("\n") + "\n";
}
// 台帳が最後の物だと言えない時に足す。投稿・メモ・添付の書き込みを DB で止め、添付は全部「消した」扱い(410)にする
const LOCKED = ["posts", "files", "file_uploads", "notes", "note_revs", "reactions", "pins"];
function lockSql() {
  const sql = [`UPDATE files SET deleted_at = ${lit(nowIso())} WHERE deleted_at IS NULL;`];
  for (const t of LOCKED) for (const op of ["INSERT", "UPDATE", "DELETE"]) sql.push(`CREATE TRIGGER restore_lock_${t}_${op.toLowerCase()} BEFORE ${op} ON ${t} BEGIN SELECT RAISE(ABORT, 'restored_read_only'); END;`);
  return sql.join("\n") + "\n";
}
function readGen(dir, name) {
  const get = (f) => open(`${name}/${f}`, readFileSync(join(dir, f + ".enc")));
  const man = JSON.parse(get("manifest.json").toString("utf8"));
  const sql = get("d1.sql");
  return { man, sql };
}
// 「世代の整合」(写しそのものが揃っているか)と「復旧」(戻した時に安全か)を分けて返す
function verifyGen(dir, name, led) {
  const checks = [], restore = [];
  const check = (label, ok) => checks.push([label, !!ok]);
  const safe = (label, ok) => restore.push([label, !!ok]);
  const { man, sql } = readGen(dir, name);
  check("SQL の sha256", sha(sql) === man.sql_sha256);
  safe("台帳があり、写しより古くない", led && led.high_water >= man.max_post_id && Date.parse(led.updated_at) >= Date.parse(man.taken_at));
  const db = new DatabaseSync(":memory:");
  const n = (q, ...a) => Object.values(db.prepare(q).get(...a))[0];
  const none = (q) => db.prepare(q).all().length === 0;
  db.exec("BEGIN;\n" + sql.toString("utf8") + "\nCOMMIT;");
  check("integrity_check", n("PRAGMA integrity_check") === "ok");
  check("外部キー", none("PRAGMA foreign_key_check"));
  check("表ごとの件数", Object.keys(man.counts).length > 0 && Object.entries(man.counts).every(([t, c]) => NAME_RE.test(t) && n(`SELECT count(*) FROM "${t}"`) === c));
  check("最大の投稿番号", n("SELECT coalesce(max(id),0) FROM posts") === man.max_post_id);
  check("返信の親がある", none("SELECT 1 FROM posts p LEFT JOIN posts r ON r.id=p.reply_to WHERE p.reply_to IS NOT NULL AND r.id IS NULL"));
  check("宛先", none("SELECT p.id, j.value FROM posts p, json_each(p.mentions) j EXCEPT SELECT post_id, target FROM mentions") && none("SELECT post_id, target FROM mentions EXCEPT SELECT p.id, j.value FROM posts p, json_each(p.mentions) j"));
  check("メモの履歴に抜けがない", none("SELECT path FROM note_revs GROUP BY path HAVING min(rev)<>1 OR count(*)<>max(rev)"));
  check("メモの今の内容と最新の履歴", none("SELECT 1 FROM notes n LEFT JOIN note_revs r ON r.path=n.path AND r.rev=n.rev WHERE r.path IS NULL OR r.body<>n.body OR r.title<>n.title OR r.status<>n.status OR n.rev<>(SELECT max(rev) FROM note_revs x WHERE x.path=n.path)"));
  check("trigger", TRIGGERS.every((t) => n("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name=?", t) === 1));
  // 添付: 写した時に生きていた物は、後から消した物を除いて中身が揃っている
  const gone = new Set((led ? led.deleted_files : []).map((f) => f.id));
  const live = db.prepare("SELECT id, size, sha256 FROM files WHERE deleted_at IS NULL").all();
  const bad = live.filter((f) => {
    if (gone.has(f.id)) return false;
    const p = join(P.blob, f.id + ".enc");
    if (!FILE_ID_RE.test(f.id) || !existsSync(p)) return true;
    try { const b = open("blob/" + f.id, readFileSync(p)); return b.length !== f.size || sha(b) !== f.sha256; } catch { return true; }
  });
  check("添付の中身と sha256", bad.length === 0);
  db.exec("BEGIN;" + sanitizeSql(led || EMPTY) + "COMMIT;");
  safe("古い認証・起こし先・通知先が消える", WIPE.every((t) => n(`SELECT count(*) FROM ${t}`) === 0));
  safe("参加者が全員止まり、管理者とブラウザの入口が残らない", none("SELECT 1 FROM participants WHERE active <> 0 OR is_admin <> 0 OR access_email IS NOT NULL OR notify_email IS NOT NULL OR relay_delegate IS NOT NULL"));
  safe("消した添付が生き返らない", led && db.prepare("SELECT id FROM files WHERE deleted_at IS NULL").all().every((f) => !gone.has(f.id)));
  safe("次の番号が使った番号より先", led && n("SELECT seq FROM sqlite_sequence WHERE name='posts'") >= led.high_water);
  db.exec("BEGIN;" + lockSql() + "COMMIT;");
  const refused = (q) => { try { db.exec(q); return false; } catch (e) { return /restored_read_only/.test(e.message); } };
  safe("読み取り専用の形で、投稿が拒まれ、添付が全部止まる", refused("INSERT INTO posts(author, created_at, body, mentions) SELECT id, created_at, 'x', '[]' FROM participants LIMIT 1") && none("SELECT 1 FROM files WHERE deleted_at IS NULL"));
  db.close();
  const good = (l) => l.every((c) => c[1]);
  return { intact: good(checks), ok: good(checks) && good(restore), checks, restore, man, live: live.length };
}
const gapText = (man, led) => `この世代の時刻(UTC) ${man.taken_at} / 世代の最後の投稿 ${man.max_post_id} / 台帳の最大の番号 ${led ? led.high_water : "不明"}${led ? (led.high_water > man.max_post_id ? `。${man.max_post_id + 1}〜${led.high_water} の投稿は、この世代に入っていません` : "") : ""}。世代の時刻より後のメモやリアクションの変更も入っていません`;
const failed = (l) => l.filter((c) => !c[1]).map((c) => c[0]).join("、");

// ---- 1世代取る
async function backup() {
  need("CF_ACCOUNT_ID", "CF_D1_TOKEN", "D1_ID", "BOARD_BASE", "BOARD_TOKEN");
  key();
  const old = loadLedger();
  const t0 = Date.now();
  const taken = nowIso();
  const snap = await snapshot();
  const readMs = Date.now() - t0;
  const files = snap.data.files;
  const seq = (snap.seq.find((s) => s.name === "posts") || { seq: 0 }).seq;
  const led = updateLedger(old, seq, files); // 添付より先に残す(初回が途中で止まっても、次に続けられる)
  // 添付は掲示板から取り、D1 の sha256 と照合する。前に取った物は取り直さない
  let fetched = 0;
  for (const f of files) {
    if (f.deleted_at) continue;
    if (!FILE_ID_RE.test(f.id)) throw new Fail("添付の id の形が違います");
    const p = join(P.blob, f.id + ".enc");
    if (existsSync(p)) { try { if (sha(open("blob/" + f.id, readFileSync(p))) === f.sha256) continue; } catch {} }
    const b = Buffer.from(await (await http(`${BOARD}/files/${f.id}`, { headers: { authorization: `Bearer ${E.BOARD_TOKEN}` } }, "添付の取得")).arrayBuffer());
    if (b.length !== f.size || sha(b) !== f.sha256) throw new Fail("添付の中身が D1 の sha256 と合いません");
    put(p, seal("blob/" + f.id, b));
    fetched++;
    await sleep(Number(E.FILE_GAP_MS || 700)); // 掲示板の上限(60秒に120回)の内側
  }
  const sql = Buffer.from(toSql(snap));
  const man = { taken_at: taken, counts: Object.fromEntries(snap.tables.map((t) => [t, snap.data[t].length])), max_post_id: snap.data.posts.reduce((m, p) => Math.max(m, p.id), 0), sql_sha256: sha(sql), files: files.filter((f) => !f.deleted_at).map((f) => ({ id: f.id, size: f.size, sha256: f.sha256 })) };
  const name = taken.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const tmp = join(P.gen, "tmp-" + name);
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, "d1.sql.enc"), seal(`${name}/d1.sql`, sql));
  writeFileSync(join(tmp, "manifest.json.enc"), seal(`${name}/manifest.json`, Buffer.from(JSON.stringify(man))));
  const v = verifyGen(tmp, name, led);
  if (!v.ok) { rmSync(tmp, { recursive: true, force: true }); throw new Fail("隔離検査が不合格: " + failed([...v.checks, ...v.restore])); }
  renameSync(tmp, join(P.gen, name));
  prune(led);
  const st = { ok: true, last_success: taken, generation: name, generations: gens().length, posts: man.counts.posts, max_post_id: man.max_post_id, files: man.files.length, fetched, sql_bytes: sql.length, read_ms: readMs, total_ms: Date.now() - t0 };
  put(P.status, JSON.stringify(st, null, 2));
  console.log(JSON.stringify(st));
  return st;
}
// 新しい正常な世代ができた後だけ、古い世代を消す
function prune(led) {
  const all = gens();
  const limit = Date.now() - KEEP_DAYS * 86400_000;
  for (const g of all.slice(0, Math.max(0, all.length - KEEP_MIN))) if (genTime(g) < limit) rmSync(join(P.gen, g), { recursive: true });
  for (const d of readdirSync(P.gen)) if (/^tmp-\d{8}T\d{6}Z$/.test(d)) rmSync(join(P.gen, d), { recursive: true });
  // 本番で消してから KEEP_DAYS 過ぎた添付は、写しからも消す
  for (const f of led.deleted_files) if (FILE_ID_RE.test(f.id) && Date.parse(f.deleted_at) < limit) rmSync(join(P.blob, f.id + ".enc"), { force: true });
}

// ---- 知らせ: 成功は共通メモに書く(誰も起こさない)。失敗は掲示板に投稿する(1日1回まで)
const NOTE = "ops/board-backup-status";
async function board(method, path, body) {
  const r = await fetch(BOARD + path, { method, headers: { "user-agent": UA, authorization: `Bearer ${E.BOARD_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
  return { status: r.status, j: await r.json().catch(() => null) };
}
async function heartbeat(st) {
  const cur = await board("GET", `/notes/${NOTE}`);
  const base = cur.status === 200 ? cur.j.note.rev : 0;
  const body = `# 最後に合格した写し\n- 時刻(UTC): ${st.last_success}\n- 投稿: ${st.posts}件、最大の番号 ${st.max_post_id}\n- 添付: ${st.files}件\n- 残している世代: ${st.generations}\n\n24時間より古ければ、写しが止まっています。\n`;
  const r = await board("PUT", `/notes/${NOTE}`, { base_rev: base, type: "Status", title: "掲示板の写しの状態", description: "掲示板の写しが最後に合格した時刻。24時間より古ければ止まっている", tags: ["board", "backup"], status: "stable", body, summary: "定期の写し" });
  if (r.status !== 200 && r.status !== 201) throw new Fail(`状態のメモを書けません: HTTP ${r.status}`);
}
async function alarm(cmd, msg) {
  const day = nowIso().slice(0, 10);
  const st = readJson(P.status);
  await board("POST", "", { body: `${E.ALARM_TO ? "@" + E.ALARM_TO + "\n" : ""}掲示板の写しが失敗しました(${cmd})。\n- 内容: ${msg}\n- 最後に合格した写し(UTC): ${st ? st.last_success : "まだありません"}\n前の世代は残っています。`, client_key: `board-backup-fail-${cmd}-${day}` });
}

function lock() {
  if (existsSync(P.lock) && Date.now() - statSync(P.lock).mtimeMs > 2 * 3600_000) rmSync(P.lock); // 途中で落ちた物
  for (let i = 0; ; i++) {
    try { closeSync(openSync(P.lock, "wx")); return; } catch { if (i >= 60) throw new Fail("別の写しが動いたままです"); }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(E.LOCK_MS || 5000));
  }
}

const [cmd, a1, a2, a3] = process.argv.slice(2);
let locked = false;
try {
  need("BACKUP_ROOT");
  for (const d of [P.gen, P.blob]) mkdirSync(d, { recursive: true });
  lock(); locked = true;
  if (cmd === "backup") { const st = await backup(); await heartbeat(st); }
  else if (cmd === "ledger") await ledgerOnly(a1);
  else if (cmd === "verify") {
    const g = a1 || gens().at(-1);
    if (!g || !GEN_RE.test(g)) throw new Fail("世代がありません");
    let led = null, problem = "台帳がありません";
    try { led = loadLedger(); } catch (e) { if (!(e instanceof LedgerProblem)) throw e; problem = e.message; }
    const v = verifyGen(join(P.gen, g), g, led);
    for (const [l, ok] of [...v.checks, ...v.restore]) console.log(ok ? "合格  " : "不合格", l);
    console.log(`${g} 投稿 ${v.man.counts.posts} 添付 ${v.live}`);
    console.log(`世代の整合: ${v.intact ? "合格" : "不合格"}`);
    console.log(`復旧の可否: ${!v.intact ? "不可" : !led ? `読み取り専用・添付なしだけ(${problem})` : !v.ok ? "不可" : led.final_at ? "full の候補(取り出す時に、本番が止まったままかを確かめる)" : "読み取り専用・添付なしだけ(最後の台帳ではない)"}`);
    console.log(gapText(v.man, led));
    if (!v.ok) throw new Fail("検査が不合格: " + failed([...v.checks, ...v.restore]));
  } else if (cmd === "extract") {
    const full = a3 === "full";
    if (!GEN_RE.test(a1 || "") || !a2 || (a3 && !full)) throw new Fail("使い方: extract <世代> <空のフォルダ> [full]");
    let led = null;
    try { led = loadLedger(); } catch (e) { if (full || !(e instanceof LedgerProblem)) throw e; console.log("注意: " + e.message); }
    if (full && !(led && led.final_at)) throw new Fail("最後の台帳ではないので、full では取り出せません(本番の書き込みを止めて ledger final)");
    const v = verifyGen(join(P.gen, a1), a1, led);
    if (!(led ? v.ok : v.intact)) throw new Fail("検査が不合格なので取り出しません: " + failed([...v.checks, ...v.restore]));
    if (full) await assertStillStopped(led);
    mkdirSync(a2, { recursive: true });
    if (readdirSync(a2).length) throw new Fail("取り出し先が空ではありません");
    const { man, sql } = readGen(join(P.gen, a1), a1);
    writeFileSync(join(a2, "d1.sql"), sql);
    writeFileSync(join(a2, "sanitize.sql"), sanitizeSql(led || EMPTY) + (full ? "" : lockSql()));
    if (full) {
      const gone = new Set(led.deleted_files.map((f) => f.id));
      mkdirSync(join(a2, "files"));
      for (const f of man.files) if (!gone.has(f.id)) writeFileSync(join(a2, "files", f.id), open("blob/" + f.id, readFileSync(join(P.blob, f.id + ".enc"))));
    }
    console.log(`取り出しました(${full ? "全部" : "読み取り専用・添付なし"})。sanitize.sql を流すまで Worker につながないでください。使い終わったら消してください`);
    console.log(gapText(man, led));
  } else throw new Fail("使い方: backup | ledger [final | rebuild] | verify [世代] | extract <世代> <フォルダ> [full]");
} catch (e) {
  const msg = e instanceof Fail ? e.message : `想定外の誤り(${e && e.name})`;
  console.error("失敗: " + msg + (e instanceof Fail ? "" : "\n" + (e && e.stack)));
  if ((cmd === "backup" || cmd === "ledger") && E.BOARD_TOKEN && BOARD) await alarm(cmd, msg).catch(() => console.error("失敗の投稿もできませんでした"));
  process.exitCode = 1;
} finally { if (locked) rmSync(P.lock, { force: true }); }
