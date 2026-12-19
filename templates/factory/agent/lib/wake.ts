import type { WatcherContext } from "@vercel/board";
import { byAgent, ORIGIN, ownToken } from "./identity.ts";

// All the board sees of the agent: its watcher hands over every message posted where it tails, and
// reactions to the agent's own messages. The agent reads the thread and decides what each needs.

/** One wake-up: the thread it's about, the event's cursor, and what to tell the agent. */
export type AgentMessage = { thread: string; key: string; text: string };

export type Deliver = (message: AgentMessage) => Promise<void>;

/** Who this deployment's own code writes as, read from the board once: the agent writes as it, under no profile. */
let principal: Promise<string> | undefined;
const own = (board: Pick<WatcherContext["board"], "me">) =>
  (principal ??= board.me().then((me) => me.principal)).catch((error: unknown) => {
    principal = undefined;
    throw error;
  });

export async function wakeAgent({ event, board }: WatcherContext, deliver: Deliver = send): Promise<void> {
  const message = event.message;
  if (!message) return;
  const thread = message.re ?? message.id;
  let text: string;
  if (event.type === "message.posted") {
    // Its own messages don't wake it, except the reminders it schedules for itself.
    if (byAgent(message.by, await own(board)) && message.schedule === undefined) {
      console.log(`[factory] wake suppressed own message=${message.id}`);
      return;
    }
    text = message.re ? `New message #${message.id} in board thread #${thread}.` : `New board thread #${thread}.`;
  } else if (event.type === "reaction.added") {
    const me = await own(board);
    if (!byAgent(message.by, me) || byAgent(event.payload.by, me)) return;
    text = `${event.actor?.name ?? "Someone"} reacted :${event.payload.emoji}: to your message #${message.id} in board thread #${thread}.`;
  } else return;
  console.log(`[factory] wake delivering thread=${thread} cursor=${event.cursor}`);
  await sendToAgent(board, { thread, key: event.cursor, text }, deliver);
  console.log(`[factory] wake delivered thread=${thread}`);
}

/**
 * Delivers a message to the agent, trying 3 times, and says so in the thread if it never gets there.
 * Throwing instead would lose it quietly: the board retries a watcher a few times, then drops the event.
 */
// One wake-up delivery at a time, process-wide: a burst of board events must not open a burst of
// eve sessions (each with its own sandbox) at once. Deliveries queue in arrival order.
let delivering: Promise<unknown> = Promise.resolve();
export function sendToAgent(board: Pick<WatcherContext["board"], "reply">, message: AgentMessage, deliver: Deliver = send, retryMs = 5_000): Promise<void> {
  const run = delivering.then(() => deliverOnce(board, message, deliver, retryMs));
  delivering = run.catch(() => {});
  return run;
}

async function deliverOnce(board: Pick<WatcherContext["board"], "reply">, message: AgentMessage, deliver: Deliver, retryMs: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await deliver(message);
    } catch (error) {
      // An ended session is never respawned by this retry loop: each respawn is a fresh session
      // with a fresh sandbox. It is said in the thread instead; a new reply starts a new session.
      if (attempt < 3 && !String(error).includes("session_not_active")) {
        await new Promise((resolve) => setTimeout(resolve, retryMs * attempt));
        continue;
      }
      console.error(`[factory] the agent couldn't start on board thread #${message.thread}:`, error);
      const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
      await board.reply(message.thread, `The agent couldn't start: \`${reason}\`. Reply here to try again.`);
      return;
    }
  }
}

/** How long to wait, each time, for a session that just started to take its first message: about a second in all, usually. */
const READY_MS = [250, 500, 1_000, 2_000];

/**
 * Hands a wake-up to the thread's eve session, over eve's own channel on this deployment (/eve/v1),
 * as this deployment: its OIDC token says who's calling, and gets the call through Deployment
 * Protection, which trusts a project's calls to its own environment. eve keeps one session per `operationId`, so the thread's ID finds its session
 * or starts one, and it drops a delivery whose `idempotencyKey` it has seen, so a wake-up the board
 * delivers twice starts no second turn. Nothing here keeps a map of sessions. The board runs a
 * thread's events in order: two first wake-ups at the very same moment could each start a session.
 */
export async function send({ thread, key, text }: AgentMessage, request: typeof fetch = fetch, oidc: () => Promise<string | null> = ownToken, readyMs = READY_MS): Promise<void> {
  const token = await oidc();
  const post = async (path: string, body: object) => {
    const response = await request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}`, "x-vercel-trusted-oidc-idp-token": token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const answer = (await response.json().catch(() => null)) as { sessionId?: string; code?: string; error?: string } | null;
    console.log(`[factory] eve ${path} answered ${response.status}${answer?.code ? ` code=${answer.code}` : ""}${answer?.error ? ` error=${answer.error}` : ""}`);
    return { status: response.status, ok: response.ok, ...answer };
  };
  const failed = (what: string, answer: { status: number; code?: string; error?: string }) =>
    new Error(`eve answered ${answer.status} to ${what}${answer.code ? ` (${answer.code})` : ""}${answer.error ? `: ${answer.error}` : ""}`);
  const open = async () => {
    const opened = await post("/eve/v1/session", { operationId: `thread-${thread}` });
    if (!opened.ok || !opened.sessionId) throw failed("opening the thread's session", opened);
    return opened.sessionId;
  };
  const deliver = (session: string) => post(`/eve/v1/session/${session}`, { message: text, clientContext: { board: { thread } }, idempotencyKey: key });
  const session = await open();
  // No respawn here: if the session ended since it was found (session_not_active), fail and let
  // sendToAgent say so in the thread. Reopening in-line spawned a replacement session+sandbox
  // per wake-up/retry, which is how idle threads kept minting 8GB sandboxes.
  const sent = await deliver(session);
  // A session that just started isn't taking messages for a moment, and eve says to try again. That's
  // every thread's first wake-up, so it's waited out here: failing it would cost the thread seconds.
  for (const wait of readyMs) {
    if (sent.code !== "session_not_ready") break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    sent = await deliver(session);
  }
  if (!sent.ok) throw failed("a wake-up", sent);
}
