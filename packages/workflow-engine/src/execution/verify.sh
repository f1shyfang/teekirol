#!/usr/bin/env bash
#
# Reproducible checks for the reliable execution package (assignment E).
#
# It touches no tracked manifest: J owns package.json, the lockfile and the package
# exports, so this script builds what it needs into ignored paths and links the workspace
# package locally.
#
#   packages/workflow-engine/src/execution/verify.sh
#
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
package=$(cd "$here/../.." && pwd)
root=$(cd "$package/../.." && pwd)
tsc="$root/node_modules/.bin/tsc"

if [ ! -x "$tsc" ]; then
  echo "missing $tsc; run the repository install first" >&2
  exit 1
fi

echo "== build @teekirol/shared-types (contracts from assignment A)"
"$tsc" -p "$root/packages/shared-types/tsconfig.json"

echo "== link the workspace package locally (gitignored; J adds the dependency)"
mkdir -p "$package/node_modules/@teekirol"
ln -sfn ../../../shared-types "$package/node_modules/@teekirol/shared-types"

echo "== typecheck @teekirol/workflow-engine"
(cd "$package" && "$tsc" -p tsconfig.json --noEmit)

tmp=$(mktemp -d)
trap 'rm -rf "$package/dist-test" "$tmp"' EXIT

echo "== compile and run the execution tests"
(cd "$package" && rm -rf dist-test && "$tsc" -p tsconfig.json --outDir dist-test --rootDir src)
node --test "$package/dist-test/execution/tests/*.test.js"

echo "== typecheck apps/api/src/operations against the package sources"
cat >"$tmp/tsconfig.api.json" <<JSON
{
  "extends": "$root/apps/api/tsconfig.json",
  "compilerOptions": {
    "noEmit": true,
    "rootDir": "$root",
    "baseUrl": "$root",
    "typeRoots": ["$root/apps/api/node_modules/@types"],
    "types": ["node"],
    "paths": {
      "@teekirol/workflow-engine": ["packages/workflow-engine/src/execution/index.ts"],
      "@teekirol/shared-types": ["packages/shared-types/src/index.ts"]
    }
  },
  "include": ["$root/apps/api/src"]
}
JSON
"$tsc" -p "$tmp/tsconfig.api.json"

echo "== all execution checks passed"
