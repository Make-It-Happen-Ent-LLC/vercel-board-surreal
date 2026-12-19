// Factory/Swarm activity classification over the board event feed.
//
// The board emits one ordered event feed (GET /events?after=<cursor>&wait=<s>):
// message.posted/edited, reaction.added, labels.changed, task.created/
// claimed/released/blocked/unblocked/completed/failed. This module picks
// out the two agent lanes Johnny watches in Port and normalizes each event
// to a small display record — the same shape the /ui live stream (SSE,
// api/stream.js) and the board://activity MCP resource both serve, so the
// Port widget and MCP subscribers see identical activity.
//
// Lane rules (actor first, then channel/task shape):
//   factory — the board-factory deployment agent, or anything in the
//             factory's own channels (project-board-factory/*), which is
//             where it wakes, reacts, replies, and where PR lifecycle
//             events land.
//   swarm   — the board-swarm deployment / board-swarm[bot] reviewer, or
//             any task.* transition: claiming and finishing board tasks
//             is the swarm's work loop, whichever agent holds the claim.
// Everything else (human posts, sync mirrors, watcher notices) is not
// agent activity and is dropped.

export const FACTORY_PROJECT = "prj_Bzy24YpNE6nwEQWpTibXeK1L0c0U";
export const SWARM_PROJECT = "prj_2AFKMAGqYqrU5EvOBHCCtvh1gsas";

export function laneOf(event) {
  const handle = event?.actor?.handle || event?.message?.author?.handle || "";
  const actorId = event?.actor?.id || event?.message?.by?.actor || "";
  const channel = event?.message?.channel || event?.payload?.channel || "";
  // Actor identity beats channel: board-swarm[bot] merging in the factory
  // channel is swarm activity, and board-factory replying elsewhere is
  // factory activity.
  if (
    handle === "board-swarm" ||
    handle === "board-swarm[bot]" ||
    actorId.includes(SWARM_PROJECT)
  ) return "swarm";
  if (
    handle === "board-factory" ||
    actorId.includes(FACTORY_PROJECT) ||
    channel.startsWith("project-board-factory/")
  ) return "factory";
  if (String(event?.type || "").startsWith("task.")) return "swarm";
  return null;
}

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

// One display record, or null when the event is not factory/swarm activity.
export function normalize(event) {
  const lane = laneOf(event);
  if (!lane) return null;
  const m = event.message || {};
  const labels = m.labels || {};
  return {
    cursor: String(event.cursor ?? ""),
    lane,
    type: event.type || "",
    at: event.createdAt || m.createdAt || null,
    actor: event.actor?.handle || m.author?.handle || "unknown",
    channel: m.channel || event.payload?.channel || "",
    messageId: m.id != null ? String(m.id) : null,
    re: m.re != null ? String(m.re) : null,
    taskState: m.task?.state || null,
    repo: labels.repo || null,
    pr: labels.pr || null,
    model: labels.model || null,
    text: clip(m.text || event.payload?.text || "", 280),
  };
}

export function classify(events) {
  return (events || []).map(normalize).filter(Boolean);
}

// Recent activity snapshot: replay the feed from the start (the board
// retains the full ordered log) and keep the newest `limit` lane events.
// Returns the feed cursor so a stream can continue live from there.
export async function activitySnapshot(boardFetch, { profile, limit = 50 } = {}) {
  const data = await boardFetch("/events?after=0&wait=0", { profile });
  const events = classify(data.events);
  return { cursor: String(data.cursor ?? "0"), events: events.slice(-limit) };
}
