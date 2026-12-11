# Frostshot

Frostshot is HyprCapture ported to GNOME, in progress. It runs on **GNOME Shell 46 to 51** (Ubuntu 24.04 LTS and later, Fedora 41 and later). See [`../PLAN.md`](../PLAN.md) for the full plan and status.

On Hyprland, HyprCapture is a compositor plugin plus a Qt helper. GNOME's compositor doesn't load C++ plugins, so here the plugin's job goes to a **GNOME Shell extension** (`extension/`). The Qt helper is reused, built with `-DHYPRCAPTURE_BACKEND=gnome`.

## Supported GNOME versions

The full smoke test (66 checks, two monitors) passes on each of these:

| GNOME Shell | Tested on |
|---|---|
| 46 | Ubuntu 24.04 LTS (46.0) |
| 47 | Fedora 41 (47.10) |
| 48 | Fedora 42 (48.8) |
| 49 | Ubuntu 25.10 (49.0) |
| 50 | Ubuntu 26.04 LTS (50.1) |
| 51 | Arch Linux (51.1) |

The APIs that changed across these versions are handled in `extension/lib/compat.js`, by feature detection.

## What works now (Phases 1–3)

| Feature | Status |
|---|---|
| Frozen-screen overlay, opens without reading pixels back | Done |
| Modes: Auto (drag = region, click = window), Region, Window, Screen | Done |
| Window capture of covered windows, cropped to the frame (no CSD shadow) | Done |
| Scroll wheel walks down the window stack in window mode | Done |
| Save to file, clipboard, notification with "Show in Files" | Done |
| Shortcuts: Super+Shift+S overlay, Super+Shift+W window mode, Super+Shift+F full screen | Done |
| Optional takeover of the Print key, given back on disable | Done |
| Adjustable regions: resize handles, move by dragging, arrow-key nudging | Done |
| Magnifier next to the pointer | Done |
| Preferences window, with a shortcut editor on the Shortcuts page | Done |
| Annotation editor from the Qt helper, opened in place after a selection | Done (needs the helper, see below) |
| Thumbnail after each capture: open, copy, pin, save, delete; swipe to close or delete | Done |
| Pinned images floating above all windows: drag, zoom, close | Done |
| Window backgrounds: transparent, system, white, black, what is behind the window | Done |
| OCR from the editor | Present in the editor, untested on GNOME |
| Scroll capture, recording | Later phases |

Overlay keys: **Esc** cancels, **Enter** captures, **A / R / W / S** switch mode, right click cancels.

After you drag a region it stays adjustable: drag the **handles** to resize, drag **inside** to move, click outside to start again. **Arrow keys** move it (Shift: 10 px) and **Ctrl+arrows** resize it. **Enter**, a **double-click** or **Capture** takes it. Before you drag, arrow keys move the pointer one pixel at a time, and the **magnifier** next to the pointer shows exactly which pixel you are on. Both can be turned off in the preferences (Capture → Adjust regions before capturing / Magnifier).

Shortcuts are changed in the preferences, on the **Shortcuts** page: click a shortcut and press the new keys.

**Thumbnail.** After a capture, a small preview appears in the bottom-right corner (or another corner, see the preferences). **Click** it to open the file, **right-click** for Open with, Copy image, Pin, Save, Show in Files and Delete. **Swipe right** (two-finger scroll or the mouse wheel) to close it, **swipe down** to delete the screenshot and put back what was on the clipboard before. It closes by itself after 5 seconds unless the pointer is on it.

**Pins.** Pin a capture from the thumbnail menu, or press **P** in the editor to pin it exactly where it was. A pin floats above every window on every workspace. **Drag** to move it, drag a **corner handle** to resize it (the aspect ratio is kept), **scroll** to zoom, **middle-click** or its **×** to close, **right-click** for Copy, Save, Actual size and Close all. Pins hide while the overview is open. They close when you lock the screen.

**Window backgrounds.** Window captures keep transparent rounded corners by default. **Capture → Window background** can fill them with white, black, the system style's colour, or what was really behind the window on screen.

## Install

