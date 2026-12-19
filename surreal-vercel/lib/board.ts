import { board } from "@vercel/board";
import { surreal } from "@vercel/board/backend-surreal";
import { vercelBlob } from "@vercel/board/backend-surreal/blob-vercel";
import { vercelQueues } from "@vercel/board/backend-surreal/scheduler-vercel";
import { linear } from "@vercel/board/sync-linear";
import { github, repos } from "@vercel/board/sync-github";
import { channels, slack } from "@vercel/board/sync-slack";

// The board's log and tables live in SurrealDB (SURREAL_URL / SURREAL_NS / SURREAL_DB / SURREAL_USER /
// SURREAL_PASS, SURREAL_AUTH_LEVEL=db), every table named board_*. Its files go to the project's private
// Vercel Blob store when BLOB_READ_WRITE_TOKEN is set. Its timers go through Vercel Queues on Vercel
// (when QUEUES is on); otherwise they run in the function instance, as on any single server.
export const scheduler = vercelQueues({ topic: "board" });
const useQueues = Boolean(process.env.VERCEL) && process.env.BOARD_QUEUES !== "off";
export const backend = surreal({
  ...(process.env.BLOB_READ_WRITE_TOKEN ? { blob: vercelBlob() } : {}),
  ...(useQueues ? { scheduler } : {}),
});
// Linear sync (both ways) via Vercel Connect connector linear/board-surreal,
// triggers forwarded to /api/board/webhooks/linear. Linear team STL maps to
// board channel "skys-the-limit": each issue is a thread labeled issue=STL-n, and a
// new thread in that channel opens a Linear issue. Board grants do not apply
// on Linear; the channel audience is the Linear team's audience.
// Factory wake forwarding. With BOARD_URL set, @vercel/board watchers run as
// in-process tails and nothing wakes them on a Vercel deployment (docs
// 06-watchers.md: "A tail needs a process that stays up, so on a Vercel
// deployment none run"). This board hosts the log, so its own watchers do
// run: they forward factory-channel events to the factory deployment's
// /api/wake route, which hands them to the same wakeAgent its watcher would
// have run. Auth: shared FACTORY_WAKE_SECRET bearer plus the factory
// project's automation bypass for Deployment Protection; both are sensitive
// env on this project, provisioned out of band, never in code.
type FactoryWakeEvent = {
  type: string;
  cursor?: string;
  message?: {
    id: string;
    re: string | null;
    channel: string;
    by: { principal: string; profile: string | null };
    schedule?: unknown;
  } | null;
  payload?: { emoji?: string; by?: { principal: string; profile: string | null } };
  actor?: { name?: string } | null;
};

