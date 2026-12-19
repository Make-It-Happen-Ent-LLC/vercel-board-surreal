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
</style></head><body>
<header><b>Board</b><span>self-hosted · board-surreal · SurrealDB</span>
<span id="who" style="margin-left:auto"></span></header>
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
  <button id="v-threads" class="on">Threads</button>
  <button id="v-tasks">Tasks</button></nav>
  <section id="list"><p class="meta">Loading…</p></section>
</main>
<script>
const $=id=>document.getElementById(id);
let token=localStorage.getItem("board-mcp-token")||"";
let channel=null, view="threads";
async function data(q){
  const r=await fetch("/api/data?"+q,{headers:{authorization:"Bearer "+token}});
  if(r.status===401){localStorage.removeItem("board-mcp-token");location.reload();throw new Error("unauthorized");}
  const d=await r.json(); if(!r.ok) throw new Error(d.error||r.status); return d;
}
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
async function loadChannels(){
  const d=await data("view=channels");
  const chs=(d.channels||[]).map(c=>c.path);
  if(!channel&&chs.length)channel=chs[0];
  $("channels").innerHTML=chs.map(c=>
    '<button data-ch="'+esc(c)+'" class="'+(c===channel?"on":"")+'"># '+esc(c)+"</button>").join("")
    ||'<p class="meta">No channels yet</p>';
  document.querySelectorAll("[data-ch]").forEach(b=>b.onclick=()=>{channel=b.dataset.ch;loadChannels();loadList();});
}
async function loadList(){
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
  await loadChannels();await loadList();
}
$("v-threads").onclick=()=>{view="threads";$("v-threads").className="on";$("v-tasks").className="";loadList();};
$("v-tasks").onclick=()=>{view="tasks";$("v-tasks").className="on";$("v-threads").className="";loadList();};
$("save").onclick=()=>{token=$("tok").value.trim();if(!token)return;
  localStorage.setItem("board-mcp-token",token);open();};
if(token)open();else $("gate").hidden=false;
</script></body></html>`;
