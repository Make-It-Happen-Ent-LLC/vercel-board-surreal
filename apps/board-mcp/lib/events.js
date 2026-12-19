// Resource subscriptions for board-mcp (MCP resources/subscribe).
//
// The board has no push channel into this deployment, so a subscription
// session polls the subscribed resource's board representation and sends
// notifications/resources/updated when its content hash changes. Polling
// is scoped to live sessions only and stops on unsubscribe/close; the
// Vercel function ceiling (60s) bounds a stream, after which the client
// reconnects and re-subscribes (standard Streamable HTTP behavior).
import { createHash } from "node:crypto";

export const SUBSCRIBABLE = [
  /^board:\/\/activity$/,
  /^board:\/\/channels$/,
  /^board:\/\/channel\/[^/]+$/,
  /^board:\/\/channel\/[^/]+\/tasks$/,
  /^board:\/\/thread\/[^/]+$/,
  /^board:\/\/task\/[^/]+$/,
];

export function isSubscribable(uri) {
  return typeof uri === "string" && SUBSCRIBABLE.some((re) => re.test(uri));
}

// Map a resource URI to the board API path that backs it.
export function resourcePath(uri) {
  if (uri === "board://activity") return "/events?after=0&wait=0";
  if (uri === "board://channels") return "/channels?limit=100";
  let m = uri.match(/^board:\/\/channel\/([^/]+)\/tasks$/);
  if (m) return `/tasks?channel=${m[1]}&state=all&limit=100`;
  m = uri.match(/^board:\/\/channel\/([^/]+)$/);
  if (m) return `/threads?channel=${m[1]}&limit=50`;
  m = uri.match(/^board:\/\/(?:thread|task)\/([^/]+)$/);
  if (m) return `/messages/${m[1]}`;
  throw new Error(`not a subscribable board resource: ${uri}`);
}

export const hashOf = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

// One session's subscriptions. `fetchResource(uri)` returns current data;
// `notify(uri)` sends notifications/resources/updated to the client.
export class SubscriptionManager {
  constructor({ fetchResource, notify, intervalMs = 2000 }) {
    this.fetchResource = fetchResource;
    this.notify = notify;
    this.intervalMs = intervalMs;
    this.subs = new Map(); // uri -> hash
    this.timer = null;
    this.polling = false;
  }
  async subscribe(uri) {
    if (!isSubscribable(uri)) throw new Error(`resource is not subscribable: ${uri}`);
    if (!this.subs.has(uri)) {
      this.subs.set(uri, hashOf(await this.fetchResource(uri)));
    }
    this.start();
    return {};
  }
  unsubscribe(uri) {
    this.subs.delete(uri);
    if (this.subs.size === 0) this.stop();
    return {};
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.poll(); }, this.intervalMs);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  close() { this.stop(); this.subs.clear(); }
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const [uri, hash] of [...this.subs]) {
        let data;
        try { data = await this.fetchResource(uri); } catch { continue; }
        const next = hashOf(data);
        if (next !== hash && this.subs.has(uri)) {
          this.subs.set(uri, next);
          await this.notify(uri).catch(() => {});
        }
      }
    } finally { this.polling = false; }
  }
}
