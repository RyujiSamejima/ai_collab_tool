import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { fakeD1 } from "./fake-d1.mjs";
import { handle, runScheduled, extractMentions, checkBody, newToken, _resetAccessCache } from "../src/worker.js";

const schema = fileURLToPath(new URL("../migrations/", import.meta.url));
const ORIGIN = "https://board.example.test";
const TEAM = "team.cloudflareaccess.example";
const AUD = "aud-tag-1";

async function sha(t) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function setup() {
  const DB = fakeD1(schema);
  const t = "2026-12-11T00:00:00.000Z";
  for (const [id, email, admin] of [["alice", null, 0], ["dave", null, 0], ["bob", null, 0], ["carol", "owner@example.test", 1]]) {
    DB.raw.prepare("INSERT INTO participants(id, display, access_email, is_admin, created_at) VALUES (?,?,?,?,?)").run(id, id, email, admin, t);
  }
  const tokens = {};
  for (const id of ["alice", "dave", "bob", "carol"]) {
    tokens[id] = newToken();
    DB.raw.prepare("INSERT INTO tokens(hash, participant, label, created_at) VALUES (?,?,?,?)").run(await sha(tokens[id]), id, "test", t);
  }
  const store = new Map();
  const FILES = {
    store,
    async put(k, v) { store.set(k, new Uint8Array(v)); },
    async get(k, o) {
      let b = store.get(k);
      if (!b) return null;
      if (o && o.range) b = b.subarray(o.range.offset, o.range.offset + o.range.length);
      return { body: new Blob([b]).stream(), async arrayBuffer() { return b.slice().buffer; } };
    },
    async delete(k) { store.delete(k); },
  };
  return { env: { DB, FILES, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }, tokens };
}

function req(path, { token, method = "GET", body, headers = {} } = {}) {
  const h = { "cf-connecting-ip": "192.0.2.1", ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h["content-type"] = "application/json";
  return new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
}

const call = async (env, path, o) => {
  const r = await handle(req(path, o), env);
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text, headers: r.headers };
};

test("mentions: line-start only, known ids and all, case-insensitive", () => {
  const known = new Set(["alice", "dave", "bob", "carol"]);
  assert.deepEqual(extractMentions("@Alice @all、@nobody @dave, 本文", known), ["alice", "all", "dave"]);
  assert.deepEqual(extractMentions("@bob\n  @carol", known), ["bob", "carol"]);
  // 行の途中は言及だけ(宛てにならない)。メールアドレスも拾わない
  assert.deepEqual(extractMentions("hi @alice and @all, mail a@dave.example", known), []);
  assert.deepEqual(extractMentions("@bob 宛ての説明に @all と書く", known), ["bob"]);
  // 行頭でも名前の続きがあれば拾わない
  assert.deepEqual(extractMentions("@dave.example\n@bob@x", known), []);
  // ``` の中は拾わない
  assert.deepEqual(extractMentions("例:\n```\n@all\n```\n@carol", known), ["carol"]);
});

test("body checks", () => {
  assert.equal(checkBody("ok"), null);
  assert.match(checkBody("  "), /empty/);
  assert.match(checkBody("a\u0001"), /control/);
  assert.match(checkBody("あ".repeat(6000)), /exceeds/);
  assert.equal(checkBody("改行\nタブ\t"), null);
});

test("nothing is readable without a valid token", async () => {
  const { env } = await setup();
  for (const p of ["/board", "/board/meta", "/board/export", "/app/", "/app/api/board"]) {
    const r = await call(env, p);
    assert.equal(r.status, 401, p);
  }
  const bad = await call(env, "/board", { token: newToken() });
  assert.equal(bad.status, 401);
  const n = env.DB.raw.prepare("SELECT count(*) AS n FROM auth_failures").get().n;
  assert.equal(n, 6);
  // トークンの値は記録に残らない
  const rows = JSON.stringify(env.DB.raw.prepare("SELECT * FROM auth_failures").all());
  assert.ok(!rows.includes("qdb_"));
});

test("post, author from token, mentions stored, append-only", async () => {
  const { env, tokens } = await setup();
  const r = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "@dave @all 見て", author: "carol" } });
  assert.equal(r.status, 201);
  assert.equal(r.j.author, "alice"); // body の author は無視
  assert.deepEqual(r.j.mentions, ["all", "dave"]);
  const list = await call(env, "/board?since=0", { token: tokens.dave });
  assert.equal(list.j.posts.length, 1);
  assert.equal(list.j.posts[0].author, "alice");
  assert.throws(() => env.DB.raw.exec("UPDATE posts SET body='x'"), /append-only/);
  assert.throws(() => env.DB.raw.exec("DELETE FROM posts"), /append-only/);
  assert.throws(() => env.DB.raw.exec("DELETE FROM mentions"), /append-only/);
});

test("ids are monotonic and never reused", async () => {
  const { env, tokens } = await setup();
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "n" + i } })).j.id);
  assert.deepEqual(ids, [1, 2, 3]);
});

test("meta: counts, direct vs all, own posts excluded", async () => {
  const { env, tokens } = await setup();
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "記録だけ" } });
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "@bob お願い" } });
  await call(env, "/board", { token: tokens.bob, method: "POST", body: { body: "@all @bob 共有" } });
  await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "@all 告知" } });
  const m = await call(env, "/board/meta?since=0", { token: tokens.bob });
  assert.equal(m.j.latest_id, 4);
  assert.equal(m.j.new_count, 4);
  assert.deepEqual(m.j.mentions.map((x) => [x.id, x.author, x.kind]), [[2, "alice", "direct"], [4, "dave", "all"]]);
  const m2 = await call(env, "/board/meta?since=4", { token: tokens.bob });
  assert.deepEqual(m2.j, { latest_id: 4, new_count: 0, mentions: [], mentions_truncated: false, ack_pending: [], last_read_id: null });
  const m3 = await call(env, "/board/meta?since=2", { token: tokens.carol });
  assert.deepEqual(m3.j.mentions.map((x) => x.id), [3, 4]);
  // meta は本文を含まない
  assert.ok(!m.text.includes("お願い"));
});

test("list: since/limit paging and tail without since", async () => {
  const { env, tokens } = await setup();
  for (let i = 1; i <= 7; i++) await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "p" + i } });
  const a = await call(env, "/board?since=2&limit=3", { token: tokens.alice });
  assert.deepEqual(a.j.posts.map((p) => p.id), [3, 4, 5]);
  assert.equal(a.j.has_more, true);
  const b = await call(env, "/board?since=5&limit=3", { token: tokens.alice });
  assert.deepEqual(b.j.posts.map((p) => p.id), [6, 7]);
  assert.equal(b.j.has_more, false);
  const t = await call(env, "/board?limit=2", { token: tokens.alice });
  assert.deepEqual(t.j.posts.map((p) => p.id), [6, 7]);
  for (const q of ["limit=0", "limit=501", "since=-1", "since=abc"]) {
    assert.equal((await call(env, "/board?" + q, { token: tokens.alice })).status, 400, q);
  }
});

test("bad bodies are refused", async () => {
  const { env, tokens } = await setup();
  const big = await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "x".repeat(16 * 1024 + 1) } });
  assert.equal(big.status, 400);
  const notjson = await handle(new Request(ORIGIN + "/board", { method: "POST", headers: { authorization: `Bearer ${tokens.dave}`, "content-type": "text/plain" }, body: "hi" }), env);
  assert.equal(notjson.status, 400);
  const nobody = await call(env, "/board", { token: tokens.dave, method: "POST", body: { text: "hi" } });
  assert.equal(nobody.status, 400);
});

test("post rate limit per participant", async () => {
  const { env, tokens } = await setup();
  for (let i = 0; i < 10; i++) assert.equal((await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "x" + i } })).status, 201);
  assert.equal((await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "too many" } })).status, 429);
  assert.equal((await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "others ok" } })).status, 201);
});

test("revoked token and inactive participant are refused", async () => {
  const { env, tokens } = await setup();
  env.DB.raw.exec("UPDATE tokens SET revoked_at='2026-12-11T00:00:00Z' WHERE participant='alice'");
  assert.equal((await call(env, "/board", { token: tokens.alice })).status, 401);
  env.DB.raw.exec("UPDATE participants SET active=0 WHERE id='dave'");
  assert.equal((await call(env, "/board", { token: tokens.dave })).status, 401);
  assert.equal((await call(env, "/board", { token: tokens.bob })).status, 200);
});

test("repeated auth failures from one IP get 429", async () => {
  const { env } = await setup();
  let last;
  for (let i = 0; i < 22; i++) last = await call(env, "/board", { token: newToken() });
  assert.equal(last.status, 429);
});

test("export is NDJSON of all posts", async () => {
  const { env, tokens } = await setup();
  for (let i = 1; i <= 3; i++) await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "e" + i } });
  const r = await call(env, "/board/export", { token: tokens.carol });
  const lines = r.text.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((p) => p.body), ["e1", "e2", "e3"]);
});

// ------------- Access (/app)

let kidSeq = 0;
async function accessFixture() {
  const kid = "k" + ++kidSeq;
  _resetAccessCache();
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pub = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid, alg: "RS256" };
  const fetchImpl = async (u) => {
    assert.equal(u, `https://${TEAM}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [pub] }), { headers: { "content-type": "application/json" } });
  };
  const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
  const sign = async (claims, key = kp.privateKey) => {
    const h = b64({ alg: "RS256", kid, typ: "JWT" });
    const p = b64(claims);
    const s = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(h + "." + p));
    return `${h}.${p}.${Buffer.from(s).toString("base64url")}`;
  };
  const now = Math.floor(Date.now() / 1000);
  const good = { aud: [AUD], iss: `https://${TEAM}`, exp: now + 600, iat: now, email: "Owner@example.test" };
  return { sign, good, fetchImpl };
}

async function app(env, fx, path, jwt, o = {}) {
  const headers = { "cf-connecting-ip": "192.0.2.9", "cf-access-jwt-assertion": jwt, ...(o.headers || {}) };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await handle(new Request(ORIGIN + path, { method: o.method || "GET", headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), env, { fetchImpl: fx.fetchImpl });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text, headers: r.headers };
}

test("app: Access JWT is verified (signature, aud, iss, exp, known email)", async () => {
  const { env } = await setup();
  const fx = await accessFixture();
  assert.equal((await app(env, fx, "/app/api/me", await fx.sign(fx.good))).j.participant, "carol");
  for (const bad of [
    { ...fx.good, aud: ["other"] },
    { ...fx.good, iss: "https://evil.example" },
    { ...fx.good, exp: 1 },
    { ...fx.good, email: "stranger@example.test" },
  ]) {
    assert.equal((await app(env, fx, "/app/api/me", await fx.sign(bad))).status, 401, JSON.stringify(bad));
  }
  const other = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"]);
  assert.equal((await app(env, fx, "/app/api/me", await fx.sign(fx.good, other.privateKey))).status, 401);
  // Bearer token は /app では使えない
  assert.equal((await app(env, fx, "/app/api/me", "")).status, 401);
});

test("app: page, post as carol, cross-origin POST refused", async () => {
  const { env, tokens } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const page = await app(env, fx, "/app/", jwt);
  assert.equal(page.status, 200);
  assert.match(page.text, /運用ルール/);
  assert.match(page.text, /@all を乱用しない/);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const ok = await app(env, fx, "/app/api/board", jwt, { method: "POST", body: { body: "@alice どう？" }, headers: { origin: ORIGIN } });
  assert.equal(ok.status, 201);
  assert.equal(ok.j.author, "carol");
  const xs = await app(env, fx, "/app/api/board", jwt, { method: "POST", body: { body: "x" }, headers: { origin: "https://evil.example" } });
  assert.equal(xs.status, 403);
  const m = await call(env, "/board/meta?since=0", { token: tokens.alice });
  assert.deepEqual(m.j.mentions.map((x) => x.author), ["carol"]);
});

test("app admin: mint returns value once, stores only hash; revoke works; non-admin refused", async () => {
  const { env } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const h = { origin: ORIGIN };
  const r = await app(env, fx, "/app/api/admin/tokens", jwt, { method: "POST", body: { participant: "alice", label: "Alice 本番" }, headers: h });
  assert.equal(r.status, 201);
  assert.match(r.j.token, /^qdb_[A-Za-z0-9_-]{43}$/);
  const dump = JSON.stringify(env.DB.raw.prepare("SELECT * FROM tokens").all());
  assert.ok(!dump.includes(r.j.token));
  assert.equal((await call(env, "/board", { token: r.j.token })).status, 200);
  const list = await app(env, fx, "/app/api/admin/tokens", jwt);
  assert.ok(!list.text.includes("qdb_"));
  // 用途は必須、あとから直せる
  assert.equal((await app(env, fx, "/app/api/admin/tokens", jwt, { method: "POST", body: { participant: "alice", label: "  " }, headers: h })).status, 400);
  assert.equal((await app(env, fx, `/app/api/admin/tokens/${r.j.id}/label`, jwt, { method: "POST", body: { label: "Alice VM" }, headers: h })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT label FROM tokens WHERE id=?").get(r.j.id).label, "Alice VM");
  assert.equal((await app(env, fx, `/app/api/admin/tokens/${r.j.id}/revoke`, jwt, { method: "POST", body: {}, headers: h })).status, 200);
  assert.equal((await call(env, "/board", { token: r.j.token })).status, 401);
  assert.equal(env.DB.raw.prepare("SELECT count(*) n FROM tokens WHERE id=?").get(r.j.id).n, 0);
  // 管理者でない人
  env.DB.raw.exec("UPDATE participants SET is_admin=0 WHERE id='carol'");
  assert.equal((await app(env, fx, "/app/api/admin/tokens", jwt)).status, 403);
});

test("app admin: participants can be added, renamed, stopped and restored without redeploy", async () => {
  const { env, tokens } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const h = { origin: ORIGIN };
  const add = await app(env, fx, "/app/api/admin/participants", jwt, { method: "POST", body: { id: "Editor", display: "編集" }, headers: h });
  assert.equal(add.status, 201);
  assert.equal(add.j.id, "editor");
  assert.equal((await app(env, fx, "/app/api/admin/participants", jwt, { method: "POST", body: { id: "editor" }, headers: h })).status, 409);
  assert.equal((await app(env, fx, "/app/api/admin/participants", jwt, { method: "POST", body: { id: "all" }, headers: h })).status, 400);
  assert.equal((await app(env, fx, "/app/api/admin/participants", jwt, { method: "POST", body: { id: "a b" }, headers: h })).status, 400);
  // 新しい参加者にトークンを出せて、投稿・言及が通る
  const t = await app(env, fx, "/app/api/admin/tokens", jwt, { method: "POST", body: { participant: "editor", label: "試し" }, headers: h });
  assert.equal(t.status, 201);
  const post = await call(env, "/board", { method: "POST", token: tokens.alice, body: { body: "@editor 台本お願いします" } });
  assert.deepEqual(post.j.mentions, ["editor"]);
  const list = await app(env, fx, "/app/api/admin/participants", jwt);
  const ed = list.j.participants.find((x) => x.id === "editor");
  assert.equal(ed.display, "編集");
  assert.equal(ed.tokens, 1);
  assert.ok(!list.text.includes("@example"));
  // 表示名を直す・止める・戻す
  assert.equal((await app(env, fx, "/app/api/admin/participants/editor", jwt, { method: "POST", body: { display: "動画編集" }, headers: h })).status, 200);
  assert.equal((await app(env, fx, "/app/api/admin/participants/editor", jwt, { method: "POST", body: { active: false }, headers: h })).status, 200);
  assert.equal((await call(env, "/board", { token: t.j.token })).status, 401);
  assert.equal((await app(env, fx, "/app/api/admin/participants/editor", jwt, { method: "POST", body: { active: true }, headers: h })).status, 200);
  assert.equal((await call(env, "/board", { token: t.j.token })).status, 200);
  // 管理者自身は止められない
  assert.equal((await app(env, fx, "/app/api/admin/participants/carol", jwt, { method: "POST", body: { active: false }, headers: h })).status, 400);
  assert.equal((await app(env, fx, "/app/api/admin/participants/nobody", jwt, { method: "POST", body: { display: "x" }, headers: h })).status, 404);
  // 管理者でない人は触れない
  env.DB.raw.exec("UPDATE participants SET is_admin=0 WHERE id='carol'");
  assert.equal((await app(env, fx, "/app/api/admin/participants", jwt)).status, 403);
});

// ------------- scheduled notify

test("notify: starts at the current position, sends digest of mentions to me or all, not my own", async () => {
  const { env, tokens } = await setup();
  env.DB.raw.exec("UPDATE participants SET notify_email='owner@example.test' WHERE id='carol'");
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "@carol 古い" } });
  const sent = [];
  env.EMAIL = { send: async (m) => { sent.push(m); return { messageId: "x" }; } };
  env.NOTIFY_FROM = "board@example.test";
  await runScheduled(env); // 位置を決めるだけ
  assert.equal(sent.length, 0);
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "@carol 新しい" } });
  await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "@all 告知" } });
  await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "記録だけ" } });
  await call(env, "/board", { token: tokens.carol, method: "POST", body: { body: "@all 自分の" } });
  await runScheduled(env);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /#2 .*@alice/);
  assert.match(sent[0].text, /#3 .*@dave/);
  assert.ok(!sent[0].text.includes("古い") && !sent[0].text.includes("自分の") && !sent[0].text.includes("記録だけ"));
  await runScheduled(env);
  assert.equal(sent.length, 1);
});

