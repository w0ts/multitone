#!/usr/bin/env bash
# Lay out Multitone's site (https://w0ts.github.io/multitone/) in OUT, as Pages serves it: site.json through the shared
# w0ts site builder (w0ts/w0ts.github.io, builder/w0ts_site.py), which the Pages workflow runs too.
#
# usage: scripts/make_site.sh OUT [--no-dnx]
#   OUT/index.html, about.html   the About page (index.html is a copy, so the site's root opens on it)
#   OUT/manager.html             the device manager: site/manager.html filled with its Samples tab
#                                (site/parts/samples.html) by scripts/make_page.py
#   OUT/installer.html           the installer: Multitone built from the user's stock 1.12 (multitone-install.js,
#                                install-worker.js) and the shared flasher (a .syx to the flash, or to a Multitone slot);
#                                multitone.json: what may be flashed (cleared stage-1 builds' sha256), nothing else
#   OUT/multitone.css            Multitone's accent
#   the shared components        site.json's group "components" (multitone-*.js, manager/, manager/dnx/ unless --no-dnx)
#   the w0ts header and nav      filled by the builder into each page's <!--w0ts:header--> (site.json's "nav")
# Everything the pages load is in OUT or on w0ts.github.io/site-style (the shared style); nothing comes from the
# Wishes site. Needs python3 (and node for DNX). The builder: $W0TS_SITE, else a w0ts.github.io checkout beside this
# repository or beside any folder above it (a worktree, a submodule), else .w0ts-site/ (the Pages workflow's checkout).
set -eu
out="${1:?usage: scripts/make_site.sh OUT [--no-dnx]}"
here="$(cd "$(dirname "$0")/.." && pwd)"
builder="${W0TS_SITE:-}"
up="$here"
while [ -z "$builder" ] && [ "$up" != / ]; do
  up="$(dirname "$up")"
  if [ -f "$up/w0ts.github.io/builder/w0ts_site.py" ]; then builder="$up/w0ts.github.io/builder/w0ts_site.py"; fi
done
if [ -z "$builder" ] && [ -f "$here/.w0ts-site/builder/w0ts_site.py" ]; then builder="$here/.w0ts-site/builder/w0ts_site.py"; fi
if [ -z "$builder" ]; then
  echo "make_site: no w0ts site builder (git clone https://github.com/w0ts/w0ts.github.io beside this repository, or set W0TS_SITE)" >&2
  exit 1
fi
if [ "${2:-}" = "--no-dnx" ]; then
  python3 "$builder" build "$here" "$out" --replace --without node
else
  python3 "$builder" build "$here" "$out" --replace
fi
