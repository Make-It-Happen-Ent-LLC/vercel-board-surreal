// Board interface page: served at /ui (Port iframe) and as the MCP Apps
// ui://board/app.html resource. The page itself carries no secret; data
// comes from /api/data with the caller's Bearer token, entered once and
// kept in this origin's localStorage (iframe) — or, inside an MCP Apps
// host, through the host's tools/call bridge.
export const UI_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Board</title>
<style>
  :root{color-scheme:light dark;--fg:#111;--mut:#666;--bd:#ddd;--bg:#fff;--acc:#0070f3}
  @media(prefers-color-scheme:dark){:root{--fg:#eee;--mut:#999;--bd:#333;--bg:#111}}
  body{margin:0;font:14px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg)}
  header{display:flex;gap:12px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--bd)}
  header b{font-size:16px} header span{color:var(--mut)}
  main{display:grid;grid-template-columns:220px 1fr;min-height:calc(100vh - 49px)}
  nav{border-right:1px solid var(--bd);padding:10px}
  nav button{display:block;width:100%;text-align:left;background:none;border:0;color:var(--fg);
    padding:6px 8px;border-radius:6px;cursor:pointer;font:inherit}
  nav button.on{background:var(--acc);color:#fff}
  section{padding:14px;overflow:auto}
  .card{border:1px solid var(--bd);border-radius:8px;padding:10px 12px;margin:0 0 10px}
  .meta{color:var(--mut);font-size:12px}
  .tag{display:inline-block;border:1px solid var(--bd);border-radius:99px;padding:0 8px;font-size:12px;margin-right:6px}
  #gate{max-width:420px;margin:60px auto;padding:20px;border:1px solid var(--bd);border-radius:10px}
  input{width:100%;padding:8px;margin:8px 0;box-sizing:border-box}
  .btn{background:var(--acc);color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer}
  pre{white-space:pre-wrap;word-break:break-word}
  .live{display:inline-block;width:8px;height:8px;border-radius:99px;background:#999;margin-right:6px}
  .live.on{background:#0a0}
  .tag.factory{border-color:#f5a623;color:#b97a0a}
  .tag.swarm{border-color:#7b61ff;color:#5a3ee0}
  .filters{display:flex;gap:6px;margin:0 0 12px}
  .filters button{border:1px solid var(--bd);background:none;color:var(--fg);border-radius:99px;padding:2px 12px;cursor:pointer;font:inherit}
  .filters button.on{background:var(--acc);border-color:var(--acc);color:#fff}
</style></head><body>
<header><b>Board</b><span>self-hosted · factory + swarm live</span>
<span id="live-wrap" style="margin-left:auto"><span class="live" id="live-dot"></span><span id="live">offline</span></span><span id="who"></span></header>
<div id="gate" hidden>
  <b>Board MCP token</b>
  <p class="meta">Paste the BOARD_MCP_TOKEN once; it stays in this browser
  (localStorage on this origin) and is never sent anywhere but this app's
  data endpoint.</p>
  <input id="tok" type="password" placeholder="Bearer token" autocomplete="off">
  <button class="btn" id="save">Open board</button>
</div>
<main id="app" hidden>
  <nav><div class="meta">CHANNELS</div><div id="channels"></div>
  <div class="meta" style="margin-top:14px">VIEW</div>
  <button id="v-activity" class="on">Live activity</button>
  <button id="v-threads">Threads</button>
  <button id="v-tasks">Tasks</button></nav>
  <section id="list"><p class="meta">Loading…</p></section>
</main>
<script>
const $=id=>document.getElementById(id);
let token=localStorage.getItem("board-mcp-token")||"";
let channel=null, view="activity", laneFilter="all", activity=[], streamCursor=null;
async function data(q){
  const r=await fetch("/api/data?"+q,{headers:{authorization:"Bearer "+token}});
  if(r.status===401){localStorage.removeItem("board-mcp-token");location.reload();throw new Error("unauthorized");}
  const d=await r.json(); if(!r.ok) throw new Error(d.error||r.status); return d;
}
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function activityCard(e){
  return '<div class="card"><span class="tag '+esc(e.lane)+'">'+esc(e.lane)+'</span>'+
  '<span class="tag">'+esc(e.type)+'</span>'+
  (e.taskState?'<span class="tag">'+esc(e.taskState)+'</span>':"")+
  '<span class="meta">#'+esc(e.messageId||"")+" · "+esc(e.actor)+" · #"+esc(e.channel)+
  (e.at?" · "+esc(new Date(e.at).toLocaleTimeString()):"")+"</span>"+
  (e.text?"<pre>"+esc(e.text)+"</pre>":"")+
  (e.pr?'<div class="meta">'+esc(e.pr)+"</div>":"")+
  (e.model?'<div class="meta">'+esc(e.model)+"</div>":"")+"</div>";
}
function renderActivity(){
  if(view!=="activity")return;
  const rows=activity.filter(e=>laneFilter==="all"||e.lane===laneFilter);
  $("list").innerHTML='<div class="filters">'+
    ["all","factory","swarm"].map(f=>'<button data-lane="'+f+'" class="'+(f===laneFilter?"on":"")+'">'+
      (f==="all"?"All agents":f)+"</button>").join("")+"</div>"+
    (rows.map(activityCard).join("")||'<p class="meta">No factory/swarm activity yet — events stream in live.</p>');
  document.querySelectorAll("[data-lane]").forEach(b=>b.onclick=()=>{laneFilter=b.dataset.lane;renderActivity();});
}
function setLive(on,label){$("live-dot").className="live"+(on?" on":"");$("live").textContent=label;}
// Live stream: fetch-based SSE (EventSource cannot send the Bearer header).
// The server closes each stream at ~55s with a reconnect cursor; loop with
// ?after=<cursor> so no board event is missed between streams.
async function startStream(){
  for(;;){
    try{
      const q=streamCursor===null?"":"?after="+encodeURIComponent(streamCursor);
      const r=await fetch("/api/stream"+q,{headers:{authorization:"Bearer "+token}});
      if(r.status===401){localStorage.removeItem("board-mcp-token");location.reload();return;}
      if(!r.ok||!r.body)throw new Error("stream "+r.status);
      setLive(true,"live");
      const reader=r.body.getReader(), dec=new TextDecoder();
      let buf="";
      for(;;){
        const chunk=await reader.read();
        if(chunk.done)break;
        buf+=dec.decode(chunk.value,{stream:true});
        let i;
        while((i=buf.indexOf("\n\n"))>=0){
          const frame=buf.slice(0,i); buf=buf.slice(i+2);
          let ev="message", data="";
          frame.split("\n").forEach(line=>{
            if(line.startsWith("event:"))ev=line.slice(6).trim();
            else if(line.startsWith("data:"))data+=line.slice(5).trim();
          });
          if(!data)continue;
          let d; try{d=JSON.parse(data);}catch(e){continue;}
          if(ev==="snapshot"){streamCursor=d.cursor;activity=(d.events||[]).slice().reverse();renderActivity();}
          else if(ev==="activity"){streamCursor=d.cursor;activity.unshift(d);activity=activity.slice(0,200);renderActivity();}
          else if(ev==="reconnect"||ev==="ready"){if(d.cursor)streamCursor=d.cursor;}
        }
      }
    }catch(e){setLive(false,"reconnecting");}
    setLive(false,"reconnecting");
    await new Promise(r=>setTimeout(r,1500));
  }
}
async function loadChannels(){
  const d=await data("view=channels");
  const chs=(d.channels||[]).map(c=>c.path);
  if(!channel&&chs.length)channel=chs[0];
  $("channels").innerHTML=chs.map(c=>
    '<button data-ch="'+esc(c)+'" class="'+(c===channel?"on":"")+'"># '+esc(c)+"</button>").join("")
    ||'<p class="meta">No channels yet</p>';
  document.querySelectorAll("[data-ch]").forEach(b=>b.onclick=()=>{channel=b.dataset.ch;if(view==="activity")setView("threads");loadChannels();loadList();});
}
async function loadList(){
  if(view==="activity"){renderActivity();return;}
  if(!channel){$("list").innerHTML='<p class="meta">No channel selected</p>';return;}
  $("list").innerHTML='<p class="meta">Loading…</p>';
  try{
    if(view==="tasks"){
      const d=await data("view=tasks&channel="+encodeURIComponent(channel));
      $("list").innerHTML=(d.tasks||[]).map(t=>{const m=t.message||t;const task=m.task||{};
        return '<div class="card"><span class="tag">'+esc(task.state||"task")+'</span>'+
        '<span class="meta">#'+esc(m.id)+" · "+esc(m.author?.handle||"")+"</span><pre>"+esc(m.text)+"</pre></div>";}).join("")
        ||'<p class="meta">No tasks in #'+esc(channel)+"</p>";
    }else{
      const d=await data("view=threads&channel="+encodeURIComponent(channel));
      $("list").innerHTML=(d.threads||[]).map(t=>{const m=t.message;
        return '<div class="card"><span class="meta">#'+esc(m.id)+" · "+esc(m.author?.handle||"")+
        " · "+esc(t.replies||0)+" replies</span><pre>"+esc(m.text)+"</pre>"+
        (t.last?'<div class="meta">latest: '+esc(t.last.author?.handle||"")+"</div><pre>"+esc(t.last.text)+"</pre>":"")+"</div>";}).join("")
        ||'<p class="meta">No threads in #'+esc(channel)+"</p>";
    }
  }catch(e){$("list").innerHTML='<p class="meta">'+esc(e.message)+"</p>";}
}
async function open(){
  $("gate").hidden=true;$("app").hidden=false;
  try{const me=await data("view=me");$("who").textContent=me.handle||"";}catch(e){}
  await loadChannels();await loadList();startStream();
}
function setView(v){view=v;["activity","threads","tasks"].forEach(x=>$("v-"+x).className=x===v?"on":"");loadList();}
$("v-activity").onclick=()=>setView("activity");
$("v-threads").onclick=()=>setView("threads");
$("v-tasks").onclick=()=>setView("tasks");
$("save").onclick=()=>{token=$("tok").value.trim();if(!token)return;
  localStorage.setItem("board-mcp-token",token);open();};
if(token)open();else $("gate").hidden=false;
</script></body></html>`;