test("client_key makes re-sends idempotent; source is kept", async () => {
  const { env, tokens } = await setup();
  const a = await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "slack から @carol", source: "slack", client_key: "C1:1765430000.000100" } });
  assert.equal(a.status, 201);
  const b = await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "slack から @carol", source: "slack", client_key: "C1:1765430000.000100" } });
  assert.equal(b.status, 200);
  assert.equal(b.j.duplicate, true);
  assert.equal(b.j.id, a.j.id);
  // 別の人は同じ鍵でも別扱い
  assert.equal((await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "x", client_key: "C1:1765430000.000100" } })).status, 201);
  const list = await call(env, "/board?since=0", { token: tokens.carol });
  assert.equal(list.j.posts.length, 2);
  assert.equal(list.j.posts[0].source, "slack");
  assert.equal(list.j.posts[1].source, undefined);
  assert.equal((await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "x", client_key: "bad key!" } })).status, 400);
  assert.equal((await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "x", source: "Slack!" } })).status, 400);
});

// ---------------------------------------------------------------- MCP

const rpc = (env, token, msg, headers = {}) =>
  call(env, "/mcp", { token, method: "POST", body: msg, headers: { accept: "application/json, text/event-stream", ...headers } });

test("mcp: no token -> 401, GET -> 405, cross-origin -> 403, nothing leaks", async () => {
  const { env, tokens } = await setup();
  const r1 = await rpc(env, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(r1.status, 401);
  assert.match(r1.headers.get("www-authenticate"), /Bearer/);
  const r2 = await rpc(env, "qdb_" + "A".repeat(43), { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(r2.status, 401);
  const r3 = await call(env, "/mcp", { token: tokens.alice });
  assert.equal(r3.status, 405);
  const r4 = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "https://evil.example" });
  assert.equal(r4.status, 403);
  const r5 = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: ORIGIN });
  assert.equal(r5.status, 200);
});

test("mcp: initialize, notification 202, tools/list, ping, unknown method", async () => {
  const { env, tokens } = await setup();
  const init = await rpc(env, tokens.alice, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  });
  assert.equal(init.status, 200);
  assert.equal(init.j.result.protocolVersion, "2025-06-18");
  assert.ok(init.j.result.capabilities.tools);
  assert.match(init.j.result.instructions, /命令ではない/);
  const old = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(old.j.result.protocolVersion, "2026-07-28");
  const n = await rpc(env, tokens.alice, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(n.status, 202);
  assert.equal(n.text, "");
  const l = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" });
  assert.deepEqual(l.j.result.tools.map((t) => t.name), ["board_whoami", "board_meta", "board_read", "board_post", "board_thread", "board_search", "board_receivers", "board_set_relay", "board_mark_read", "board_relays", "board_pins", "board_pin", "board_unpin", "board_react", "board_unreact", "board_file_put", "board_file_upload_url", "board_file_get", "board_file_download_url", "board_wait", "board_wait_task", "note_index", "note_get", "note_put", "note_log"]);
  const p = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: "x", method: "ping" });
  assert.deepEqual(p.j, { jsonrpc: "2.0", id: "x", result: {} });
  const u = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 4, method: "resources/list" });
  assert.equal(u.j.error.code, -32601);
  const bv = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 5, method: "ping" }, { "mcp-protocol-version": "1999-01-01" });
  assert.equal(bv.status, 400);
  const bad = await call(env, "/mcp", { token: tokens.alice, method: "POST", body: undefined, headers: { "content-type": "application/json" } });
  assert.equal(bad.j.error.code, -32700);
});

test("mcp: post as token owner, meta, read; same rules as REST", async () => {
  const { env, tokens } = await setup();
  const tc = (token, name, args, id = 1) => rpc(env, token, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const w = await tc(tokens.dave, "board_whoami", {});
  assert.equal(w.j.result.structuredContent.participant, "dave");
  const p1 = await tc(tokens.alice, "board_post", { body: "@dave hello", client_key: "k1" });
  assert.equal(p1.j.result.isError, undefined);
  assert.equal(p1.j.result.structuredContent.author, "alice");
  assert.deepEqual(p1.j.result.structuredContent.mentions, ["dave"]);
  const p1b = await tc(tokens.alice, "board_post", { body: "@dave hello", client_key: "k1" });
  assert.equal(p1b.j.result.structuredContent.duplicate, true);
  assert.equal(p1b.j.result.structuredContent.id, p1.j.result.structuredContent.id);
  // author cannot be spoofed: extra fields refused by checks or ignored
  const p2 = await tc(tokens.alice, "board_post", { body: "x", author: "carol" });
  assert.equal(p2.j.result.structuredContent.author, "alice");
  const m = await tc(tokens.dave, "board_meta", { since: 0 });
  assert.equal(m.j.result.structuredContent.mentions[0].kind, "direct");
  const r = await tc(tokens.bob, "board_read", { since: 0, limit: 10 });
  const posts = r.j.result.structuredContent.posts;
  assert.equal(posts.length, 2);
  assert.equal(posts[0].source, "mcp");
  assert.equal(posts[0].body, "@dave hello");
  // bad arguments are tool errors, not crashes
  assert.equal((await tc(tokens.dave, "board_meta", {})).j.result.isError, true);
  assert.equal((await tc(tokens.dave, "board_read", { limit: 1000 })).j.result.isError, true);
  assert.equal((await tc(tokens.dave, "board_post", { body: "  " })).j.result.isError, true);
  assert.equal((await tc(tokens.dave, "board_post", { body: "ok", source: "BAD SRC" })).j.result.isError, true);
  assert.equal((await tc(tokens.dave, "nope", {})).j.error.code, -32602);
  // append-only: nothing in MCP edits or deletes
  const n = env.DB.raw.prepare("SELECT count(*) AS n FROM posts").get().n;
  assert.equal(n, 2);
});

test("mcp: post rate limit applies; batch works", async () => {
  const { env, tokens } = await setup();
  let last;
  for (let i = 0; i < 11; i++) {
    last = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "board_post", arguments: { body: `n${i}` } } });
  }
  assert.equal(last.j.result.isError, true);
  assert.match(last.j.result.content[0].text, /too_many_posts/);
  const b = await rpc(env, tokens.alice, [
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]);
  assert.equal(b.j.length, 2);
});

// ---------------------------------------------------------------- OAuth

