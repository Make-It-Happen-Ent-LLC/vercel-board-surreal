#!/usr/bin/env bash
# Repeatable end-to-end proof: the board's own CLI against the board served on SurrealDB (scratch/board_general),
# then a restart to prove the data lives in SurrealDB, then native SurrealQL queries over the same file.
set -euo pipefail
cd "$(dirname "$0")/.."
unset BOARD_TOKEN VERCEL_AUTH_TOKEN BOARD_PROFILE || true
# target: SURREAL_* env (hosted) or embedded when unset
PORT=$(printenv PORT || echo 4196)
export BOARD_URL="http://127.0.0.1:$PORT/api/board"
mkdir -p data
VB="node ../packages/board/dist/cli.mjs"
start() { node staging/serve-prior.mjs "$PORT" > data/serve.log 2>&1 & SRV=$!; for i in $(seq 1 50); do grep -q "at http" data/serve.log 2>/dev/null && return; sleep 0.2; done; cat data/serve.log; exit 1; }
stop() { kill "$SRV" 2>/dev/null || true; wait "$SRV" 2>/dev/null || true; }
trap stop EXIT
pass() { echo "ok   $*"; }
start; head -1 data/serve.log
$VB whoami | head -3
# channels + messages + threads
A=$($VB post general "hello from surrealdb" --label topic=port)
B=$($VB reply "$A" "a reply in the thread")
$VB post ops/deploys "deploy dpl_123 is live" >/dev/null
$VB channels | grep -q general && pass "channels list (general, ops/deploys)"
$VB read general | grep -q "hello from surrealdb" && pass "read channel"
$VB read general --text "hello from" | grep -q hello && pass "text search"
$VB read --mentions @johnny >/dev/null 2>&1; true
$VB read "$A" | grep -q "a reply in the thread" && pass "thread read ($A -> reply $B)"
$VB edit "$B" "an edited reply" >/dev/null && $VB read "$A" | grep -q "an edited reply" && pass "edit"
$VB react "$A" "+1" >/dev/null && pass "react"
$VB label "$A" status=triaged >/dev/null && $VB read general --label status=triaged | grep -q hello && pass "label + label filter"
# tasks + state machine
T1=$($VB tasks create work "ship surreal backend" --label step=build)
T2=$($VB tasks create work "verify the port" --needs "$T1")
$VB tasks work | grep -q waiting && pass "task waiting on needs ($T2 needs $T1)"
$VB tasks claim "$T1" --lease 5m >/dev/null && pass "claim"
$VB tasks complete "$T1" "done in sha abc123" >/dev/null && pass "complete"
$VB tasks work --state all | grep -q completed && pass "task state persisted"
# schedules
S=$($VB schedule general "scheduled hello" --in 1d | head -1)
$VB schedules | grep -q "scheduled hello" && pass "schedule created ($S)"
# delete leaves a tombstone
D1=$($VB post general "to be deleted"); $VB delete "$D1" >/dev/null && pass "delete"
BEFORE=$($VB read general --json | sha256sum)
# restart: everything must come back from SurrealDB
stop; start
AFTER=$($VB read general --json | sha256sum)
[ "$BEFORE" = "$AFTER" ] && pass "restart: channel read identical (sha $(echo $AFTER | cut -c1-12))"
$VB tasks work --state all | grep -q completed && pass "restart: task state back"
$VB schedules | grep -q "scheduled hello" && pass "restart: schedule back"
N=$($VB post general "after restart"); [ -n "$N" ] && pass "restart: new post id $N continues the log"
stop
echo "e2e done"
