#!/bin/bash
# Runs a command as (namespaced) root inside a test root filesystem, without
# real root: user namespaces (needs newuidmap and /etc/subuid), a private
# mount namespace and chroot. The repository is mounted at /src and the host
# root at /host, read-write: only use root filesystems made by setup.sh.
#
#   enter.sh ROOTFS COMMAND...
set -euo pipefail
ROOT=$1; shift
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
exec unshare --map-auto --map-root-user --mount --pid --fork --kill-child bash -c '
set -e
R=$1; REPO=$2; shift 2
cp -L /etc/resolv.conf "$R/etc/resolv.conf" 2>/dev/null || true
mount --rbind /dev "$R/dev"
mount -t tmpfs -o mode=1777 tmpfs "$R/dev/shm"
mount -t proc proc "$R/proc"
mount --rbind /sys "$R/sys"
mount -t tmpfs tmpfs "$R/tmp"
mount -t tmpfs tmpfs "$R/run"
mkdir -p "$R/src" "$R/host" "$R/usr/local/bin"
mount --bind "$REPO" "$R/src"
mount --rbind / "$R/host"
# The helper built on the host, run with the host libraries: it tests the
# extension against each shell, not the helper against each distro.
cat > "$R/usr/local/bin/hyprcapture-ui-host" <<EOS
#!/bin/sh
export QT_PLUGIN_PATH=/host/usr/lib/qt6/plugins
exec /host/usr/lib/ld-linux-x86-64.so.2 --library-path /host/usr/lib:/host/usr/lib/pulseaudio:/host/usr/lib/libproxy /host$REPO/build-gnome/hyprcapture-ui "\$@"
EOS
chmod +x "$R/usr/local/bin/hyprcapture-ui-host"
exec chroot "$R" /usr/bin/env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=C.UTF-8 TERM=dumb DEBIAN_FRONTEND=noninteractive "$@"
' _ "$ROOT" "$REPO" "$@"