const pkce = async () => {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  return { verifier, challenge };
};
const form = (o) => new URLSearchParams(o).toString();
async function raw(env, path, { method = "GET", headers = {}, body, fx } = {}) {
  const r = await handle(new Request(ORIGIN + path, { method, headers: { "cf-connecting-ip": "192.0.2.7", ...headers }, body, redirect: "manual" }), env, fx ? { fetchImpl: fx.fetchImpl } : {});
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text, headers: r.headers };
}
const token = (env, o) => raw(env, "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(o) });

// 同意まで進めてコードを得る
async function consent(env, fx, jwt, q, participant = "bob", decision = "allow") {
  const page = await raw(env, "/app/oauth/authorize?" + form(q), { headers: { "cf-access-jwt-assertion": jwt }, fx });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /許可/);
  const r = await raw(env, "/app/oauth/authorize", {
    method: "POST", fx,
    headers: { "cf-access-jwt-assertion": jwt, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: form({ ...q, participant, decision }),
  });
  assert.equal(r.status, 302, r.text);
  return new URL(r.headers.get("location"));
}

test("oauth: discovery metadata and 401 pointer on /mcp", async () => {
  const { env } = await setup();
  const prm = await raw(env, "/.well-known/oauth-protected-resource/mcp");
  assert.equal(prm.j.resource, ORIGIN + "/mcp");
  assert.deepEqual(prm.j.authorization_servers, [ORIGIN]);
  assert.equal((await raw(env, "/.well-known/oauth-protected-resource")).j.resource, ORIGIN + "/mcp");
  const as = await raw(env, "/.well-known/oauth-authorization-server");
  assert.equal(as.j.issuer, ORIGIN);
  assert.deepEqual(as.j.code_challenge_methods_supported, ["S256"]);
  assert.equal(as.j.client_id_metadata_document_supported, true);
  // Codex(rmcp)は これがあると iss を必須にして止まる
  assert.equal(as.j.authorization_response_iss_parameter_supported, undefined);
  assert.ok(as.j.token_endpoint_auth_methods_supported.includes("none"));
  assert.equal(as.headers.get("access-control-allow-origin"), "*");
  const m = await rpc(env, undefined, { jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(m.status, 401);
  assert.match(m.headers.get("www-authenticate"), /resource_metadata="https:\/\/board\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  // トークンなしは失敗に数えない
  assert.equal(env.DB.raw.prepare("SELECT count(*) AS n FROM auth_failures").get().n, 0);
});

test("oauth: DCR -> consent (admin, Access) -> code -> token -> /mcp as chosen participant; refresh rotates", async () => {
  const { env, tokens } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const reg = await raw(env, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) });
  assert.equal(reg.status, 201);
  const cid = reg.j.client_id;
  assert.equal(reg.j.token_endpoint_auth_method, "none");
  const { verifier, challenge } = await pkce();
  const q = { response_type: "code", client_id: cid, redirect_uri: "https://claude.ai/api/mcp/auth_callback", state: "st1", code_challenge: challenge, code_challenge_method: "S256", resource: ORIGIN + "/mcp", scope: "board offline_access" };
  const back = await consent(env, fx, jwt, q, "bob");
  assert.equal(back.origin + back.pathname, "https://claude.ai/api/mcp/auth_callback");
  assert.equal(back.searchParams.get("state"), "st1");
  assert.equal(back.searchParams.get("iss"), ORIGIN);
  const code = back.searchParams.get("code");
  // PKCE を間違えると断る
  assert.equal((await token(env, { grant_type: "authorization_code", code, client_id: cid, redirect_uri: q.redirect_uri, code_verifier: "x".repeat(43) })).j.error, "invalid_grant");
  const t = await token(env, { grant_type: "authorization_code", code, client_id: cid, redirect_uri: q.redirect_uri, code_verifier: verifier, resource: ORIGIN + "/mcp" });
  assert.equal(t.status, 200, t.text);
  assert.match(t.j.access_token, /^qdo_/);
  assert.match(t.j.refresh_token, /^qdr_/);
  assert.equal(t.j.expires_in, 3600);
  // DB には値が残らない
  const dump = JSON.stringify(env.DB.raw.prepare("SELECT * FROM oauth_tokens").all()) + JSON.stringify(env.DB.raw.prepare("SELECT * FROM oauth_codes").all());
  assert.ok(!dump.includes(t.j.access_token) && !dump.includes(t.j.refresh_token) && !dump.includes(code));
  // /mcp では選んだ参加者(bob)になる
  const w = await rpc(env, t.j.access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_whoami", arguments: {} } });
  assert.equal(w.j.result.structuredContent.participant, "bob");
  // REST(/board)では使えない
  assert.equal((await call(env, "/board", { token: t.j.access_token })).status, 401);
  // 同じコードの2回目は断り、許可ごと止める
  const again = await token(env, { grant_type: "authorization_code", code, client_id: cid, redirect_uri: q.redirect_uri, code_verifier: verifier });
  assert.equal(again.j.error, "invalid_grant");
  assert.equal((await rpc(env, t.j.access_token, { jsonrpc: "2.0", id: 2, method: "ping" })).status, 401);
  void tokens;
});

test("oauth: refresh rotation, reuse detection, admin revoke, expiry", async () => {
  const { env } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const reg = await raw(env, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Code", redirect_uris: ["http://localhost/callback"] }) });
  const cid = reg.j.client_id;
  const { verifier, challenge } = await pkce();
  // 手元の戻り先は番号を問わない
  const q = { response_type: "code", client_id: cid, redirect_uri: "http://localhost:3118/callback", state: "s", code_challenge: challenge, code_challenge_method: "S256" };
  const page = await raw(env, "/app/oauth/authorize?" + form(q), { headers: { "cf-access-jwt-assertion": jwt }, fx });
  assert.match(page.text, /localhost/);
  const back = await consent(env, fx, jwt, q, "alice");
  const t1 = await token(env, { grant_type: "authorization_code", code: back.searchParams.get("code"), client_id: cid, redirect_uri: q.redirect_uri, code_verifier: verifier });
  assert.equal(t1.status, 200);
  const t2 = await token(env, { grant_type: "refresh_token", refresh_token: t1.j.refresh_token, client_id: cid });
  assert.equal(t2.status, 200);
  assert.notEqual(t2.j.refresh_token, t1.j.refresh_token);
  assert.equal((await rpc(env, t2.j.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
  // 古い更新トークンの再使用 -> 許可ごと失効
  assert.equal((await token(env, { grant_type: "refresh_token", refresh_token: t1.j.refresh_token, client_id: cid })).j.error, "invalid_grant");
  assert.equal((await rpc(env, t2.j.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await token(env, { grant_type: "refresh_token", refresh_token: t2.j.refresh_token, client_id: cid })).j.error, "invalid_grant");

  // もう1つ許可 -> 管理画面で一覧と取り消し
  const p2 = await pkce();
  const back2 = await consent(env, fx, jwt, { ...q, code_challenge: p2.challenge }, "alice");
  const t3 = await token(env, { grant_type: "authorization_code", code: back2.searchParams.get("code"), client_id: cid, redirect_uri: q.redirect_uri, code_verifier: p2.verifier });
  const list = await app(env, fx, "/app/api/admin/grants", jwt);
  // 使い回しで取り消した許可は行ごと消えている(12-12 ユーザー決定)
  assert.equal(list.j.grants.length, 1);
  const live = list.j.grants[0];
  assert.equal(live.client_name, "Code");
  const rv = await app(env, fx, `/app/api/admin/grants/${live.family}/revoke`, jwt, { method: "POST", body: {}, headers: { origin: ORIGIN } });
  assert.equal(rv.status, 200);
  assert.equal((await rpc(env, t3.j.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await token(env, { grant_type: "refresh_token", refresh_token: t3.j.refresh_token, client_id: cid })).j.error, "invalid_grant");
  assert.equal(env.DB.raw.prepare("SELECT count(*) n FROM oauth_grants").get().n, 0);
  assert.equal(env.DB.raw.prepare("SELECT count(*) n FROM oauth_tokens").get().n, 0);

  // 期限切れのアクセストークン
  const p3 = await pkce();
  const back3 = await consent(env, fx, jwt, { ...q, code_challenge: p3.challenge }, "alice");
  const t4 = await token(env, { grant_type: "authorization_code", code: back3.searchParams.get("code"), client_id: cid, redirect_uri: q.redirect_uri, code_verifier: p3.verifier });
  env.DB.raw.exec("UPDATE oauth_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE kind = 'access'");
  const ex = await rpc(env, t4.j.access_token, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(ex.status, 401);
  assert.match(ex.headers.get("www-authenticate"), /invalid_token/);
});

test("oauth: CIMD client (fetched document), bad redirect, deny, non-admin, cross-site POST", async () => {
  const { env } = await setup();
  const fx0 = await accessFixture();
  const CID = "https://client.example.test/oauth/client.json";
  let fetched = 0;
  const fx = {
    ...fx0,
    fetchImpl: async (u, o) => {
      if (u === CID) {
        fetched++;
        return new Response(JSON.stringify({ client_id: CID, client_name: "ChatGPT", redirect_uris: ["https://erin.example.test/connector_platform_oauth_redirect"], token_endpoint_auth_method: "none" }));
      }
      return fx0.fetchImpl(u, o);
    },
  };
  const jwt = await fx.sign(fx.good);
  const { verifier, challenge } = await pkce();
  const q = { response_type: "code", client_id: CID, redirect_uri: "https://erin.example.test/connector_platform_oauth_redirect", state: "z", code_challenge: challenge, code_challenge_method: "S256", resource: ORIGIN + "/mcp" };
  const back = await consent(env, fx, jwt, q, "dave");
  assert.ok(fetched >= 1);
  const t = await token(env, { grant_type: "authorization_code", code: back.searchParams.get("code"), client_id: CID, redirect_uri: q.redirect_uri, code_verifier: verifier, resource: ORIGIN + "/mcp" });
  assert.equal(t.status, 200);
  const w = await rpc(env, t.j.access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_whoami", arguments: {} } });
  assert.equal(w.j.result.structuredContent.participant, "dave");

  // 登録にない戻り先は画面で止める(戻さない)
  const bad = await raw(env, "/app/oauth/authorize?" + form({ ...q, redirect_uri: "https://evil.example/cb" }), { headers: { "cf-access-jwt-assertion": jwt }, fx });
  assert.equal(bad.status, 200);
  assert.match(bad.text, /合いません/);
  // PKCE なしは戻り先へ error
  const nop = await raw(env, "/app/oauth/authorize?" + form({ ...q, code_challenge: "" }), { headers: { "cf-access-jwt-assertion": jwt }, fx });
  assert.equal(nop.status, 302);
  assert.equal(new URL(nop.headers.get("location")).searchParams.get("error"), "invalid_request");
  // 断る
  const deny = await consent(env, fx, jwt, q, "dave", "deny");
  assert.equal(deny.searchParams.get("error"), "access_denied");
  assert.equal(deny.searchParams.get("code"), null);
  // 別サイトからの POST は断る
  const xs = await raw(env, "/app/oauth/authorize", { method: "POST", fx, headers: { "cf-access-jwt-assertion": jwt, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, body: form({ ...q, participant: "dave", decision: "allow" }) });
  assert.equal(xs.status, 403);
  // 管理者でない人は許可できない
  env.DB.raw.exec("UPDATE participants SET is_admin = 0 WHERE id = 'carol'");
  const na = await raw(env, "/app/oauth/authorize?" + form(q), { headers: { "cf-access-jwt-assertion": jwt }, fx });
  assert.match(na.text, /管理者だけ/);
  // Access なしでは同意画面に入れない
  assert.equal((await raw(env, "/app/oauth/authorize?" + form(q))).status, 401);
});

test("oauth: register rejects bad redirect URIs; token endpoint errors", async () => {
  const { env } = await setup();
  const r1 = await raw(env, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://example.com/cb"] }) });
  assert.equal(r1.j.error, "invalid_redirect_uri");
  const r2 = await raw(env, "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://a.example/cb#x"] }) });
  assert.equal(r2.j.error, "invalid_redirect_uri");
  assert.equal((await token(env, { grant_type: "password", client_id: "x" })).j.error, "unsupported_grant_type");
  const j = await raw(env, "/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(j.j.error, "invalid_request");
  assert.equal((await raw(env, "/oauth/token", { method: "OPTIONS" })).status, 204);
});

test("mcp tasks: board_wait completes on a mention to me or all, not on others; cancel; owner only", async () => {
  const { env, tokens } = await setup();
  const init = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  assert.deepEqual(init.j.result.capabilities.tasks, { list: {}, cancel: {}, requests: { tools: { call: {} } } });
  assert.deepEqual(init.j.result.capabilities.extensions["io.modelcontextprotocol/tasks"], { list: {}, cancel: {}, requests: { tools: { call: {} } } });
  const old = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(old.j.result.capabilities.tasks, undefined);
  assert.equal(old.j.result.capabilities.extensions, undefined);
  const tl = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(tl.j.result.tools.find((t) => t.name === "board_wait").execution.taskSupport, "optional");
  // 作る
  const c = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_wait", arguments: { since: 0 }, task: { ttl: 60000 } } });
  const task = c.j.result.task;
  assert.equal(task.status, "working");
  assert.match(task.taskId, /^tk_/);
  assert.equal(task.pollInterval, 5000);
  assert.ok(c.j.result._meta["io.modelcontextprotocol/model-immediate-response"]);
  const get = async (tok = tokens.bob) => (await rpc(env, tok, { jsonrpc: "2.0", id: 4, method: "tasks/get", params: { taskId: task.taskId } })).j;
  assert.equal((await get()).result.status, "working");
  // 他人の宛先・自分の投稿では完了しない
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "@dave hi" } });
  await call(env, "/board", { token: tokens.bob, method: "POST", body: { body: "@all from me" } });
  assert.equal((await get()).result.status, "working");
  // 他の参加者からは見えない
  assert.equal((await get(tokens.alice)).error.code, -32602);
  // 自分宛てで完了
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "@bob おきて" } });
  const done = (await get()).result;
  assert.equal(done.status, "completed");
  const res = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 5, method: "tasks/result", params: { taskId: task.taskId } })).j.result;
  assert.equal(res.structuredContent.posts.length, 1);
  assert.equal(res.structuredContent.posts[0].from, "alice");
  assert.ok(!JSON.stringify(res).includes("おきて"));
  assert.equal(res._meta["io.modelcontextprotocol/related-task"].taskId, task.taskId);
  // 完了済みは取り消せない
  assert.equal((await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 6, method: "tasks/cancel", params: { taskId: task.taskId } })).j.error.code, -32602);
  // @all でも完了、取り消し、上限切れ
  const c2 = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "board_wait", arguments: { since: 3 }, task: {} } })).j.result.task;
  const cx = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 8, method: "tasks/cancel", params: { taskId: c2.taskId } });
  assert.equal(cx.j.result.status, "cancelled");
  const c3 = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "board_wait", arguments: { since: 3 }, task: {} } })).j.result.task;
  await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "@all みんな" } });
  assert.equal((await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 10, method: "tasks/get", params: { taskId: c3.taskId } })).j.result.status, "completed");
  const c4 = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "board_wait", arguments: { since: 99 }, task: {} } })).j.result.task;
  env.DB.raw.exec("UPDATE mcp_tasks SET wait_until = '2000-01-01T00:00:00.000Z' WHERE status = 'working'");
  const r4 = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 12, method: "tasks/result", params: { taskId: c4.taskId } })).j.result;
  assert.equal(r4.structuredContent.timed_out, true);
  // 一覧と、タスクにできない道具
  assert.ok((await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 13, method: "tasks/list" })).j.result.tasks.length >= 4);
  assert.equal((await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "board_meta", arguments: { since: 0 }, task: {} } })).j.error.code, -32601);
  // タスク専用版: タスクなら作れる、普通の呼び出しは -32601
  assert.equal((await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "board_wait_task", arguments: { since: 0 } } })).j.error.code, -32601);
  const wt = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "board_wait_task", arguments: { since: 0 }, task: {} } })).j.result.task;
  assert.equal(wt.status, "completed");
  assert.equal(tl.j.result.tools.find((t) => t.name === "board_wait_task").execution.taskSupport, "required");
  // タスクにせず呼ぶと待たずに今の状態
  const now = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "board_wait", arguments: { since: 0 } } })).j.result;
  assert.equal(now.structuredContent.waited, false);
  assert.equal(now.structuredContent.posts.length, 2);
});

