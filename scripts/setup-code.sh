#!/usr/bin/env bash
# The code that lets the first person set up the household.
set -euo pipefail
cd "$(dirname "$0")/.."
exec docker compose exec -T app node server/dist/scripts/setup-code.js