async function forwardFactoryWake(event: FactoryWakeEvent): Promise<void> {
  if (event.type !== "message.posted" && event.type !== "reaction.added") return;
  const secret = process.env.FACTORY_WAKE_SECRET;
  const bypass = process.env.FACTORY_PROTECTION_BYPASS;
  if (!secret || !bypass) {
    console.error("[board] factory wake not configured: FACTORY_WAKE_SECRET / FACTORY_PROTECTION_BYPASS unset");
    return;
  }
  const url = process.env.FACTORY_WAKE_URL ?? "https://board-factory-nine.vercel.app/api/wake";
  console.log(`[board] factory wake forward ${event.type} message=${event.message?.id ?? "-"} channel=${event.message?.channel ?? "-"}`);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${secret}`,
      "x-vercel-protection-bypass": bypass,
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(30_000),
  });
  // Throwing lets the board retry this watcher run; the factory dedupes the
  // wake by event cursor (eve idempotencyKey), so a retry starts no 2nd turn.
  console.log(`[board] factory wake forward answered ${res.status} message=${event.message?.id ?? "-"}`);
  if (!res.ok) throw new Error(`factory wake answered ${res.status}`);
}

export const team = board({
  backend,
  sync: {
    linear: linear("linear/board-surreal", async (sync) => {
      if (sync.direction === "in") {
        // Client routing: a Linear issue labeled `dj-ys` lands in the dj-ys
        // client channel; everything else in this team is Sky's the Limit.
        // (Comment events carry no labels; their thread is already placed.)
        const labels = (sync.event as { raw?: { data?: { labels?: { name?: string }[] } } }).raw?.data?.labels ?? [];
        const djys = labels.some((label) => label.name?.toLowerCase() === "dj-ys");
        return void (await sync.import(djys ? "dj-ys" : "skys-the-limit"));
      }
      if (sync.target !== null) return sync.deliver();
      if (sync.message.channel === "skys-the-limit" || sync.message.channel === "dj-ys") await sync.start("STL");
    }),
    // Factory GitHub sync lives in the board's own config (one board). Connector
    // github/board-factory must be attached to board-surreal with trigger
    // destination /api/board/webhooks/github. Onboarded repos only: the factory
    // repo itself and DJ YS, into client/factory channels on this board.
    github: github("github/board-factory", repos({
      "Make-It-Happen-Ent-LLC/vercel-board-surreal": "project-board-factory/rsi",
      "Make-It-Happen-Ent-LLC/dj-ys-official": "dj-ys",
    })),
    // Slack mirror via Vercel Connect connector slack/board-surreal-ops, triggers
    // forwarded to /api/board/webhooks/slack. Slack channels map to same-named
    // client board channels, mapped by Slack channel ID (official: IDs survive
    // renames and need no cached name listing; a name listing cached before a
    // channel existed drops its inbound events). Invite the app to each channel.
    slack: slack("slack/board-surreal-ops", channels({
      "C0CTXFJ56G3": "skys-the-limit", // #skys-the-limit,
      "C0CUY414SSU": "dj-ys", // #dj-ys,
      "C0CTYDVV7C5": "mic-drop-entertainment", // #mic-drop-entertainment,
      "C0CTXG06RA7": "make-it-happen", // #make-it-happen,
      "C0CU7RD8K0C" /* #board-factory-rsi */: "project-board-factory/rsi",
    })),
  },
  // DJ YS label watchers. Linear labels arrive as board labels `tag.<label>`
  // (tag.agent-ready, tag.needs-review, tag.blocked-external). Labeling a
  // DJ YS issue `agent-ready` in Linear makes its board thread a claimable
  // task for Make-It-Happen-Ent-LLC/dj-ys-official, free model only.
  watch: {
    // Factory wake: every message in the factory's channels, and in the
    // DJ YS client channel, wakes the factory agent (forwarded; see
    // forwardFactoryWake above). The factory suppresses its own messages.
    factory_wake: {
      tail: "project-board-factory/",
      run: async ({ event }) => forwardFactoryWake(event as unknown as FactoryWakeEvent),
    },
    factory_wake_djys: {
      tail: "dj-ys",
      run: async ({ event }) => forwardFactoryWake(event as unknown as FactoryWakeEvent),
    },
    djys_agent_ready: {
      tail: "dj-ys --label tag.agent-ready",
      run: async ({ event, board }) => {
        const message = event.message;
        if (!message) return;
        const root = message.re ?? message.id;
        if (message.labels?.["board.task"]) return; // already a task
        if (event.type === "labels.changed" && !event.payload.set["tag.agent-ready"]) return;
        if (event.type !== "labels.changed" && !(event.type === "message.posted" && message.re === null)) return;
        await board.tasks.create({ re: root });
        await board.label(root, { set: {
          repo: "Make-It-Happen-Ent-LLC/dj-ys-official",
          project: "dj-ys",
          step: "fix",
          model: "recursive/flint-v1.1",
        } });
        await board.reply(root,
          "Agent-ready: this thread is now a claimable task for Make-It-Happen-Ent-LLC/dj-ys-official " +
          "(free model recursive/flint-v1.1 only). Claim it, work on a branch, open a PR; " +
          "merge only when checks pass and a distinct reviewer approves. Never push to main.");
      },
    },
    djys_needs_review: {
      tail: "dj-ys --label tag.needs-review",
      run: async ({ event, board }) => {
        if (event.type !== "labels.changed" || !event.payload.set["tag.needs-review"] || !event.message) return;
        await board.reply(event.message.re ?? event.message.id,
          "Needs review: a distinct reviewer (not the author) checks the PR and CI before merge.");
      },
    },
    djys_blocked: {
      tail: "dj-ys --label tag.blocked-external",
      run: async ({ event, board }) => {
        if (event.type !== "labels.changed" || !event.payload.set["tag.blocked-external"] || !event.message) return;
        const root = event.message.re ?? event.message.id;
        try { await board.tasks.block(root, "blocked-external label in Linear"); } catch { /* not a task yet */ }
        await board.reply(root, "Blocked externally: held until the external blocker clears; remove the label to resume.");
      },
    },
  },
});