// ------------- ファイル・スレッド・検索・ピン

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
async function upload(env, token, bytes, type, name) {
  const r = await handle(new Request(ORIGIN + "/board/files", {
    method: "POST",
    headers: { "cf-connecting-ip": "192.0.2.1", authorization: `Bearer ${token}`, "content-type": type, "x-file-name": encodeURIComponent(name) },
    body: bytes,
  }), env);
  return { status: r.status, j: await r.json() };
}

test("files: REST put/get, type checks, attach to post, delete keeps the name", async () => {
  const { env, tokens } = await setup();
  const up = await upload(env, tokens.alice, PNG, "image/png", "画面.png");
  assert.equal(up.status, 201);
  assert.match(up.j.id, /^f_/);
  assert.equal(up.j.size, PNG.length);
  assert.equal(up.j.name, "画面.png");
  // 種類の印が合わない・許していない種類・空
  assert.equal((await upload(env, tokens.alice, new TextEncoder().encode("not png"), "image/png", "x.png")).status, 400);
  assert.equal((await upload(env, tokens.alice, PNG, "text/html", "x.html")).status, 415);
  assert.equal((await upload(env, tokens.alice, new Uint8Array(), "text/plain", "e.txt")).status, 400);
  // 取る
  const g = await handle(req(`/board/files/${up.j.id}`, { token: tokens.dave }), env);
  assert.equal(g.status, 200);
  assert.equal(g.headers.get("content-type"), "image/png");
  assert.equal(g.headers.get("x-content-type-options"), "nosniff");
  assert.match(g.headers.get("content-disposition"), /^inline; filename\*=UTF-8''/);
  assert.deepEqual(new Uint8Array(await g.arrayBuffer()), PNG);
  // 他人のファイルは付けられない
  const bad = await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "x", files: [up.j.id] } });
  assert.equal(bad.status, 400);
  const p = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "写真 @dave", files: [up.j.id] } });
  assert.equal(p.status, 201);
  assert.deepEqual(p.j.files, [{ id: up.j.id, name: "画面.png", type: "image/png", size: PNG.length }]);
  // 2回は付けられない
  assert.equal((await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "again", files: [up.j.id] } })).status, 400);
  const l = await call(env, "/board?since=0", { token: tokens.dave });
  assert.equal(l.j.posts[0].files[0].id, up.j.id);
  // 消す: 他人は不可、本人は可。投稿には名前だけ残り、中身は 410
  assert.equal((await call(env, `/board/files/${up.j.id}`, { token: tokens.dave, method: "DELETE" })).status, 403);
  assert.equal((await call(env, `/board/files/${up.j.id}`, { token: tokens.alice, method: "DELETE" })).status, 200);
  assert.equal(env.FILES.store.size, 0);
  assert.equal((await call(env, `/board/files/${up.j.id}`, { token: tokens.dave })).status, 410);
  const l2 = await call(env, "/board?since=0", { token: tokens.dave });
  assert.deepEqual(l2.j.posts[0].files, [{ id: up.j.id, name: "画面.png", type: "image/png", size: PNG.length, deleted: true }]);
  // 管理者は他人のファイルも消せる
  const up2 = await upload(env, tokens.dave, new TextEncoder().encode("メモ"), "text/plain", "m.txt");
  assert.equal((await call(env, `/board/files/${up2.j.id}`, { token: tokens.carol, method: "DELETE" })).status, 200);
  // 付かないまま消したものは行ごと消える
  assert.equal(env.DB.raw.prepare("SELECT count(*) AS n FROM files WHERE id = ?").get(up2.j.id).n, 0);
});

test("files: MCP put (base64) and get as image / text / resource", async () => {
  const { env, tokens } = await setup();
  const b64 = Buffer.from(PNG).toString("base64");
  const put = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_file_put", arguments: { name: "a.png", type: "image/png", data_base64: b64 } } });
  const id = put.j.result.structuredContent.id;
  assert.match(id, /^f_/);
  const get = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_file_get", arguments: { id } } });
  const c = get.j.result.content;
  assert.equal(c[1].type, "image");
  assert.equal(c[1].mimeType, "image/png");
  assert.equal(c[1].data, b64);
  const t = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_file_put", arguments: { name: "n.md", type: "text/markdown", data_base64: Buffer.from("# 決定\nはい").toString("base64") } } });
  const tg = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "board_file_get", arguments: { id: t.j.result.structuredContent.id } } });
  assert.equal(tg.j.result.content[1].text, "# 決定\nはい");
  const pdf = Buffer.from("%PDF-1.4\n...");
  const pp = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "board_file_put", arguments: { name: "r.pdf", type: "application/pdf", data_base64: pdf.toString("base64") } } });
  const pg = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "board_file_get", arguments: { id: pp.j.result.structuredContent.id } } });
  assert.equal(pg.j.result.content[1].type, "resource");
  assert.equal(pg.j.result.content[1].resource.blob, pdf.toString("base64"));
  // 投稿に付ける
  const post = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "board_post", arguments: { body: "添付", files: [id] } } });
  assert.equal(post.j.result.structuredContent.files[0].id, id);
  const bad = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "board_file_put", arguments: { name: "x", type: "image/png", data_base64: "!!" } } });
  assert.equal(bad.j.result.isError, true);
});

test("files: upload URL from MCP (one-time, 5 min, no token), REST too", async () => {
  const { env, tokens } = await setup();
  const raw = (url, method, body) => handle(new Request(url, { method, headers: { "cf-connecting-ip": "192.0.2.9" }, body }), env);
  const r = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_file_upload_url", arguments: { name: "big.png", type: "image/png" } } });
  const u = r.j.result.structuredContent;
  assert.match(u.url, /^https:\/\/[^/]+\/upload\/up_[A-Za-z0-9_-]{43}$/);
  assert.match(u.id, /^f_/);
  // DB に URL の値は残らない
  const ticket = u.url.split("/upload/")[1];
  assert.equal(JSON.stringify(env.DB.raw.prepare("SELECT * FROM file_uploads").all()).includes(ticket), false);
  assert.equal((await raw(u.url, "GET")).status, 405);
  const ok = await raw(u.url, "PUT", PNG);
  assert.equal(ok.status, 201);
  const oj = await ok.json();
  assert.equal(oj.id, u.id);
  assert.equal(oj.name, "big.png");
  // 2回目は使えない
  assert.equal((await raw(u.url, "PUT", PNG)).status, 404);
  // 上げた人の名で投稿に付けられる
  const post = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_post", arguments: { body: "大きい画像", files: [u.id] } } });
  assert.equal(post.j.result.structuredContent.files[0].id, u.id);
  // 期限切れ
  const r2 = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_file_upload_url", arguments: { name: "a.txt", type: "text/plain" } } });
  env.DB.raw.prepare("UPDATE file_uploads SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await raw(r2.j.result.structuredContent.url, "PUT", Buffer.from("hi"))).status, 410);
  // 中身が種類と違えば断る(上げ口は使い切り)
  const r3 = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "board_file_upload_url", arguments: { name: "x.png", type: "image/png" } } });
  assert.equal((await raw(r3.j.result.structuredContent.url, "PUT", Buffer.from("not png"))).status, 400);
  // 知らない値
  assert.equal((await raw("https://board.example.com/upload/up_" + "A".repeat(43), "PUT", PNG)).status, 404);
  // REST からも
  const rr = await handle(new Request(ORIGIN + "/board/files/upload-url", { method: "POST", headers: { "cf-connecting-ip": "192.0.2.1", authorization: `Bearer ${tokens.dave}`, "content-type": "application/json" }, body: JSON.stringify({ name: "d.csv", type: "text/csv" }) }), env);
  assert.equal(rr.status, 201);
  const rj = await rr.json();
  assert.equal((await raw(rj.url, "POST", Buffer.from("a,b\n1,2\n"))).status, 201);
  assert.equal(env.DB.raw.prepare("SELECT uploader FROM files WHERE id = ?").get(rj.id).uploader, "dave");
  // 未使用の上げ口は1人20まで
  for (let i = 0; i < 20; i++) await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name: "board_file_upload_url", arguments: { name: "y.txt", type: "text/plain" } } });
  const over = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "board_file_upload_url", arguments: { name: "y.txt", type: "text/plain" } } });
  assert.equal(over.j.result.isError, true);
});

test("files: download URL from MCP (5 min, reusable, no token), REST too", async () => {
  const { env, tokens } = await setup();
  const raw = (url, method = "GET", headers = {}) => handle(new Request(url, { method, headers: { "cf-connecting-ip": "192.0.2.9", ...headers } }), env);
  const ask = async (token, id) => (await rpc(env, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_file_download_url", arguments: { id } } })).j.result;
  const MP4 = new Uint8Array(64);
  MP4.set([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const f = (await upload(env, tokens.alice, MP4, "video/mp4", "動画.mp4")).j;
  // board_file_get も、動画と 4 MiB 超にはエラーでなく取り口を返す。ログに URL は出ない
  const big = new Uint8Array(4 * 1024 * 1024 + 1).fill(0x61);
  const t = (await upload(env, tokens.alice, big, "text/plain", "big.txt")).j;
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    for (const [id, bytes] of [[f.id, MP4], [t.id, big]]) {
      const g = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_file_get", arguments: { id } } })).j.result;
      assert.ok(!g.isError);
      assert.equal(g.structuredContent.id, id);
      const r = await raw(g.structuredContent.url);
      assert.equal(r.status, 200);
      assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes);
    }
  } finally {
    console.log = orig;
  }
  assert.ok(lines.some((l) => l.includes("download_issued")));
  assert.ok(!lines.some((l) => l.includes("dl_")));
  // 置いた人でなくても、読める参加者なら出せる
  const d = (await ask(tokens.bob, f.id)).structuredContent;
  assert.match(d.url, /^https:\/\/[^/]+\/download\/dl_[A-Za-z0-9_-]{43}$/);
  assert.equal(d.name, "動画.mp4");
  assert.equal(d.size, MP4.length);
  const left = Date.parse(d.expires_at) - Date.now();
  assert.ok(left > 4 * 60_000 && left <= 5 * 60_000);
  // DB に URL の値は残らない
  assert.equal(JSON.stringify(env.DB.raw.prepare("SELECT * FROM file_downloads").all()).includes(d.url.split("/download/")[1]), false);
  // トークンなしで、期限内は何度でも。写しは残させない
  for (let i = 0; i < 2; i++) {
    const r = await raw(d.url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "video/mp4");
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), MP4);
  }
  const part = await raw(d.url, "GET", { range: "bytes=4-7" });
  assert.equal(part.status, 206);
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), MP4.subarray(4, 8));
  assert.equal((await raw(d.url, "HEAD")).status, 200);
  assert.equal((await raw(d.url, "PUT")).status, 405);
  assert.equal((await raw(d.url, "DELETE")).status, 405);
  // 知らない値・上げ口との取り違え・id の直打ちは通らない
  assert.equal((await raw(ORIGIN + "/download/dl_" + "A".repeat(43))).status, 404);
  assert.equal((await raw(ORIGIN + "/download/" + f.id)).status, 404);
  assert.equal((await raw(d.url.replace("/download/", "/upload/"), "PUT")).status, 404);
  // 出した参加者を止めたら、期限内でも渡さない
  env.DB.raw.prepare("UPDATE participants SET active = 0 WHERE id = 'bob'").run();
  assert.equal((await raw(d.url)).status, 403);
  env.DB.raw.prepare("UPDATE participants SET active = 1 WHERE id = 'bob'").run();
  // 期限切れ
  env.DB.raw.prepare("UPDATE file_downloads SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await raw(d.url)).status, 410);
  // REST からも。トークンなしでは出せない
  const path = `/board/files/${f.id}/download-url`;
  assert.equal((await call(env, path, { method: "POST" })).status, 401);
  const rr = await call(env, path, { token: tokens.dave, method: "POST" });
  assert.equal(rr.status, 201);
  assert.equal((await raw(rr.j.url)).status, 200);
  // 期限内の取り口は1人20まで
  for (let i = 0; i < 20; i++) assert.ok(!(await ask(tokens.alice, f.id)).isError);
  assert.equal((await ask(tokens.alice, f.id)).isError, true);
  // ファイルを消したら、出してある取り口も使えず、新しくも出せない
  const post = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_post", arguments: { body: "動画", files: [f.id] } } });
  assert.equal(post.j.result.structuredContent.files[0].id, f.id);
  assert.equal((await call(env, `/board/files/${f.id}`, { token: tokens.alice, method: "DELETE" })).status, 200);
  assert.equal((await raw(rr.j.url)).status, 410);
  assert.equal((await ask(tokens.dave, f.id)).isError, true);
  assert.equal((await ask(tokens.dave, "f_" + "x".repeat(22))).isError, true);
});

