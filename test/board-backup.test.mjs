// 写しの道具を、本物の Worker と D1 をまねた口に対して通しで動かす(架空データ)
import http from "node:http";import {spawn} from "node:child_process";import {createHash} from "node:crypto";import {readFileSync,writeFileSync,rmSync,readdirSync,existsSync,mkdirSync,mkdtempSync} from "node:fs";import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";import assert from "node:assert/strict";import {fileURLToPath} from "node:url";import {tmpdir} from "node:os";import {join} from "node:path";
import {fakeD1} from "./fake-d1.mjs";import {handle} from "../src/worker.js";
test("board-backup: backup, verify, ledger, restore and failure cases", async () => {
const here=(p)=>fileURLToPath(new URL(p,import.meta.url));const TOOL=here("../tools/board-backup/board-backup.mjs"),W=mkdtempSync(join(tmpdir(),"board-backup-")),R=join(W,"root");mkdirSync(R);
let srv;try{
const sh=x=>createHash("sha256").update(x).digest("hex");const DB=fakeD1(here("../migrations/")),db=DB.raw;const store=new Map();
const FILES={async put(k,v){store.set(k,Buffer.from(v))},async get(k){return store.has(k)?{body:store.get(k)}:null},async delete(k){store.delete(k)}};
const t="2026-12-20T00:00:00.000Z";const tk={};for(const [id,a] of [["tool",0],["backup",0],["a",1]]){db.prepare("INSERT INTO participants(id,display,is_admin,notify_email,created_at) VALUES(?,?,?,?,?)").run(id,id,a,a?"x@example.test":null,t);tk[id]="qdb_"+id.padEnd(43,"z");db.prepare("INSERT INTO tokens(hash,participant,created_at) VALUES(?,?,?)").run(sh(tk[id]),id,t)}
for(let i=1;i<=300;i++)db.prepare("INSERT INTO posts(author,created_at,body,mentions,reply_to) VALUES('a',?,?,?,?)").run(t,`it's ${i}\n;-- "x" 🐋`,i%5?"[]":'["tool","all"]',i%4||i<4?null:i-3);
const env={DB,FILES};const api=async(m,p,b,u="a",ct="application/json")=>{const r=await handle(new Request("https://x"+p,{method:m,headers:{authorization:"Bearer "+tk[u],"cf-connecting-ip":"1.1.1.1","content-type":ct},body:b}),env);return {s:r.status,j:await r.json().catch(()=>null)}};
const up=async(c,post)=>{const f=(await api("POST","/board/files?name=n.txt",c,"a","text/plain")).j;if(post)await api("POST","/board",JSON.stringify({body:"f",files:[f.id]}));return f.id};
const f1=await up("one",1),f2=await up("two",1),f3=await up("loose",0);await api("PUT","/board/notes/start",JSON.stringify({base_rev:0,type:"Guide",title:"T",description:"d",body:"v1"}));await api("PUT","/board/notes/start",JSON.stringify({base_rev:1,body:"v2"}));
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
r=await run(["verify"]);ok("検査",r.c===0&&!/不合格/.test(r.o),r.o);
await api("DELETE","/board/files/"+f2);await api("DELETE","/board/files/"+f3);r=await run(["ledger"]);let L=JSON.parse(readFileSync(R+"/ledger.json"));ok("台帳: 付いた添付と未添付の両方の削除",r.c===0&&L.deleted_files.length===2&&L.deleted_files.some(f=>f.id===f3),r.o);
r=await run(["verify"]);ok("削除の後も前の世代が合格",r.c===0,r.o);
r=await run(["extract",readdirSync(R+"/gen")[0],join(W,"x")]);ok("取り出し",r.c===0,r.o);
const xd=join(W,"x");const d2=new DatabaseSync(":memory:");d2.exec("BEGIN;"+readFileSync(xd+"/d1.sql","utf8")+"COMMIT;"+readFileSync(xd+"/sanitize.sql","utf8"));
ok("取り出した物: 消した添付を含まない・全表一致",readdirSync(xd+"/files").join()===f1&&JSON.stringify(d2.prepare("SELECT * FROM posts").all())===JSON.stringify(db.prepare("SELECT * FROM posts WHERE id<=302").all())&&d2.prepare("SELECT count(*) n FROM tokens").get().n===0);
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
