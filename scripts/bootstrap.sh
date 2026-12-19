#!/usr/bin/env bash
# Make the Docker secrets and .env for a new server. Never replaces one that exists.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
dir="${SECRETS_DIR:-secrets}"
mkdir -p "$dir"
for name in data_encryption_key token_hash_key db_owner_password db_app_password; do
  if [ -s "$dir/$name" ]; then echo "kept    $dir/$name"; continue; fi
  # 48 random bytes: 384 bits, more than a quantum search could halve to anything guessable.
  head -c 48 /dev/urandom | base64 -w0 | tr '+/' '-_' > "$dir/$name"
  echo "created $dir/$name"
done
# Run by root, the app still runs as user 1000, which has to be able to read its secrets.
if [ "$(id -u)" = 0 ]; then chown 1000:1000 "$dir" "$dir"/{data_encryption_key,token_hash_key,db_owner_password,db_app_password}; fi
if [ ! -e .env ]; then
  sed -e "s/^DOMAIN=.*/DOMAIN=${DOMAIN:-planned.example.com}/" .env.example > .env
  if [ "$(id -u)" != 1000 ] && [ "$(id -u)" != 0 ]; then printf '\n# The owner of the files in secrets/.\nAPP_UID=%s\nAPP_GID=%s\n' "$(id -u)" "$(id -g)" >> .env; fi
  echo "created .env: set DOMAIN in it"
fi
echo
echo "Keep a copy of $dir/data_encryption_key somewhere else, such as a password manager."
echo "Without it the files and ID numbers in a backup can't be read, and no backup contains it."