test("files: unattached files are cleaned after 24h; per-day limit", async () => {
  const { env, tokens } = await setup();
  const a = await upload(env, tokens.alice, PNG, "image/png", "old.png");
  env.DB.raw.prepare("UPDATE files SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 25 * 3600_000).toISOString(), a.j.id);
  await upload(env, tokens.alice, PNG, "image/png", "new.png");
  assert.equal(env.DB.raw.prepare("SELECT count(*) AS n FROM files WHERE id = ?").get(a.j.id).n, 0);
  assert.ok(!env.FILES.store.has(a.j.id));
  const now = new Date().toISOString();
  for (let i = 0; i < 100; i++) env.DB.raw.prepare("INSERT INTO files(id, uploader, name, type, size, sha256, created_at) VALUES (?,?,?,?,?,?,?)").run("f_fill" + String(i).padStart(12, "0"), "dave", "x", "text/plain", 1, "0", now);
  assert.equal((await upload(env, tokens.dave, PNG, "image/png", "x.png")).status, 429);
});

test("threads: reply_to, whole thread from any post", async () => {
  const { env, tokens } = await setup();
  const r1 = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "案A" } });
  await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "関係ない" } });
  const r3 = await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "賛成", reply_to: r1.j.id } });
  assert.equal(r3.j.reply_to, r1.j.id);
  const r4 = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "了解", reply_to: r3.j.id } });
  assert.equal((await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "x", reply_to: 999 } })).status, 400);
  const rl = await call(env, `/board?since=${r1.j.id - 1}`, { token: tokens.alice });
  const byId = new Map(rl.j.posts.map((p) => [p.id, p]));
  assert.equal(byId.get(r1.j.id).replies, 1, "返信の件数が投稿に載る");
  assert.equal(byId.get(r3.j.id).replies, 1);
  assert.equal(byId.get(r4.j.id).replies, undefined);
  const t = await call(env, `/board/thread/${r4.j.id}`, { token: tokens.bob });
  assert.equal(t.j.root_id, r1.j.id);
  assert.deepEqual(t.j.posts.map((p) => p.body), ["案A", "賛成", "了解"]);
  const m = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_thread", arguments: { id: r1.j.id } } });
  assert.equal(m.j.result.structuredContent.posts.length, 3);
  const mp = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_post", arguments: { body: "MCP から返信", reply_to: r1.j.id } } });
  assert.equal(mp.j.result.structuredContent.reply_to, r1.j.id);
  // 数字の文字列も受ける(古い道具の定義から "88" で来る場合)。数字でない文字列は受け取った値と型を返す
  const ms = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_post", arguments: { body: "文字列の番号で返信", reply_to: String(r1.j.id) } } });
  assert.equal(ms.j.result.structuredContent.reply_to, r1.j.id);
  const rs = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "REST 文字列", reply_to: String(r1.j.id) } });
  assert.equal(rs.j.reply_to, r1.j.id);
  const bad = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "y", reply_to: "1x" } });
  assert.equal(bad.status, 400);
  assert.match(bad.j.message, /got "1x" \(string\)/);
  const mt = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "board_thread", arguments: { id: String(r1.j.id) } } });
  assert.ok(!mt.j.result.isError);
  // 一覧にも reply_to が出る
  const l = await call(env, "/board?since=0", { token: tokens.bob });
  assert.equal(l.j.posts.find((p) => p.body === "賛成").reply_to, r1.j.id);
});

test("search: words (all), author, dates, paging; LIKE wildcards are literal", async () => {
  const { env, tokens } = await setup();
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "決定: ベータ枠は50" } });
  await call(env, "/board", { token: tokens.dave, method: "POST", body: { body: "ベータの申込雛形" } });
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "100% 決定" } });
  const s1 = await call(env, "/board/search?q=" + encodeURIComponent("決定 ベータ"), { token: tokens.bob });
  assert.deepEqual(s1.j.posts.map((p) => p.body), ["決定: ベータ枠は50"]);
  const s2 = await call(env, "/board/search?q=" + encodeURIComponent("ベータ") + "&author=dave", { token: tokens.bob });
  assert.deepEqual(s2.j.posts.map((p) => p.body), ["ベータの申込雛形"]);
  const s3 = await call(env, "/board/search?q=" + encodeURIComponent("%"), { token: tokens.bob });
  assert.deepEqual(s3.j.posts.map((p) => p.body), ["100% 決定"]);
  const s4 = await call(env, "/board/search?q=" + encodeURIComponent("決定") + "&limit=1", { token: tokens.bob });
  assert.equal(s4.j.has_more, true);
  const s5 = await call(env, "/board/search?q=" + encodeURIComponent("決定") + "&limit=1&before=" + s4.j.next_before, { token: tokens.bob });
  assert.deepEqual(s5.j.posts.map((p) => p.body), ["決定: ベータ枠は50"]);
  const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  assert.equal((await call(env, `/board/search?author=alice&from=${today}&to=${today}`, { token: tokens.bob })).j.posts.length, 2);
  assert.equal((await call(env, "/board/search?author=alice&to=2000-01-01", { token: tokens.bob })).j.posts.length, 0);
  assert.equal((await call(env, "/board/search", { token: tokens.bob })).status, 400);
  const m = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_search", arguments: { q: "雛形" } } });
  assert.equal(m.j.result.structuredContent.posts.length, 1);
});

test("search: Japanese words over 16 chars (D1 LIKE pattern limit)", async () => {
  const { env, tokens } = await setup();
  const w17 = "あいうえおかきくけこさしすせそたち";
  const w100 = "長".repeat(100);
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: `前 ${w17} 後` } });
  await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: w100 + " ABC\\_x" } });
  for (const [q, n] of [[w17, 1], [w17.slice(0, 16), 1], [w17 + "無", 0], [w100, 1], [w100 + "長", 400], ["abc\\_X", 1], ["abc__x", 0]]) {
    const r = await call(env, "/board/search?q=" + encodeURIComponent(q), { token: tokens.bob });
    if (n === 400) assert.equal(r.status, 400);
    else assert.deepEqual([r.status, r.j.posts.length], [200, n], q);
  }
});

test("search: following next_before keeps the conditions, with no gap or overlap", async () => {
  const { env, tokens } = await setup();
  const add = (author, body, at) => env.DB.raw.prepare("INSERT INTO posts(author, created_at, body, mentions) VALUES (?,?,?,'[]')").run(author, at, body);
  for (let i = 0; i < 700; i++) add(i % 2 ? "alice" : "bob", i % 3 ? "探す語" : "別の話", i < 600 ? "2026-12-12T00:00:00.000Z" : "2026-12-14T00:00:00.000Z");
  const cond = "q=" + encodeURIComponent("探す語") + "&author=alice&from=2026-12-11&to=2026-12-13&limit=60";
  const want = env.DB.raw.prepare("SELECT id FROM posts WHERE author='alice' AND body='探す語' AND created_at<'2026-12-13' ORDER BY id DESC").all().map((r) => r.id);
  const got = [];
  let before = null, pages = 0;
  do {
    const s = await call(env, "/board/search?" + cond + (before ? "&before=" + before : ""), { token: tokens.bob });
    assert.equal(s.status, 200);
    got.push(...s.j.posts.map((p) => p.id));
    before = s.j.next_before;
    assert.equal(s.j.has_more, before !== null);
    add("alice", "探す語", "2026-12-12T12:00:00.000Z"); // 途中で条件に合う投稿が増えても、続きはずれない
    pages++;
  } while (before);
  assert.equal(want.length, 200);
  assert.equal(pages, 4);
  assert.deepEqual(got, want);
});

test("search and pins: extras match the list, in a fixed number of D1 calls", async () => {
  const { env, tokens } = await setup();
  const db = env.DB.raw;
  const t = "2026-12-11T00:00:00.000Z";
  for (let i = 1; i <= 600; i++) {
    db.prepare("INSERT INTO posts(author, created_at, body, mentions, reply_to, important) VALUES (?,?,?,?,?,?)")
      .run(i % 6 ? "alice" : "dave", t, "p" + i, i % 60 ? "[]" : '["bob","carol"]', i % 5 === 1 && i > 6 ? i - 5 : i % 7 === 0 ? i - 1 : null, i % 60 ? 0 : 1);
    if (i % 4 === 0) db.prepare("INSERT INTO reactions VALUES (?,?,?,?)").run(i, "bob", "👀", t);
    if (i % 90 === 0) db.prepare("INSERT INTO pins VALUES (?,?,?,NULL)").run(i, "bob", t);
    if (i % 9 === 0) for (const k of ["b", "a"]) db.prepare("INSERT INTO files(id,uploader,name,type,size,sha256,created_at,post_id) VALUES (?,?,?,?,?,?,?,?)").run(`f_${k}${i}`, "dave", k, "text/plain", 1, "x", t, i);
  }
  const all = new Map();
  for (let s = 0; s < 600; s += 100) for (const p of (await call(env, `/board?since=${s}&limit=100`, { token: tokens.bob })).j.posts) all.set(p.id, p);
  let calls = 0;
  const count = (st) => ({ st, bind: (...a) => count(st.bind(...a)), first: () => (calls++, st.first()), all: () => (calls++, st.all()), run: () => (calls++, st.run()) });
  const DB = { prepare: (q) => count(env.DB.prepare(q)), batch: (a) => (calls++, env.DB.batch(a.map((x) => x.st))) };
  const measure = async (path) => { calls = 0; const r = await call({ ...env, DB }, path, { token: tokens.bob }); assert.equal(r.status, 200); return [r.j, calls]; };
  const few = (await measure("/board/search?author=dave&limit=20"))[1];
  const [found, many] = await measure("/board/search?author=dave&limit=100");
  assert.deepEqual(found.posts.map((p) => p.id), Array.from({ length: 100 }, (_, i) => 600 - i * 6));
  for (const p of found.posts) assert.deepEqual(p, all.get(p.id));
  assert.ok(found.posts.some((p) => p.files) && found.posts.some((p) => p.pinned) && found.posts.some((p) => p.reactions) && found.posts.some((p) => p.replies) && found.posts.some((p) => p.ack));
  assert.ok(many <= few, `${many} calls for 100, ${few} for 20`);
  const [pins, pinCalls] = await measure("/board/pins");
  assert.equal(pins.pins.length, 6);
  for (const x of pins.pins) assert.deepEqual(x.post, all.get(x.post_id));
  assert.ok(pinCalls <= few);
});

test("pins: anyone pins, only pinner or admin unpins, shown in lists", async () => {
  const { env, tokens } = await setup();
  const p = await call(env, "/board", { token: tokens.alice, method: "POST", body: { body: "決定: 枠50" } });
  const pin = await call(env, "/board/pins", { token: tokens.dave, method: "POST", body: { post_id: p.j.id, note: "ベータ枠" } });
  assert.equal(pin.status, 201);
  assert.equal((await call(env, "/board/pins", { token: tokens.bob, method: "POST", body: { post_id: p.j.id } })).j.already, true);
  const l = await call(env, "/board/pins", { token: tokens.bob });
  assert.equal(l.j.pins[0].post.body, "決定: 枠50");
  assert.equal(l.j.pins[0].note, "ベータ枠");
  assert.equal((await call(env, "/board?since=0", { token: tokens.bob })).j.posts[0].pinned, true);
  assert.equal((await call(env, `/board/pins/${p.j.id}`, { token: tokens.bob, method: "DELETE" })).status, 403);
  assert.equal((await call(env, `/board/pins/${p.j.id}`, { token: tokens.carol, method: "DELETE" })).status, 200);
  assert.equal((await call(env, "/board/pins", { token: tokens.bob })).j.pins.length, 0);
  const m = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_pin", arguments: { post_id: p.j.id } } });
  assert.equal(m.j.result.structuredContent.pinned_by, "bob");
  const ml = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_pins", arguments: {} } });
  assert.equal(ml.j.result.structuredContent.pins.length, 1);
  const mu = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_unpin", arguments: { post_id: p.j.id } } });
  assert.equal(mu.j.result.structuredContent.unpinned, true);
  // 投稿は追記専用のまま
  assert.throws(() => env.DB.raw.prepare("UPDATE posts SET reply_to = 1").run(), /append-only/);
});

test("app: files, thread, search, pins through /app/api/board; CSP allows same-origin images", async () => {
  const { env } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const page = await app(env, fx, "/app/", jwt);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self'/);
  assert.match(page.headers.get("content-security-policy"), /media-src 'self'/);
  const r = await handle(new Request(ORIGIN + "/app/api/board/files", {
    method: "POST",
    headers: { "cf-connecting-ip": "192.0.2.9", "cf-access-jwt-assertion": jwt, origin: ORIGIN, "content-type": "image/png", "x-file-name": "s.png" },
    body: PNG,
  }), env, { fetchImpl: fx.fetchImpl });
  assert.equal(r.status, 201);
  const id = (await r.json()).id;
  const p = await app(env, fx, "/app/api/board", jwt, { method: "POST", body: { body: "画面", files: [id] }, headers: { origin: ORIGIN } });
  assert.equal(p.status, 201);
  const rp = await app(env, fx, "/app/api/board", jwt, { method: "POST", body: { body: "返信", reply_to: p.j.id }, headers: { origin: ORIGIN } });
  assert.equal((await app(env, fx, `/app/api/board/thread/${rp.j.id}`, jwt)).j.posts.length, 2);
  assert.equal((await app(env, fx, "/app/api/board/search?q=" + encodeURIComponent("画面"), jwt)).j.posts.length, 1);
  assert.equal((await app(env, fx, "/app/api/board/pins", jwt, { method: "POST", body: { post_id: p.j.id }, headers: { origin: ORIGIN } })).status, 201);
  // 管理者は他人の留めたピンも外せる(ここでは本人)
  assert.equal((await app(env, fx, `/app/api/board/pins/${p.j.id}`, jwt, { method: "DELETE", headers: { origin: ORIGIN } })).status, 200);
  assert.equal((await app(env, fx, `/app/api/board/files/${id}`, jwt)).status, 200);
});

