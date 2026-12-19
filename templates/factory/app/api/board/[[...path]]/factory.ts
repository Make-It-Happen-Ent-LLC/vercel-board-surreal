import { board } from "@vercel/board";
import { WATCHER } from "../../../../agent/lib/identity.ts";
import { wakeAgent } from "../../../../agent/lib/wake.ts";
import { channel, projectName } from "../../../../lib/project.ts";
import { repoChannels, serviceChannels, slackChannels } from "./channels.ts";

// ONE board: board-surreal (SurrealDB), reached at BOARD_URL. This deployment
// hosts no board of its own and runs no sync: per @vercel/board, sync runs in
// the board's own config (surreal-vercel/lib/board.ts). With BOARD_URL set,
// these watchers are in-process tails that nothing wakes on a Vercel
// deployment, so the board host forwards factory-channel events to this
// deployment's /api/wake route, which runs the same wakeAgent. The watch
// config below is what runs off Vercel (dev) and names what the host tails.
export { repoChannels, serviceChannels, slackChannels };

/** This factory's Vercel Connect connectors, named for its Vercel project. */
export const connectors = { github: `github/${projectName()}`, slack: `slack/${projectName()}` };

/** What the agent hears: every message in this factory's channels on the one board. */
export const hears = `${channel()}/`;

/** No named board: BOARD_URL is the one board, in every environment. */
export const boardName = null;

export const factory = board({
  basePath: "/api/board",
  watch: {
    [WATCHER]: { tail: hears, run: (context) => wakeAgent(context) },
    // DJ YS client channel: agent-ready tasks and talk there wake the factory too.
    djys: { tail: "dj-ys", run: (context) => wakeAgent(context) },
  },
});
