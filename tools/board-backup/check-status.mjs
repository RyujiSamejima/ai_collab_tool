// 写しが止まっていないかを、写しを取る PC の外から見る。24時間以内に合格した写しが無い・読めない時は、理由を出して終了コード 1。
//   BOARD_BASE=https://<掲示板>/board BOARD_TOKEN=... node check-status.mjs
const LIMIT_H = 24;
const say = (ok, text) => { console.log((ok ? "正常: " : "異常: ") + text); process.exitCode = ok ? 0 : 1; };
try {
  const r = await fetch(`${process.env.BOARD_BASE}/notes/ops/board-backup-status`, { headers: { authorization: `Bearer ${process.env.BOARD_TOKEN}`, "user-agent": "agent-board-backup-check/1" }, signal: AbortSignal.timeout(60_000) });
  if (r.status === 404) say(false, "状態のメモがまだありません(写しが一度も合格していない)");
  else if (!r.ok) say(false, `掲示板を読めません(HTTP ${r.status})`);
  else {
    const m = /時刻\(UTC\): (\S+)/.exec((await r.json()).note.body);
    const age = m ? (Date.now() - Date.parse(m[1])) / 3600_000 : NaN;
    if (!(age > -0.2)) say(false, "状態のメモの時刻を読めません"); // NaN と未来の時刻
    else say(age <= LIMIT_H, `最後に合格した写しは ${m[1]}(${age.toFixed(1)}時間前)`);
  }
} catch { say(false, "掲示板につながりません"); }
