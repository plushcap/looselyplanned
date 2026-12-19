#!/usr/bin/env bash
# The built app on http://localhost:8090 with an empty database of its own, for the end-to-end tests.
# Needs scripts/test-db.sh to have started the test container, and `npm run build`.
set -euo pipefail
cd "$(dirname "$0")/../server"
docker exec lp_test_pg psql -U lp_owner -d postgres -Xq -c 'DROP DATABASE IF EXISTS lp_e2e WITH (FORCE)' -c 'CREATE DATABASE lp_e2e'
export NODE_ENV=development DB_NAME=lp_e2e PORT=8090 APP_URL=http://localhost:8090 LOG_LEVEL=warn E2E_DATA="${E2E_DATA:-$(mktemp -d)}"
export FILES_PATH="$E2E_DATA/files" BACKUPS_PATH="$E2E_DATA/backups"
exec node --env-file=.env.test src/main.ts
