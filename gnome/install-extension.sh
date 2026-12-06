#!/usr/bin/env bash
# Installs the GNOME Shell extension for the current user.
#
#   gnome/install-extension.sh            copy (default)
#   gnome/install-extension.sh --link     symlink, for development
#   gnome/install-extension.sh --remove   uninstall
#
# On Wayland GNOME Shell only discovers a newly installed extension after you
# log out and back in. After that: gnome-extensions enable frostshot@shail-26.github.io
set -euo pipefail

UUID="frostshot@shail-26.github.io"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/extension" && pwd)"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"
MODE="${1:-copy}"

case "$MODE" in
  --remove)
    if command -v gnome-extensions >/dev/null; then
      gnome-extensions disable "$UUID" 2>/dev/null || true
    fi
    rm -rf "$DEST"
    echo "Removed $DEST"
    exit 0
    ;;
  --link)
    mkdir -p "$(dirname "$DEST")"
    rm -rf "$DEST"
    ln -s "$SRC" "$DEST"
    glib-compile-schemas "$SRC/schemas"
    echo "Linked $DEST -> $SRC"
    ;;
  copy|--copy)
    mkdir -p "$(dirname "$DEST")"
    rm -rf "$DEST"
    cp -r "$SRC" "$DEST"
    glib-compile-schemas "$DEST/schemas"
    echo "Installed to $DEST"
    ;;
  *)
    echo "usage: $0 [--link|--remove]" >&2
    exit 2
    ;;
esac

if command -v gnome-extensions >/dev/null && gnome-extensions info "$UUID" >/dev/null 2>&1; then
  echo "GNOME Shell already knows the extension. Enable it with:"
else
  echo "Log out and back in so GNOME Shell finds it, then enable it with:"
fi
echo "  gnome-extensions enable $UUID"
