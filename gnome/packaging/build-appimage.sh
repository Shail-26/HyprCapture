#!/usr/bin/env bash
# Packs a GNOME build of the helper into Frostshot-Editor-x86_64.AppImage.
#
#   gnome/packaging/build-appimage.sh BUILD_DIR [OUT_DIR]
#
# BUILD_DIR is a CMake build with -DHYPRCAPTURE_BACKEND=gnome in which
# hyprcapture-ui is built. Build on the oldest distribution to support (the
# release workflow uses Ubuntu 24.04): the AppImage bundles Qt and the other
# libraries, but uses the system's glibc, Mesa and Wayland. The editor needs
# Qt 6.9 or later; the release uses Qt's own binaries (aqtinstall).
#
# Needs the qmake of the Qt it was built with (QMAKE=..., default qmake6) and
# downloads pinned, checksummed releases of linuxdeploy, its Qt plugin,
# appimagetool and the AppImage runtime into $TOOLS (default
# BUILD_DIR/appimage-tools).
set -euo pipefail

BUILD=$(cd "${1:?usage: build-appimage.sh BUILD_DIR [OUT_DIR]}" && pwd)
OUT=$(mkdir -p "${2:-.}" && cd "${2:-.}" && pwd)
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
TOOLS=${TOOLS:-$BUILD/appimage-tools}
APPDIR=$BUILD/AppDir
ARCH=x86_64

# Tools are AppImages too; this also lets them run without FUSE (containers).
export APPIMAGE_EXTRACT_AND_RUN=1

# fetch NAME URL SHA256: downloads a pinned tool release and checks it. To
# update one, change its release tag and checksum together.
fetch() {
  local name=$1 url=$2 sum=$3 try
  if [ -x "$TOOLS/$name" ] && echo "$sum  $TOOLS/$name" | sha256sum -c --status; then
    return
  fi
  rm -f "$TOOLS/$name"
  mkdir -p "$TOOLS"
  # An interrupted download resumes where it stopped (also across runs), and
  # is never left under the final name.
  for try in 1 2 3 4 5 6 7 8 9 10; do
    curl -fsSL -C - --retry 3 --retry-delay 2 -o "$TOOLS/$name.part" "$url" && break
    [ "$try" = 10 ] && { echo "could not download $url" >&2; exit 1; }
    echo "download of $name interrupted, resuming ($try)" >&2
    sleep 2
  done
  if ! echo "$sum  $TOOLS/$name.part" | sha256sum -c --status; then
    rm -f "$TOOLS/$name.part"
    echo "checksum mismatch for $url" >&2
    exit 1
  fi
  chmod +x "$TOOLS/$name.part"
  mv "$TOOLS/$name.part" "$TOOLS/$name"
}
fetch linuxdeploy \
  https://github.com/linuxdeploy/linuxdeploy/releases/download/1-alpha-20251107-1/linuxdeploy-$ARCH.AppImage \
  c20cd71e3a4e3b80c3483cef793cda3f4e990aca14014d23c544ca3ce1270b4d
# Only the plugin's continuous build (2026-08-22, commit 9b9fca1) deploys Qt
# 6.10+'s Wayland plugins; its last tagged release (2025) leaves out
# xdg-shell, without which the editor can't open a window. Continuous is
# rebuilt in place: when this checksum stops matching, check the new build
# and update it.
fetch linuxdeploy-plugin-qt \
  https://github.com/linuxdeploy/linuxdeploy-plugin-qt/releases/download/continuous/linuxdeploy-plugin-qt-$ARCH.AppImage \
  cfc1055b2b9dbc08412b579f20990b7b41a17b61beaa5847dc9477c96c9e9617
fetch appimagetool \
  https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-$ARCH.AppImage \
  ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0
# appimagetool would otherwise download the newest runtime itself.
fetch runtime-$ARCH \
  https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$ARCH \
  2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d

if [ -z "${QMAKE:-}" ]; then
  QMAKE=$(command -v qmake6 || ls /usr/lib/qt6/bin/qmake /usr/lib/x86_64-linux-gnu/qt6/bin/qmake 2>/dev/null | head -1)
fi
export QMAKE
[ -n "$QMAKE" ] || { echo "qmake6 not found; set QMAKE" >&2; exit 1; }

rm -rf "$APPDIR"
install -Dm755 "$BUILD/hyprcapture-ui" "$APPDIR/usr/bin/hyprcapture-ui"
strip --strip-unneeded "$APPDIR/usr/bin/hyprcapture-ui"
install -Dm644 "$HERE/frostshot-editor.desktop" "$APPDIR/usr/share/applications/frostshot-editor.desktop"
install -Dm644 "$HERE/frostshot-editor.svg" "$APPDIR/usr/share/icons/hicolor/scalable/apps/frostshot-editor.svg"
install -Dm644 "$HERE/frostshot-editor.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/frostshot-editor.png"
LICENSES=$APPDIR/usr/share/licenses/frostshot-editor
install -Dm644 "$REPO/LICENSE" "$LICENSES/LICENSE"
install -m644 "$REPO"/resources/licenses/* "$LICENSES/"
install -m644 "$REPO/assets/icons/material-symbols/LICENSE" "$LICENSES/material-symbols-LICENSE"
[ -f "$BUILD/opencv-LICENSE" ] && install -m644 "$BUILD/opencv-LICENSE" "$LICENSES/opencv-LICENSE"

# The editor is a Wayland client of GNOME Shell: ship Qt's Wayland platform
# (and xcb, which Qt deploys anyway). Qt 6.10 merged the two Wayland plugins.
PLATFORMS=$("$QMAKE" -query QT_INSTALL_PLUGINS)/platforms
if [ -f "$PLATFORMS/libqwayland.so" ]; then
  export EXTRA_PLATFORM_PLUGINS="libqwayland.so"
else
  export EXTRA_PLATFORM_PLUGINS="libqwayland-generic.so;libqwayland-egl.so"
fi
export EXTRA_QT_MODULES="svg"
"$TOOLS/linuxdeploy" --appdir "$APPDIR" \
  --executable "$APPDIR/usr/bin/hyprcapture-ui" \
  --desktop-file "$APPDIR/usr/share/applications/frostshot-editor.desktop" \
  --icon-file "$APPDIR/usr/share/icons/hicolor/scalable/apps/frostshot-editor.svg" \
  --plugin qt

# appimagetool makes the file-manager icon (.DirIcon) from a top-level PNG.
cp "$HERE/frostshot-editor.png" "$APPDIR/frostshot-editor.png"
ARCH=$ARCH "$TOOLS/appimagetool" --no-appstream --runtime-file "$TOOLS/runtime-$ARCH" "$APPDIR" "$OUT/Frostshot-Editor-$ARCH.AppImage"
echo "Built $OUT/Frostshot-Editor-$ARCH.AppImage"
