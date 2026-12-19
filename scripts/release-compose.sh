#!/usr/bin/env bash
# docker-compose.yml for one release: it runs the published image and builds nothing.
# Usage: scripts/release-compose.sh VERSION IMAGE > docker-compose-VERSION.yml
set -euo pipefail
version=${1:?usage: release-compose.sh VERSION IMAGE} image=${2:?usage: release-compose.sh VERSION IMAGE}
cd "$(dirname "$0")/.."
[[ "$version" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || { echo "'$version' is not an image tag" >&2; exit 1; }
out=$(sed -E -e '/^    build: \.$/d' -e "s#^    image: looselyplanned-app\$#    image: $image:$version#" \
  -e "s|^# First run: .*|# Version $version. First run: scripts/bootstrap.sh, then \`docker compose up -d\`.|" docker-compose.yml)
# The app, its worker and migrate run the one image.
if grep -q '^ *build:\|looselyplanned-app' <<<"$out" || [ "$(grep -cxF "    image: $image:$version" <<<"$out")" != 3 ]; then
  echo "::error file=docker-compose.yml::the image and build lines of app, worker and migrate aren't where this script looks for them" >&2; exit 1
fi
printf '%s\n' "$out"