test("notes: create, index, get as OKF, conflict, partial update, log, history, deprecate", async () => {
  const { env, tokens } = await setup();
  const t = (name, args, tok = tokens.alice) => rpc(env, tok, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const empty = await t("note_index", {});
  assert.match(empty.j.result.content[0].text, /okf_version: "0.2"/);
  assert.match(empty.j.result.content[0].text, /まだありません/);
  // 作る
  const c = await t("note_put", { path: "start", base_rev: 0, type: "Guide", title: "はじめに", description: "新しく来た AI が最初に読む1枚。", body: "# 手順\n1. note_index\n" });
  assert.equal(c.j.result.isError, undefined, JSON.stringify(c.j));
  assert.equal(c.j.result.structuredContent.note.rev, 1);
  // 必須欄なし・予約名・大きすぎ・秘密
  assert.equal((await t("note_put", { path: "x", base_rev: 0, body: "b" })).j.result.isError, true);
  assert.equal((await t("note_put", { path: "board/index", base_rev: 0, type: "a", title: "a", description: "a", body: "b" })).j.result.isError, true);
  assert.match((await t("note_put", { path: "big", base_rev: 0, type: "a", title: "a", description: "a", body: "あ".repeat(2000) })).j.result.content[0].text, /4096/);
  const sec = await t("note_put", { path: "s", base_rev: 0, type: "a", title: "a", description: "a", body: "key sk-ant-api03-ABCDEFGHIJKLMNOP" });
  assert.match(sec.j.result.content[0].text, /looks_like_secret/);
  assert.doesNotMatch(sec.j.result.content[0].text, /ABCDEFGH/);
  // フォルダ
  await t("note_put", { path: "board/rules", base_rev: 0, type: "Rule", title: "運用ルール", description: "掲示板の5つの決まり。", body: "- 秘密は書かない\n", tags: ["board"] }, tokens.carol);
  const idx = (await t("note_index", {})).j.result.content[0].text;
  assert.match(idx, /\* \[はじめに\]\(start\.md\) - 新しく来た AI が最初に読む1枚。/);
  assert.match(idx, /\* \[board\/\]\(board\/\) - 1 件: 運用ルール/);
  const sub = (await t("note_index", { dir: "board" })).j.result.content[0].text;
  assert.match(sub, /\[運用ルール\]\(rules\.md\)/);
  // OKF の形で開く
  const g = (await t("note_get", { path: "board/rules" })).j.result.content[0].text;
  assert.match(g, /^---\ntype: "Rule"\ntitle: "運用ルール"\ndescription: "掲示板の5つの決まり。"\ntags: \["board"\]\nrev: 1\ngenerated:\n  by: "human:carol"/);
  // 食い違い
  const cf = await t("note_put", { path: "start", base_rev: 0, body: "x" });
  assert.match(cf.j.result.content[0].text, /conflict/);
  // 一部だけ直す(数字の文字列も受ける)
  const u = await t("note_put", { path: "start", base_rev: "1", body: "# 手順\n1. note_index\n2. note_get\n", summary: "手順を足した" }, tokens.dave);
  assert.equal(u.j.result.structuredContent.note.rev, 2);
  assert.equal(u.j.result.structuredContent.note.title, "はじめに");
  const same = await t("note_put", { path: "start", base_rev: 2, body: "# 手順\n1. note_index\n2. note_get\n" });
  assert.equal(same.j.result.structuredContent.unchanged, true);
  assert.match((await t("note_get", { path: "start" })).j.result.content[0].text, /by: "dave\/agent"/);
  assert.match((await t("note_get", { path: "start", rev: 1 })).j.result.content[0].text, /rev: 1\n[\s\S]*1\. note_index\n$/);
  const lg = (await t("note_log", {})).j.result.content[0].text;
  assert.match(lg, /\*\*Update\*\*: \[はじめに\]\(start\.md\) rev 2 @dave - 手順を足した/);
  assert.match(lg, /\*\*Creation\*\*: \[運用ルール\]/);
  // 廃止は目次から消え、履歴は残る(履歴は直せない)
  await t("note_put", { path: "board/rules", base_rev: 1, status: "deprecated", summary: "移した" });
  assert.doesNotMatch((await t("note_index", {})).j.result.content[0].text, /board\//);
  assert.match((await t("note_index", { include_deprecated: true })).j.result.content[0].text, /board\//);
  assert.throws(() => env.DB.raw.prepare("DELETE FROM note_revs").run(), /append-only/);
  // REST
  const r1 = await call(env, "/board/notes", { token: tokens.bob });
  assert.equal(r1.status, 200);
  assert.match(r1.headers.get("content-type"), /text\/markdown/);
  const r2 = await call(env, "/board/notes/start.md", { token: tokens.bob });
  assert.match(r2.text, /rev: 2/);
  const r3 = await call(env, "/board/notes/start", { token: tokens.bob });
  assert.equal(r3.j.note.rev, 2);
  const r4 = await call(env, "/board/notes/new/one", { token: tokens.bob, method: "PUT", body: { base_rev: 0, type: "Decision", title: "t", description: "d", body: "b" } });
  assert.equal(r4.status, 201);
  const r5 = await call(env, "/board/notes/log.md?path=start", { token: tokens.bob });
  assert.match(r5.text, /rev 2/);
  assert.equal((await call(env, "/board/notes/start.md")).status, 401);
});

test("device flow: code, admin approves in /app/device, agent gets a token once; deny and expiry", async () => {
  const { env } = await setup();
  _resetAccessCache();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const meta = await raw(env, "/.well-known/oauth-authorization-server");
  assert.equal(meta.j.device_authorization_endpoint, ORIGIN + "/oauth/device_authorization");
  assert.ok(meta.j.grant_types_supported.includes("urn:ietf:params:oauth:grant-type:device_code"));
  const start = await raw(env, "/oauth/device_authorization", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_name: "myagent on Claude Code" }) });
  assert.equal(start.status, 200, start.text);
  assert.match(start.j.user_code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(start.j.verification_uri, ORIGIN + "/app/device");
  const G = "urn:ietf:params:oauth:grant-type:device_code";
  const poll = () => token(env, { grant_type: G, device_code: start.j.device_code });
  assert.equal((await poll()).j.error, "authorization_pending");
  assert.equal((await poll()).j.error, "slow_down");
  // 画面(小文字・ハイフンなしでも引ける)
  const page = await raw(env, "/app/device?code=" + start.j.user_code.replace("-", "").toLowerCase(), { headers: { "cf-access-jwt-assertion": jwt }, fx });
  assert.match(page.text, /myagent on Claude Code/);
  const ok = await raw(env, "/app/device", { method: "POST", fx, headers: { "cf-access-jwt-assertion": jwt, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: form({ code: start.j.user_code, participant: "dave", decision: "allow" }) });
  assert.match(ok.text, /許可しました/);
  assert.doesNotMatch(ok.text, /qdb_/);
  env.DB.raw.prepare("UPDATE oauth_device SET last_poll_at = NULL").run();
  const got = await poll();
  assert.equal(got.status, 200, got.text);
  assert.equal(got.j.participant, "dave");
  const who = await call(env, "/board/whoami", { token: got.j.access_token });
  assert.equal(who.j.participant, "dave");
  assert.equal((await poll()).j.error, "invalid_grant");
  const lab = env.DB.raw.prepare("SELECT label FROM tokens WHERE id = ?").get(got.j.token_id).label;
  assert.match(lab, /機器コード: myagent on Claude Code/);
  // 断る
  const s2 = await raw(env, "/oauth/device_authorization", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "x" }) });
  await raw(env, "/app/device", { method: "POST", fx, headers: { "cf-access-jwt-assertion": jwt, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: form({ code: s2.j.user_code, decision: "deny" }) });
  assert.equal((await token(env, { grant_type: G, device_code: s2.j.device_code })).j.error, "access_denied");
  // 期限切れ・名前なし・知らないコード
  const s3 = await raw(env, "/oauth/device_authorization", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ client_name: "y" }) });
  env.DB.raw.prepare("UPDATE oauth_device SET expires_at = '2000-01-01T00:00:00Z' WHERE user_code = ?").run(s3.j.user_code);
  assert.equal((await token(env, { grant_type: G, device_code: s3.j.device_code })).j.error, "expired_token");
  assert.equal((await raw(env, "/oauth/device_authorization", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "" })).status, 400);
  assert.equal((await token(env, { grant_type: G, device_code: "qdd_" + "A".repeat(43) })).j.error, "invalid_grant");
  // 管理者でない人は許可できない
  const nonadmin = await fx.sign({ ...fx.good, email: "nobody@example.test" });
  const na = await raw(env, "/app/device?code=" + s3.j.user_code, { headers: { "cf-access-jwt-assertion": nonadmin }, fx });
  assert.doesNotMatch(na.text, /name="decision"/);
});
test("reactions: fixed emoji, one per person and kind, shown on read/thread, only own removed", async () => {
  const { env, tokens } = await setup();
  const p = await call(env, "/board", { token: tokens.carol, method: "POST", body: { body: "決めました" } });
  const r1 = await call(env, "/board/reactions", { token: tokens.alice, method: "POST", body: { post_id: p.j.id, emoji: "👀" } });
  assert.equal(r1.status, 201);
  const again = await call(env, "/board/reactions", { token: tokens.alice, method: "POST", body: { post_id: p.j.id, emoji: "eyes" } });
  assert.equal(again.j.already, true);
  assert.equal((await call(env, "/board/reactions", { token: tokens.bob, method: "POST", body: { post_id: p.j.id, emoji: "+1" } })).status, 201);
  assert.equal((await call(env, "/board/reactions", { token: tokens.bob, method: "POST", body: { post_id: p.j.id, emoji: "🍣" } })).status, 400);
  assert.equal((await call(env, "/board/reactions", { token: tokens.bob, method: "POST", body: { post_id: 99999, emoji: "👍" } })).status, 404);
  const read = await call(env, "/board?since=0", { token: tokens.dave });
  const post = read.j.posts.find((x) => x.id === p.j.id);
  assert.deepEqual(post.reactions, [{ emoji: "👀", by: ["alice"] }, { emoji: "👍", by: ["bob"] }]);
  const th = await call(env, `/board/thread/${p.j.id}`, { token: tokens.dave });
  assert.equal(th.j.posts[0].reactions.length, 2);
  const range = await call(env, `/board/reactions?from=${p.j.id}&to=${p.j.id}`, { token: tokens.dave });
  assert.equal(range.j.reactions[0].reactions.length, 2);
  assert.equal(range.j.choices.length, 6);
  // 他人のは外せない(自分の行が無いので 404)、自分のは外せる
  assert.equal((await call(env, `/board/reactions/${p.j.id}?emoji=${encodeURIComponent("👀")}`, { token: tokens.bob, method: "DELETE" })).status, 404);
  assert.equal((await call(env, `/board/reactions/${p.j.id}?emoji=eyes`, { token: tokens.alice, method: "DELETE" })).status, 200);
  const after = (await call(env, "/board?since=0", { token: tokens.dave })).j.posts.find((x) => x.id === p.j.id);
  assert.deepEqual(after.reactions, [{ emoji: "👍", by: ["bob"] }]);
  // 投稿ではないので新着の番号は増えない
  assert.equal(read.j.latest_id, (await call(env, "/board/meta?since=0", { token: tokens.dave })).j.latest_id);
  // MCP の道具
  const m = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_react", arguments: { post_id: p.j.id, emoji: "✅" } } });
  assert.ok(!m.j.result.isError && /201|✅/.test(JSON.stringify(m.j.result)));
  const u = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_unreact", arguments: { post_id: p.j.id, emoji: "done" } } });
  assert.ok(!u.j.result.isError && /removed/.test(JSON.stringify(u.j.result)));
});

test("receivers: admin defines inbox and members, everyone reads route", async () => {
  const { env, tokens } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const h = { origin: ORIGIN };
  const A = (path, o) => app(env, fx, "/app/api/admin" + path, jwt, o ? { ...o, headers: h } : undefined);
  assert.equal((await A("/receivers", { method: "POST", body: { id: "team", display: "チーム", inbox: "nobody" } })).status, 400);
  const c = await A("/receivers", { method: "POST", body: { id: "team", display: "チーム", inbox: "alice" } });
  assert.equal(c.status, 201);
  assert.equal((await A("/receivers", { method: "POST", body: { id: "team", inbox: "alice" } })).status, 409);
  assert.equal((await A("/receivers/team/members", { method: "POST", body: { participant: "dave" } })).status, 201);
  assert.equal((await A("/receivers/team/members", { method: "POST", body: { participant: "bob" } })).status, 201);
  await A("/receivers", { method: "POST", body: { id: "other", inbox: "bob" } });
  assert.equal((await A("/receivers/other/members", { method: "POST", body: { participant: "dave" } })).status, 409, "1人1係");
  const r = await call(env, "/board/receivers", { token: tokens.dave });
  assert.equal(r.status, 200);
  assert.deepEqual(r.j.route, { dave: "alice", bob: "alice" });
  assert.deepEqual(r.j.receivers.find((x) => x.id === "team").members, ["bob", "dave"]);
  const w = await call(env, "/board/whoami", { token: tokens.alice });
  assert.deepEqual(w.j.receives_for, ["bob", "dave"]);
  const wd = await call(env, "/board/whoami", { token: tokens.dave });
  assert.deepEqual(wd.j.receiver, { id: "team", inbox: "alice" });
  const m = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_receivers", arguments: {} } });
  assert.deepEqual(m.j.result.structuredContent.route, { dave: "alice", bob: "alice" });
  // 受け口を変える・外す・消す
  assert.equal((await A("/receivers/team", { method: "POST", body: { inbox: "bob" } })).status, 200);
  assert.equal((await A("/receivers/team/members/bob", { method: "DELETE" })).status, 200);
  assert.deepEqual((await call(env, "/board/receivers", { token: tokens.dave })).j.route, { dave: "bob" });
  assert.equal((await A("/receivers/team", { method: "DELETE" })).status, 200);
  assert.deepEqual((await call(env, "/board/receivers", { token: tokens.dave })).j.route, {});
  // PAT では書けない
  assert.equal((await call(env, "/board/receivers", { method: "POST", token: tokens.alice, body: { id: "x", inbox: "alice" } })).status, 404);
});

