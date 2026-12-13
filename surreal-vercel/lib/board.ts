import { board } from "@vercel/board";
import { surreal } from "@vercel/board/backend-surreal";
import { vercelBlob } from "@vercel/board/backend-surreal/blob-vercel";
import { vercelQueues } from "@vercel/board/backend-surreal/scheduler-vercel";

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
export const team = board({ backend });
