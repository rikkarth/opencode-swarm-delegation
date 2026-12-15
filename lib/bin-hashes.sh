#!/usr/bin/env bash
# Print the SHA-256 of every committed version of each bin/ command, as JSON, for
# lib/bin-known-hashes.json. Run it from a full git clone after you change a file in bin/:
#   lib/bin-hashes.sh > lib/bin-known-hashes.json
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$ROOT"

first=1
printf '{\n'
for f in bin/*; do
  name="${f#bin/}"
  [ "$name" = README.md ] && continue
  hashes=()
  while read -r commit; do
    hashes+=("$(git show "$commit:$f" | sha256sum | cut -d' ' -f1)")
  done < <(git log --format=%H -- "$f")
  [ "$first" -eq 1 ] || printf ',\n'
  first=0
  printf '  "%s": [' "$name"
  for i in "${!hashes[@]}"; do
    [ "$i" -eq 0 ] || printf ','
    printf '\n    "%s"' "${hashes[$i]}"
  done
  printf '\n  ]'
done
printf '\n}\n'
