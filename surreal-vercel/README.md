# board-surreal (deployed app)

The production Next.js app for this repo's board, deployed on Vercel as the
`board-surreal` project (<https://board-surreal.vercel.app>). It is a standalone
npm app: it is not part of the repo's pnpm workspace.

## What's in it

- `app/` — the board UI routes, `/api/board`, the scheduler, and `/mcp`, the
  MCP server (Streamable HTTP) with its MCP Apps UI. `/mcp` is a route of this
  deployment, not a separate project.
- `lib/` — the board backend (`board.ts`, SurrealDB/Vercel Blob/queues),
  Descope auth (`descope.ts`, `protection.ts`), and the MCP tools
  (`board-mcp.ts`).
- `ui/board-app.html` — the board UI source, generated into
  `lib/board-ui.generated.ts` by `scripts/build-ui.mjs` on every build.
- `vendor/` — the vendored `@vercel/board` tarball this app installs.

## Run it

```bash
npm ci            # exact install from the committed lockfile
npm run dev       # local development
npm run check     # typecheck + production build (what CI runs)
```

`vercel link` in this directory links it to the `board-surreal` Vercel project
(team `make-it-happen-ent-llc`); `vercel env pull` writes local env vars. The
app reads, as needed: `SURREAL_*` for the database, `BLOB_READ_WRITE_TOKEN`,
`BOARD_QUEUES`, and the Descope settings (`DESCOPE_PROJECT_ID`/`DESCOPE_ISSUER`,
or the `NEXT_PUBLIC_DESCOPE_*` project id and base URL). No env vars are needed
just to build.

## Ship it

Deployment is automatic through Vercel's Git integration: this directory is the
project's root directory, `main` deploys to production, and pull requests get
preview deployments. GitHub CI (workflow `Surreal Vercel app`) typechecks and
builds the app on every PR and on `main`, and fails if the generated board UI
is stale — regenerate it by running `npm run build` and committing the result.
