// 写しの道具を、本物の Worker と D1 をまねた口に対して通しで動かす(架空データ)
import http from "node:http";import {spawn} from "node:child_process";import {createHash} from "node:crypto";import {readFileSync,writeFileSync,rmSync,readdirSync,existsSync,mkdirSync,mkdtempSync} from "node:fs";
import {test} from "node:test";import assert from "node:assert/strict";import {fileURLToPath} from "node:url";import {tmpdir} from "node:os";import {join} from "node:path";
import {fakeD1} from "./fake-d1.mjs";import {handle} from "../src/worker.js";
test("board-backup: backup, verify, ledger, restore and failure cases", async () => {
const here=(p)=>fileURLToPath(new URL(p,import.meta.url));const TOOL=here("../tools/board-backup/board-backup.mjs"),W=mkdtempSync(join(tmpdir(),"board-backup-")),R=join(W,"root");mkdirSync(R);
let srv;try{
const sh=x=>createHash("sha256").update(x).digest("hex");const DB=fakeD1(here("../migrations/")),db=DB.raw;const store=new Map();
const FILES={async put(k,v){store.set(k,Buffer.from(v))},async get(k){return store.has(k)?{body:store.get(k)}:null},async delete(k){store.delete(k)}};
const t="2026-12-20T00:00:00.000Z";const tk={};for(const [id,a] of [["tool",0],["backup",0],["a",1]]){db.prepare("INSERT INTO participants(id,display,is_admin,access_email,notify_email,created_at) VALUES(?,?,?,?,?,?)").run(id,id,a,a?"old-admin@example.test":null,a?"x@example.test":null,t);tk[id]="qdb_"+id.padEnd(43,"z");db.prepare("INSERT INTO tokens(hash,participant,created_at) VALUES(?,?,?)").run(sh(tk[id]),id,t)}
for(let i=1;i<=300;i++)db.prepare("INSERT INTO posts(author,created_at,body,mentions,reply_to) VALUES('a',?,?,?,?)").run(t,`it's ${i}\n;-- "x" 🐋`,i%5?"[]":'["tool","all"]',i%4||i<4?null:i-3);
const env={DB,FILES};const api=async(m,p,b,u="a",ct="application/json")=>{const r=await handle(new Request("https://x"+p,{method:m,headers:{authorization:"Bearer "+tk[u],"cf-connecting-ip":"1.1.1.1","content-type":ct},body:b}),env);return {s:r.status,j:await r.json().catch(()=>null)}};
const up=async(c,post)=>{const f=(await api("POST","/board/files?name=n.txt",c,"a","text/plain")).j;if(post)await api("POST","/board",JSON.stringify({body:"f",files:[f.id]}));return f.id};
const f1=await up("one",1),f2=await up("two",1),f3=await up("loose",0);await api("PUT","/board/notes/start",JSON.stringify({base_rev:0,type:"Guide",title:"T",description:"d",body:"v1"}));await api("PUT","/board/notes/start",JSON.stringify({base_rev:1,body:"v2"}));
db.prepare("INSERT INTO reactions VALUES(1,'tool','👀',?)").run(t);{const c=db.prepare("SELECT name FROM pragma_table_info('pins') WHERE \"notnull\"=1 OR pk=1").all().map(x=>x.name);db.prepare(`INSERT INTO pins(${c}) VALUES(${c.map(()=>"?")})`).run(...c.map(x=>x==="post_id"?1:x==="pinned_by"?"a":t))}
// 取り口・待機中は復元で空に、既読の位置は残す
db.prepare("INSERT INTO file_downloads VALUES(?,?,?,?,?)").run("h","a",f1,t,t);db.prepare("INSERT INTO waiters VALUES(?,?,?,?)").run("cse_x","a",t,t);db.prepare("INSERT INTO read_cursors VALUES('a',7,?)").run(t);
// 表が増えた時に、復元で空にするか残すかを決め忘れないための一覧
const KEEP=["participants","posts","mentions","auth_failures","notify_cursor","files","pins","notes","note_revs","reactions","receivers","receiver_members","relay_log","read_cursors"];
const WIPED=JSON.parse(readFileSync(TOOL,"utf8").match(/^const WIPE = (\[.*\]);$/m)[1]);
assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x=>x.name),[...KEEP,...WIPED].sort(),"全部の表を KEEP か WIPE に分ける");
const UNDO=[["DELETE","/board/pins/1"],["DELETE","/board/reactions/1?emoji="+encodeURIComponent("👀")]];
let race=0,corrupt=false,down=false,cfReq=0;
srv=http.createServer(async(q,s)=>{const c=[];for await(const x of q)c.push(x);const b=Buffer.concat(c);
 if(q.url.startsWith("/cf/")){cfReq++;if(down){s.writeHead(503);return s.end()}if(q.headers.authorization!=="Bearer cf"){s.writeHead(403);return s.end()}
  const st=JSON.parse(b).sql.split(/;\n/);const out=[];st.forEach((x,i)=>{out.push({results:db.prepare(x).all()});if(race&&st.length>3&&i===5){race--;db.prepare("INSERT INTO reactions VALUES(?,?,?,?)").run(100+race,"a","👀",t)}});s.setHeader("content-type","application/json");return s.end(JSON.stringify({success:true,result:out}))}
 const r=await handle(new Request("https://x"+q.url,{method:q.method,headers:{...q.headers,"cf-connecting-ip":"1.1.1.1"},body:["GET","HEAD"].includes(q.method)?undefined:b}),env);let o=Buffer.from(await r.arrayBuffer());if(corrupt&&q.url.includes("/files/"))o=Buffer.from("xxx");s.writeHead(r.status,{"content-type":r.headers.get("content-type")||""});s.end(o)}).listen(0);
await new Promise(r=>srv.once("listening",r));const base="http://127.0.0.1:"+srv.address().port;const KEY=Buffer.alloc(32,7).toString("base64");
const run=(a,x={})=>new Promise(res=>{const p=spawn("node",["--no-warnings",TOOL,...a],{env:{PATH:process.env.PATH,BACKUP_ROOT:R,BACKUP_KEY:KEY,CF_ACCOUNT_ID:"acc",CF_D1_TOKEN:"cf",D1_ID:"d",BOARD_TOKEN:tk.backup,CF_API_BASE:base+"/cf",BOARD_BASE:base+"/board",RETRY_MS:"5",FILE_GAP_MS:"0",LOCK_MS:"10",ALARM_TO:"tool",...x}});let o="";p.stdout.on("data",d=>o+=d);p.stderr.on("data",d=>o+=d);p.on("close",c=>res({c,o:o.trim()}))});
const ok=(n,c,x="")=>assert.ok(c,n+" "+x);const wait=ms=>new Promise(r=>setTimeout(r,ms));
let r=await run(["backup"]);ok("初回",r.c===0&&/"fetched":3/.test(r.o),r.o);const note=(await api("GET","/board/notes/ops/board-backup-status")).j.note;ok("状態のメモ",note.rev===1&&note.updated_by==="backup",JSON.stringify(note));
const before=db.prepare("SELECT count(*) n FROM posts").get().n;await wait(1100);race=2;r=await run(["backup"]);ok("読む途中の書き込み→読み直す。添付は取り直さない",r.c===0&&/"fetched":0/.test(r.o),r.o);
ok("平文が残らない",!readdirSync(R,{recursive:true}).some(f=>{try{return /INSERT INTO|it's 1/.test(readFileSync(R+"/"+f,"latin1"))}catch{return false}}));
r=await run(["verify"]);ok("検査",r.c===0&&!/不合格/.test(r.o)&&/世代の整合: 合格/.test(r.o)&&/復旧の可否: 読み取り専用/.test(r.o),r.o);
await api("DELETE","/board/files/"+f2);await api("DELETE","/board/files/"+f3);r=await run(["ledger"]);let L=JSON.parse(readFileSync(R+"/ledger.json"));ok("台帳: 付いた添付と未添付の両方の削除",r.c===0&&L.deleted_files.length===2&&L.deleted_files.some(f=>f.id===f3),r.o);
r=await run(["verify"]);ok("削除の後も前の世代が合格",r.c===0,r.o);
const g1=readdirSync(R+"/gen")[0];
// 取り出した物を空の DB に流し、本物の Worker で開く
const restore=(dir)=>{const D=fakeD1(here("../migrations/"));const x=D.raw;x.exec("PRAGMA foreign_keys=OFF");for(const o of x.prepare("SELECT type,name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())x.exec(`DROP TABLE "${o.name}"`);x.exec("PRAGMA foreign_keys=ON;BEGIN;"+readFileSync(dir+"/d1.sql","utf8")+"COMMIT;"+readFileSync(dir+"/sanitize.sql","utf8"));return D};
const kp=await crypto.subtle.generateKey({name:"RSASSA-PKCS1-v1_5",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"},true,["sign","verify"]);const pub={...await crypto.subtle.exportKey("jwk",kp.publicKey),kid:"k"};
const me=async(D,email)=>{const b=o=>Buffer.from(JSON.stringify(o)).toString("base64url"),h=b({alg:"RS256",kid:"k"})+"."+b({aud:["aud"],iss:"https://team.example",exp:Math.floor(Date.now()/1e3)+600,email});const jwt=h+"."+Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",kp.privateKey,Buffer.from(h))).toString("base64url");
 const q=await handle(new Request("https://x/app/api/me",{headers:{"cf-connecting-ip":"1.1.1.1","cf-access-jwt-assertion":jwt}}),{DB:D,FILES,ACCESS_TEAM_DOMAIN:"team.example",ACCESS_AUD:"aud"},{fetchImpl:async()=>Response.json({keys:[pub]})});return {s:q.status,j:await q.json()}};
const call=async(D,m,p,b,tok)=>(await handle(new Request("https://x"+p,{method:m,headers:{authorization:"Bearer "+tok,"cf-connecting-ip":"1.1.1.1","content-type":"application/json"},body:b}),{DB:D,FILES})).status;
const allow=(D)=>{D.raw.prepare("UPDATE participants SET active=1,is_admin=1,access_email='new-admin@example.test' WHERE id='tool'").run();D.raw.prepare("INSERT INTO tokens(hash,participant,created_at) VALUES(?,'tool',?)").run(sh("qdb_"+"n".repeat(43)),t);return "qdb_"+"n".repeat(43)};
ok("前提: 本番では昔の管理者が入れる",(await me(DB,"old-admin@example.test")).j.is_admin===true);
r=await run(["extract",g1,join(W,"full0"),"full"]);ok("最後の台帳でないと full は断る",r.c===1&&/最後の台帳ではない/.test(r.o)&&!existsSync(join(W,"full0")),r.o);
r=await run(["extract",g1,join(W,"ro")]);ok("既定は読み取り専用・添付なし",r.c===0&&!existsSync(join(W,"ro/files")),r.o);
{const D=restore(join(W,"ro"));let q=await me(D,"old-admin@example.test");ok("復元後: 昔の管理者は入れない",q.s===401,JSON.stringify(q));ok("復元後: 昔のトークンは 401",await call(D,"GET","/board",undefined,tk.a)===401);
 const n=allow(D);q=await me(D,"new-admin@example.test");ok("許可リストから戻した人は入れる",q.s===200&&q.j.is_admin===true,JSON.stringify(q));ok("読める",await call(D,"GET","/board",undefined,n)===200);ok("添付は全部 410",await call(D,"GET","/board/files/"+f1,undefined,n)===410);
 const c=D.raw.prepare("SELECT count(*) n FROM posts").get().n;await call(D,"POST","/board",'{"body":"x"}',n).catch(()=>0);ok("投稿は入らない",D.raw.prepare("SELECT count(*) n FROM posts").get().n===c);
 const pr=()=>JSON.stringify([D.raw.prepare("SELECT * FROM pins").all(),D.raw.prepare("SELECT * FROM reactions").all()]),p0=pr();ok("前提: ピンとリアクションが写しにある",D.raw.prepare("SELECT (SELECT count(*) FROM pins WHERE post_id=1)+(SELECT count(*) FROM reactions WHERE post_id=1 AND participant='tool') n").get().n===2);
 for(const [m,p,b] of UNDO){const z=await call(D,m,p,b,n).catch(e=>/restored_read_only/.test(e.message)?500:0);ok(`読み取り専用: ${m} ${p} は失敗し、変わらない`,z>=500&&pr()===p0,String(z))}}
r=await run(["ledger","final"]);ok("最後の台帳",r.c===0&&/最後の台帳/.test(r.o),r.o);r=await run(["verify",g1]);ok("全部戻せる",r.c===0&&/復旧の可否: full の候補/.test(r.o)&&/世代の最後の投稿 302 \/ 台帳の最大の番号 302/.test(r.o),r.o);
down=true;r=await run(["extract",g1,join(W,"no"),"full"]);down=false;ok("本番を読めない時は full を断る",r.c===1&&!existsSync(join(W,"no")),r.o);
db.prepare("INSERT INTO reactions VALUES(5,'a','👀',?)").run(t);r=await run(["extract",g1,join(W,"no"),"full"]);ok("最後の台帳の後に本番が動いたら full を断り、取り消す",r.c===1&&/本番が動いて/.test(r.o)&&!existsSync(join(W,"no"))&&!JSON.parse(readFileSync(R+"/ledger.json")).final_at,r.o);r=await run(["extract",g1,join(W,"no"),"full"]);ok("取り消した後も断る",r.c===1&&/最後の台帳ではない/.test(r.o),r.o);
r=await run(["ledger","final"]);ok("取り直し",r.c===0,r.o);r=await run(["ledger"]);ok("次の普通の台帳で最後の扱いは消える",r.c===0&&!JSON.parse(readFileSync(R+"/ledger.json")).final_at,r.o);r=await run(["ledger","final"]);
r=await run(["extract",g1,join(W,"x"),"full"]);ok("取り出し",r.c===0,r.o);const xd=join(W,"x");
{const D=restore(xd),x=D.raw;ok("取り出した物: 消した添付を含まない・全表一致",readdirSync(xd+"/files").join()===f1&&JSON.stringify(x.prepare("SELECT * FROM posts").all())===JSON.stringify(db.prepare("SELECT * FROM posts WHERE id<=302").all())&&x.prepare("SELECT count(*) n FROM tokens").get().n===0);
 {const c=q=>x.prepare(q).get().n;ok("前提: 取り口・待機中が写しに入っている",/INSERT INTO "file_downloads"/.test(readFileSync(xd+"/d1.sql","utf8"))&&/INSERT INTO "waiters"/.test(readFileSync(xd+"/d1.sql","utf8")));ok("取り口・待機中は空、既読の位置は残る",c("SELECT (SELECT count(*) FROM file_downloads)+(SELECT count(*) FROM waiters) n")===0&&c("SELECT last_read_id n FROM read_cursors WHERE participant='a'")===7)}
 ok("full でも昔の管理者は入れない",(await me(D,"old-admin@example.test")).s===401);const n=allow(D);ok("生きた添付は出る・消した添付は 410・投稿できる",await call(D,"GET","/board/files/"+f1,undefined,n)===200&&await call(D,"GET","/board/files/"+f2,undefined,n)===410&&await call(D,"POST","/board",'{"body":"x"}',n)===201)}
// 台帳の欠落・破損・古い物
const LP=R+"/ledger.json",HP=R+"/ledger-history.ndjson",good=readFileSync(LP),hist=readFileSync(HP,"utf8"),oldL=JSON.stringify({...JSON.parse(good),deleted_files:[]});
for(const [what,make,re] of [["欠落",()=>rmSync(LP),/台帳がありません/],["破損",()=>writeFileSync(LP,good.subarray(0,20)),/台帳が壊れて/],["古い",()=>writeFileSync(LP,oldL),/古い物/],["履歴の欠落",()=>rmSync(HP),/履歴/]]){
 make();const s0=existsSync(LP)&&readFileSync(LP,"utf8");for(const c of ["backup","ledger","verify"]){r=await run([c],{BOARD_TOKEN:"bad"});ok(`台帳の${what}: ${c} は失敗`,r.c===1&&re.test(r.o),r.o)}
 ok(`台帳の${what}: 整合は合格、復旧は読み取り専用だけ`,/世代の整合: 合格/.test(r.o)&&/復旧の可否: 読み取り専用・添付なしだけ/.test(r.o),r.o);ok(`台帳の${what}: 勝手に作り直さない`,(existsSync(LP)&&readFileSync(LP,"utf8"))===s0);
 r=await run(["extract",g1,join(W,"no"),"full"]);ok(`台帳の${what}: full は断る`,r.c===1&&!existsSync(join(W,"no")),r.o);writeFileSync(LP,good);writeFileSync(HP,hist)}
rmSync(LP);rmSync(HP);r=await run(["ledger","rebuild"]);L=JSON.parse(readFileSync(LP));ok("作り直し: 消した添付を両方拾う",r.c===0&&[f2,f3].every(f=>L.deleted_files.some(x=>x.id===f))&&L.high_water===302&&!L.final_at,r.o);
r=await run(["verify"]);ok("作り直した後は合格",r.c===0,r.o);
// 外からの見張り
const CK=here("../tools/board-backup/check-status.mjs");const look=(x={},a=[])=>new Promise(z=>{const p=spawn("node",[CK,...a],{env:{PATH:process.env.PATH,BOARD_BASE:base+"/board",BOARD_TOKEN:tk.tool,...x}});let o="";p.stdout.on("data",d=>o+=d);p.on("close",c=>z({c,o:o.trim()}))});
r=await look();ok("見張り: 正常",r.c===0,r.o);r=await look({BOARD_TOKEN:"bad"});ok("見張り: 読めない",r.c===1&&/HTTP 401/.test(r.o),r.o);r=await look({BOARD_BASE:"http://127.0.0.1:1/board"});ok("見張り: 掲示板の停止",r.c===1&&/つながりません/.test(r.o),r.o);
const nb=db.prepare("SELECT body FROM notes WHERE path='ops/board-backup-status'").get().body,setNote=b=>db.prepare("UPDATE notes SET body=? WHERE path='ops/board-backup-status'").run(b);
setNote(nb.replace(/UTC\): \S+/,"UTC): "+new Date(Date.now()-25*3600e3).toISOString()));r=await look();ok("見張り: 25時間前は異常",r.c===1&&/^異常.*25\.0時間前/.test(r.o),r.o);setNote(nb.replace(/UTC\): \S+/,"UTC): "+new Date(Date.now()-15*3600e3).toISOString()));r=await look();ok("見張り: 15時間前は予定超過",r.c===1&&/^予定超過/.test(r.o),r.o);setNote(nb);r=await look({},["--pretend-hours","25"]);ok("見張り: 知らせの試験",r.c===1&&/^【試験】異常/.test(r.o),r.o);setNote("x");r=await look();ok("見張り: 時刻なし",r.c===1&&/時刻を読めません/.test(r.o),r.o);setNote(nb);
await wait(1100);const f4=await up("four",1);corrupt=true;const g0=readdirSync(R+"/gen").length;r=await run(["backup"]);corrupt=false;ok("添付が壊れて届く→失敗・世代は残る",r.c===1&&readdirSync(R+"/gen").length===g0,r.o);
const post=db.prepare("SELECT author,body,mentions FROM posts ORDER BY id DESC LIMIT 1").get();ok("失敗の投稿",post.author==="backup"&&post.mentions==='["tool"]',JSON.stringify(post));
const cnt=()=>db.prepare("SELECT count(*) n FROM posts WHERE author='backup'").get().n;const c1=cnt();down=true;r=await run(["backup"]);down=false;ok("D1 が落ちている→失敗、投稿は1日1回",r.c===1&&cnt()===c1,r.o);
r=await run(["backup"],{CF_D1_TOKEN:"bad"});ok("鍵の権限なし→失敗、値は出ない",r.c===1&&/403/.test(r.o)&&!/bad/.test(r.o),r.o);
r=await run(["verify"],{BACKUP_KEY:Buffer.alloc(32,8).toString("base64")});ok("違う鍵では開けない",r.c===1,r.o);
writeFileSync(R+"/lock","");r=await run(["ledger"]);ok("二重起動は止まる",r.c===1&&/別の写し/.test(r.o),r.o);rmSync(R+"/lock");
await wait(1100);r=await run(["backup"]);ok("直った後は成功",r.c===0&&/"fetched":1/.test(r.o),r.o);
const g=readdirSync(R+"/gen");for(let i=0;i<9;i++)mkdirSync(R+`/gen/2026010${i+1}T000000Z`);writeFileSync(R+"/ledger.json",JSON.stringify({...JSON.parse(readFileSync(R+"/ledger.json")),deleted_files:JSON.parse(readFileSync(R+"/ledger.json")).deleted_files.map(f=>({...f,deleted_at:"2026-01-01T00:00:00Z"}))}));
await wait(1100);r=await run(["backup"]);const g2=readdirSync(R+"/gen");ok("世代の整理(古い物だけ・7つは残す)",r.c===0&&g.every(x=>g2.includes(x))&&g2.length===7,g2.join());ok("消してから30日過ぎた添付は写しからも消える",!existsSync(R+"/blobs/"+f2+".enc")&&existsSync(R+"/blobs/"+f1+".enc"));
const last=g2.at(-1);const b=readFileSync(R+`/gen/${last}/d1.sql.enc`);b[b.length-5]^=1;writeFileSync(R+`/gen/${last}/d1.sql.enc`,b);r=await run(["verify"]);ok("1ビット壊れたら不合格",r.c===1,r.o);
db.exec("UPDATE sqlite_sequence SET seq=290 WHERE name='posts'");r=await run(["ledger"]);ok("番号が戻ったら知らせる",r.c===1&&/戻って/.test(r.o),r.o);
}finally{srv?.close();rmSync(W,{recursive:true,force:true})}
});
