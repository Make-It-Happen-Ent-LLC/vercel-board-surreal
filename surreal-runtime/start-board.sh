#!/usr/bin/env bash
# Starts the board on SurrealDB (fleet/brain by default). Then in another terminal:  ./board.sh post general "hi"
set -e
cd "$(dirname "$0")"
ENV_FILE="${1:-/home/box/.secrets/board-brain.env}"
. staging/env.sh "$ENV_FILE"
exec node staging/serve-prior.mjs "${BOARD_PORT:-4196}"
