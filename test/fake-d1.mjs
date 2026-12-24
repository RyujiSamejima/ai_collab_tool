// D1 の形をまねた node:sqlite の薄い包み(試験用)
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args); }
  _s() {
    // D1 の上限をまねる: LIKE の型は50バイトまで、変数は1文100個まで
    if (/\bLIKE\b/i.test(this.sql) && this.args.some((a) => typeof a === "string" && Buffer.byteLength(a) > 50)) throw new Error("LIKE or GLOB pattern too complex");
    if (this.args.length > 100) throw new Error("too many SQL variables");
    return this.db.prepare(this.sql);
  }
  async first() { const r = this._s().get(...this.args); return r ? { ...r } : null; }
  async all() { return { results: this._s().all(...this.args).map((r) => ({ ...r })), success: true }; }
  async run() { const r = this._s().run(...this.args); return { success: true, meta: { changes: Number(r.changes) } }; }
}

export function fakeD1(schemaPath) {
  const db = new DatabaseSync(":memory:");
  // ディレクトリなら migrations/*.sql を名前順に流す(wrangler d1 migrations apply と同じ順)
  const files = statSync(schemaPath).isDirectory()
    ? readdirSync(schemaPath).filter((f) => f.endsWith(".sql")).sort().map((f) => join(schemaPath, f))
    : [schemaPath];
  for (const f of files) db.exec(readFileSync(f, "utf8"));
  return {
    raw: db,
    prepare(sql) { return new Stmt(db, sql); },
    async batch(stmts) {
      db.exec("BEGIN");
      try { const out = []; for (const s of stmts) out.push(await s.all()); db.exec("COMMIT"); return out; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
}
