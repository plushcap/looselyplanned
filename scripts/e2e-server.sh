#!/usr/bin/env bash
# The built app on http://localhost:8090 with an empty database of its own, for the end-to-end tests. It runs as in
# production: migrations first, then the backup worker, which alone uses the owner's password, then the web process.
# The worker has a stand-in for AWS (server/src/test/e2e-worker.ts).
# Needs scripts/test-db.sh to have started the test container, and `npm run build`.
set -euo pipefail
cd "$(dirname "$0")/../server"
docker exec lp_test_pg psql -U lp_owner -d postgres -Xq -c 'DROP DATABASE IF EXISTS lp_e2e WITH (FORCE)' -c 'CREATE DATABASE lp_e2e'
export NODE_ENV=development DB_NAME=lp_e2e PORT=8090 APP_URL=http://localhost:8090 LOG_LEVEL=warn E2E_DATA="${E2E_DATA:-$(mktemp -d)}"
export FILES_PATH="$E2E_DATA/files" BACKUPS_PATH="$E2E_DATA/backups"
node --env-file=.env.test src/scripts/migrate.ts >/dev/null
SERVICE=worker WORKER_PORT=8091 node --env-file=.env.test src/test/e2e-worker.ts & worker=$!
trap 'kill $(jobs -p) 2>/dev/null' EXIT
until curl -fs http://localhost:8091/health >/dev/null; do kill -0 "$worker" || exit 1; sleep 0.2; done
SERVICE=web WORKER_URL=http://localhost:8091 node --env-file=.env.test src/main.ts &
wait -n
