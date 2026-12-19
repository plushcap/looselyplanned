#!/usr/bin/env bash
# A throwaway PostgreSQL 19 for tests on port 5440, migrated. Usage: scripts/test-db.sh [--fresh]
set -euo pipefail
cd "$(dirname "$0")/.."
name=lp_test_pg
if ! grep -qx "$name" <<<"$(docker ps --format '{{.Names}}')"; then
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" -p 127.0.0.1:5440:5432 -e POSTGRES_PASSWORD=test-only-owner-password-0123456789abcd -e POSTGRES_USER=lp_owner -e POSTGRES_DB=lp_test \
    --tmpfs /var/lib/postgresql postgres:19-alpine -c fsync=off -c max_connections=300 >/dev/null
  until docker exec "$name" pg_isready -q -h localhost -U lp_owner -d lp_test; do sleep 0.5; done
fi
if [ "${1:-}" = --fresh ]; then
  docker exec "$name" psql -U lp_owner -d postgres -Xq -c 'DROP DATABASE IF EXISTS lp_test WITH (FORCE)' -c 'CREATE DATABASE lp_test'
fi
cd server && node --env-file=.env.test src/scripts/migrate.ts
