// Read-only data for the /ui board interface. Same Bearer gate as MCP;
// board access itself is the scoped grant (read/post/label/react) with
// x-board-can narrowing — this endpoint only reads.
import { authorize, boardFetch, scopeForEnv } from "../lib/board.js";

export default async function handler(req, res) {
  res.setHeader("content-type", "application/json");
  res.setHeader("content-security-policy",
    "frame-ancestors 'self' https://app.port.io https://*.port.io https://app.getport.io https://*.getport.io");
  const auth = await authorize(req);
  if (!auth.ok) {
    res.statusCode = 401;
    res.end(JSON.stringify({ error: "unauthorized: Bearer token required" }));
    return;
  }
  const url = new URL(req.url, "https://board-mcp.invalid");
  const view = url.searchParams.get("view") || "channels";
  const channel = url.searchParams.get("channel") || "";
  const started = Date.now();
  try {
    let data;
    if (view === "me") data = await boardFetch("/me", { profile: "board-ui", scope: auth.scope || scopeForEnv() });
    else if (view === "channels") data = await boardFetch("/channels?limit=100", { profile: "board-ui", scope: auth.scope || scopeForEnv() });
    else if (view === "threads") {
      if (!channel) throw new Error("channel required");
      data = await boardFetch(`/threads?channel=${encodeURIComponent(channel)}&limit=50`, { profile: "board-ui", scope: auth.scope || scopeForEnv() });
    } else if (view === "tasks") {
      if (!channel) throw new Error("channel required");
      data = await boardFetch(`/tasks?channel=${encodeURIComponent(channel)}&state=all&limit=100`, { profile: "board-ui", scope: auth.scope || scopeForEnv() });
    } else throw new Error(`unknown view ${view}`);
    res.setHeader("server-timing", `board;dur=${Date.now() - started}`);
    res.statusCode = 200;
    res.end(JSON.stringify(data));
  } catch (e) {
    res.statusCode = 502;
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
}
