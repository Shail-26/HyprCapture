#!/bin/bash
# Runs gnome/tests/nested_smoke.py inside a root filesystem made by setup.sh.
#
#   run.sh 46 [--dual] [--keep]            all checks
#   HC_SMOKE_ONLY=editor run.sh 46         one group (editor, thumbnail, pins, prefs)
#
# The work dir of a kept or failed run is ~/.cache/frostshot-compat/gnomeN/root/work/.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CACHE=${FROSTSHOT_COMPAT_CACHE:-$HOME/.cache/frostshot-compat}
V=${1:?usage: run.sh VERSION [nested_smoke.py options]}; shift
HELPER=${HC_HELPER:-/usr/local/bin/hyprcapture-ui-host}
exec "$HERE/enter.sh" "$CACHE/gnome$V" bash -c '
HELPER=$1; ONLY=$2; shift 2
mkdir -m700 -p /run/user/0 /root/work /run/dbus
# GNOME Shell 46 needs a system bus to start.
dbus-daemon --system --fork 2>/dev/null || true
export XDG_RUNTIME_DIR=/run/user/0 TMPDIR=/root/work HC_HELPER=$HELPER
[ -n "$ONLY" ] && export HC_SMOKE_ONLY=$ONLY
rm -rf /root/work/*
cd /src && exec python3 -I gnome/tests/nested_smoke.py "$@"' _ "$HELPER" "${HC_SMOKE_ONLY:-}" "$@"
