#!/usr/bin/env bash
# Start the production stack under a name of its own, check it from outside, and take it down.
# The checks are text that check() runs, so nothing in them expands here.
# shellcheck disable=SC2016,SC2034
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export SECRETS_DIR="$work/secrets" DOMAIN=localhost TLS=internal HTTP_PORT=18080 HTTPS_PORT=18443 APP_URL=https://localhost:18443 APP_UID=${APP_UID:-$(id -u)} APP_GID=${APP_GID:-$(id -g)}
touch "$work/env"
compose() { docker compose -p lp_smoke --env-file "$work/env" "$@"; }
finish() { local code=$?; [ $code = 0 ] || compose logs --tail 40 || true; compose down -v --timeout 5 >/dev/null 2>&1 || true; rm -rf "$work"; exit $code; }
trap finish EXIT
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; exit 1; fi; }

mkdir -p "$SECRETS_DIR"
for name in data_encryption_key token_hash_key db_owner_password db_app_password; do (umask 077; head -c 48 /dev/urandom | base64 -w0 > "$SECRETS_DIR/$name"); done
# For a try as another user, who can't be given these files without root. They are thrown away.
[ "$APP_UID" = "$(id -u)" ] || chmod -R a+rX "$work"
[ "${1:-}" = --no-build ] || compose build -q
compose up -d --wait --wait-timeout 120 --no-build 2>&1 | tail -3
until compose cp caddy:/data/caddy/pki/authorities/local/root.crt "$work/ca.crt" >/dev/null 2>&1; do sleep 1; done
get() { curl -sS --cacert "$work/ca.crt" "$@"; }

check "answers over https with a trusted certificate" '[ "$(get $APP_URL/health)" = "{\"status\":\"ok\"}" ]'
check "sends the web app" 'get $APP_URL/ | grep -q "<div id=\"root\">"'
check "plain http only redirects" '[[ "$(curl -s -o /dev/null -w "%{http_code}" http://localhost:18080/)" = 30* ]]'
check "refuses TLS 1.2" '! get --tls-max 1.2 -o /dev/null $APP_URL/health 2>/dev/null'
# Offers the hybrid group alone, so a server without it can't complete the handshake.
check "key exchange is post-quantum (X25519MLKEM768)" 'compose exec -T app node -e "const s = require(\"node:tls\").connect({ host: \"caddy\", port: 443, servername: \"localhost\", rejectUnauthorized: false, minVersion: \"TLSv1.3\", ecdhCurve: \"X25519MLKEM768\" }, () => process.exit(s.getProtocol() === \"TLSv1.3\" ? 0 : 1)).on(\"error\", () => process.exit(1))"'
headers=$(get -I $APP_URL/)
check "has HSTS and a script policy without unsafe-inline" 'grep -qi "^strict-transport-security: max-age=31536000" <<<"$headers" && grep -qi "script-src .self.;" <<<"$headers"'
check "is not signed in" 'get $APP_URL/api/session | grep -q "\"needsSetup\":true"'
check "gives a setup code" '[ -n "$(compose exec -T app node server/dist/scripts/setup-code.js)" ]'
check "runs as an ordinary user on a read-only disk" '[ "$(compose exec -T app id -u)" != 0 ] && ! compose exec -T app touch /app/x 2>/dev/null'
check "can write its files and backups" 'compose exec -T app sh -c "touch /data/files/x /data/backups/x && rm /data/files/x /data/backups/x"'
check "has no secret in its environment" '! compose exec -T app env | grep -qf <(cat "$SECRETS_DIR"/* | fold -w 64) && ! compose exec -T worker env | grep -qf <(cat "$SECRETS_DIR"/* | fold -w 64)'
check "never gives the app the owner password" '! compose exec -T app test -e /run/secrets/db_owner_password'
check "has migrated and stopped migrate" '[ "$(compose ps -a --format "{{.State}} {{.ExitCode}}" migrate)" = "exited 0" ]'
check "answers the worker only with the key" '[ "$(compose exec -T app node -e "fetch(\"http://worker:8081/backups\", { method: \"POST\" }).then((r) => console.log(r.status))")" = 401 ]'
check "has pg_dump of the database’s version in the worker" 'compose exec -T worker pg_dump --version | grep -q " 19\."'
check "serves as a role that row-level security holds" '[ "$(compose exec -T -e PGPASSWORD="$(cat $SECRETS_DIR/db_owner_password)" db psql -h localhost -U lp_owner -d looselyplanned -XAtc "select rolsuper or rolbypassrls from pg_roles where rolname = '"'lp_app'"'")" = f ]'
check "keeps the database off the host" '[ -z "$(compose port db 5432 2>/dev/null | grep -v ":0$")" ]'
compose restart worker app >/dev/null 2>&1; compose up -d --wait --no-build >/dev/null 2>&1
check "comes back after a restart" '[ "$(get $APP_URL/health)" = "{\"status\":\"ok\"}" ]'
echo "The stack works."
