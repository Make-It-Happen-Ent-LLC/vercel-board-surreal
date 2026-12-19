# Board preview isolation, ignore-build, channel perf, token hygiene

Measured 2026-12-19 via Port workflows (Vercel Sandbox executor; secrets in
cmd env only, never in run variables/logs):

- Board channels: 8 channels, `GET /api/board/channels?limit=100` median
  98 ms / 576 B (5 runs); `limit=500` median 73 ms. Re-measure with
  `node scripts/measure-board-channels.mjs` (BOARD_URL + BOARD_MCP_TOKEN in
  env; prints status/ms/bytes/count only).
- Ignore-build: every board project (board-surreal, board-mcp, board-factory,
  board-swarm) has an Ignored Build Step diffing its root directory plus
  top-level manifests, `enableAffectedProjectsDeployments`, git comments off
  (Vercel Bot comments off; other bots may comment), and
  `git.deploymentEnabled` branch patterns in each `vercel.json`. Manual redeploy of the same SHA must build (env rotations):
  `ignoreCommand` in each `vercel.json` exits 1 when previous SHA == HEAD.
  Proof: a board-mcp-only commit canceled factory/swarm deployments in ~1.4 s with
  "Ignored Build Step command returned exit code 0"; 18 of the last 97 board
  deployments were canceled skips. Vercel checks are the CI; no GitHub CI.

## Preview isolation

Preview deployments share the one board (one SurrealDB), so isolation is at
the grant/token/channel layer, not a second database:

- Grants: production grants stay production-only. Separate preview grants
  give board-mcp/factory/swarm `read` everywhere and
  `read,post,react,label` only under `preview/`.
- Channels: factory `channel()` and swarm `SWARM` prefix `preview/` when
  `VERCEL_ENV=preview`, so setup pages check the preview grant (they showed
  unchecked when only production grants existed) and preview agents cannot
  claim production work.
- Tokens: `BOARD_MCP_TOKEN` is production-only; preview uses a separate
  `BOARD_MCP_TOKEN_PREVIEW` (accepted by board-mcp with preview scope,
  narrowed by `x-board-can` to `*=read;preview/=read,post,label,react`).
  `FACTORY_WAKE_SECRET` / `CRON_SECRET` likewise split by target.
  Descope remains the human path.
- board-surreal preview: `FACTORY_*` and `BLOB_READ_WRITE_TOKEN` are
  production-only, so preview cannot wake the factory or write prod blobs.
  Its `SURREAL_*` preview entries are separate entries from production;
  sensitive values cannot be read back via the Vercel API (length 0), so
  equality is unverified. A separate preview database needs Surreal admin
  provisioning (DB-scoped user) and is tracked as a blocker.

## Port workflow token hygiene

Port run variables are visible in run inspect, and a failed JQ variable
expression falls back to storing the raw response. Therefore:

- Never capture tokens/secrets in workflow variables (no Docker access or
  endpoint tokens, OIDC tokens, protection-bypass secrets, env values).
- Secrets go in webhook headers or sandbox cmd env by Port secret name only.
- Variables extract sanitized fields only, with null-safe JQ.
- Script work runs in a Vercel Sandbox created/polled/stopped by webhook
  nodes (sandbox/command IDs are not secrets); stdout is sanitized JSON.
