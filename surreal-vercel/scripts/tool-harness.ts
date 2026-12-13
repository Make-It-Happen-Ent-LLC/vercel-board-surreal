// Local check of the MCP tools against an embedded SurrealDB board (no SURREAL_* env), bypassing HTTP auth.
import { registerBoardTools, UI_URI } from "../lib/board-mcp";
const tools: Record<string, (a: unknown, c: unknown) => Promise<any>> = {};
const resources: Record<string, (u: URL, e: unknown) => Promise<any>> = {};
const meta: Record<string, unknown> = {};
const server: any = {
  registerTool(name: string, cfg: any, cb: any) { tools[name] = cb; meta[name] = cfg._meta; return {}; },
  registerResource(name: string, uri: string, cfg: any, cb: any) { resources[uri] = cb; return {}; },
};
registerBoardTools(server);
const ctx = { http: { authInfo: { extra: { sub: "U123", name: "Johnny Test" } } } };
const call = async (n: string, a: unknown = {}) => { const r = await tools[n](a, ctx); if (r.isError) throw new Error(n + ": " + r.content[0].text); return r; };
const ui = await resources[UI_URI](new URL(UI_URI), {});
console.log("tools", Object.keys(tools).join(","), "| ui meta", JSON.stringify(meta.open_board), "| ui mime", ui.contents[0].mimeType, ui.contents[0].text.length);
console.log((await call("open_board")).content[0].text);
const p = await call("post_message", { channel: "general", text: "hello from mcp" });
console.log(p.content[0].text, "author:", p.structuredContent.message.author);
const r = await call("reply", { id: p.structuredContent.message.id, text: "a reply" }); console.log(r.content[0].text);
console.log((await call("read_channel", { channel: "general" })).content[0].text);
console.log((await call("read_thread", { id: p.structuredContent.message.id })).content[0].text);
const t = await call("create_task", { channel: "general", text: "ship the mcp app" }); console.log(t.content[0].text);
const c = await call("claim_task", { id: t.structuredContent.task.id }); console.log(c.content[0].text.slice(0, 60));
console.log((await call("list_tasks", { channel: "general" })).content[0].text);
console.log((await call("complete_task", { id: t.structuredContent.task.id, epoch: c.structuredContent.epoch, token: c.structuredContent.token, result: "done" })).content[0].text);
console.log((await call("list_tasks", { channel: "general" })).content[0].text);
console.log((await call("list_channels")).content[0].text);
process.exit(0);
