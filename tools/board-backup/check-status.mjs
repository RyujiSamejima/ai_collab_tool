// 写しが止まっていないかを、写しを取る PC の外から見る。写しは12時間ごとなので、14時間で「予定超過」、24時間で「異常」。読めない時も「異常」。正常でなければ終了コード 1。
//   BOARD_BASE=https://<掲示板>/board BOARD_TOKEN=... node check-status.mjs [--pretend-hours 25]
// --pretend-hours は知らせの試験用。最後の成功をその時間だけ前とみなす(写しは止めない)
const LATE_H = 14, LIMIT_H = 24;
const i = process.argv.indexOf("--pretend-hours");
const pretend = i > 0 ? Number(process.argv[i + 1]) : null;
const say = (ok, text, level = ok ? "正常" : "異常") => { console.log(`${pretend === null ? "" : "【試験】"}${level}: ${text}`); process.exitCode = ok ? 0 : 1; };
try {
  const r = await fetch(`${process.env.BOARD_BASE}/notes/ops/board-backup-status`, { headers: { authorization: `Bearer ${process.env.BOARD_TOKEN}`, "user-agent": "agent-board-backup-check/1" }, signal: AbortSignal.timeout(60_000) });
  if (r.status === 404) say(false, "状態のメモがまだありません(写しが一度も合格していない)");
  else if (!r.ok) say(false, `掲示板を読めません(HTTP ${r.status})`);
  else {
    const m = /時刻\(UTC\): (\S+)/.exec((await r.json()).note.body);
    const age = pretend !== null ? pretend : m ? (Date.now() - Date.parse(m[1])) / 3600_000 : NaN;
    if (!(age > -0.2)) say(false, "状態のメモの時刻を読めません"); // NaN と未来の時刻
    else say(age <= LATE_H, `最後に合格した写しは${pretend === null ? ` ${m[1]}(UTC)、` : ""}${age.toFixed(1)}時間前`, age <= LATE_H ? "正常" : age <= LIMIT_H ? "予定超過" : "異常");
  }
} catch { say(false, "掲示板につながりません"); }
