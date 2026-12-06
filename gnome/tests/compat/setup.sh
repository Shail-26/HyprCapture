#!/bin/bash
# Builds a root filesystem with a given GNOME Shell, for run.sh.
#
#   setup.sh 46|47|48|49|50
#
# Downloads a distribution base image (about 30-100 MB) and installs
# gnome-shell into it (about 1-1.5 GB) under ~/.cache/frostshot-compat/gnomeN.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CACHE=${FROSTSHOT_COMPAT_CACHE:-$HOME/.cache/frostshot-compat}
V=${1:?usage: setup.sh 46|47|48|49|50}
case "$V" in
  46) DISTRO=ubuntu; RELEASE=24.04 ;;
  47) DISTRO=fedora; RELEASE=41 ;;
  48) DISTRO=fedora; RELEASE=42 ;;
  49) DISTRO=ubuntu; RELEASE=25.10 ;;
  50) DISTRO=ubuntu; RELEASE=26.04 ;;
  *) echo "unsupported GNOME version $V" >&2; exit 2 ;;
esac
ROOT=$CACHE/gnome$V
mkdir -p "$CACHE/dl" "$ROOT"

if [ "$DISTRO" = ubuntu ]; then
  URL=https://cdimage.ubuntu.com/ubuntu-base/releases/$RELEASE/release/
  FILE=$(curl -fsS "$URL" | grep -o "ubuntu-base-[0-9.]*-base-amd64.tar.gz" | sort -u | tail -1)
  [ -f "$CACHE/dl/$FILE" ] || curl -fsSLo "$CACHE/dl/$FILE" "$URL$FILE"
  unshare --map-auto --map-root-user tar -xzf "$CACHE/dl/$FILE" -C "$ROOT"
  "$HERE/enter.sh" "$ROOT" bash -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      gnome-shell gnome-shell-extension-prefs python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 libglib2.0-bin \
      dbus dbus-bin libgl1-mesa-dri libegl-mesa0 fonts-cantarell adwaita-icon-theme > /root/install.log 2>&1 \
      || { tail -20 /root/install.log; exit 1; }'
else
  # Fedora's container base image (OCI layout); old releases live in the archive.
  URL=https://archives.fedoraproject.org/pub/archive/fedora/linux/releases/$RELEASE/Container/x86_64/images/
  FILE=$(curl -fsS "$URL" | grep -o "Fedora-Container-Base-Generic[^\"]*\.oci\.tar\.xz" | sort -u | head -1)
  [ -f "$CACHE/dl/$FILE" ] || curl -fsSLo "$CACHE/dl/$FILE" "$URL$FILE"
  OCI=$CACHE/dl/oci-$RELEASE
  mkdir -p "$OCI"
  tar -xJf "$CACHE/dl/$FILE" -C "$OCI"
  LAYER=$(python3 - "$OCI" <<'PY'
import json, pathlib, sys
d = pathlib.Path(sys.argv[1])
blob = lambda digest: d / "blobs/sha256" / digest.split(":")[1]
manifest = json.loads(blob(json.loads((d / "index.json").read_text())["manifests"][0]["digest"]).read_text())
if "manifests" in manifest:
    manifest = json.loads(blob(manifest["manifests"][0]["digest"]).read_text())
print(blob(manifest["layers"][0]["digest"]))
PY
)
  unshare --map-auto --map-root-user tar -xf "$LAYER" -C "$ROOT"
  "$HERE/enter.sh" "$ROOT" bash -c "
    sed -i -e 's|^metalink=|#metalink=|' \
      -e 's|^#baseurl=http://download.example/pub/fedora/linux|baseurl=https://archives.fedoraproject.org/pub/archive/fedora/linux|' \
      /etc/yum.repos.d/fedora.repo /etc/yum.repos.d/fedora-updates.repo
    dnf -y -q --setopt=install_weak_deps=False install gnome-shell python3-gobject gtk4 libadwaita glib2 \
      dbus-daemon mesa-dri-drivers mesa-libEGL abattis-cantarell-fonts adwaita-icon-theme > /root/install.log 2>&1 \
      || { tail -20 /root/install.log; exit 1; }"
fi
"$HERE/enter.sh" "$ROOT" gnome-shell --version
