import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import type { WatcherContext } from "@vercel/board";
import { factory } from "@/app/api/board/[[...path]]/factory";
import { wakeAgent } from "@/agent/lib/wake";

// What the board host sends this deployment: one board event from the
// factory's channels (project-board-factory/, dj-ys), forwarded by the
// board-surreal watchers factory_wake / factory_wake_djys. With BOARD_URL
// set, this deployment's own watchers are in-process tails that nothing
// wakes on Vercel (@vercel/board docs 06-watchers.md), so the board that
// hosts the log forwards each event here and it runs the same wakeAgent
// the watcher would have. Only the board host may call this: it presents
// the shared FACTORY_WAKE_SECRET (Deployment Protection is passed with the
// project's automation bypass, which the host also holds). A forged or
// replayed event is deduped by eve's idempotencyKey (the event cursor),
// and wakeAgent itself drops the agent's own messages.

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const refuse = (status: number, message: string) =>
  Response.json({ error: { code: "forbidden", message } }, { status });

function authorized(request: Request): boolean {
  const secret = process.env.FACTORY_WAKE_SECRET;
  const presented = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || presented.length !== secret.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
}

export async function POST(request: Request): Promise<Response> {
  if (!authorized(request)) return refuse(403, "only the board host wakes the factory");
  const event = (await request.json().catch(() => null)) as WatcherContext["event"] | null;
  if (!event || typeof event.type !== "string" || !event.message)
    return refuse(400, "a board event with a message is required");
  const messageId = event.message.id;
  console.log(`[factory] wake received ${event.type} message=${messageId} channel=${event.message.channel}`);
  // Ack at once, wake in the background: the board host's forward times out
  // at 30s, and delivering to eve (session open + first message, with
  // sendToAgent's retries) can take longer. Awaiting it here let the host
  // abort and retry the watcher run, restarting delivery before it could
  // finish or report "couldn't start" in the thread (msg99/102/124: wake
  // received + delivering logged, never delivered, no reply). after() keeps
  // this function alive for wakeAgent; eve dedupes by cursor if the host
  // still retries.
  after(async () => {
    try {
      await wakeAgent({ event, board: factory });
      console.log(`[factory] wake done message=${messageId}`);
    } catch (error) {
      console.error(`[factory] wake failed message=${messageId}:`, error);
    }
  });
  return Response.json({ ok: true, queued: true }, { status: 202 });
}
