#!/usr/bin/env bash
# Fails when git tracks a file that must stay out of the repository. .gitignore keeps these out of a
# plain `git add`; this catches a forced one. Run it after `git add`.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
bad=0
while IFS= read -r -d '' path; do
  case "$(tr '[:upper:]' '[:lower:]' <<<"$path")" in
    server/.env.test | .env.example) ;;
    # Run from a checkout, the Windows uploader has someone's own files beside its Script folder.
    "scripts/desktop-upload/script/upload log.txt" | scripts/desktop-upload/script/settings.txt)
      echo "must not be tracked: $path"; bad=1 ;;
    scripts/desktop-upload/script/*) ;;
    scripts/desktop-upload/*) echo "must not be tracked: $path"; bad=1 ;;
    secrets/* | */secrets/* | data/* | */data/* | backups/* | */backups/* | *.env | *.env.* | .env* | */.env* \
      | *.age | *.partial | *.dump | *.sql.gz | *.pem | *.key | *.p12 | *.pfx | *.crt | *.csv | *.har | *.pgpass | *.netrc | *zone.identifier | */settings.local.json)
      echo "must not be tracked: $path"; bad=1 ;;
  esac
done < <(git ls-files -z)
# The search never prints the key itself. Tests make theirs at run time.
if git grep --cached -lIE 'BEGIN [A-Z ]*PRIVATE KEY|AGE-SECRET-KEY-(PQ-)?1[02-9AC-HJ-NP-Z]{50,}' -- . ; then echo "the files above hold a private key"; bad=1; fi
exit $bad
