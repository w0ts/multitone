#!/usr/bin/env bash
# Lay out Multitone's site (https://w0ts.github.io/multitone/) in OUT, as Pages serves it.
#
# usage: scripts/make_site.sh OUT [--no-dnx]
#   OUT/index.html, about.html   the About page (index.html is a copy, so the site's root opens on it)
#   OUT/manager.html             the device manager: site/manager.html filled with Wishes' sample import
#                                (site/parts/wishes-samples.html) by scripts/make_page.py
#   OUT/installer.html           the installer: Multitone built from the user's stock 1.12 (multitone-install.js,
#                                install-worker.js) and the shared flasher (a .syx to the flash, or to a Multitone slot);
#                                multitone.json and wishes-builds.json: what may be flashed (cleared builds' sha256)
#   OUT/multitone.css            Multitone's accent
#   the shared components        scripts/make_components.sh OUT (multitone-*.js, manager/, manager/dnx/ unless --no-dnx)
# Everything the pages load is in OUT or on w0ts.github.io/site-style (the shared style); nothing comes from the
# Wishes site. Needs python3 (and node for DNX).
set -eu
out="${1:?usage: scripts/make_site.sh OUT [--no-dnx]}"
dnx=1
[ "${2:-}" = "--no-dnx" ] && dnx=0
here="$(cd "$(dirname "$0")/.." && pwd)"
site="$here/site"

rm -rf "$out"
mkdir -p "$out"
cp "$site/about.html" "$out/about.html"
cp "$site/about.html" "$out/index.html"
cp "$site/installer.html" "$site/protocol.html" "$site/install-worker.js" "$site/multitone-install.js" "$site/multitone.json" "$site/wishes-builds.json" "$site/multitone.css" "$out/"
python3 -I "$here/scripts/make_page.py" "$site/manager.html" "$site/parts/wishes-samples.html" "$out/manager.html"
# the shared components, as any host lays them out (docs/embedding.md)
if [ "$dnx" = 1 ]; then bash "$here/scripts/make_components.sh" "$out"; else bash "$here/scripts/make_components.sh" "$out" --no-dnx; fi
echo "make_site: $out"
