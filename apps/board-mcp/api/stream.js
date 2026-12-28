// Live Factory/Swarm activity stream for the Port Board widget (/ui).
//
// Server-Sent Events over the board's ordered event feed: the client opens
// GET /api/stream (Bearer auth, same gate as /api/data and /api/mcp — the
// page uses fetch-streaming so it can send the Authorization header, which
// EventSource cannot). Without ?after= the stream first replays a snapshot
// of recent factory/swarm activity, then long-polls the board feed
// (wait=20s) and pushes each new classified event as it lands.
//
// Vercel bounds a function at 60s, so the stream closes itself at ~55s
// after emitting `event: reconnect` with the last cursor; the page
// reconnects with ?after=<cursor> and misses nothing (the board feed is
// cursor-ordered and replayable). Heartbeat comments keep proxies from
// idling the connection out between events.
import { authorized, boardFetch } from "../lib/board.js";
import { activitySnapshot, classify } from "../lib/activity.js";

const MAX_STREAM_MS = 55_000;

export default async function handler(req, res) {
  res.setHeader("content-security-policy",
    "frame-ancestors 'self' https://app.port.io https://*.port.io https://app.getport.io https://*.getport.io");
  if (!(await authorized(req))) {
    res.statusCode = 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "unauthorized: Bearer token required" }));
    return;
  }
  const url = new URL(req.url, "https://board-mcp.invalid");
  let cursor = url.searchParams.get("after") || null;
  const lane = url.searchParams.get("lane") || "";
  const keep = (e) => !lane || e.lane === lane;

  res.statusCode = 200;
  res.setHeader("content-type", "text/event-stream; charset=utf-8");
  res.setHeader("cache-control", "no-cache, no-transform");
  res.setHeader("x-accel-buffering", "no");
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  let closed = false;
  req.on("close", () => { closed = true; });

  const deadline = Date.now() + MAX_STREAM_MS;
  try {
    if (cursor === null) {
      const snap = await activitySnapshot(boardFetch, { profile: "board-ui" });
      cursor = snap.cursor;
      send("snapshot", { cursor, events: snap.events.filter(keep) });
    } else {
      send("ready", { cursor });
    }
    while (!closed && Date.now() < deadline) {
      const wait = Math.max(1, Math.min(20, Math.floor((deadline - Date.now()) / 1000)));
      let data;
      try {
        data = await boardFetch(`/events?after=${encodeURIComponent(cursor)}&wait=${wait}`,
          { profile: "board-ui", timeoutMs: (wait + 15) * 1000 });
      } catch (e) {
        if (closed) break;
        send("error", { message: String(e?.message || e), cursor });
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (closed) break;
      if (data.cursor != null) cursor = String(data.cursor);
      for (const event of classify(data.events).filter(keep)) {
        send("activity", event);
      }
      res.write(`: heartbeat ${cursor}\n\n`);
    }
  } catch (e) {
    if (!closed) send("error", { message: String(e?.message || e), cursor });
  }
  if (!closed) {
    send("reconnect", { cursor });
    res.end();
  }
}
