#!/usr/bin/env bash
# Packs the extension into a zip for extensions.gnome.org or
# `gnome-extensions install`.
#
#   gnome/packaging/pack-extension.sh [OUT_DIR]
#
# The zip has no compiled schemas (GNOME Shell 44+ compiles them itself) and
# no helper binary (extensions.gnome.org doesn't accept binaries; the editor
# is a separate download).
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC=$(cd "$HERE/../extension" && pwd)
OUT=$(mkdir -p "${1:-.}" && cd "${1:-.}" && pwd)
UUID=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")
ZIP=$OUT/$UUID.shell-extension.zip

rm -f "$ZIP"
cd "$SRC"
# Only the files the extension uses, in a stable order.
find . -type f \( -name '*.js' -o -name '*.json' -o -name '*.css' -o -name '*.gschema.xml' \) \
  | sed 's|^\./||' | LC_ALL=C sort | zip -q -X "$ZIP" -@
(cd "$HERE/../.." && zip -q -X "$ZIP" LICENSE)
unzip -l "$ZIP"
echo "Packed $ZIP"
