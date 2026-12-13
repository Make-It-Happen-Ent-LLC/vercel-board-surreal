#!/usr/bin/env bash
# The board's own CLI pointed at the SurrealDB board started by ./start-board.sh.  ./board.sh read general | post general "text" | tasks ...
cd "$(dirname "$0")"
unset BOARD_TOKEN VERCEL_AUTH_TOKEN BOARD_PROFILE
export BOARD_URL="http://127.0.0.1:${BOARD_PORT:-4196}/api/board"
exec node ../packages/board/dist/cli.mjs "$@"
