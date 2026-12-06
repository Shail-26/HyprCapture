# Plan: HyprCapture-style screenshots on GNOME

Name: **Frostshot** (extension UUID `frostshot@shail-26.github.io`). Target: GNOME Shell 46–51 on Wayland, developed on 51.1 (Arch Linux) and tested on 46–50 with `gnome/tests/compat`. Working branch: `gnome-port`.

## Status

| Phase | State |
|---|---|
| 0. Setup and experiments | **Mostly done.** GNOME build option done; experiments A (headless) and C done; B (Mutter screen cast) not started |
| 1. Screenshot MVP in the extension | **Done in the test shell.** Overlay, modes, window capture, resize handles, arrow-key nudging, magnifier, output, shortcut editor and Print takeover done and tested; real-hardware tests still to do |
| 2. Helper fork, bridge, editor | **Started.** The helper's editor opens in place after a selection; save, copy, notifications, cancel, lock and crash handling done and tested; windowed editor, OCR/watermark settings and real-hardware tests still to do |
| 3. Thumbnail, pins, window options | **Done in the test shell.** Thumbnail (menu, swipe to close or delete, timeout), pins (from the thumbnail and from the editor's P), window backgrounds (white, black, system, real) done and tested; real-hardware tests still to do |
| 4. Scrolling screenshots | **Removed for now.** A first version was tried and reverted |
| 5. Recording | Not started |
| 6. Packaging | **Started.** Renamed to Frostshot; runs on GNOME 46–51, smoke test passes on each (`gnome/tests/compat`) |

---

## Why the port looks like this

HyprCapture has two parts, and neither runs on GNOME as-is:

1. **A Hyprland compositor plugin (C++, `src/plugin/`).** GNOME's compositor (Mutter) does not load C++ plugins. The closest equivalent is a **GNOME Shell extension**: JavaScript running inside gnome-shell with direct access to the screen and windows.
2. **A Qt overlay helper (`src/ui/`)** that draws over everything using the wlr-layer-shell protocol. Mutter does not support layer-shell.

GNOME Shell's own screenshot D-Bus API only answers an allowlist of callers, so an ordinary app would have to go through the portal. An extension doesn't have that limitation.

### What the plan is built on (verified on GNOME Shell 51.1)

- **The helper starts from one simple input.** `CaptureSession` JSON (`src/shared/protocol.hpp`) lists monitors and windows with geometry, stacking order, settings (`defaults`) and paths to raw image files. Anything that produces that JSON can drive it.
- **The helper talks back to Hyprland in only a few places:** three `hyprctl` calls (`shot`, `shot_cancel`, `scroll_session_start`), Hyprland notifications, and layer-shell in 5 files.
- **The heavy parts can be lifted out.** `scroll_stitcher.cpp` has no project dependencies, and `annotation_editor.cpp` depends only on other UI files. `scroll_capture.cpp` is tied to the plugin's frame stream and needs a new frame source.
- **GNOME 51 has the capture calls the extension needs:**
  - `Shell.Screenshot.screenshot_stage_to_content` freezes the whole screen.
  - `Meta.WindowActor.paint_to_content` paints one window, even when it is covered.
  - `Shell.Screenshot.composite_to_stream` encodes a PNG.
  - `St.Clipboard` and `Main.wm.addKeybinding` cover clipboard and shortcuts.
- **The extension can manage the helper's windows.** `Meta.WaylandClient.new_subprocess` launches the helper, `owns_window` identifies its windows, and `Meta.Window.make_above`, `stick` and `hide_from_window_list` keep them on top, on every workspace and out of Alt+Tab.
- **Mutter's screen-cast D-Bus API (`RecordWindow`, `RecordArea`, cursor hidden) has no caller check in 51.1**, so the helper can stream frames over PipeWire without a permission prompt. It is a private API, and its docs say compatibility between versions isn't guaranteed.

## Architecture

```
 Keyboard shortcut
        │
        ▼
 GNOME Shell extension (JavaScript, runs inside gnome-shell)
   • shortcuts, frozen screen, selection overlay, toolbar
   • window list and per-window images
   • result thumbnail, recording indicator, clipboard
   • launches the helper and controls its windows
        │  stdin/stdout pipes + PNG files in /dev/shm/hyprcapture-<uid> (0700)
        ▼
 Helper (forked HyprCapture Qt code, one process per capture)
   • annotation editor, OCR, watermark, pins
   • scroll stitching, image and video encoding
        │  PipeWire
        ▼
 Mutter screen cast (RecordWindow / RecordArea): frames for scrolling capture and recording
```

**Rule of thumb:** anything that must appear instantly, or float above everything without taking keyboard focus, lives in the extension. Anything heavy lives in the helper.

### Key decisions

1. **The extension draws the selection overlay, not Qt.**
   - The frozen screen stays on the GPU, so the overlay opens instantly, as GNOME's own Print tool does.
   - Reusing the Qt overlay would mean copying every monitor and window off the GPU and PNG-encoding them before anything appears. JavaScript in the shell can't hand raw pixels out cheaply.
   - The cost: the core of `capture_overlay.cpp` is rewritten in JavaScript, main modes only, not the HDR or touch code.
2. **Fork HyprCapture instead of starting from scratch.**
   - GNOME code lives in `gnome/` plus small seams in the helper, built with `-DHYPRCAPTURE_BACKEND=gnome`.
   - Upstream fixes to the editor, stitcher and OCR stay mergeable.
   - The project is GPL-3.0, like HyprCapture.
3. **Scrolling capture and recording get their frames from Mutter's screen cast, read by the helper.** A PNG per frame inside the shell would make the whole desktop stutter.
4. **Private channel between extension and helper.**
   - The extension can capture anything on screen. An open capture API on the session bus would let any process take silent screenshots, which is exactly what GNOME locks down.
   - ~~Peer-to-peer `Gio.DBusServer` with a PID check.~~ **Changed in Phase 2:** the extension launches the helper itself (`Meta.WaylandClient`), so the helper's stdin and stdout pipes are private by construction. No socket, no bus name, no PID race.
   - stdout: one JSON event per line from the helper (`copy`, `notify`, and since Phase 3 `pin` and `result`; `src/ui/gnome_bridge.hpp`).
   - stdin: closing it or writing `cancel` stops the helper. It is also the helper's lock channel: `SessionLockGuard` watches it as it watches Hyprland's lock socket.
   - Images travel as PNG files in the helper's existing private runtime folder (`/dev/shm/hyprcapture-<uid>`, 0700, files 0600).
5. **Settings live in GSettings with a `prefs.js` window.** The extension passes them to the helper in `CaptureSession.defaults`.

### Repo layout

```
gnome/extension/        the GNOME Shell extension (see gnome/README.md)
gnome/tests/            headless end-to-end smoke test
src/ui/layer_shell_compat.hpp   LayerShellQt stub for GNOME builds
src/ui/gnome_bridge.hpp         helper -> extension events on stdout (clipboard, notifications)
src/ui/gnome_session.{hpp,cpp}  the extension's session file -> CaptureSession
tests/gnome_session_test.cpp    unit test for the session parser
(Phase 4+) src/ui/frame_source_mutter.cpp   PipeWire frames for scroll + recording
```

---

## Phases

Week counts are rough guesses for one developer working steadily.

### Phase 0: Setup and experiments (~1 week)

- [x] `HYPRCAPTURE_BACKEND=gnome` CMake option. It skips the plugin, the `hyprcapture-shot` CLI, Lua, the Hyprland headers and LayerShellQt. The Hyprland build is unchanged (default `hyprland`).
- [x] `src/ui/layer_shell_compat.hpp`: the one include point for LayerShellQt. On GNOME, a stub whose `get()` returns `nullptr`, so every layer-shell block is skipped without touching the call sites.
- [x] The GNOME build compiles and links without LayerShellQt. Of 86 tests:
  - 80 pass;
  - 3 are skipped (live OCR engines or a live session needed);
  - `annotation-editor` and `in-place-editor` fail with the same 3 assertions as unmodified upstream on this machine (Qt 6.12 widget widths; one HDR presentation check);
  - `scroll-tracking` can exceed its 60 s limit under parallel load, but passes alone in about 32 s.
- [x] Throwaway test shell: `gnome/tests/nested_smoke.py` runs `gnome-shell --headless` on a private bus instead of `--devkit`, whose viewer isn't installed on this machine. Settings and XDG dirs live in a temp dir.
- [x] **Experiment A (headless, software rendering; repeat on real hardware):**
  - stage freeze 1–7 ms (first run 35–42 ms);
  - overlay first paint 6–30 ms after the snapshot (first run up to 180 ms);
  - 500×300 region encode about 40 ms; 640×400 window about 10 ms;
  - **full 1920×1080 PNG encode 470 ms to 2.2 s.**
  - Conclusion: full-monitor encoding is slow enough that Phase 2 must start encoding in the background while the user is still selecting, as planned.
- [ ] Experiment A on your real GPU session: enable the extension, then read the `[hyprcapture] timing` lines in the journal.
- [ ] **Experiment B:** the helper opens a Mutter `RecordWindow` stream. Confirm there's no prompt, measure frame latency, and note which indicator GNOME shows in the top bar.
- [x] **Experiment C (headless, one and two monitors):** done as part of Phase 2.
  - The helper is launched with `Meta.WaylandClient.new_subprocess`. Its windows are recognised with `owns_window` on `display::window-created`.
  - Qt's `showFullScreen()` on the target `QScreen` lands on the right monitor. The extension also calls `make_above()` and `hide_from_window_list()`, and `move_to_monitor()` if needed.
  - `Main.wm.skipNextEffect(actor)` before map and after the first frame removes GNOME's open and close animations.
  - The overlay is removed on the actor's `first-frame`. The swap is pixel-exact: the stage before and after differs by 0 inside the selection, on both monitors.
  - Selection to editor on screen: **165–330 ms** headless with software rendering, including Qt start-up and PNG decoding.
  - The helper's lock-socket check rejected the GNOME launch; the fix is the stdin lock channel described in decision 4.

Findings so far that affect later phases:
- A window's `paint_to_content` texture is the full **buffer** (668×429 for a 640×400 GTK4 window). Cropping by `(frame − buffer) × texture/buffer` gives exactly the frame, which the test verifies.
- In GNOME 51, `Clutter.get_default_backend()` is gone (use `global.stage.context.get_backend()`), and `Main.pushModal` returns a `Clutter.Grab` that only has `is_revoked()`/`dismiss()`. Actor event vfuncs still work; GNOME's own code is moving to `Clutter.KeyController` and gestures.
- GNOME shows a first-run Welcome dialog (a modal grab) with fresh settings, and opens the overview at startup. Tests must suppress or close both.

### Phase 1: Screenshot MVP in the extension (~2 weeks)

- [x] `metadata.json` (`shell-version: ["51"]`); `enable()`/`disable()` clean up fully. Disabling with the overlay open leaves no actors or grabs (tested).
- [x] Shortcuts: **Super+Shift+S** overlay, **Super+Shift+W** window mode, **Super+Shift+F** full screen.
- [x] Optional "Use Print key": removes Print from GNOME's `show-screenshot-ui` and gives back only what it took. The original value is saved once, so a shell crash can't lose it.
- [x] On open: frozen stage, a per-window image for every window on the active workspace (stacking order, frame and buffer rects), monitors and scales.
- [x] Overlay in `Main.layoutManager.screenshotUIGroup`. Modes: Auto/fusion, region, window (scroll walks the stack), screen. Toolbar, Esc/Enter/right-click, A/R/W/S keys. The outline is drawn outside the selection so it never lands in a capture.
- [x] Output: `composite_to_stream`, unique file names from a date template, `St.Clipboard`, notification with "Show in Files"; honors `org.gnome.desktop.lockdown disable-save-to-disk`.
- [x] Preferences window (Adwaita).
- [x] Adjustable regions (`adjust-selection`, on by default): after a drag the region keeps 8 handles. Drag a handle to resize, drag inside to move, click outside to start over. Enter, double-click or Capture takes it. Off: releasing captures at once, as in HyprCapture.
- [x] Arrow keys move the region (Shift: 10 px); Ctrl+arrows resize it. Without a region they move the pointer one pixel at a time.
- [x] Magnifier (`show-magnifier`): 8× nearest-neighbour view of the frozen screen next to the pointer, with physical-pixel coordinates; it flips to stay on the pointer's monitor.
- [x] Shortcut editor on its own Preferences page: click a row and press keys. Esc cancels, Backspace disables, ↶ resets. It includes the Print-takeover key, and changes apply at once.
- [ ] Test on real hardware: two monitors with different scales, fractional scaling, X11 apps under Xwayland.
- **Done when:** the overlay feels instant on real hardware; captures are pixel-correct on mixed-scale dual monitors; covered windows capture correctly; `disable()` leaves nothing behind.

### Phase 2: Helper fork, bridge and editor (~3 weeks)

Done (tested in the headless shell):
- [x] Helper accepts PNG artifacts (`artifactFormat: "png"`) next to raw RGBA.
- [x] `--gnome-session <file>`: a small JSON file from the extension (frozen monitors, output settings, the selection) becomes an ordinary `CaptureSession`. The Hyprland protocol is unchanged. Unit test: `gnome-session`.
- [x] **No separate EditorHost.** `CaptureOverlay::beginExternalEdit()` opens upstream's own in-place editor over the selection the extension already rendered, so annotation, OCR, pin, save and reselect come for free. A window capture keeps its own image: covered parts survive, and it can't be re-cropped. Controls needing per-window images or Hyprland recording are hidden.
- [x] `--gnome-bridge`: clipboard and notifications go to the extension. The clipboard outlives the helper, and notifications get "Show in Files". `wl-copy` is not needed.
- [x] Extension:
  - while the overlay is open, encodes every frozen monitor to PNG in the background, after the first paint;
  - on selection, writes the session file and launches the helper with `Meta.WaylandClient`, one process per capture;
  - keeps the overlay until the helper's first frame, then hands over;
  - falls back to saving directly if the helper is missing, crashes or takes more than 8 s;
  - on disable or lock, closes stdin, then kills the helper after 2 s;
  - cleans up its stale runtime files.
- [x] End-to-end checks:
  - editor in place, pixel for pixel, on one and two monitors;
  - Enter saves and copies; Esc cancels;
  - disable, `kill -9` of the helper and a broken helper all leave the shell clean;
  - no files left behind.

Still to do:
- [ ] Windowed editor mode (a normal window instead of in place), for very large or multi-monitor selections.
- [ ] OCR engine, watermark and output-format settings in preferences, passed through the session file. OCR text copy already goes through the bridge but is untested without an OCR engine installed.
- [ ] Reselect inside the helper only offers region and full screen; it has no per-window images. Option: hand reselection back to the extension's overlay.
- [ ] Real hardware: HiDPI and fractional scaling, mixed-scale monitors, timings with a GPU.
- [ ] Revisit "one process per capture" if start-up is slow on real hardware; a kept-running helper would need a request loop on stdin.
- **Done when:** the editor appears in place with no visible flicker; annotate, OCR, save and copy work; killing the helper mid-session doesn't disturb the shell.

### Phase 3: Thumbnail, pins and window options (~2 weeks)

- **Result thumbnail drawn in the extension (St):**
  - corner placement;
  - open, copy, show in folder, delete and close;
  - swipe right to close, swipe down to delete and restore the previous clipboard.
  - It's in St because a Qt window would take keyboard focus when it appears, and Wayland has no "don't focus me".
- **Pins:** ~~reuse `pinned_image.cpp` as helper windows~~ **Changed:** drawn by the extension too (chrome actors), for the same reason as the thumbnail. A helper window can't keep itself on top or appear without focus on Wayland, and upstream's pin is a full-screen layer surface per monitor, which has no GNOME equivalent.
- **Window options:** white, black or transparent background; ~~"real background" approximated from `org.gnome.desktop.background`~~ **changed:** "real" comes from the frozen screen (see below).

Done (tested in the headless shell, 61 checks with `--dual`):

- [x] Thumbnail in a chosen corner of the work area, fades in, closes after `thumbnail-timeout` seconds unless hovered or its menu is open.
- [x] Click opens the file; right click opens a menu: Open, Open with, Copy image, Pin, Save (when not saved), Show in Files, Delete, Close.
- [x] Swipe right (wheel or two-finger scroll) closes; swipe down moves the file to the trash (deletes it where there is no trash) and puts the previous clipboard back.
- [x] A new capture replaces the thumbnail and never contains it.
- [x] The editor's result gets a thumbnail too: the helper sends a `result` event (saved path, or empty when only copied).
- [x] Pins: from the thumbnail menu (fitted and centred), or **P** in the editor (in place, same rectangle). Drag to move, drag a corner handle to resize (aspect ratio kept, opposite corner fixed), scroll to zoom around the pointer, middle click or the close button to close, right-click menu (Copy, Save, Actual size, Close, Close all). Above all windows, on every workspace, out of Alt+Tab, hidden in the overview.
- [x] Window backgrounds: transparent (default), follow-system, white, black, real. "Real" uses the frozen screen itself rather than the wallpaper: wherever the window isn't opaque (rounded corners, shadow), the pixel is what was on screen there. That is exact unless another window covered those pixels.
- [x] A wheel notch arrives twice in Clutter (as itself and emulated as smooth scroll); all scroll handlers, the overlay's included, now count it once.

Still to do:

- [ ] Dragging the thumbnail into another app as a file. The shell can't start a Wayland drag-and-drop to clients; this would need a helper window.
- [ ] Pins and the thumbnail close when the screen locks (the extension is disabled while locked).
- [ ] Esc to close a pin: pins never take keyboard focus.
- [ ] Real hardware: HiDPI and fractional scaling for the thumbnail and pins.

### Phase 4: Scrolling screenshots (~3–4 weeks)

1. After a selection, scrolling inside it (or a toolbar button) starts scroll mode.
2. **The extension:**
   - removes the frozen image inside the selection so the live app shows through, keeping dimming and the outline outside;
   - releases its input grab so the scroll wheel and touchpad reach the app;
   - replays the first wheel event through a Clutter virtual pointer.
3. **The helper:**
   - opens `RecordWindow` (`window-id` = `Meta.Window.get_id()`, already in the snapshot) or `RecordArea`, with the cursor hidden;
   - frames go over PipeWire into the existing `scroll_stitcher`;
   - `scroll_capture.cpp`'s dependency on `plugin/window_stream.hpp` becomes a frame-source interface.
4. The extension draws a live preview in the bottom-right corner from small images the helper sends.
5. **Finish** opens the stitched image in the editor; **Cancel** returns to the selection.
- **Done when:** long pages in Firefox, Chromium, a GTK4 app and a terminal stitch correctly, sticky headers appear once, and upstream's limits hold (200 frames, 64 MP, 5 min).

### Phase 5: Recording (~3–4 weeks)

- **5a, quick version:**
  - the extension calls GNOME's screencast service (`ScreencastArea` / `Screencast`) as the built-in tool does;
  - region and full-screen video with hardware encoding, no audio;
  - top-bar indicator with timer and stop, and a toggle shortcut.
- **5b, full version:**
  - the helper records itself: Mutter `RecordArea`, `RecordMonitor` or `RecordWindow` with `is-recording: true`, over PipeWire, encoded with FFmpeg;
  - audio from `src/audio`;
  - GIF, APNG and WebP via the existing transcode path.
- **Done when:** window recording follows a moving window; audio and video stay in sync over 10 minutes; both stop paths finish the file cleanly; locking the screen stops recording.

### Phase 6: Packaging (~1 week)

- AUR `PKGBUILD`:
  - helper to `/usr/bin`;
  - extension to `/usr/share/gnome-shell/extensions/<uuid>`;
  - compiled schemas.
- Skip extensions.gnome.org unless the extension works without the helper; EGO doesn't accept bundled binaries.
- CI:
  - build with `-DHYPRCAPTURE_BACKEND=gnome`;
  - run the backend-independent tests;
  - run `gnome/tests/nested_smoke.py` in a container with gnome-shell;
  - ESLint for the extension.

### Later, or dropped

- **HDR:** unclear what Mutter exposes for HDR capture; look after parity.
- **Translations:** the helper has catalogs; the extension uses gettext.
- **Command-line capture:** interactive only. Silent capture from the command line is the security hole in decision 4.
- **Dropped as Hyprland-only:** Hymission Stage, the FIFO capture backend, the Omarchy integration.

## Risks

| Risk | Mitigation |
|---|---|
| GNOME APIs change every 6 months (GNOME 52 is due around March 2027). `screenshotUIGroup` and Mutter's screen-cast API are private. GNOME 51 already removed `Clutter.get_default_backend` and `Grab.get_seat_state`. | Keep GNOME-specific calls in a few modules, version differences in `lib/compat.js` (feature-detected), list exact `shell-version` values, run the smoke test on each supported release (`gnome/tests/compat`) and each GNOME beta. |
| Slow work on the shell's main thread freezes the whole desktop. | Async only; encode in threads or the helper; never loop over pixels in JavaScript. |
| On Wayland, an extension crash can end the session and every open app. | Develop against the headless smoke test; wrap handlers in try/catch. |
| The capture API could become a backdoor for silent screenshots. | Private channel; no non-interactive capture call. |
| GNOME disables extensions when the screen locks. | `disable()` cancels the overlay, stops recording, closes helper windows (overlay part tested). |
| The fork drifts from upstream. | GNOME code in its own directories and files behind small seams (the current upstream diff is 12 files, +242/−47, about 100 lines of it CMake); rebase regularly. |
| GNOME's screen-sharing indicator flashes during scrolling capture. | Accept for v1. |

## Test matrix

- One and two monitors at 100%, 125%, 150% and 200%, including mixed scales.
- Apps:
  - GTK4 (client-drawn shadows)
  - Qt
  - Firefox
  - Chromium/Electron
  - an X11 app under Xwayland
  - a terminal
- Light and dark styles, fullscreen video, switching workspaces mid-capture, locking during the overlay or a recording.
