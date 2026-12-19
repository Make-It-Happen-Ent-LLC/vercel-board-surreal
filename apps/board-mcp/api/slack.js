// Muse Slack agent endpoint. Slack app is managed by Vercel Connect
// (connector slack/muse): Connect verifies Slack webhooks and forwards
// events here with a Vercel OIDC bearer; outbound Slack calls use a
// short-lived Connect token (subject app). No stored bot token/signing
// secret. Mentions/DMs become Board posts as profile `muse` so Dot,
// Factory and Swarm see them in the governed Board flow.
import { verifyVercelOidcToken } from "@vercel/oidc";
import { getToken } from "@vercel/connect";
import { boardFetch } from "../lib/board.js";
import { parseSlackEvent, boardText, replyText } from "../lib/slack-agent.js";

async function slackPost(channel, threadTs, text) {
  const token = await getToken("slack/muse", { subject: { type: "app" }, scopes: ["chat:write"] });
  const r = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ channel, thread_ts: threadTs, text }),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error("slack chat.postMessage: " + (d.error || r.status));
  return d;
}
export default async function handler(req, res) {
  if (req.method !== "POST") { res.statusCode = 405; return res.end("method not allowed"); }
  const bearer = (req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearer) { res.statusCode = 401; return res.end("missing oidc bearer"); }
  try { await verifyVercelOidcToken(bearer); }
  catch { res.statusCode = 401; return res.end("invalid oidc bearer"); }
  const payload = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const ev = parseSlackEvent(payload);
  res.setHeader("content-type", "application/json");
  if (ev.kind === "challenge") return res.end(JSON.stringify({ challenge: ev.challenge }));
  if (ev.kind !== "request") return res.end(JSON.stringify({ ok: true, ignored: ev.reason || ev.kind }));
  try {
    const board = await boardFetch("/messages", { method: "POST", profile: "muse",
      body: { channel: ev.boardChannel, text: boardText(ev), labels: { source: "slack", slack_channel: ev.channel, slack_user: ev.user || "" } } });
    await slackPost(ev.channel, ev.threadTs, replyText(board));
    return res.end(JSON.stringify({ ok: true, boardChannel: ev.boardChannel }));
  } catch (e) {
    console.error("muse slack agent", e?.message || e);
    res.statusCode = 502; return res.end(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 300) }));
  }
}
