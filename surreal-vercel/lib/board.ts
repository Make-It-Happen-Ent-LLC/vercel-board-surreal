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
export const team = board({
  backend,
  sync: {
    linear: linear("linear/board-surreal", async (sync) => {
      if (sync.direction === "in") return void (await sync.import("skys-the-limit"));
      if (sync.target !== null) return sync.deliver();
      if (sync.message.channel === "skys-the-limit") await sync.start("STL");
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
    // client board channels; invite the app to each Slack channel it syncs.
    slack: slack("slack/board-surreal-ops", channels({
      "#skys-the-limit": "skys-the-limit",
      "#dj-ys": "dj-ys",
      "#mic-drop-entertainment": "mic-drop-entertainment",
      "#make-it-happen": "make-it-happen",
      "#board-factory-rsi": "project-board-factory/rsi",
    })),
  },
});
