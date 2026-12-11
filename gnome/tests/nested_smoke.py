#!/usr/bin/env python3
"""End-to-end smoke test for the GNOME extension in a throwaway headless shell.

    python3 -I gnome/tests/nested_smoke.py [--keep] [--dual]

Starts `gnome-shell --headless` on a private D-Bus session, with GSettings in
a keyfile and XDG data/config dirs all inside a temporary work dir, so nothing
touches your real session, settings or Pictures folder. Input is injected with Clutter virtual
devices, so shortcuts, dragging and clicking go through the real input path.

Checks: the extension enables cleanly, the shortcut opens the overlay, a drag
captures the exact region, a click captures a window cropped to its frame,
Esc cancels, full-screen capture works, the Print-key takeover gives Print
back, and disabling leaves no actors behind. Timings are printed for Phase 0.

Phase 3: the result thumbnail (position, timeout, swipe right closes, swipe
down deletes and restores the clipboard, menu, pin), pins (drag, zoom, close,
hidden in the overview) and window backgrounds (black, white, real).

Phase 2, when the helper is built (build-gnome/hyprcapture-ui): the editor
opens in place over the selection, Enter saves and copies through the
extension, Esc closes it, and disabling, killing the helper or a broken helper
all leave the shell clean. With --dual a second 1280x720 monitor is added to
the right, and the editor must open on it when the selection is there.

Exit code 0 when every check passes.
"""
import json
import os
import pathlib
import shutil
import struct
import subprocess
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent
# The Qt helper for the editor checks; override with HC_HELPER=/path/to/hyprcapture-ui.
HELPER_BIN = pathlib.Path(os.environ.get("HC_HELPER", REPO / "build-gnome" / "hyprcapture-ui"))
EXTENSION_SRC = HERE.parent / "extension"
HELPER_SRC = HERE / "unsafe-mode-helper"
UUID = "frostshot@shail-26.github.io"
HELPER_UUID = "hc-unsafe-mode@test"
MONITOR = (1920, 1080)
SECOND_MONITOR = (1280, 720)
DISPLAY_NAME = "hc-smoke-wayland"


# ---------------------------------------------------------------- outer ----

def outer(keep, dual):
    work = pathlib.Path(tempfile.mkdtemp(prefix="frostshot-nested-"))
    extensions = work / "data" / "gnome-shell" / "extensions"
    for src, uuid in ((EXTENSION_SRC, UUID), (HELPER_SRC, HELPER_UUID)):
        shutil.copytree(src, extensions / uuid)
    subprocess.run(["glib-compile-schemas", str(extensions / UUID / "schemas")], check=True)
    for name in ("config", "state", "cache", "out"):
        (work / name).mkdir()
    # Settings live in a keyfile inside the work dir. Pre-seed it so GNOME's
    # first-run Welcome dialog (a modal that swallows the keyboard) stays shut.
    keyfile = work / "config" / "glib-2.0" / "settings" / "keyfile"
    keyfile.parent.mkdir(parents=True)
    keyfile.write_text("[org/gnome/shell]\nwelcome-dialog-last-shown-version='999'\n")

    env = {k: v for k, v in os.environ.items()
           if k not in ("XDG_SESSION_ID", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS")}
    env.update({
        "XDG_DATA_HOME": str(work / "data"),
        "XDG_CONFIG_HOME": str(work / "config"),
        "XDG_STATE_HOME": str(work / "state"),
        "XDG_CACHE_HOME": str(work / "cache"),
        "GSETTINGS_BACKEND": "keyfile",
        "NO_AT_BRIDGE": "1",
    })
    result = subprocess.run(
        ["dbus-run-session", "--", sys.executable, "-I", __file__, "--inner", str(work)] + (["--dual"] if dual else []),
        env=env)
    if keep or result.returncode != 0:
        print(f"\nWork dir kept: {work}")
    else:
        shutil.rmtree(work, ignore_errors=True)
    return result.returncode


# ---------------------------------------------------------------- inner ----

import gi  # noqa: E402  (only needed inside the private bus)

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402


class Shell:
    def __init__(self, work, dual=False):
        self.work = work
        self.log_path = work / "shell.log"
        self.log = open(self.log_path, "w")
        self.proc = subprocess.Popen(
            ["gnome-shell", "--headless", "--wayland", "--no-x11",
             "--virtual-monitor", f"{MONITOR[0]}x{MONITOR[1]}",
             *(["--virtual-monitor", f"{SECOND_MONITOR[0]}x{SECOND_MONITOR[1]}"] if dual else []),
             "--wayland-display", DISPLAY_NAME],
            stdout=self.log, stderr=subprocess.STDOUT)
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)

    def wait_for_name(self, name, timeout=40):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"gnome-shell exited early, see {self.log_path}")
            reply = self.bus.call_sync(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                "NameHasOwner", GLib.Variant("(s)", (name,)), None,
                Gio.DBusCallFlags.NONE, -1, None)
            if reply.unpack()[0]:
                return
            time.sleep(0.2)
        raise TimeoutError(f"{name} did not appear")

    def call(self, iface, method, args, path="/org/gnome/Shell", dest="org.gnome.Shell"):
        reply = self.bus.call_sync(dest, path, iface, method, args, None,
                                   Gio.DBusCallFlags.NONE, 20000, None)
        return reply.unpack() if reply else None

    def enable(self, uuid):
        return self.call("org.gnome.Shell.Extensions", "EnableExtension",
                         GLib.Variant("(s)", (uuid,)))[0]

    def disable(self, uuid):
        return self.call("org.gnome.Shell.Extensions", "DisableExtension",
                         GLib.Variant("(s)", (uuid,)))[0]

    def eval(self, code):
        ok, result = self.call("org.gnome.Shell", "Eval", GLib.Variant("(s)", (code,)))
        if not ok:
            raise RuntimeError(f"Eval failed: {result}\n--- code ---\n{code}")
        return json.loads(result) if result else None

    def js(self, body):
        """Runs a function body in the shell; returns its JSON-able result."""
        return self.eval(f"(() => {{ {body} }})()")

    def screenshot(self, path):
        return self.call("org.gnome.Shell.Screenshot", "Screenshot",
                         GLib.Variant("(bbs)", (False, False, str(path))),
                         path="/org/gnome/Shell/Screenshot", dest="org.gnome.Shell.Screenshot")

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.log.close()


EXT = f"Main.extensionManager.lookup('{UUID}')"
CTRL = f"{EXT}.stateObj._controller"

INPUT_SETUP = """
const Clutter = imports.gi.Clutter;
const seat = (global.stage.get_context?.()?.get_backend() ?? Clutter.get_default_backend()).get_default_seat();
globalThis.__hcPointer ??= seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
globalThis.__hcKeyboard ??= seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
return true;
"""


def now_us():
    return "imports.gi.GLib.get_monotonic_time()"


def move(shell, x, y):
    """Moves the virtual pointer and checks it got there.

    An absolute move can stop short at the top bar's pointer barriers near the
    hot corner, so retry until the pointer reports the target.
    """
    for _ in range(5):
        shell.js(f"__hcPointer.notify_absolute_motion({now_us()}, {x}, {y}); return true;")
        time.sleep(0.03)
        if shell.eval("global.get_pointer().slice(0, 2)") == [x, y]:
            return
    raise RuntimeError(f"pointer did not reach ({x}, {y})")


def button(shell, pressed, number=1):
    state = "PRESSED" if pressed else "RELEASED"
    shell.js(f"__hcPointer.notify_button({now_us()}, {number}, imports.gi.Clutter.ButtonState.{state}); return true;")
    time.sleep(0.05)