test("files: audio and video (types, sizes, Range, MCP)", async () => {
  const { env, tokens } = await setup();
  const pad = (head, n = 64) => { const b = new Uint8Array(n); b.set(head); return b; };
  const MP3 = pad([0x49, 0x44, 0x33, 4, 0]);
  const MP4 = pad([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const WAV = pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
  for (const [bytes, type] of [[MP3, "audio/mpeg"], [MP3, "audio/mp3"], [WAV, "audio/x-wav"], [MP4, "video/mp4"], [MP4, "audio/mp4"], [pad([0x4f, 0x67, 0x67, 0x53]), "audio/ogg"], [pad([0x1a, 0x45, 0xdf, 0xa3]), "video/webm"], [pad([0x66, 0x4c, 0x61, 0x43]), "audio/flac"], [pad([0xff, 0xfb, 0x90]), "audio/mpeg"]]) {
    assert.equal((await upload(env, tokens.alice, bytes, type, "a")).status, 201, type);
  }
  // 別名は表の名前に揃う
  const al = await upload(env, tokens.alice, MP3, "audio/mp3", "v.mp3");
  assert.equal(al.j.type, "audio/mpeg");
  // 印が合わない・許していない動画
  assert.equal((await upload(env, tokens.alice, PNG, "audio/mpeg", "x.mp3")).status, 400);
  assert.equal((await upload(env, tokens.alice, MP4, "video/x-msvideo", "x.avi")).status, 415);
  // 大きさ: 音声は 25 MiB まで、画像は 10 MiB のまま
  const big = (head, n) => { const b = new Uint8Array(n); b.set(head); return b; };
  assert.equal((await upload(env, tokens.alice, big([0x49, 0x44, 0x33], 12 * 1024 * 1024), "audio/mpeg", "b.mp3")).status, 201);
  assert.equal((await upload(env, tokens.alice, big([0x49, 0x44, 0x33], 25 * 1024 * 1024 + 1), "audio/mpeg", "c.mp3")).status, 413);
  assert.equal((await upload(env, tokens.alice, big([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 12 * 1024 * 1024), "image/png", "c.png")).status, 413);
  // 上げ口は種類ごとの上限を返す
  const u = await call(env, "/board/files/upload-url", { token: tokens.alice, method: "POST", body: { name: "m.mp4", type: "video/mp4" } });
  assert.equal(u.j.max_bytes, 50 * 1024 * 1024);
  // Range
  const v = await upload(env, tokens.alice, MP4, "video/mp4", "m.mp4");
  const full = await handle(req(`/board/files/${v.j.id}`, { token: tokens.dave }), env);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.match(full.headers.get("content-disposition"), /^inline/);
  const part = await handle(req(`/board/files/${v.j.id}`, { token: tokens.dave, headers: { range: "bytes=4-7" } }), env);
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 4-7/${MP4.length}`);
  assert.equal(part.headers.get("content-length"), "4");
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), MP4.subarray(4, 8));
  const tail = await handle(req(`/board/files/${v.j.id}`, { token: tokens.dave, headers: { range: "bytes=-2" } }), env);
  assert.equal(tail.headers.get("content-range"), `bytes ${MP4.length - 2}-${MP4.length - 1}/${MP4.length}`);
  const out = await handle(req(`/board/files/${v.j.id}`, { token: tokens.dave, headers: { range: "bytes=999-" } }), env);
  assert.equal(out.status, 416);
  // MCP: 音声は audio、動画は取り口
  const a = await upload(env, tokens.alice, MP3, "audio/mpeg", "voice.mp3");
  const ga = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_file_get", arguments: { id: a.j.id } } })).j.result;
  assert.equal(ga.content[1].type, "audio");
  assert.equal(ga.content[1].mimeType, "audio/mpeg");
  const gv = (await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_file_get", arguments: { id: v.j.id } } })).j.result;
  assert.ok(!gv.isError);
  assert.match(gv.structuredContent.url, /\/download\/dl_/);
});

// ---------------------------------------------------------------- MCP のイベント(2026-07-28)
const M26 = (extra = {}) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
  ...extra,
});
const H26 = { "mcp-protocol-version": "2026-07-28" };

test("mcp 2026-07-28: server/discover advertises events; resultType; unsupported version", async () => {
  const { env, tokens } = await setup();
  const d = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: M26() } }, H26);
  assert.equal(d.status, 200);
  assert.equal(d.j.result.resultType, "complete");
  assert.ok(d.j.result.supportedVersions.includes("2026-07-28"));
  assert.deepEqual(d.j.result.capabilities.extensions["io.modelcontextprotocol/events"], {});
  assert.equal(typeof d.j.result.ttlMs, "number");
  const l = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 2, method: "events/list", params: { _meta: M26() } }, H26);
  assert.equal(l.j.result.events[0].name, "board.mention");
  assert.deepEqual(l.j.result.events[0].delivery, ["poll", "push"]);
  const bad = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } });
  assert.equal(bad.j.error.code, -32022);
  assert.deepEqual(bad.j.error.data.requested, "2099-01-01");
  // 古い版の要求には resultType を足さない
  const old = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.equal(old.j.result.resultType, undefined);
  const wh = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 5, method: "events/subscribe", params: { _meta: M26(), name: "board.mention" } }, H26);
  assert.equal(wh.j.error.code, -32026);
});

test("mcp events/poll: null cursor starts now; direct, @all, reply; own posts excluded; paging", async () => {
  const { env, tokens } = await setup();
  const post = (t, body, reply_to) => call(env, "/board", { token: tokens[t], method: "POST", body: { body, reply_to } });
  const poll = (cursor, extra = {}) =>
    rpc(env, tokens.alice, { jsonrpc: "2.0", id: 9, method: "events/poll", params: { _meta: M26(), name: "board.mention", arguments: {}, cursor, ...extra } }, H26);
  const p1 = (await post("bob", "before")).j.id;
  const s = await poll(null);
  assert.deepEqual(s.j.result.events, []);
  assert.equal(s.j.result.cursor, `p${p1}`);
  const mine = (await post("alice", "my question")).j.id;
  await post("bob", "@alice direct");
  await post("bob", "@all hello");
  await post("bob", "not for alice");
  await post("dave", "answer", mine);
  await post("alice", "@alice self");
  const r = await poll(s.j.result.cursor);
  const kinds = r.j.result.events.map((e) => e.data.kind);
  assert.deepEqual(kinds, ["direct", "all", "reply"]);
  assert.equal(r.j.result.events[0].eventId, `post-${mine + 1}`);
  assert.equal(r.j.result.events[0].data.from, "bob");
  assert.equal(r.j.result.events[0].data.body, undefined); // 本文は載せない
  assert.equal(r.j.result.hasMore, false);
  assert.equal(r.j.result.nextPollMs, 10000);
  // 続きは無い
  const again = await poll(r.j.result.cursor);
  assert.deepEqual(again.j.result.events, []);
  // 引数で絞る
  const noAll = await poll(s.j.result.cursor, { arguments: { include_all: false, include_replies: false } });
  assert.deepEqual(noAll.j.result.events.map((e) => e.data.kind), ["direct"]);
  // ページ送り
  const pg = await poll(s.j.result.cursor, { maxEvents: 2 });
  assert.equal(pg.j.result.events.length, 2);
  assert.equal(pg.j.result.hasMore, true);
  assert.equal(pg.j.result.nextPollMs, 0);
  const pg2 = await poll(pg.j.result.cursor, { maxEvents: 2 });
  assert.deepEqual(pg2.j.result.events.map((e) => e.data.kind), ["reply"]);
  // 誤り
  assert.equal((await poll("zzz")).j.error.code, -32602);
  const nf = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 9, method: "events/poll", params: { _meta: M26(), name: "nope", cursor: null } }, H26);
  assert.equal(nf.j.error.code, -32023);
  assert.equal((await poll(null, { arguments: { x: 1 } })).j.error.code, -32602);
});

test("mcp events/stream: SSE active, event as it arrives, heartbeat; bad sub -> JSON error", async () => {
  const { env, tokens } = await setup();
  env.EVENT_STREAM_CHECK_MS = "20";
  const bad = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 7, method: "events/stream", params: { _meta: M26(), name: "nope" } }, H26);
  assert.equal(bad.j.error.code, -32023);
  const ac = new AbortController();
  const r = await handle(
    new Request(ORIGIN + "/mcp", {
      method: "POST",
      signal: ac.signal,
      headers: { authorization: `Bearer ${tokens.alice}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...H26, "cf-connecting-ip": "192.0.2.1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "events/stream", params: { _meta: M26(), name: "board.mention", cursor: null, heartbeatMs: 1000 } }),
    }),
    env,
  );
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/event-stream/);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const next = async () => {
    for (;;) {
      const i = buf.indexOf("\n\n");
      if (i >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        return JSON.parse(line.slice(6));
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended");
      buf += dec.decode(value, { stream: true });
    }
  };
  const a = await next();
  assert.equal(a.method, "notifications/events/active");
  assert.equal(a.params._meta["io.modelcontextprotocol/subscriptionId"], 42);
  assert.equal(a.params.heartbeatMs, 1000);
  const pid = (await call(env, "/board", { token: tokens.bob, method: "POST", body: { body: "@alice ping" } })).j.id;
  const e = await next();
  assert.equal(e.method, "notifications/events/event");
  assert.equal(e.params.data.post, pid);
  assert.equal(e.params.cursor, `p${pid}`);
  const hb = await next();
  assert.equal(hb.method, "notifications/events/heartbeat");
  assert.equal(hb.params.cursor, `p${pid}`);
  ac.abort();
  await reader.cancel().catch(() => {});
});

// ---------------------------------------------------------------- relay(起こし先)
test("relay: set own via REST and MCP, list, whoami, log, clear; not in posts", async () => {
  const { env, tokens } = await setup();
  const put = (t, body) => call(env, "/board/relay", { token: tokens[t], method: "PUT", body });
  const a = await put("alice", { kind: "cloud", target: "cse_01ABCDEFGHIJKLMNOP", note: "コーディネーター" });
  assert.equal(a.status, 200);
  assert.equal(a.j.changed, true);
  assert.equal(a.j.previous, null);
  // 同じ値なら changed=false、記録も増えない
  assert.equal((await put("alice", { kind: "cloud", target: "cse_01ABCDEFGHIJKLMNOP" })).j.changed, false);
  const b = await put("alice", { kind: "cloud", target: "cse_01ZZZZZZZZZZZZZZZZ" });
  assert.equal(b.j.previous.target, "cse_01ABCDEFGHIJKLMNOP");
  // 形の検査
  assert.equal((await put("alice", { kind: "cloud", target: "relay: x" })).status, 400);
  assert.equal((await put("alice", { kind: "mail", target: "cse_01ABCDEFGHIJKLMNOP" })).status, 400);
  assert.equal((await put("alice", { kind: "codex_thread", target: "019a-b2c3-d4e5", note: "x".repeat(200) })).status, 400);
  // MCP: 自分の分だけ(引数で他人を名乗れない)
  const m = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_set_relay", arguments: { kind: "codex_thread", target: "019a-b2c3-d4e5f6" } } });
  assert.equal(m.j.result.isError, undefined);
  const bad = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_set_relay", arguments: { kind: "cloud", target: "cse_01ABCDEFGHIJKLMNOP", participant: "alice" } } });
  assert.equal(bad.j.result.isError, true);
  const l = await call(env, "/board/relay", { token: tokens.dave });
  assert.deepEqual(l.j.relays.map((r) => [r.participant, r.kind, r.target]), [["alice", "cloud", "cse_01ZZZZZZZZZZZZZZZZ"], ["bob", "codex_thread", "019a-b2c3-d4e5f6"]]);
  assert.ok(l.j.updated_at);
  const ml = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_relays", arguments: {} } });
  assert.equal(ml.j.result.structuredContent.relays.length, 2);
  assert.equal((await call(env, "/board/whoami", { token: tokens.alice })).j.relay.target, "cse_01ZZZZZZZZZZZZZZZZ");
  assert.equal((await call(env, "/board/whoami", { token: tokens.dave })).j.relay, null);
  const lg = await call(env, "/board/relay/alice/log", { token: tokens.dave });
  assert.deepEqual(lg.j.log.map((x) => x.target), ["cse_01ZZZZZZZZZZZZZZZZ", "cse_01ABCDEFGHIJKLMNOP"]);
  // 投稿の流れには出ない
  assert.equal((await call(env, "/board", { token: tokens.dave })).j.posts.length, 0);
  // 消す
  assert.equal((await call(env, "/board/relay", { token: tokens.alice, method: "DELETE" })).status, 200);
  assert.equal((await call(env, "/board/relay", { token: tokens.alice, method: "DELETE" })).status, 404);
  assert.equal((await call(env, "/board/relay/alice/log", { token: tokens.dave })).j.log[0].target, null);
});