Frostshot comes in two parts, both on the [releases page](https://github.com/Shail-26/HyprCapture/releases/latest):

- **The extension** (`frostshot@shail-26.github.io.shell-extension.zip`) does the capturing. It works on its own.
- **Frostshot Editor** (`Frostshot-Editor-x86_64.AppImage`) is optional: it adds the annotation editor after a selection. It bundles Qt and the other libraries it needs.

```sh
gnome-extensions install --force frostshot@shail-26.github.io.shell-extension.zip
```

Log out and back in once (on Wayland GNOME Shell only finds new extensions at login), then:

```sh
gnome-extensions enable frostshot@shail-26.github.io
```

For the editor, open the extension's preferences, **Editor → Editor program**, and choose the downloaded AppImage (the preferences make it executable). Or save it as `~/.local/bin/hyprcapture-ui` and `chmod +x` it; the extension looks there by itself.

### From the source tree

```sh
gnome/install-extension.sh          # copy into ~/.local/share/gnome-shell/extensions
gnome/install-extension.sh --link   # or symlink, while developing
```

Then log out and back in, and:

```sh
gnome-extensions enable frostshot@shail-26.github.io
```

Remove it with `gnome/install-extension.sh --remove`.

> **Careful while developing.** The extension runs inside GNOME Shell. A bad
> change can freeze the desktop, and on Wayland a shell crash ends the whole
> session with all open apps. Try changes in the smoke test below first.

Logs and capture timings:

```sh
journalctl --user -f -o cat /usr/bin/gnome-shell | grep frostshot
```

## Use the annotation editor

After you select something, the extension can open HyprCapture's Qt editor in place: draw, add text, blur, OCR or pin, then **Enter** or ✓ to save and copy, **Esc** or ✗ to throw it away. Without the helper, captures are saved directly as before.

1. Download the AppImage (see Install) or build the helper (see below).
2. Tell the extension where it is, either in the preferences (**Editor → Editor program**) or with:

   ```sh
   gsettings --schemadir ~/.local/share/gnome-shell/extensions/frostshot@shail-26.github.io/schemas \
     set org.gnome.shell.extensions.frostshot helper-path "$PWD/build-gnome/hyprcapture-ui"
   ```

   Leave it empty to use `hyprcapture-ui` from `PATH` or `~/.local/bin`. **Editor → Open the editor after selecting** turns the editor off.

How it works: while the overlay is open, the extension encodes the frozen monitors to PNG in the background, in `/dev/shm/hyprcapture-<uid>` (private to you). When you confirm, it starts the helper as its own Wayland client and keeps the overlay up until the helper's fullscreen window has drawn. Then it removes the overlay, so the editor appears over the same pixels. The helper talks back only through its stdout pipe, for the clipboard, notifications, pins and the result thumbnail; closing its stdin (disable, screen lock) stops it.

## Test in a throwaway GNOME Shell

```sh
python3 -I gnome/tests/nested_smoke.py          # add --keep to keep screenshots and the log
python3 -I gnome/tests/nested_smoke.py --dual   # with a second monitor
```

This starts a headless `gnome-shell` on a private D-Bus session. Settings and XDG dirs all live in a temp directory, so your real session, settings and Pictures folder are not touched. It loads the extension, opens a GTK4 test window and drives everything with virtual input devices: shortcuts, dragging, clicking, Esc. Then it checks the output files pixel-exactly, the clipboard, the Print-key takeover and cleanup on disable, and prints capture timings.

If `build-gnome/hyprcapture-ui` exists (or `HC_HELPER=/path/to/hyprcapture-ui`), it also checks the editor:
- it opens in place, pixel for pixel, on the right monitor;
- Enter saves and copies through the extension; Esc cancels;
- disabling the extension, `kill -9` of the helper and a broken helper all leave the shell clean.

The helper writes a few files to `/dev/shm/hyprcapture-<uid>` while it runs; the test checks none are left behind.

### On other GNOME versions

```sh
gnome/tests/compat/setup.sh 46        # once per version: 46, 47, 48, 49 or 50
gnome/tests/compat/run.sh 46 --dual   # the same smoke test on that GNOME Shell
HC_SMOKE_ONLY=editor gnome/tests/compat/run.sh 46   # one group: editor, thumbnail, pins or prefs
```

`setup.sh` downloads the Ubuntu or Fedora release that ships that GNOME Shell and installs gnome-shell into `~/.cache/frostshot-compat/gnomeN` (about 1.5 GB each). `run.sh` runs the test there in a chroot inside a user namespace. It needs no root, only `unshare` and subordinate IDs in `/etc/subuid` (most distributions set these up for every user). The editor checks use the helper from `build-gnome/` with your system's libraries, so they test the extension on each shell, not the helper on each distribution.

`gnome/tests/unsafe-mode-helper/` is a test-only extension that lets the harness call `org.gnome.Shell.Eval`. **Never install it in a real session.**

## Build the helper for GNOME

```sh
cmake -S . -B build-gnome -G Ninja -DHYPRCAPTURE_BACKEND=gnome
cmake --build build-gnome
```

The `gnome` backend skips the Hyprland plugin, the `hyprcapture-shot` CLI and the LayerShellQt dependency (`src/ui/layer_shell_compat.hpp` stubs it out). It still needs the usual helper dependencies; on Arch, `nlohmann-json` must be installed as well.

GNOME-specific helper code: `src/ui/gnome_session.{hpp,cpp}` (the extension's session file), `src/ui/gnome_bridge.hpp` (events back to the extension) and `CaptureOverlay::beginExternalEdit()`. All of it is inactive unless the helper is started with `--gnome-bridge` / `--gnome-session`.

## Release

`.github/workflows/frostshot-release.yml` builds both parts on Ubuntu 24.04, the oldest supported release, so the AppImage runs there and on anything newer. Pushing a tag `frostshot-vX.Y.Z` publishes them as a GitHub release; running the workflow by hand only builds them. To build them locally:

```sh
gnome/packaging/pack-extension.sh dist              # the extension zip, for extensions.gnome.org too
gnome/packaging/build-appimage.sh build-gnome dist  # the editor AppImage, from a GNOME build of the helper
```

The editor needs Qt 6.9 or later, so the release builds it against Qt's own Qt 6.12 build (installed with aqtinstall), not Ubuntu 24.04's Qt 6.4. Build the AppImage on the oldest distribution it should run on, and point `QMAKE` at the qmake of the Qt you built with.

`build-appimage.sh` downloads fixed releases of linuxdeploy, its Qt plugin, appimagetool and the AppImage runtime, and stops if a checksum doesn't match. The Qt plugin is the exception: only its "continuous" build handles Qt 6.10 and later, and upstream replaces that build in place. When it does, the release build fails at the checksum check; try the new plugin build, then update its checksum in the script.

## Layout

```
extension/
  extension.js        enable/disable, shortcuts
  prefs.js            Adwaita preferences window
  lib/snapshot.js     freezes the stage and every window (GPU only)
  lib/overlay.js      selection UI and input handling
  lib/controller.js   one capture at a time: snapshot -> overlay -> editor or output
  lib/editor.js       stages monitor PNGs, starts the helper, hands over to it
  lib/helper.js       runs hyprcapture-ui as a Wayland client, reads its events
  lib/helperPath.js   where the helper is (shared with the preferences)
  lib/runtime.js      the helper's private runtime folder
  lib/output.js       PNG encode, window backgrounds, file, clipboard, notification
  lib/thumbnail.js    result thumbnail in a corner
  lib/pins.js         pinned images
  lib/images.js       PNG -> St.ImageContent
  lib/contextMenu.js  popup menu at a point, for the thumbnail and pins
  lib/printKey.js     optional Print-key takeover
  lib/accelerator.js  key press -> shortcut, for the shortcut editor
  lib/log.js          logging and timings
  lib/compat.js       the APIs that differ between GNOME 46 and 51
  schemas/            GSettings
tests/
  nested_smoke.py     end-to-end test in a headless shell
  accelerator_test.js unit test for the shortcut editor (gjs -m gnome/tests/accelerator_test.js)
  test_window.py      GTK4 window used by the test
  unsafe-mode-helper/ test-only, enables Eval in the throwaway shell
  compat/             the smoke test on GNOME 46-50, without root
packaging/            release zip and AppImage scripts, the editor's icon and desktop file
install-extension.sh
```