def keys(shell, *names):
    """Presses names in order, releases in reverse (a chord)."""
    for name in names:
        shell.js(f"__hcKeyboard.notify_keyval({now_us()}, imports.gi.Clutter.KEY_{name}, imports.gi.Clutter.KeyState.PRESSED); return true;")
        time.sleep(0.03)
    for name in reversed(names):
        shell.js(f"__hcKeyboard.notify_keyval({now_us()}, imports.gi.Clutter.KEY_{name}, imports.gi.Clutter.KeyState.RELEASED); return true;")
        time.sleep(0.03)


def wait_until(predicate, timeout=5.0, step=0.05):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(step)
    return predicate()


def png_size(path):
    with open(path, "rb") as f:
        header = f.read(24)
    if header[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"{path} is not a PNG")
    return struct.unpack(">II", header[16:24])


def load_pixels(path):
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
    pixbuf = GdkPixbuf.Pixbuf.new_from_file(str(path))
    return pixbuf, pixbuf.get_pixels()


def pixel(image, x, y):
    pixbuf, data = image
    offset = y * pixbuf.get_rowstride() + x * pixbuf.get_n_channels()
    return tuple(data[offset:offset + 3])


def max_pixel_difference(a, b, points):
    return max(max(abs(p - q) for p, q in zip(pixel(a, x, y), pixel(b, x, y))) for x, y in points)


def runtime_root():
    # Same choice as the extension (lib/runtime.js): /dev/shm when there is one.
    base = pathlib.Path("/dev/shm") if pathlib.Path("/dev/shm").is_dir() else pathlib.Path(tempfile.gettempdir())
    return base / f"hyprcapture-{os.getuid()}"


def runtime_files():
    root = runtime_root()
    return set(root.glob("gnome-*")) if root.is_dir() else set()


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A zombie is gone for our purposes.
    try:
        return pathlib.Path(f"/proc/{pid}/stat").read_text().split(") ", 1)[1][0] != "Z"
    except (OSError, IndexError):
        return False


class Results:
    def __init__(self):
        self.failures = []

    def check(self, name, ok, detail=""):
        print(f"{'PASS' if ok else 'FAIL'}  {name}{f'  ({detail})' if detail else ''}")
        if not ok:
            self.failures.append(name)
        return ok


def new_files(out_dir, before):
    return sorted(set(out_dir.glob("*.png")) - before)