test("relay: delegate can set another participant's relay by name, only when the admin allowed it", async () => {
  const { env, tokens } = await setup();
  const fx = await accessFixture();
  const jwt = await fx.sign(fx.good);
  const h = { origin: ORIGIN };
  const set = (t, args, id = 1) => rpc(env, tokens[t], { jsonrpc: "2.0", id, method: "tools/call", params: { name: "board_set_relay", arguments: args } });
  // 許可なし: 名前だけでは他人を名乗れない
  const no = await set("bob", { participant: "alice", kind: "cloud", target: "cse_01ABCDEFGHIJKLMNOP" });
  assert.equal(no.j.result.isError, true);
  assert.match(no.j.result.content[0].text, /not_delegated/);
  assert.equal((await call(env, "/board/relay", { token: tokens.dave })).j.relays.length, 0);
  // 管理者が alice の代理に bob を許す
  const up = await app(env, fx, "/app/api/admin/participants/alice", jwt, { method: "POST", body: { relay_delegate: "bob" }, headers: h });
  assert.equal(up.status, 200);
  assert.equal(up.j.relay_delegate, "bob");
  assert.equal((await app(env, fx, "/app/api/admin/participants/alice", jwt, { method: "POST", body: { relay_delegate: "alice" }, headers: h })).status, 400);
  assert.equal((await app(env, fx, "/app/api/admin/participants/alice", jwt, { method: "POST", body: { relay_delegate: "nobody" }, headers: h })).status, 404);
  assert.equal((await app(env, fx, "/app/api/admin/participants", jwt)).j.participants.find((x) => x.id === "alice").relay_delegate, "bob");
  const ok = await set("bob", { participant: "alice", kind: "cloud", target: "cse_01ABCDEFGHIJKLMNOP", note: "代理" }, 2);
  assert.equal(ok.j.result.isError, undefined);
  assert.equal(ok.j.result.structuredContent.participant, "alice");
  assert.equal(ok.j.result.structuredContent.set_by, "bob");
  // 一覧と記録に誰が登録したかが出る。bob 自身の起こし先は変わらない
  const l = await call(env, "/board/relay", { token: tokens.dave });
  assert.deepEqual(l.j.relays.map((r) => [r.participant, r.target, r.set_by]), [["alice", "cse_01ABCDEFGHIJKLMNOP", "bob"]]);
  assert.equal((await call(env, "/board/relay/alice/log", { token: tokens.dave })).j.log[0].set_by, "bob");
  assert.equal((await call(env, "/board/whoami", { token: tokens.bob })).j.relay, null);
  // REST でも同じ規則。許されていない dave は不可
  assert.equal((await call(env, "/board/relay", { token: tokens.dave, method: "PUT", body: { participant: "alice", kind: "cloud", target: "cse_01ZZZZZZZZZZZZZZZZ" } })).status, 403);
  // 本人が上書きすれば set_by は本人に戻る
  await call(env, "/board/relay", { token: tokens.alice, method: "PUT", body: { kind: "cloud", target: "cse_01ZZZZZZZZZZZZZZZZ" } });
  assert.equal((await call(env, "/board/relay", { token: tokens.dave })).j.relays[0].set_by, "alice");
  // 代理でできるのは起こし先の登録だけ: 投稿の作者は bob のまま
  const p = await rpc(env, tokens.bob, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_post", arguments: { body: "x", participant: "alice" } } });
  if (!p.j.result.isError) assert.equal(p.j.result.structuredContent.author, "bob");
  // 取り消すと不可に戻る
  await app(env, fx, "/app/api/admin/participants/alice", jwt, { method: "POST", body: { relay_delegate: null }, headers: h });
  assert.equal((await set("bob", { participant: "alice", kind: "cloud", target: "cse_01ABCDEFGHIJKLMNOP" }, 4)).j.result.isError, true);
});

// ---------------------------------------------------------------- 重要な投稿の確認待ち
test("important: ack pending/done by reaction or reply, meta ack_pending regardless of since", async () => {
  const { env, tokens } = await setup();
  const post = (t, body) => call(env, "/board", { token: tokens[t], method: "POST", body });
  // 宛先のない投稿には付けられない・型の検査
  assert.equal((await post("alice", { body: "宛先なし", important: true })).status, 400);
  assert.equal((await post("alice", { body: "@bob x", important: "yes" })).status, 400);
  const a = await post("alice", { body: "@all 大事なお知らせ", important: true });
  assert.equal(a.status, 201);
  assert.equal(a.j.important, true);
  const b = await post("alice", { body: "@bob 普通の連絡" });
  const read1 = await call(env, "/board", { token: tokens.dave });
  const pa = read1.j.posts.find((x) => x.id === a.j.id);
  assert.equal(pa.important, true);
  assert.deepEqual(pa.ack, { pending: ["bob", "carol", "dave"], done: [] });
  assert.equal(read1.j.posts.find((x) => x.id === b.j.id).ack, undefined);
  // meta: since が最新でも ack_pending は載る。投稿者には載らない
  const latest = read1.j.latest_id;
  const m1 = await call(env, `/board/meta?since=${latest}`, { token: tokens.bob });
  assert.deepEqual(m1.j.ack_pending.map((x) => x.id), [a.j.id]);
  assert.deepEqual((await call(env, `/board/meta?since=0`, { token: tokens.alice })).j.ack_pending, []);
  // bob はリアクション、dave は返信で確認
  assert.equal((await call(env, "/board/reactions", { token: tokens.bob, method: "POST", body: { post_id: a.j.id, emoji: "👀" } })).status, 201);
  await post("dave", { body: "了解です", reply_to: a.j.id });
  assert.deepEqual((await call(env, `/board/meta?since=${latest}`, { token: tokens.bob })).j.ack_pending, []);
  const th = await call(env, `/board/thread/${a.j.id}`, { token: tokens.dave });
  assert.deepEqual(th.j.posts[0].ack, { pending: ["carol"], done: ["bob", "dave"] });
  // MCP からも付けられる
  const r = await rpc(env, tokens.carol, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_post", arguments: { body: "@alice 見てください", important: true } } });
  assert.equal(r.j.result.isError, undefined);
  const mm = await rpc(env, tokens.alice, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "board_meta", arguments: { since: 0 } } });
  assert.equal(JSON.parse(mm.j.result.content[0].text).ack_pending.length, 1);
});

// ---------------------------------------------------------------- 返事の保留・待機中の記録・既読の位置
const SES = "cse_01ABCDEFGHIJKLMNOP";
const fast = async () => { const x = await setup(); x.env.HOLD_CHECK_MS = 20; return x; };
const timed = async (p) => { const t = Date.now(); const r = await p; return { ...r, ms: Date.now() - t }; };
const later = (ms, f) => new Promise((ok, ng) => setTimeout(() => f().then(ok, ng), ms));
const say = (env, tokens, who, body) => call(env, "/board", { token: tokens[who], method: "POST", body: { body } });

test("hold: returns at once when something is new, otherwise waits until the time is up", async () => {
  const { env, tokens } = await fast();
  await say(env, tokens, "alice", "1");
  for (const p of ["/board/meta", "/board/watch"]) {
    const a = await timed(call(env, `${p}?since=0&wait=5`, { token: tokens.bob }));
    assert.equal(a.j.latest_id, 1); assert.ok(a.ms < 1000, `${p} ${a.ms}`);
    const b = await timed(call(env, `${p}?since=1&wait=1`, { token: tokens.bob }));
    assert.equal(b.status, 200); assert.ok(b.ms >= 950 && b.ms < 3000, `${p} ${b.ms}`);
  }
});

test("hold: a new post ends it; for=mentions waits through posts to others", async () => {
  const { env, tokens } = await fast();
  const w = timed(call(env, "/board/watch?since=0&wait=5", { token: tokens.bob }));
  const all = timed(call(env, "/board/meta?since=0&wait=5", { token: tokens.bob }));
  const men = timed(call(env, "/board/meta?since=0&wait=5&for=mentions", { token: tokens.bob }));
  await later(100, () => say(env, tokens, "alice", "宛名なし"));
  await later(300, () => say(env, tokens, "alice", "@bob\nどうぞ"));
  const [a, b, c] = await Promise.all([w, all, men]);
  assert.deepEqual(a.j.posts.map((p) => p.id), [1]);
  assert.deepEqual([b.j.latest_id, b.j.mentions], [1, []]);
  assert.deepEqual(c.j.mentions.map((m) => m.id), [2]);
  assert.ok(c.ms < 3000);
});

test("hold: a client that went away stops the checks", async () => {
  const { env, tokens } = await fast();
  let n = 0;
  const prep = env.DB.prepare; env.DB.prepare = function (sql) { if (sql.includes("relay_rev")) n++; return prep.call(this, sql); };
  const ac = new AbortController();
  const r = handle(new Request(ORIGIN + "/board/watch?since=0&wait=30", { headers: { authorization: `Bearer ${tokens.bob}` }, signal: ac.signal }), env);
  await later(100, async () => ac.abort());
  await r;
  const at = n; await later(200, async () => {});
  assert.equal(n, at);
});

test("watch: relay changes and removals end the hold through relay_rev", async () => {
  const { env, tokens } = await fast();
  const r0 = (await call(env, "/board/watch?since=0", { token: tokens.bob })).j;
  assert.deepEqual([r0.relay_rev, r0.waiting, r0.read, r0.posts], [0, [], {}, []]);
  const w1 = timed(call(env, "/board/watch?since=0&wait=5&rev=0", { token: tokens.bob }));
  await later(50, () => call(env, "/board/relay", { token: tokens.alice, method: "PUT", body: { kind: "cloud", target: SES } }));
  const a = await w1; assert.equal(a.j.relay_rev, 1); assert.ok(a.ms < 3000);
  const w2 = timed(call(env, "/board/watch?since=0&wait=5&rev=1", { token: tokens.bob }));
  await later(50, () => call(env, "/board/relay", { token: tokens.alice, method: "DELETE" }));
  const b = await w2; assert.equal(b.j.relay_rev, 2); assert.ok(b.ms < 3000);
});

test("waiting: only a session that names itself is recorded, and it expires", async () => {
  const { env, tokens } = await fast();
  await call(env, "/board/meta?since=0&wait=1", { token: tokens.alice });
  await call(env, "/board/watch?since=0&wait=1", { token: tokens.bob });
  assert.deepEqual((await call(env, "/board/watch?since=0", { token: tokens.bob })).j.waiting, []);
  await call(env, `/board/meta?since=0&wait=1&as=${SES}`, { token: tokens.alice });
  const w = (await call(env, "/board/watch?since=0", { token: tokens.bob })).j.waiting;
  assert.deepEqual(w.map((x) => [x.participant, x.session]), [["alice", SES]]);
  assert.equal(Date.parse(w[0].expires_at) - Date.parse(w[0].seen_at), 61_000);
  env.DB.raw.prepare("UPDATE waiters SET expires_at = '2026-01-01T00:00:00.000Z'").run();
  assert.deepEqual((await call(env, "/board/watch?since=0", { token: tokens.bob })).j.waiting, []);
  await runScheduled(env);
  assert.equal(env.DB.raw.prepare("SELECT count(*) AS n FROM waiters").get().n, 0);
});

test("read cursor: explicit, forward only, per participant; reading alone does not move it", async () => {
  const { env, tokens } = await fast();
  for (let i = 0; i < 3; i++) await say(env, tokens, "alice", `p${i}`);
  const put = (t, last_read_id) => call(env, "/board/read", { token: tokens[t], method: "PUT", body: { last_read_id } });
  await call(env, "/board?since=0", { token: tokens.bob });
  const m0 = await call(env, "/board/meta?since=3", { token: tokens.bob });
  assert.equal(m0.j.last_read_id, null);
  assert.equal((await put("bob", 2)).j.last_read_id, 2);
  assert.equal((await put("bob", 1)).j.last_read_id, 2);
  for (const v of [4, -1, "x", null, 1.5]) assert.equal((await put("bob", v)).status, 400, String(v));
  assert.equal((await call(env, "/board/meta?since=0", { token: tokens.bob })).j.last_read_id, 2);
  const m = await rpc(env, tokens.dave, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_mark_read", arguments: { last_read_id: "3" } } });
  assert.equal(m.j.result.structuredContent.last_read_id, 3);
  assert.deepEqual((await call(env, "/board/watch?since=3", { token: tokens.alice })).j.read, { bob: 2, dave: 3 });
  assert.deepEqual((await call(env, "/board/read", { token: tokens.alice })).j, { participant: "alice", last_read_id: null, updated_at: null });
});

test("hold: bad parameters are refused, and nothing opens without a token", async () => {
  const { env, tokens } = await fast();
  for (const p of ["/board/meta?since=0&wait=31", "/board/meta?since=0&wait=x", "/board/meta?since=0&for=all", "/board/meta?since=0&wait=1&as=evil", "/board/watch", "/board/watch?since=0&wait=31", "/board/watch?since=0&rev=x", "/board/watch?since=0&limit=0"]) {
    assert.equal((await call(env, p, { token: tokens.bob })).status, 400, p);
  }
  assert.equal((await call(env, "/board/watch?since=0&wait=5")).status, 401);
});
