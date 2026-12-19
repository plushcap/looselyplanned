#!/usr/bin/env bash
# docker-compose.yml for one release: it runs the published image and builds nothing.
# Usage: scripts/release-compose.sh VERSION IMAGE > docker-compose-VERSION.yml
set -euo pipefail
version=${1:?usage: release-compose.sh VERSION IMAGE} image=${2:?usage: release-compose.sh VERSION IMAGE}
cd "$(dirname "$0")/.."
[[ "$version" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || { echo "'$version' is not an image tag" >&2; exit 1; }
out=$(sed -E -e '/^    build: \.$/d' -e "s#^    image: looselyplanned-app\$#    image: $image:$version#" \
  -e "s|^# First run: .*|# Version $version. First run: scripts/bootstrap.sh, then \`docker compose up -d\`.|" docker-compose.yml)
if grep -q '^ *build:' <<<"$out" || [ "$(grep -cxF "    image: $image:$version" <<<"$out")" != 1 ]; then
  echo "::error file=docker-compose.yml::the app's image and build lines aren't where this script looks for them" >&2; exit 1
fi
printf '%s\n' "$out"
