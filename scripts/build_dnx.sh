#!/usr/bin/env bash
# Compile DNX (third_party/DNX, a git submodule: github.com/NoiseAndMatter/DNX, AGPL-3.0, pinned at
# 5deedb309ead00ced3b99f7b4a1756c5cb072a53, the same pin as Wishes) for the device manager page: its
# platform-free core and its DOM-free web modules, as browser ES modules.
#
# usage: scripts/build_dnx.sh OUTDIR
#   OUTDIR gets packages/core/src/... and web/src/... ; the page maps "@noiseandmatter/dnx-core/" to
#   OUTDIR/packages/core/src/ with an import map (as DNX's own pages do). DNX's LICENSE and the commit
#   it was built from (DNX-COMMIT) go into OUTDIR beside them.
# Needs node. Installs DNX's pinned dev dependencies (TypeScript) into the submodule once.
set -eu
out="${1:?usage: scripts/build_dnx.sh OUTDIR}"
here="$(cd "$(dirname "$0")/.." && pwd)"
dnx="$here/third_party/DNX"

if [ ! -f "$dnx/package.json" ]; then
  echo "build_dnx: third_party/DNX is empty: git submodule update --init third_party/DNX" >&2
  exit 1
fi
if [ ! -x "$dnx/node_modules/.bin/tsc" ]; then
  (cd "$dnx" && npm ci --ignore-scripts --no-audit --no-fund --prefer-offline >/dev/null)
fi
# DNX's own version stamp (web/src/version.ts, ignored by DNX's .gitignore): the commit the page shows
(cd "$dnx" && node scripts/version.mjs >/dev/null)

mkdir -p "$out"
abs_out="$(cd "$out" && pwd)"
# the build's own config in a temporary folder ($WORK under the site builder), never in the repository
tmp_dir="$(mktemp -d "${WORK:-${TMPDIR:-/tmp}}/build_dnx.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT
tmp_cfg="$tmp_dir/tsconfig.build.json"
printf '{ "extends": "%s", "compilerOptions": { "outDir": "%s" } }\n' "$here/tools/dnx/tsconfig.json" "$abs_out" > "$tmp_cfg"
"$dnx/node_modules/.bin/tsc" -p "$tmp_cfg"
git -C "$dnx" rev-parse HEAD > "$abs_out/DNX-COMMIT"
cp "$dnx/LICENSE" "$abs_out/LICENSE"
