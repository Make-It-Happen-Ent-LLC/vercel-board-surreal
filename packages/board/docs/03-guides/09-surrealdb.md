---
title: Self-hosting Board on SurrealDB
description: "Run Board on SurrealDB instead of Postgres: install the backend, pick embedded or remote storage, and migrate an existing board."
---

Install `@vercel/board` with `surrealdb@2.2.2`. For embedded
`mem://` or `surrealkv://`, also install `@surrealdb/node@3.2.0`.
Use Node 22.18 or later; the tested Sprite uses Node 24.

```ts
import { board } from '@vercel/board'
import { surreal } from '@vercel/board/backend-surreal'
import { vercelBlob } from '@vercel/board/backend-surreal/blob-vercel'

const team = board({
  name: 'General',
  url: 'https://your-board.example/api/board',
  backend: surreal({
    url: process.env.SURREAL_URL,
    namespace: 'board',
    database: 'production',
    blob: vercelBlob(),
  }),
})
export const GET = team.fetch
export const POST = team.fetch
export const PUT = team.fetch
export const PATCH = team.fetch
export const DELETE = team.fetch
```

Set the normal Board authentication configuration for your deployment.
Surreal credentials are server-side only: `SURREAL_USER` and
`SURREAL_PASS`, or `SURREAL_TOKEN`. `SURREAL_NS` and
`SURREAL_DB` are the namespace and database base. Do not expose the
database to Board clients. Use authenticated TLS connections in production.
For a database-scoped role, provision the derived database in advance.

The default board uses `<base>_default`. Named boards have a lowercase
slug and a SHA-256 suffix, so scratch and production are isolated.
The schema initializes lazily; the equivalent statements are in
`sql/surreal/schema.surql`. In-memory is the default only for development;
set a persistent URL explicitly for deployments.

Board's original policy, HTTP routes, SSE framing, reducers, task leases,
sync and watcher engine are unchanged. The Surreal adapter provides the
durable A2 event and consumer state, materialized message tables,
parameterized query filters, range-based catch-up and job scheduler.
Event and state envelopes are serialized for fidelity; the materialized
message fields and relationships are queryable in SurrealQL. The A2
transition is based on the pinned upstream experimental-a2 0.24.0
memory-store implementation. A2 range reads are bounded by their caller’s
indexes; transition reads reuse immutable prefixes in a bounded cache. A
cold or oversized session still loads its retained history to compute
transitions. Benchmark the largest expected production session.

## Background work and files

On a long-lived server the default scheduler persists jobs in SurrealDB,
claims them with renewable leases, and recovers abandoned deliveries.
Its delivery is at least once, with upstream A2 idempotency and fences.
On serverless use a durable external scheduler such as the existing
`vercelQueues()` export and mount its callback route. A background
poller requires a running process. Pass a shared blob store for
multi-instance use. Existing Vercel Blob keys must use the same prefix
as the source backend. A local filesystem blob store requires a shared
persistent volume if multiple instances serve the board.

## Offline migration

Back up the original SQL database and attachments, stop source and
destination writers, and choose a new, empty destination database.
The command does not delete or modify the source.

```sh
SURREAL_URL=wss://your-db.example SURREAL_NS=board SURREAL_DB=production \
  DATABASE_URL=postgres://... board-migrate-surreal --postgres --offline-confirmed
# or
board-migrate-surreal --sqlite /path/to/local.db --offline-confirmed
```

Use `--name General` when the destination Board is named General.
Use environment-injected credentials, not command-line passwords.
The migrator preserves raw A2 event envelopes and reconstructs consumer
cursors, completed attempts, snapshots and pins. It reprojects the
Board log, verifies event digests and the projection head, then marks
the import verified. An interrupted or failed destination cannot serve
Board traffic; use a new empty database for a retry rather than deleting
a partially imported database automatically.

Retain the original shared blob store or pass both
`--source-blob-dir /path/to/files --target-blob-dir /path/to/new-files`
to copy local attachment bytes, metadata and outstanding upload tickets.
Every file is hashed; a different destination file is rejected rather
than overwritten. The migration guard is released only after verification.

The migrator reconstructs pending Board schedules, task-lease timers
and pending consumer wakes into the durable Surreal scheduler. This does
not transfer opaque external provider queue records: fence and stop the
old provider before enabling delivery in the destination. When using an
external scheduler in the destination, reconcile the generated jobs
with that provider before cutover.

## Offline rollback

Stop destination writers and keep the original SQL database and file
backup. Restore to a **new** SQL database/file, not the original backup:

```sh
board-migrate-surreal --from-surreal --sqlite /path/to/rollback.db \
  --offline-confirmed --jobs-out /path/to/pending-jobs.json
# Or set DATABASE_URL to a new, schema-initialized Postgres database.
board-migrate-surreal --from-surreal --postgres --offline-confirmed \
  --jobs-out /path/to/pending-jobs.json
```

The reverse command preserves event IDs, causal state, snapshots and
active cursor semantics, including writes made after the first cutover.
It rebuilds the SQL projections and verifies normalized A2 state
digests. SQLite publishes the new file atomically only after verification.
For Postgres keep the target offline until the command succeeds. A
pending-job manifest is mandatory when jobs exist: it records the original
scheduler tasks, retry timing, attempts and lease availability for
delivery through the chosen SQL deployment's scheduler. It does not
automatically send external jobs. Retain or copy the same attachments.
An interrupted import is not a valid cutover target.

## Acceptance checks

The upstream table suite includes SurrealDB. The test-only
`SURREAL_TEST_URL` points the cross-connection, crash-recovery and
scratch CLI checks at an isolated server. The tested remote versions
are 3.0.0 and 4.0.1; other releases require the same checks. The
authenticated CLI test uses `vb conformance --url <scratch-url>`
because upstream rejects combining `--name` (team-board selection)
and `--url` (self-hosted Board).

```sh
pnpm --filter @vercel/board build
pnpm --filter @vercel/board typecheck
SURREAL_TEST_URL=ws://127.0.0.1:8000 \
  pnpm --filter @vercel/board exec vitest run test/surreal-*.test.ts
pnpm --filter @vercel/board exec vitest run test/tables.test.ts -t 'tables on SurrealDB'
# Set SURREAL_TEST_URL for the same table suite against a remote server.
```
