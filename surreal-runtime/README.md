# surreal-runtime: a fresh Vercel board on SurrealDB

Scripts and Port setup around the SurrealDB backend in `packages/board` (this repo). The board stores everything in
SurrealDB; every table, index and function it owns starts with `board_`, so it can share the fleet/brain database.

## Start and use the board
Build the package once, then make the serve helper:
    cd packages/board && pnpm install && pnpm build && cd ../..
    node surreal-runtime/patch-serve.mjs

Start the board (reads the connection from a secrets file, default /home/box/.secrets/board-brain.env, never printed):
    cd surreal-runtime && ./start-board.sh            # serves http://127.0.0.1:4196/api/board

Use it from another terminal with the board's own CLI:
    ./board.sh channels
    ./board.sh post general "hello"
    ./board.sh read general
    ./board.sh tasks ...
    ./board.sh --help

Connection env: SURREAL_URL, SURREAL_NS, SURREAL_DB, SURREAL_USER, SURREAL_PASS (SURREAL_AUTH_LEVEL=db is set by staging/env.sh).

## Scripts (staging/)
- serve-prior.mjs: serves the board on SurrealDB (used by start-board.sh).
- env.sh: `. staging/env.sh <secrets file>` loads SURREAL_* without printing them.
- conformance-prior.mjs: the board's conformance kit against the target.
- e2e-prior.sh: CLI end-to-end run, including a restart.
- run-staging.sh: full staging run (conformance, e2e, migration/parity/rollback), wiping board_* between steps.
- brain-smoke.mjs: applies the schema, posts/replies/tasks smoke, then deletes the smoke rows.
- wipe-board.mjs: removes only board_* tables and fn::board_* functions (`--dry` lists).
- board-empty.mjs: deletes rows in the board's own tables, keeps the schema (`--dry` counts).

## Test results (Dec 12 2026)
- Staging (hosted, board/general): conformance 71 passed / 21 skipped / 0 failed. CLI e2e all ok, including restart
  (channel read identical, task state and schedule back, post ids continue). Migration SQLite -> Surreal and back: ok,
  reads identical. Staging wiped afterwards.
- Fleet/brain: schema applied, 14 board_ tables, empty. Smoke (post, reply, two tasks with a dependency, claim, complete)
  worked; smoke rows deleted, 0 rows left.
- Local: 95 passed, 3 skipped.
- The remote A2 stress test (test/surreal-remote.test.ts) timed out on staging: it creates brand-new databases, which the
  staging database user is not allowed to do.

## Port (port/)
Created in Port (additive): 7 blueprints (board_actor, board_channel, board_commit, board_pull_request, board_task,
board_message, board_schedule), an open-tasks count on board_channel, the board_task_hygiene scorecard, and permissions
(Admin + Member read; Admin only write).
- blueprints.json, patches/, scorecards.json, permissions.json: the definitions.
- live-to-port-brain.mjs: LIVE SELECT on board_messages and board_actors; each new or changed row becomes an idempotent
  Port upsert, appended to data/port-outbox.jsonl. With PORT_CLIENT_ID and PORT_CLIENT_SECRET set it sends them to Port
  itself. Tested with one smoke record (3 upserts: actor, channel, message), which was removed afterwards.

Left: a Port machine credential so the sync can push automatically.

## Ignored
data/, logs, .env files, node_modules, dist, port-outbox.jsonl. Credentials stay in env / secrets files, never in the repo.
