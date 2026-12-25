#!/usr/bin/env bash
# Lay out Multitone's shared web components in OUT, for any host site (docs/embedding.md) that does not use the shared
# w0ts site builder; with it, site.json's group "components" lays out the same files (keep the two the same).
#
# usage: scripts/make_components.sh OUT [--no-dnx]
#   OUT/multitone-midi.js      the connection: finds the Digitone II's ports, connects by itself (MultitoneMidi.mount)
#   OUT/multitone-fw.js        the firmware receiver's panel and protocol (docs/protocol-7d03.md)
#   OUT/multitone-manager.js   the device manager (MultitoneManager.mount)
#   OUT/multitone-flash.js     the flasher (MultitoneFlash.mount): (a) the OS update (a stage 1 only), (b) a Multitone slot
#   OUT/multitone-install.js   the installer (MultitoneInstall.mount) and its build worker, install-worker.js
#   OUT/manager/*.js           the manager's modules (manager/main.js and its tabs)
#   OUT/manager/dnx/           DNX compiled for the browser (scripts/build_dnx.sh), with its LICENSE and DNX-COMMIT;
#                              --no-dnx leaves it out (the manager's Projects, Presets, Kits and Backup tabs say so)
# OUT itself is not emptied: a host lays the components beside its own files.
set -eu
out="${1:?usage: scripts/make_components.sh OUT [--no-dnx]}"
here="$(cd "$(dirname "$0")/.." && pwd)"
site="$here/site"

mkdir -p "$out/manager"
cp "$site/multitone-midi.js" "$site/multitone-fw.js" "$site/multitone-manager.js" "$site/multitone-flash.js" "$site/multitone-install.js" "$site/install-worker.js" "$site/multitone-lamps.js" "$out/"
cp "$site/manager/"*.js "$out/manager/"
rm -rf "$out/manager/dnx"
if [ "${2:-}" != "--no-dnx" ]; then
  bash "$here/scripts/build_dnx.sh" "$out/manager/dnx"
fi
