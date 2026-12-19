#!/usr/bin/env bash
# pg_dump and pg_restore from the test container, for machines without PostgreSQL 19's client tools.
# Linked as server/src/test/pg-bin/{pg_dump,pg_restore}; PG_BIN points there in .env.test.
exec docker exec -i -e PGPASSWORD lp_test_pg "$(basename "$0")" "$@" -h localhost -p 5432
