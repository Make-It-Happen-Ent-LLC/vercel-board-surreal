// Muse Slack agent: pure event parsing/routing (testable, no I/O).
// Governed by design: a Slack mention/DM becomes a Board post as the
// `muse` profile in the mapped Board channel; Factory/Swarm/Dot pick it
// up there. No direct provider writes, no model spend (free/deterministic).
export const SLACK_TO_BOARD = {
  C0CUY414SSU: "dj-ys",
  C0CTYDVV7C5: "mic-drop-entertainment",
  C0CTXFJ56G3: "skys-the-limit",
  C0CTXG06RA7: "make-it-happen",
  C0CU7RD8K0C: "project-board-factory/rsi",
};
export function parseSlackEvent(payload) {
  if (!payload || payload.type === "url_verification") return { kind: "challenge", challenge: payload?.challenge };
  const e = payload.event || {};
  // Agent-to-agent: Dot/Factory/Swarm bots may mention Muse; ignore only
  // Muse's own bot/user (loop guard) and message subtypes (joins/edits).
  if (e.bot_id === "B0CUAJKK4H2" || e.user === "U0CU4UE4NEA") return { kind: "ignore", reason: "self" };
  if (e.subtype) return { kind: "ignore", reason: "subtype" };
  // Mirror echo: Board->Slack sync reposts our Board text / reply; never re-route it.
  const raw = String(e.text || "");
  if (/^\[slack\]/.test(raw) || raw.includes("via Muse Slack agent:") || raw.startsWith("On it — routed to the Board"))
    return { kind: "ignore", reason: "mirror-echo" };
  // One Slack message arrives as BOTH app_mention and message.* — accept
  // either shape, dedupe on channel+ts in the endpoint.
  const mentionsMuse = raw.includes("<@U0CU4UE4NEA>");
  if (e.type === "app_mention" || (e.type === "message" && (e.channel_type === "im" || mentionsMuse))) {
    const text = String(e.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
    if (!text) return { kind: "ignore", reason: "empty" };
    return { kind: "request", channel: e.channel, ts: e.ts, dedupeKey: `${e.channel}:${e.ts}`, threadTs: e.thread_ts || e.ts, user: e.user, text,
      boardChannel: SLACK_TO_BOARD[e.channel] || "make-it-happen" };
  }
  if (e.type === "app_home_opened") return { kind: "home", user: e.user, channel: e.channel };
  return { kind: "ignore", reason: e.type || "unknown" };
}
export function boardText(ev) {
  return `[slack] <@${ev.user}> via Muse Slack agent: ${ev.text}`;
}
export function replyText(board) {
  const id = board?.id ?? board?.message?.id ?? "";
  return `On it — routed to the Board${id ? ` (message ${id})` : ""} for Dot/Factory/Swarm. Governed path: Port/Board, PR-first, distinct review. I'll report proof here when it lands.`;
}
