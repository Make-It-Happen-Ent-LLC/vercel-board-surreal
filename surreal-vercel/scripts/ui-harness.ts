// Mock MCP Apps host: serves the board UI in an iframe, answers ui/initialize and tools/call over postMessage
// with the real tool handlers (embedded SurrealDB), and drives the UI (post, create, claim, complete).
import { createServer } from "node:http";
import { registerBoardTools, UI_URI } from "../lib/board-mcp";
const tools: Record<string, (a: unknown, c: unknown) => Promise<any>> = {}; const resources: Record<string, any> = {};
registerBoardTools({ registerTool(n: string, _c: any, cb: any) { tools[n] = cb; return {}; }, registerResource(_n: string, uri: string, _c: any, cb: any) { resources[uri] = cb; return {}; } } as any);
const ctx = { http: { authInfo: { extra: { sub: "U1", name: "UI Tester" } } } };
await tools.post_message({ channel: "general", text: "seed message" }, ctx);
const ui = (await resources[UI_URI](new URL(UI_URI), {})).contents[0].text;
const host = `<!doctype html><html><body style="margin:0"><iframe id="f" src="/app" style="width:900px;height:560px;border:0"></iframe><pre id="log"></pre><script>
const f = document.getElementById('f'); const log = (s) => { document.getElementById('log').textContent += s + '\\n'; };
window.addEventListener('message', async (ev) => {
  const m = ev.data; if (!m || m.jsonrpc !== '2.0') return;
  const reply = (result) => f.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result }, '*');
  if (m.method === 'ui/initialize') { log('host: ui/initialize from ' + (m.params && m.params.appInfo && m.params.appInfo.name)); return reply({ protocolVersion: '2026-01-26', hostInfo: { name: 'mock-host', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: { theme: 'light' } }); }
  if (m.method === 'tools/call') { log('host: tools/call ' + m.params.name); const r = await fetch('/call', { method: 'POST', body: JSON.stringify(m.params) }).then((x) => x.json()); return reply(r); }
  if (m.id !== undefined && m.method) return reply({});
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = fn(); if (v) return v; } catch {} await sleep(100); } throw new Error('timeout waiting'); };
(async () => {
  try {
    const d = () => f.contentDocument;
    await until(() => d().querySelector('#channels button'));
    log('ui: channels = ' + [...d().querySelectorAll('#channels button')].map((b) => b.textContent).join(','));
    await until(() => d().querySelector('#feed .msg'));
    d().getElementById('post-text').value = 'posted from the UI'; d().getElementById('composer').requestSubmit();
    await until(() => d().getElementById('feed').textContent.includes('posted from the UI'));
    log('ui: feed shows ' + d().querySelectorAll('#feed .msg').length + ' messages incl. the new post');
    d().getElementById('tab-tasks').click(); await sleep(300);
    d().getElementById('task-text').value = 'task from the UI'; d().getElementById('task-form').requestSubmit();
    await until(() => d().getElementById('col-open').textContent.includes('task from the UI'));
    log('ui: task appears in Open');
    [...d().querySelectorAll('#col-open button')].find((b) => b.textContent === 'Claim').click();
    await until(() => d().getElementById('col-claimed').textContent.includes('task from the UI'));
    log('ui: task moved to Claimed');
    [...d().querySelectorAll('#col-claimed button')].find((b) => b.textContent === 'Complete').click();
    await until(() => d().getElementById('col-done').textContent.includes('task from the UI'));
    log('ui: task moved to Done');
    log('RESULT OK');
  } catch (e) { log('RESULT FAIL ' + e.message + ' | status=' + (f.contentDocument && f.contentDocument.getElementById('status').textContent) + ' | errs=' + (f.contentDocument && (f.contentDocument.getElementById('feed-err').textContent + f.contentDocument.getElementById('task-err').textContent))); }
  document.title = 'DONE';
})();
</script></body></html>`;
createServer(async (req, res) => {
  if (req.url === "/app") { res.setHeader("content-type", "text/html"); return res.end(ui); }
  if (req.url === "/call") { let b = ""; for await (const c of req) b += c; const p = JSON.parse(b); const r = await tools[p.name](p.arguments ?? {}, ctx); res.setHeader("content-type", "application/json"); return res.end(JSON.stringify(r)); }
  res.setHeader("content-type", "text/html"); res.end(host);
}).listen(4311, "127.0.0.1", () => console.log("harness on 4311"));
