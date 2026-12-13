#!/usr/bin/env bash
# Full run on hosted STAGING (board/general): conformance, CLI e2e, migration + parity + rollback. Wipes only board_* between steps.
set -uo pipefail
cd "$(dirname "$0")/.."
. staging/env.sh /home/box/.secrets/board-surreal.env.pending
B="$(cd "$(dirname "$0")/../../packages/board" && pwd)"
step() { echo; echo "== $*"; }
step wipe; node staging/wipe-board.mjs
step "conformance kit"; timeout 600 node staging/conformance-prior.mjs 2>&1 | tail -15
step wipe; node staging/wipe-board.mjs
step "CLI e2e (serve on staging, restart, re-read)"; timeout 600 bash staging/e2e-prior.sh 2>&1 | grep -E "^ok|rror|e2e done|board \(prior"
step "migration: seed a local SQLite board, migrate it to staging, roll back to SQLite, compare"
rm -rf data/mig && mkdir -p data/mig
( unset SURREAL_URL SURREAL_NS SURREAL_DB SURREAL_USER SURREAL_PASS
  cd data/mig && git init -q . && export BOARD_URL=http://127.0.0.1:4195/api/board VB="node $B/dist/cli.mjs"
  $VB serve --port 4195 > serve.log 2>&1 & P=$!; sleep 3
  a=$($VB post general "migrate me"); $VB reply "$a" "a reply" >/dev/null; t=$($VB tasks create work "task one"); $VB tasks create work "task two" --needs "$t" >/dev/null; $VB label "$a" k=v >/dev/null
  $VB read general --json | sha256sum | cut -c1-16 > before.sha; $VB tasks work --state all --json | sha256sum | cut -c1-16 >> before.sha
  kill $P; wait $P 2>/dev/null )
node staging/wipe-board.mjs
SRC=$(ls data/mig/.board/*.db | head -1)
timeout 300 node $B/dist/migrate-to-surreal.mjs --sqlite "$SRC" --offline-confirmed > data/mig/forward.json 2> data/mig/forward.err; echo "forward exit $?"; head -c 600 data/mig/forward.json; cat data/mig/forward.err | head -3
# read back through the board served from staging, compare with the SQLite source
( export BOARD_URL=http://127.0.0.1:4194/api/board; VB="node $B/dist/cli.mjs"
  node staging/serve-prior.mjs 4194 > data/mig/staging-serve.log 2>&1 & P=$!; sleep 4
  $VB read general --json | sha256sum | cut -c1-16 > data/mig/after.sha; $VB tasks work --state all --json | sha256sum | cut -c1-16 >> data/mig/after.sha
  kill $P; wait $P 2>/dev/null )
if cmp -s data/mig/before.sha data/mig/after.sha; then echo "parity ok: channel + tasks read identical from SQLite source and staging"; else echo "parity DIFF"; paste data/mig/before.sha data/mig/after.sha; fi
rm -f data/mig/rollback.db
timeout 300 node $B/dist/migrate-to-surreal.mjs --sqlite "$PWD/data/mig/rollback.db" --from-surreal --offline-confirmed --jobs-out data/mig/jobs.json > data/mig/rollback.json 2> data/mig/rollback.err; echo "rollback exit $?"; head -c 400 data/mig/rollback.json; head -3 data/mig/rollback.err
step "remote A2 test (competing writers, reconnect)"
( cd $B && SURREAL_TEST_URL="$SURREAL_URL" timeout 300 npx vitest run test/surreal-remote.test.ts 2>&1 | grep -E "✓|×|FAIL|Tests |AssertionError" | head -12 )
step "final wipe"; node staging/wipe-board.mjs
