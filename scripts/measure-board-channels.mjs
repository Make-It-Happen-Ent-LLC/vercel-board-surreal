// Measure board channel list latency. Env: BOARD_URL, BOARD_MCP_TOKEN.
// Prints status/ms/bytes/count only; never prints the token or channel data.
const base = (process.env.BOARD_URL || "").replace(/\/$/, "");
const token = process.env.BOARD_MCP_TOKEN || "";
if (!base || !token) { console.error("BOARD_URL and BOARD_MCP_TOKEN required"); process.exit(2); }
for (const limit of [100, 500]) {
  const runs = [];
  for (let i = 0; i < 5; i++) {
    const t = Date.now();
    const res = await fetch(`${base}/api/board/channels?limit=${limit}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    let count = -1;
    try { count = JSON.parse(text).channels?.length ?? -1; } catch {}
    runs.push({ status: res.status, ms: Date.now() - t, bytes: text.length, count });
  }
  const median = runs.map((r) => r.ms).sort((a, b) => a - b)[2];
  console.log(JSON.stringify({ limit, median_ms: median, runs }));
}
