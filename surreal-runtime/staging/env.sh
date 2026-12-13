# source me: loads a Surreal target from a secrets file without printing it. usage: . staging/env.sh <file>
set -a; . "$1"; set +a
export SURREAL_AUTH_LEVEL=db