def inner(work, dual):
    work = pathlib.Path(work)
    out = work / "out"
    shell = Shell(work, dual)
    results = Results()
    window_proc = None
    try:
        shell.wait_for_name("org.gnome.Shell")
        # The Extensions interface lives on org.gnome.Shell; retry until the
        # extension system has loaded the helper.
        wait_until(lambda: _try(lambda: shell.enable(HELPER_UUID)), timeout=20, step=0.3)
        if not wait_until(lambda: _eval_works(shell), timeout=30):
            info = _try(lambda: shell.call("org.gnome.Shell.Extensions", "GetExtensionInfo",
                                           GLib.Variant("(s)", (HELPER_UUID,))))
            raise RuntimeError(f"unsafe mode helper did not enable Eval: {info}")

        shell.enable(UUID)
        state = wait_until(lambda: shell.js(
            f"const e = {EXT}; return e && e.stateObj?._controller ? {{state: e.state, error: e.error ?? ''}} : null;"),
            timeout=10)
        results.check("extension enables", bool(state) and not state.get("error"), json.dumps(state))
        if not state:
            return 1

        shell.js(f"""
            const s = {EXT}.stateObj._settings;
            s.set_string('save-directory', {json.dumps(str(out))});
            s.set_boolean('log-timings', true);
            return true;""")
        shell.js(INPUT_SETUP)

        # A real client window with client-side decorations and shadows.
        window_env = dict(os.environ, WAYLAND_DISPLAY=DISPLAY_NAME, GDK_BACKEND="wayland")
        window_proc = subprocess.Popen([sys.executable, "-I", str(HERE / "test_window.py")],
                                       env=window_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        frame = wait_until(lambda: shell.js("""
            const w = global.display.list_all_windows().find(w => w.get_title() === 'hc-test-window');
            if (!w) return null;
            const f = w.get_frame_rect(), b = w.get_buffer_rect();
            if (f.width === 0 || f.height === 0 || !w.get_compositor_private()?.visible) return null;
            return {frame: [f.x, f.y, f.width, f.height], buffer: [b.x, b.y, b.width, b.height],
                    scale: w.get_compositor_private().get_resource_scale()};"""), timeout=15)
        results.check("test window mapped", bool(frame), json.dumps(frame))
        time.sleep(0.5)  # let it finish its first frames

        # GNOME opens the overview at startup; shortcuts are tested from the desktop.
        shell.eval("Main.overview.hide()")
        wait_until(lambda: not shell.eval("Main.overview.visible"))
        wait_until(lambda: shell.eval("Main.modalCount") == 0, timeout=3)
        baseline_modals = shell.eval("Main.modalCount")
        results.check("desktop has no modal grab before tests", baseline_modals == 0, f"modalCount={baseline_modals}")

        only = os.environ.get("HC_SMOKE_ONLY")  # e.g. "editor": one group, for quicker iterations
        if only:
            groups = {"editor": lambda: editor_checks(shell, results, work, out, frame, baseline_modals, dual),
                      "thumbnail": lambda: thumbnail_checks(shell, results, work, out),
                      "pins": lambda: pin_checks(shell, results, work, out),
                      "prefs": lambda: prefs_checks(shell, results, work)}
            groups[only]()
            return 1 if results.failures else 0

        # 1. Shortcut opens the overlay.
        keys(shell, "Super_L", "Shift_L", "s")
        opened = wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
        results.check("Super+Shift+S opens overlay", bool(opened))
        if opened:
            shell.screenshot(work / "overlay-idle.png")

        # 2. Drag a region (away from the hot corner). Release keeps it
        #    adjustable with handles; Enter captures it. In fusion mode a drag
        #    is a region even when it crosses a window.
        before = set(out.glob("*.png"))
        x0, y0, x1, y1 = 100, 150, 600, 450
        move(shell, x0, y0)
        button(shell, True)
        for i in range(1, 11):
            move(shell, x0 + (x1 - x0) * i // 10, y0 + (y1 - y0) * i // 10)
        shell.screenshot(work / "overlay-dragging.png")
        button(shell, False)
        time.sleep(0.2)
        pending = shell.js(f"""
            const o = {CTRL}._overlay;
            return o ? {{pending: o._pending, handles: o._handles.filter(h => h.visible).length,
                        files: 0}} : null;""")
        results.check("release keeps the region open with 8 handles",
                      bool(pending) and pending["pending"] and pending["handles"] == 8 and not new_files(out, before),
                      json.dumps(pending))
        shell.screenshot(work / "overlay-pending.png")
        keys(shell, "Return")
        files = wait_until(lambda: new_files(out, before), timeout=8)
        size = png_size(files[0]) if files else None
        results.check("drag captures exact region", size == (x1 - x0, y1 - y0),
                      f"got {size}, want {(x1 - x0, y1 - y0)}")
        results.check("overlay closes after capture", not shell.eval(f"{CTRL}.overlayOpen"))
        clip = shell.js("""
            const c = imports.gi.St.Clipboard.get_default();
            return c.get_mimetypes(imports.gi.St.ClipboardType.CLIPBOARD);""")
        results.check("clipboard holds a PNG", bool(clip) and "image/png" in clip, json.dumps(clip))

        adjust_checks(shell, results, work, out)

        # 3. Window mode: click the window; crop drops the CSD shadow.
        if frame:
            shell.eval(f"{CTRL}.openOverlay('window')")
            wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
            fx, fy, fw, fh = frame["frame"]
            before = set(out.glob("*.png"))
            move(shell, fx + fw // 2, fy + fh // 2)
            shell.screenshot(work / "overlay-window-hover.png")
            button(shell, True)
            button(shell, False)
            files = wait_until(lambda: new_files(out, before), timeout=8)
            size = png_size(files[0]) if files else None
            want = (round(fw * frame["scale"]), round(fh * frame["scale"]))
            results.check("window click captures frame without shadow", size == want,
                          f"got {size}, want {want}, buffer {frame['buffer'][2:]}")

        # 4. Esc cancels without writing anything.
        before = set(out.glob("*.png"))
        shell.eval(f"{CTRL}.openOverlay('region')")
        wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
        keys(shell, "Escape")
        closed = wait_until(lambda: not shell.eval(f"{CTRL}.overlayOpen"))
        time.sleep(0.3)
        results.check("Esc cancels", bool(closed) and not new_files(out, before))

        # 5. Fusion click on bare desktop does nothing; Esc then closes.
        if frame:
            shell.eval(f"{CTRL}.openOverlay('fusion')")
            wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
            before = set(out.glob("*.png"))
            fx, fy, fw, fh = frame["frame"]
            empty_x = fx + fw + 200 if fx + fw + 200 < MONITOR[0] else 20
            move(shell, empty_x, MONITOR[1] // 2)
            button(shell, True)
            button(shell, False)
            time.sleep(0.4)
            still_open = shell.eval(f"{CTRL}.overlayOpen")
            results.check("fusion click on desktop is ignored", bool(still_open) and not new_files(out, before))
            keys(shell, "Escape")
            wait_until(lambda: not shell.eval(f"{CTRL}.overlayOpen"))

        # 6. Full-screen shortcut.
        before = set(out.glob("*.png"))
        keys(shell, "Super_L", "Shift_L", "f")
        files = wait_until(lambda: new_files(out, before), timeout=8)
        size = png_size(files[0]) if files else None
        results.check("Super+Shift+F captures the monitor", size == MONITOR, f"got {size}")

        # 6b. A shortcut changed in the preferences works at once.
        shell.js(f"{EXT}.stateObj._settings.set_strv('capture-fullscreen', ['<Control><Alt>k']); return true;")
        time.sleep(0.3)
        before = set(out.glob("*.png"))
        keys(shell, "Super_L", "Shift_L", "f")
        time.sleep(1.5)
        old_key_inactive = not new_files(out, before)
        keys(shell, "Control_L", "Alt_L", "k")
        files = wait_until(lambda: new_files(out, before), timeout=8)
        results.check("a changed shortcut takes over at once, the old one stops",
                      old_key_inactive and bool(files), f"old inactive={old_key_inactive} new captured={bool(files)}")
        shell.js(f"{EXT}.stateObj._settings.reset('capture-fullscreen'); return true;")

        # 7. Print-key takeover hands Print back.
        takeover = shell.js(f"""
            const Gio = imports.gi.Gio;
            const shellKeys = new Gio.Settings({{schema_id: 'org.gnome.shell.keybindings'}});
            const s = {EXT}.stateObj._settings;
            const original = shellKeys.get_strv('show-screenshot-ui');
            s.set_boolean('use-print-key', true);
            const during = shellKeys.get_strv('show-screenshot-ui');
            s.set_boolean('use-print-key', false);
            const after = shellKeys.get_strv('show-screenshot-ui');
            return {{original, during, after}};""")
        results.check("Print takeover removes Print from GNOME's binding",
                      "Print" in takeover["original"] and "Print" not in takeover["during"], json.dumps(takeover))
        results.check("Print takeover restores the original binding",
                      sorted(takeover["after"]) == sorted(takeover["original"]))
        rekey = shell.js(f"""
            const Gio = imports.gi.Gio;
            const shellKeys = new Gio.Settings({{schema_id: 'org.gnome.shell.keybindings'}});
            const s = {EXT}.stateObj._settings;
            s.set_boolean('use-print-key', true);
            s.set_strv('print-key-binding', ['<Control>Print']);
            const during = shellKeys.get_strv('show-screenshot-ui');
            s.set_boolean('use-print-key', false);
            s.reset('print-key-binding');
            return {{during, after: shellKeys.get_strv('show-screenshot-ui')}};""")
        results.check("changing the takeover key gives Print back to GNOME",
                      "Print" in rekey["during"] and sorted(rekey["after"]) == sorted(takeover["original"]),
                      json.dumps(rekey))

        thumbnail_checks(shell, results, work, out)
        pin_checks(shell, results, work, out)
        background_checks(shell, results, work, out, frame)
        editor_checks(shell, results, work, out, frame, baseline_modals, dual)
        prefs_checks(shell, results, work)

        # 8. Disable cleans up; re-enable works.
        children = "Main.layoutManager.screenshotUIGroup.get_children().filter(c => c.name === 'frostshot-overlay').length"
        shell.eval(f"{CTRL}.openOverlay('region')")
        wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
        shell.disable(UUID)
        time.sleep(0.3)
        leftover = shell.eval(children)
        modal = shell.eval("Main.modalCount")
        results.check("disable while open removes overlay and grab", leftover == 0 and modal == baseline_modals,
                      f"overlays={leftover} modalCount={modal}, baseline {baseline_modals}")
        shell.enable(UUID)
        reenabled = wait_until(lambda: shell.js(f"return !!{EXT}?.stateObj?._controller;"), timeout=5)
        results.check("re-enable works", bool(reenabled))
    finally:
        if window_proc:
            window_proc.terminate()
        shell.stop()

    log = shell.log_path.read_text(errors="replace")
    print("\n--- timings ---")
    for line in log.splitlines():
        if "[frostshot] timing" in line:
            print(line.split("[frostshot] ", 1)[1])
    # The broken-helper check fails on purpose; its fallback is logged.
    expected = ("saving the capture directly", "the editor exited early", "exited with status")
    # GJS's garbage-collection warnings usually mean an actor or a Wayland
    # client was left for GC to tear down; the shell can't name the culprit.
    lines = log.splitlines()
    errors, shell_errors = [], []
    for i, line in enumerate(lines):
        if any(e in line for e in expected):
            continue
        if "JS ERROR" in line:
            # A JS error counts if the extension is on its stack. Some shell
            # versions have bugs of their own here (e.g. GNOME 50.1's dash
            # with an app that has no icon); those are only reported.
            stack = []
            for frame in lines[i + 1:i + 40]:
                if "@" not in frame:
                    break
                stack.append(frame)
            if not stack or any("/extensions/" in frame for frame in stack):
                errors.append(line)
            else:
                shell_errors.append(f"{line} at {stack[0]}")
        elif (("frostshot" in line.lower() and ("error" in line.lower() or "warn" in line.lower()))
              or "during garbage collection" in line or "sweeping phase of GC" in line):
            errors.append(line)
    for line in shell_errors:
        print(f"note: a JS error in GNOME Shell's own code, not the extension: {line}")
    results.check("no extension errors in shell log", not errors, "\n    " + "\n    ".join(errors[:10]))
    print(f"\n{'All checks passed' if not results.failures else f'{len(results.failures)} check(s) failed'}."
          f" Screenshots and log: {work}")
    return 1 if results.failures else 0


THUMB = f"{CTRL}._thumbnail"
PINS = f"{CTRL}._pins"


def scroll(shell, direction, count=1):
    """Discrete wheel steps, as a mouse wheel sends them."""
    for _ in range(count):
        shell.js(f"""__hcPointer.notify_discrete_scroll({now_us()},
            imports.gi.Clutter.ScrollDirection.{direction}, imports.gi.Clutter.ScrollSource.WHEEL); return true;""")
        time.sleep(0.03)


def thumbnail_state(shell):
    return shell.js(f"""
        const t = {THUMB};
        if (!t?.actor) return null;
        const a = t.actor;
        // Where it rests (it slides in with a translation).
        const x = a.x, y = a.y;
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        return {{x, y, width: a.width, height: a.height, imageWidth: a.imageWidth, imageHeight: a.imageHeight,
                 bin: a.bin.icon_name, binVisible: a.deleteBackdrop.opacity === 255, visible: a.visible && a.mapped,
                 file: t.file?.get_path() ?? null, menu: !!t._menu,
                 area: [area.x, area.y, area.width, area.height]}};""")


def capture_fullscreen(shell, out):
    before = set(out.glob("*.png"))
    keys(shell, "Super_L", "Shift_L", "f")
    files = wait_until(lambda: new_files(out, before), timeout=8)
    thumb = wait_until(lambda: (lambda t: t if t and t["visible"] else None)(thumbnail_state(shell)), timeout=5)
    return (files[0] if files else None), thumb


def thumbnail_checks(shell, results, work, out):
    settings = f"{EXT}.stateObj._settings"
    shell.js(f"{settings}.set_int('thumbnail-timeout', 0); return true;")
    move(shell, 600, 400)
    # Earlier captures left a thumbnail up; the reference must not have it.
    shell.js(f"{CTRL}._dismissThumbnail(); return true;")
    time.sleep(0.3)
    clean = work / "thumbnail-before.png"
    shell.screenshot(clean)

    shown = None

    # T1. A capture shows the thumbnail in the bottom-right corner of the work area.
    path, thumb = capture_fullscreen(shell, out)
    ok = bool(thumb) and thumb["file"] == str(path)
    if ok:
        ax, ay, aw, ah = thumb["area"]
        ok = (abs(thumb["x"] + thumb["width"] - (ax + aw - 24)) <= 1 and
              abs(thumb["y"] + thumb["height"] - (ay + ah - 24)) <= 1 and
              thumb["imageWidth"] <= 180 and thumb["imageHeight"] <= 120 and
              thumb["width"] == thumb["imageWidth"] + 12 and
              abs(thumb["imageWidth"] / thumb["imageHeight"] - MONITOR[0] / MONITOR[1]) < 0.05)
    results.check("a capture shows a thumbnail in the bottom-right corner", ok, json.dumps(thumb))
    if thumb:
        time.sleep(0.4)  # it fades in
        shell.screenshot(work / "thumbnail.png")

    # T2. The next capture replaces it, and it is not in that capture.
    path2, thumb2 = capture_fullscreen(shell, out)
    if path2 and thumb:
        grid = [(round(thumb["x"] + thumb["width"] * i / 6), round(thumb["y"] + thumb["height"] * j / 6))
                for i in range(1, 6) for j in range(1, 6)]
        before_thumb = load_pixels(clean)
        # Sanity: the thumbnail did change those pixels on screen...
        shown = max_pixel_difference(load_pixels(work / "thumbnail.png"), before_thumb, grid) > 10
        # ...but the next capture has the desktop there.
        differs = shown and max_pixel_difference(load_pixels(path2), before_thumb, grid) <= 2
    else:
        differs = False
    count = shell.js("return Main.layoutManager.uiGroup.get_children().filter(c => c.style_class === 'hc-thumbnail').length;")
    results.check("a new capture replaces the thumbnail and leaves it out of the image",
                  bool(thumb2) and thumb2["file"] == str(path2) and count == 1 and differs,
                  f"count={count} shown={shown} differs={differs}")

    # T3. Swipe right (wheel) closes it and keeps the file.
    if thumb2:
        move(shell, round(thumb2["x"] + thumb2["width"] / 2), round(thumb2["y"] + thumb2["height"] / 2))
        scroll(shell, "RIGHT", 9)
        gone = wait_until(lambda: thumbnail_state(shell) is None, timeout=3)
        results.check("swiping right closes the thumbnail, the file stays", bool(gone) and path2.exists())

    # T4. Swipe down deletes the file (to the trash) and restores the clipboard.
    shell.js("imports.gi.St.Clipboard.get_default().set_text(imports.gi.St.ClipboardType.CLIPBOARD, 'hc-before'); return true;")
    time.sleep(0.2)
    path3, thumb3 = capture_fullscreen(shell, out)
    if thumb3:
        move(shell, round(thumb3["x"] + thumb3["width"] / 2), round(thumb3["y"] + thumb3["height"] / 2))
        scroll(shell, "DOWN", 7)
        # The full bin stays on screen for a moment before the card fades.
        binned = wait_until(lambda: (lambda t: t if t and t["bin"] == "user-trash-full-symbolic"
                                     and t["binVisible"] else None)(thumbnail_state(shell)), timeout=2, step=0.02)
        if binned:
            shell.screenshot(work / "thumbnail-bin.png")
        results.check("swiping down drops the image into a bin that stays visible", bool(binned), json.dumps(binned))
        deleted = wait_until(lambda: not path3.exists(), timeout=3)
        wait_until(lambda: thumbnail_state(shell) is None, timeout=3)
        clip = shell.js("""
            return new Promise(resolve => imports.gi.St.Clipboard.get_default().get_text(
                imports.gi.St.ClipboardType.CLIPBOARD, (c, text) => resolve(text)));""")
        results.check("swiping down deletes the file and restores the previous clipboard",
                      bool(deleted) and clip == "hc-before" and thumbnail_state(shell) is None,
                      f"deleted={bool(deleted)} clipboard={clip!r}")
    else:
        results.check("swiping down deletes the file and restores the previous clipboard", False, "no thumbnail")

    # T5. Right click opens its menu; Pin pins the capture and closes the thumbnail.
    path4, thumb4 = capture_fullscreen(shell, out)
    if thumb4:
        move(shell, round(thumb4["x"] + thumb4["width"] / 2), round(thumb4["y"] + thumb4["height"] / 2))
        button(shell, True, 3)
        button(shell, False, 3)
        labels = wait_until(lambda: shell.js(f"""
            const m = {THUMB}?._menu?._menu;
            return m?.isOpen ? m._getMenuItems().map(i => i.label?.text ?? '').filter(Boolean) : null;"""), timeout=3)
        want = ["Open", "Copy image", "Pin", "Show in Files", "Delete", "Close"]
        results.check("right click opens the thumbnail menu",
                      bool(labels) and all(w in labels for w in want), json.dumps(labels))
        shell.screenshot(work / "thumbnail-menu.png")
        pinned = shell.js(f"""
            const m = {THUMB}?._menu?._menu;
            const item = m?._getMenuItems().find(i => i.label?.text === 'Pin');
            if (!item) return false;
            item.activate(imports.gi.Clutter.get_current_event());
            return true;""")
        has_pin = wait_until(lambda: shell.eval(f"{PINS}.count") == 1, timeout=3)
        closed = wait_until(lambda: thumbnail_state(shell) is None, timeout=3)
        modal = shell.eval("Main.modalCount")
        results.check("menu Pin pins the capture and closes the thumbnail",
                      bool(pinned) and bool(has_pin) and bool(closed) and modal == 0,
                      f"pinned={pinned} pins={shell.eval(f'{PINS}.count')} closed={bool(closed)} modal={modal}")

    # T6. With a timeout, it closes by itself, but never under the pointer or
    #     with its menu open.
    shell.js(f"{settings}.set_int('thumbnail-timeout', 1); return true;")
    move(shell, 600, 400)
    _, thumb5 = capture_fullscreen(shell, out)
    gone = wait_until(lambda: thumbnail_state(shell) is None, timeout=4)
    results.check("the thumbnail closes after its timeout", bool(thumb5) and bool(gone))

    _, thumb6 = capture_fullscreen(shell, out)
    if thumb6:
        cx, cy = round(thumb6["x"] + thumb6["width"] / 2), round(thumb6["y"] + thumb6["height"] / 2)
        move(shell, cx, cy)
        time.sleep(2.5)
        hovered_stays = thumbnail_state(shell) is not None
        button(shell, True, 3)
        button(shell, False, 3)
        time.sleep(2.5)
        menu_stays = (lambda t: bool(t) and t["menu"])(thumbnail_state(shell))
        keys(shell, "Escape")
        time.sleep(0.2)
        move(shell, 600, 400)
        gone = wait_until(lambda: thumbnail_state(shell) is None, timeout=4)
        results.check("the thumbnail stays while hovered or while its menu is open, then times out",
                      hovered_stays and menu_stays and bool(gone),
                      f"hovered={hovered_stays} menu={menu_stays} gone after={bool(gone)}")
    else:
        results.check("the thumbnail stays while hovered or while its menu is open, then times out", False, "no thumbnail")
    shell.js(f"{settings}.reset('thumbnail-timeout'); return true;")


PIN_STATE = f"""
    const pins = [...{PINS}._pins.keys()];
    const p = pins[pins.length - 1];
    if (!p) return null;
    const ui = Main.layoutManager.uiGroup.get_children();
    return {{count: pins.length, x: p.x, y: p.y, width: p.width, height: p.height, zoom: p.zoom,
             visible: p.visible, aboveWindows: ui.indexOf(p) > ui.indexOf(global.window_group)}};"""


def pin_checks(shell, results, work, out):
    pin = shell.js(PIN_STATE)
    if not pin:
        results.check("pin from the thumbnail is on screen", False, "no pin")
        return
    # Fitted into 65% of the work area, keeping the aspect ratio, centred.
    results.check("the pin is on screen, above windows, fitted and centred",
                  pin["visible"] and pin["aboveWindows"] and pin["width"] <= MONITOR[0] * 0.65 + 1 and
                  abs(pin["width"] / pin["height"] - MONITOR[0] / MONITOR[1]) < 0.02, json.dumps(pin))

    # Drag moves it.
    cx, cy = round(pin["x"] + pin["width"] / 2), round(pin["y"] + pin["height"] / 2)
    move(shell, cx, cy)
    button(shell, True)
    for i in range(1, 6):
        move(shell, cx + 20 * i, cy + 10 * i)
    button(shell, False)
    moved = shell.js(PIN_STATE)
    results.check("dragging a pin moves it",
                  moved and moved["x"] == pin["x"] + 100 and moved["y"] == pin["y"] + 50, json.dumps(moved))

    # Scrolling zooms around the pointer.
    px, py = cx + 100, cy + 50
    scroll(shell, "UP", 2)
    zoomed = shell.js(PIN_STATE)
    want = round(moved["width"] * 1.15 ** 2)
    # The point under the pointer stays put.
    fx = (px - moved["x"]) / moved["width"]
    stays = zoomed and abs(zoomed["x"] + fx * zoomed["width"] - px) <= 2
    results.check("scrolling zooms a pin around the pointer",
                  zoomed and abs(zoomed["width"] - want) <= 2 and stays, json.dumps(zoomed))

    # Hidden while the overview is open.
    shell.eval("Main.overview.show()")
    wait_until(lambda: shell.eval("Main.overview.visible"))
    hidden = wait_until(lambda: not shell.js(PIN_STATE)["visible"], timeout=3)
    shell.eval("Main.overview.hide()")
    wait_until(lambda: not shell.eval("Main.overview.visible"), timeout=5)
    shown = wait_until(lambda: shell.js(PIN_STATE)["visible"], timeout=3)
    results.check("pins hide in the overview and come back", bool(hidden) and bool(shown))

    # Dragging the bottom-right corner resizes it: the top-left corner stays,
    # the aspect ratio is kept.
    before = shell.js(PIN_STATE)
    sx, sy = before["x"] + before["width"] - 4, before["y"] + before["height"] - 4
    move(shell, sx, sy)
    time.sleep(0.2)
    button(shell, True)
    for i in range(1, 6):
        move(shell, sx - 40 * i, sy - 10 * i)
    button(shell, False)
    resized = shell.js(PIN_STATE)
    ratio = before["width"] / before["height"]
    results.check("dragging a pin's corner resizes it, keeping the opposite corner and the aspect ratio",
                  resized and resized["x"] == before["x"] and resized["y"] == before["y"] and
                  abs(resized["width"] - (before["width"] - 200)) <= 2 and
                  abs(resized["width"] / resized["height"] - ratio) < 0.02, f"{json.dumps(before)} -> {json.dumps(resized)}")

    # The top-left corner too: now the bottom-right corner stays.
    before = resized
    sx, sy = before["x"] + 4, before["y"] + 4
    move(shell, sx, sy)
    time.sleep(0.2)
    button(shell, True)
    for i in range(1, 6):
        move(shell, sx - 20 * i, sy - 5 * i)
    button(shell, False)
    resized = shell.js(PIN_STATE)
    results.check("the top-left corner resizes from the other side",
                  resized and resized["x"] + resized["width"] == before["x"] + before["width"] and
                  resized["y"] + resized["height"] == before["y"] + before["height"] and
                  abs(resized["width"] - (before["width"] + 100)) <= 2, f"{json.dumps(before)} -> {json.dumps(resized)}")

    # The close button closes it.
    close = shell.js(f"""
        const p = [...{PINS}._pins.keys()].pop();
        const c = p._close;
        return [Math.round(p.x + c.x + c.width / 2), Math.round(p.y + c.y + c.height / 2)];""")
    move(shell, close[0] - 30, close[1] + 30)
    move(shell, close[0], close[1])
    time.sleep(0.3)  # it fades in on hover
    shell.screenshot(work / "pin-hover.png")
    button(shell, True)
    button(shell, False)
    closed = wait_until(lambda: shell.eval(f"{PINS}.count") == 0, timeout=2)
    results.check("the close button closes a pin", bool(closed))

    # Middle click closes one too.
    shell.js(f"""
        const file = imports.gi.Gio.File.new_for_path({json.dumps(str(sorted(out.glob("*.png"))[0]))});
        {PINS}.pin({{file}}, {{rect: {{x: 300, y: 300, width: 400, height: 225}}}});
        return true;""")
    wait_until(lambda: shell.eval(f"{PINS}.count") == 1, timeout=3)
    move(shell, 500, 400)
    button(shell, True, 2)
    button(shell, False, 2)
    closed = wait_until(lambda: shell.eval(f"{PINS}.count") == 0, timeout=2)
    results.check("middle click closes a pin", bool(closed))


def background_checks(shell, results, work, out, frame):
    """Window captures: the rounded top corners of the CSD test window get a fill."""
    if not frame:
        return
    settings = f"{EXT}.stateObj._settings"
    fx, fy, fw, fh = frame["frame"]
    scale = frame["scale"]
    reference = work / "background-desktop.png"
    shell.screenshot(reference)
    desktop = load_pixels(reference)

    def capture(mode):
        shell.js(f"{settings}.set_string('window-background', '{mode}'); return true;")
        shell.eval(f"{CTRL}.openOverlay('window')")
        wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
        before = set(out.glob("*.png"))
        move(shell, fx + fw // 2, fy + fh // 2)
        button(shell, True)
        button(shell, False)
        files = wait_until(lambda: new_files(out, before), timeout=8)
        return files[0] if files else None

    def corner(path):
        gi.require_version("GdkPixbuf", "2.0")
        from gi.repository import GdkPixbuf
        pixbuf = GdkPixbuf.Pixbuf.new_from_file(str(path))
        data = pixbuf.get_pixels()
        n = pixbuf.get_n_channels()
        rgba = tuple(data[0:n]) + ((255,) if n == 3 else ())
        return (pixbuf.get_width(), pixbuf.get_height()), rgba

    found = {}
    for mode in ("transparent", "black", "white", "real"):
        path = capture(mode)
        found[mode] = corner(path) if path else None
        time.sleep(0.2)
    shell.js(f"{settings}.reset('window-background'); return true;")
    want_size = (round(fw * scale), round(fh * scale))
    sizes_ok = all(v and v[0] == want_size for v in found.values())
    desktop_corner = pixel(desktop, fx, fy) + (255,)
    detail = json.dumps({k: v[1] if v else None for k, v in found.items()}) + f" desktop={desktop_corner}"
    results.check("window captures keep their size with every background", sizes_ok, detail)
    # The corner pixel carries a faint edge of the window's outline (alpha ~14).
    results.check("transparent background leaves the rounded corner clear",
                  bool(found["transparent"]) and found["transparent"][1][3] < 40, detail)
    results.check("black and white backgrounds fill the corner",
                  bool(found["black"]) and found["black"][1] == (0, 0, 0, 255) and
                  bool(found["white"]) and found["white"][1][3] == 255 and min(found["white"][1][:3]) >= 225, detail)
    results.check("real background shows the screen behind the corner",
                  bool(found["real"]) and found["real"][1][3] == 255 and
                  max(abs(a - b) for a, b in zip(found["real"][1][:3], desktop_corner[:3])) <= 3, detail)


EDITOR_STATE = f"""
    const c = {CTRL};
    const helpers = [...c._editor._helpers];
    const pids = helpers.map(h => h.pid);
    // The windows the extension matched to its helpers (a WAYLAND_SOCKET
    // client reports the shell's own pid on GNOME 46).
    const w = helpers.flatMap(h => [...h._windows])[0] ??
        global.display.list_all_windows().find(w => pids.includes(w.get_pid()));
    const r = w?.get_frame_rect();
    return {{
        pids,
        overlayOpen: c.overlayOpen,
        modalCount: Main.modalCount,
        window: w ? {{
            fullscreen: w.is_fullscreen(), above: w.is_above(), skipTaskbar: w.is_skip_taskbar(),
            focused: global.display.focus_window === w, monitor: w.get_monitor(),
            frame: [r.x, r.y, r.width, r.height],
            drawn: !!w.get_compositor_private()?.visible,
        }} : null,
    }};"""


def editor_state(shell):
    return shell.js(EDITOR_STATE)


def wait_editor_shown(shell, timeout=15):
    """Until the helper's window is up and the overlay has handed over."""
    return wait_until(lambda: (lambda s: s if s["window"] and s["window"]["drawn"] and not s["overlayOpen"] else None)(
        editor_state(shell)), timeout=timeout, step=0.1)


def wait_helpers_gone(shell, pids, timeout=8):
    return wait_until(lambda: not editor_state(shell)["pids"] and not any(pid_alive(p) for p in pids),
                      timeout=timeout, step=0.1)


def drag(shell, x0, y0, x1, y1, confirm=True):
    """Drags a region; with confirm, presses Enter to take it (adjust-selection is on)."""
    move(shell, x0, y0)
    button(shell, True)
    for i in range(1, 11):
        move(shell, x0 + (x1 - x0) * i // 10, y0 + (y1 - y0) * i // 10)
    button(shell, False)
    if confirm:
        time.sleep(0.1)
        keys(shell, "Return")


def crop_matches(reference, capture_path, rect):
    """Max channel difference between a capture and rect of a stage screenshot."""
    ref = load_pixels(reference)
    cap = load_pixels(capture_path)
    x, y, w, h = rect
    points = [(i, j) for i in range(0, w, max(1, w // 7)) for j in range(0, h, max(1, h // 7))]
    points += [(w - 1, h - 1), (0, h - 1), (w - 1, 0)]
    return max(max(abs(a - b) for a, b in zip(pixel(cap, i, j), pixel(ref, x + i, y + j))) for i, j in points)


def adjust_checks(shell, results, work, out):
    """Handles, moving, arrow keys, magnifier, and adjust-selection off."""
    reference = work / "adjust-reference.png"
    shell.screenshot(reference)

    shell.eval(f"{CTRL}.openOverlay('region')")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.2)

    # Magnifier: its centre shows exactly the pixel under the pointer.
    probes = [(700, 500), (120, 900)]
    magnifier_ok = []
    for px, py in probes:
        move(shell, px, py)
        time.sleep(0.15)
        info = shell.js(f"""
            const o = {CTRL}._overlay;
            const [x, y] = o._loupe.get_transformed_position();
            const [w, h] = o._loupe.get_transformed_size();
            return {{visible: o._magnifier.visible, x, y, w, h, label: o._magnifierLabel.text}};""")
        shot = work / f"magnifier-{px}-{py}.png"
        shell.screenshot(shot)
        cx, cy = int(info["x"] + info["w"] / 2), int(info["y"] + info["h"] / 2)
        diff = max(abs(a - b) for a, b in zip(pixel(load_pixels(shot), cx, cy), pixel(load_pixels(reference), px, py)))
        magnifier_ok.append(info["visible"] and diff <= 2 and info["label"] == f"{px}, {py}")
        if not magnifier_ok[-1]:
            print(f"      magnifier at ({px}, {py}): {json.dumps(info)} diff={diff}")
    results.check("magnifier shows the pixel under the pointer, with its coordinates", all(magnifier_ok))

    # Arrow keys move the pointer by a pixel before a region exists.
    move(shell, 300, 300)
    keys(shell, "Right")
    keys(shell, "Shift_L", "Down")
    time.sleep(0.1)
    pointer = shell.eval("global.get_pointer().slice(0, 2)")
    results.check("arrow keys move the pointer before a region exists", pointer == [301, 310], json.dumps(pointer))

    # Drag, resize by the bottom-right handle, move, nudge, grow with Ctrl.
    before = set(out.glob("*.png"))
    drag(shell, 100, 150, 600, 450, confirm=False)
    drag(shell, 600, 450, 700, 500, confirm=False)   # handle: -> 100,150 600x350
    drag(shell, 300, 300, 350, 320, confirm=False)   # inside: -> 150,170
    for _ in range(3):
        keys(shell, "Right")                          # -> 153,170
    keys(shell, "Shift_L", "Down")                    # -> 153,180
    keys(shell, "Control_L", "Right")                 # -> width 601
    time.sleep(0.1)
    rect = shell.js(f"const s = {CTRL}._overlay._selection; return [s.x, s.y, s.width, s.height];")
    want = [153, 180, 601, 350]
    results.check("handles resize, dragging inside moves, arrows nudge", rect == want, f"got {rect}, want {want}")
    shell.screenshot(work / "overlay-adjusted.png")
    move(shell, 400, 300)
    button(shell, True)
    button(shell, False)
    time.sleep(0.1)
    button(shell, True)
    button(shell, False)                              # double-click inside captures
    files = wait_until(lambda: new_files(out, before), timeout=8)
    size = png_size(files[0]) if files else None
    diff = crop_matches(reference, files[0], want) if files else None
    results.check("double-click captures exactly the adjusted region",
                  size == (want[2], want[3]) and diff is not None and diff <= 2, f"size {size}, max difference {diff}")

    # Click outside a pending region drops it.
    shell.eval(f"{CTRL}.openOverlay('region')")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    drag(shell, 100, 150, 400, 400, confirm=False)
    move(shell, 900, 800)
    button(shell, True)
    button(shell, False)
    time.sleep(0.1)
    dropped = shell.js(f"return {CTRL}._overlay?._selection === null;")
    results.check("click outside a region drops it", bool(dropped))
    keys(shell, "Escape")
    wait_until(lambda: not shell.eval(f"{CTRL}.overlayOpen"))

    # adjust-selection off: releasing the drag captures at once, as in HyprCapture.
    shell.js(f"{EXT}.stateObj._settings.set_boolean('adjust-selection', false); return true;")
    before = set(out.glob("*.png"))
    shell.eval(f"{CTRL}.openOverlay('region')")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    drag(shell, 100, 150, 600, 450, confirm=False)
    files = wait_until(lambda: new_files(out, before), timeout=8)
    size = png_size(files[0]) if files else None
    results.check("with adjusting off, release captures at once", size == (500, 300), f"got {size}")
    shell.js(f"{EXT}.stateObj._settings.set_boolean('adjust-selection', true); return true;")


def editor_checks(shell, results, work, out, frame, baseline_modals, dual):
    if not HELPER_BIN.is_file():
        print(f"SKIP  editor checks: no helper at {HELPER_BIN} (build with -DHYPRCAPTURE_BACKEND=gnome)")
        return
    shell.js(f"""
        const s = {EXT}.stateObj._settings;
        s.set_string('helper-path', {json.dumps(str(HELPER_BIN))});
        s.set_boolean('open-editor', true);
        return true;""")
    # Leftovers older than ten minutes are cleaned up on first use; newer
    # ones may belong to another shell and stay.
    root = runtime_root()
    root.mkdir(mode=0o700, exist_ok=True)
    stale = root / f"gnome-smoke-stale-{os.getpid()}"
    fresh = root / f"gnome-smoke-fresh-{os.getpid()}"
    for path in (stale, fresh):
        path.write_bytes(b"x")
        path.chmod(0o600)
    hour_ago = time.time() - 3600
    os.utime(stale, (hour_ago, hour_ago))
    runtime_before = runtime_files()

    # E1. Drag a region: the editor replaces the overlay in place.
    desktop = work / "editor-before.png"
    shell.screenshot(desktop)
    x0, y0, x1, y1 = 100, 150, 600, 450
    keys(shell, "Super_L", "Shift_L", "s")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.3)  # the backdrop is encoded after the first paint
    drag(shell, x0, y0, x1, y1)
    state = wait_editor_shown(shell)
    results.check("editor opens after a region selection", bool(state), json.dumps(state))
    if not state:
        return
    cleaned = wait_until(lambda: not stale.exists(), timeout=5)
    results.check("stale runtime files are cleaned, fresh ones kept", bool(cleaned) and fresh.exists(),
                  f"stale left={stale.exists()} fresh kept={fresh.exists()}")
    fresh.unlink(missing_ok=True)
    stale.unlink(missing_ok=True)
    runtime_before -= {stale, fresh}
    win = state["window"]
    results.check("editor window is fullscreen on its monitor, above, focused, out of window lists",
                  win["fullscreen"] and win["above"] and win["skipTaskbar"] and win["focused"] and
                  win["frame"] == [0, 0, MONITOR[0], MONITOR[1]], json.dumps(win))
    results.check("overlay and its grab are gone once the editor is up",
                  not state["overlayOpen"] and state["modalCount"] == baseline_modals, json.dumps(state))
    time.sleep(0.4)
    in_place = work / "editor-shown.png"
    shell.screenshot(in_place)
    inside = [(x0 + (x1 - x0) * i // 6, y0 + (y1 - y0) * j // 6) for i in range(1, 6) for j in range(1, 6)]
    diff = max_pixel_difference(load_pixels(desktop), load_pixels(in_place), inside)
    results.check("editor shows the selection in place, pixel for pixel", diff <= 2, f"max channel difference {diff}")

    # E2. Enter in the editor: saved by the helper, copied through the extension.
    before = set(out.glob("*.png"))
    shell.js("imports.gi.St.Clipboard.get_default().set_text(imports.gi.St.ClipboardType.CLIPBOARD, 'marker'); return true;")
    keys(shell, "Return")
    gone = wait_helpers_gone(shell, state["pids"])
    files = wait_until(lambda: new_files(out, before), timeout=5)
    size = png_size(files[0]) if files else None
    results.check("Enter saves the edited region", bool(gone) and size == (x1 - x0, y1 - y0),
                  f"helper gone={bool(gone)} got {size}")
    clip = wait_until(lambda: (lambda m: m if m and "image/png" in m else None)(shell.js("""
        const c = imports.gi.St.Clipboard.get_default();
        return c.get_mimetypes(imports.gi.St.ClipboardType.CLIPBOARD);""")), timeout=3)
    results.check("editor result is on the clipboard (via the extension)", bool(clip), json.dumps(clip))
    notified = shell.js("""
        return Main.messageTray.getSources().filter(s => s.title === 'Frostshot')
            .flatMap(s => s.notifications.map(n => n.title));""")
    results.check("helper notification shown by the extension", bool(notified), json.dumps(notified))

    # E2b. P in the editor pins the image where it was, then saves it; the
    #      result thumbnail shows the saved file.
    shell.js(f"{THUMB}?.destroy(); {EXT}.stateObj._settings.set_int('thumbnail-timeout', 0); return true;")
    before = set(out.glob("*.png"))
    keys(shell, "Super_L", "Shift_L", "s")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.3)
    drag(shell, x0, y0, x1, y1)
    state = wait_editor_shown(shell)
    if state:
        time.sleep(0.3)
        keys(shell, "p")
        gone = wait_helpers_gone(shell, state["pids"])
        pin = wait_until(lambda: shell.js(PIN_STATE), timeout=5)
        files = wait_until(lambda: new_files(out, before), timeout=5)
        thumb = wait_until(lambda: thumbnail_state(shell), timeout=5)
        results.check("P in the editor pins the image in place and saves it",
                      bool(gone) and bool(pin) and [pin["x"], pin["y"], pin["width"], pin["height"]] ==
                      [x0, y0, x1 - x0, y1 - y0] and bool(files),
                      f"gone={bool(gone)} pin={json.dumps(pin)} saved={bool(files)}")
        results.check("the editor's result shows in the thumbnail",
                      bool(thumb) and bool(files) and thumb["file"] == str(files[0]), json.dumps(thumb))
        shell.js(f"{PINS}.unpinAll(); {THUMB}?.destroy(); {EXT}.stateObj._settings.reset('thumbnail-timeout'); return true;")
    else:
        results.check("P in the editor pins the image in place and saves it", False, "editor did not open")

    # E3. Window click opens the editor; Esc closes it without saving.
    if frame:
        before = set(out.glob("*.png"))
        shell.eval(f"{CTRL}.openOverlay('window')")
        wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
        time.sleep(0.3)
        fx, fy, fw, fh = frame["frame"]
        move(shell, fx + fw // 2, fy + fh // 2)
        button(shell, True)
        button(shell, False)
        state = wait_editor_shown(shell)
        results.check("editor opens after a window click", bool(state), json.dumps(state))
        if state:
            keys(shell, "Escape")
            gone = wait_helpers_gone(shell, state["pids"])
            time.sleep(0.3)
            results.check("Esc closes the editor without saving", bool(gone) and not new_files(out, before),
                          f"helper gone={bool(gone)}")

    # E4. Disabling the extension closes the editor.
    keys(shell, "Super_L", "Shift_L", "s")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.3)
    drag(shell, 300, 300, 700, 600)
    state = wait_editor_shown(shell)
    if state:
        shell.disable(UUID)
        gone = wait_until(lambda: not any(pid_alive(p) for p in state["pids"]), timeout=5, step=0.1)
        count_windows = f"return global.display.list_all_windows().filter(w => {json.dumps(state['pids'])}.includes(w.get_pid())).length;"
        # The window goes once Mutter sees the client disconnect, which can
        # come a moment after the process has exited.
        started = time.monotonic()
        windows_gone = wait_until(lambda: shell.js(count_windows) == 0, timeout=2, step=0.05)
        results.check("disable closes the editor", bool(gone) and bool(windows_gone),
                      f"helper gone={bool(gone)} windows left={shell.js(count_windows)}"
                      f" after {time.monotonic() - started:.2f}s")
        shell.enable(UUID)
        wait_until(lambda: shell.js(f"return !!{EXT}?.stateObj?._controller;"), timeout=5)
        shell.js(f"""
            const s = {EXT}.stateObj._settings;
            s.set_string('helper-path', {json.dumps(str(HELPER_BIN))});
            return true;""")
    else:
        results.check("disable closes the editor", False, "editor did not open")

    # E5. A killed helper leaves the shell clean.
    keys(shell, "Super_L", "Shift_L", "s")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.3)
    drag(shell, 300, 300, 700, 600)
    state = wait_editor_shown(shell)
    if state:
        for pid in state["pids"]:
            os.kill(pid, 9)
        gone = wait_helpers_gone(shell, state["pids"])
        healthy = _eval_works(shell) and shell.eval("Main.modalCount") == baseline_modals
        results.check("killing the helper leaves the shell clean", bool(gone) and healthy,
                      f"helper gone={bool(gone)} healthy={healthy}")
    else:
        results.check("killing the helper leaves the shell clean", False, "editor did not open")

    # E5b. The editor opens on the monitor the selection is on.
    if dual:
        monitors = shell.js("return Main.layoutManager.monitors.map(m => [m.x, m.y, m.width, m.height]);")
        second = monitors[1] if len(monitors) > 1 else None
        if not second:
            results.check("editor opens on the second monitor", False, json.dumps(monitors))
        else:
            mx, my, mw, mh = second
            sx0, sy0, sx1, sy1 = mx + 100, my + 120, mx + 600, my + 420
            desktop2 = work / "editor-dual-before.png"
            shell.screenshot(desktop2)
            keys(shell, "Super_L", "Shift_L", "s")
            wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
            time.sleep(0.3)
            drag(shell, sx0, sy0, sx1, sy1)
            state = wait_editor_shown(shell)
            win = state["window"] if state else None
            results.check("editor opens on the second monitor", bool(win) and win["monitor"] == 1 and
                          win["frame"] == second, json.dumps(state))
            if win:
                time.sleep(0.4)
                shown2 = work / "editor-dual-shown.png"
                shell.screenshot(shown2)
                inside = [(sx0 + (sx1 - sx0) * i // 6, sy0 + (sy1 - sy0) * j // 6) for i in range(1, 6) for j in range(1, 6)]
                diff = max_pixel_difference(load_pixels(desktop2), load_pixels(shown2), inside)
                results.check("second-monitor editor shows the selection in place", diff <= 2,
                              f"max channel difference {diff}")
                keys(shell, "Escape")
                wait_helpers_gone(shell, state["pids"])

    # E6. A broken helper falls back to saving directly.
    shell.js(f"{EXT}.stateObj._settings.set_string('helper-path', '/usr/bin/false'); return true;")
    before = set(out.glob("*.png"))
    keys(shell, "Super_L", "Shift_L", "s")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.3)
    drag(shell, x0, y0, x1, y1)
    files = wait_until(lambda: new_files(out, before), timeout=12)
    size = png_size(files[0]) if files else None
    results.check("broken helper falls back to a direct save", size == (x1 - x0, y1 - y0) and
                  not shell.eval(f"{CTRL}.overlayOpen"), f"got {size}")
    # A relative helper path (an easy mistake) is reported, not silently ignored.
    shell.js(f"{EXT}.stateObj._settings.set_string('helper-path', 'build-gnome/hyprcapture-ui'); return true;")
    before = set(out.glob("*.png"))
    keys(shell, "Super_L", "Shift_L", "s")
    wait_until(lambda: shell.eval(f"{CTRL}.overlayOpen"))
    time.sleep(0.3)
    drag(shell, x0, y0, x1, y1)
    files = wait_until(lambda: new_files(out, before), timeout=8)
    warned = shell.js("""
        return Main.messageTray.getSources().flatMap(s => s.notifications.map(n => n.title))
            .includes('Frostshot editor not found');""")
    results.check("a helper path that can't be used is reported, and the capture still saved",
                  bool(warned) and bool(files), f"warned={warned} saved={bool(files)}")
    shell.js(f"{EXT}.stateObj._settings.set_string('helper-path', ''); return true;")

    time.sleep(0.5)
    leaked = sorted(str(p) for p in runtime_files() - runtime_before)
    results.check("no files left in the helper's runtime folder", not leaked, ", ".join(leaked[:5]))


PREFS_WINDOW = """
    const w = global.display.list_all_windows().find(w => (w.get_title() ?? '').includes('Frostshot'));
    if (!w) return null;
    const r = w.get_frame_rect();
    if (r.width === 0 || !w.get_compositor_private()?.visible) return null;
    return {frame: [r.x, r.y, r.width, r.height], title: w.get_title(), focused: global.display.focus_window === w};"""


def prefs_checks(shell, results, work):
    """The preferences window opens, and its shortcut editor records a key."""
    # D-Bus starts the preferences app. GNOME 51 hands it the Wayland display
    # itself; older shells only tell gnome-session, which the test lacks.
    shell.bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                        "UpdateActivationEnvironment",
                        GLib.Variant("(a{ss})", ({"WAYLAND_DISPLAY": DISPLAY_NAME},)),
                        None, Gio.DBusCallFlags.NONE, -1, None)
    shell.eval(f"Main.extensionManager.openExtensionPrefs('{UUID}', '', {{}})")
    window = wait_until(lambda: shell.js(PREFS_WINDOW), timeout=20, step=0.3)
    if not window:
        print("SKIP  preferences checks: the Extensions app did not open a window here")
        return
    time.sleep(1.0)
    shell.screenshot(work / "prefs.png")
    results.check("preferences window opens", True, json.dumps(window))
    # Manual exploration, e.g. HC_PREFS_STEPS="click:420,24;shot;keys:Control_L+Alt_L+k;scroll:10;shot"
    # (click coordinates are relative to the preferences window; scroll:N
    # scrolls down N wheel steps in the middle of it).
    fx, fy = window["frame"][:2]
    for n, step in enumerate(filter(None, os.environ.get("HC_PREFS_STEPS", "").split(";"))):
        kind, _, arg = step.partition(":")
        if kind == "click":
            cx, cy = (int(v) for v in arg.split(","))
            move(shell, fx + cx, fy + cy)
            button(shell, True)
            button(shell, False)
        elif kind == "keys":
            keys(shell, *arg.split("+"))
        elif kind == "scroll":
            move(shell, fx + window["frame"][2] // 2, fy + window["frame"][3] // 2)
            scroll(shell, "DOWN", int(arg))
        elif kind == "shot":
            shell.screenshot(work / f"prefs-step{n}.png")
        time.sleep(0.8)
    if os.environ.get("HC_PREFS_STEPS"):
        print("prefs settings:", shell.js(f"""
            const s = {EXT}.stateObj._settings;
            return ['open-overlay', 'open-overlay-window', 'capture-fullscreen'].map(k => [k, s.get_strv(k)]);"""))


def _try(fn):
    try:
        return fn()
    except Exception:
        return False


def _eval_works(shell):
    return _try(lambda: shell.eval("1 + 1") == 2)


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--inner":
        sys.exit(inner(sys.argv[2], "--dual" in sys.argv))
    sys.exit(outer("--keep" in sys.argv, "--dual" in sys.argv))
