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
UUID = "hyprcapture-gnome@local"
HELPER_UUID = "hc-unsafe-mode@test"
MONITOR = (1920, 1080)
SECOND_MONITOR = (1280, 720)
DISPLAY_NAME = "hc-smoke-wayland"


# ---------------------------------------------------------------- outer ----

def outer(keep, dual):
    work = pathlib.Path(tempfile.mkdtemp(prefix="hyprcapture-nested-"))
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
const seat = global.stage.context.get_backend().get_default_seat();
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
    root = pathlib.Path("/dev/shm") / f"hyprcapture-{os.getuid()}"
    if not root.is_dir():
        root = pathlib.Path(tempfile.gettempdir()) / f"hyprcapture-{os.getuid()}"
    return root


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

        editor_checks(shell, results, work, out, frame, baseline_modals, dual)
        prefs_checks(shell, results, work)

        # 8. Disable cleans up; re-enable works.
        children = "Main.layoutManager.screenshotUIGroup.get_children().filter(c => c.name === 'hyprcapture-overlay').length"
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
        if "[hyprcapture] timing" in line:
            print(line.split("[hyprcapture] ", 1)[1])
    # The broken-helper check fails on purpose; its fallback is logged.
    expected = ("saving the capture directly", "the editor exited early", "exited with status")
    errors = [line for line in log.splitlines()
              if (("hyprcapture" in line.lower() and ("error" in line.lower() or "warn" in line.lower()))
                  or "JS ERROR" in line) and not any(e in line for e in expected)]
    results.check("no extension errors in shell log", not errors, "\n    " + "\n    ".join(errors[:10]))
    print(f"\n{'All checks passed' if not results.failures else f'{len(results.failures)} check(s) failed'}."
          f" Screenshots and log: {work}")
    return 1 if results.failures else 0


EDITOR_STATE = f"""
    const c = {CTRL};
    const helpers = [...c._editor._helpers];
    const pids = helpers.map(h => h.pid);
    const w = global.display.list_all_windows().find(w => pids.includes(w.get_pid()));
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
    cleaned = wait_until(lambda: not stale.exists(), timeout=3)
    results.check("stale runtime files are cleaned, fresh ones kept", bool(cleaned) and fresh.exists())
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
        return Main.messageTray.getSources().filter(s => s.title === 'HyprCapture')
            .flatMap(s => s.notifications.map(n => n.title));""")
    results.check("helper notification shown by the extension", bool(notified), json.dumps(notified))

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
        windows_left = shell.js(f"return global.display.list_all_windows().filter(w => {json.dumps(state['pids'])}.includes(w.get_pid())).length;")
        results.check("disable closes the editor", bool(gone) and windows_left == 0,
                      f"helper gone={bool(gone)} windows={windows_left}")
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
            .includes('HyprCapture editor not found');""")
    results.check("a helper path that can't be used is reported, and the capture still saved",
                  bool(warned) and bool(files), f"warned={warned} saved={bool(files)}")
    shell.js(f"{EXT}.stateObj._settings.set_string('helper-path', ''); return true;")

    time.sleep(0.5)
    leaked = sorted(str(p) for p in runtime_files() - runtime_before)
    results.check("no files left in the helper's runtime folder", not leaked, ", ".join(leaked[:5]))


PREFS_WINDOW = """
    const w = global.display.list_all_windows().find(w => (w.get_title() ?? '').includes('HyprCapture'));
    if (!w) return null;
    const r = w.get_frame_rect();
    if (r.width === 0 || !w.get_compositor_private()?.visible) return null;
    return {frame: [r.x, r.y, r.width, r.height], title: w.get_title(), focused: global.display.focus_window === w};"""


def prefs_checks(shell, results, work):
    """The preferences window opens, and its shortcut editor records a key."""
    shell.eval(f"Main.extensionManager.openExtensionPrefs('{UUID}', '', {{}})")
    window = wait_until(lambda: shell.js(PREFS_WINDOW), timeout=20, step=0.3)
    if not window:
        print("SKIP  preferences checks: the Extensions app did not open a window here")
        return
    time.sleep(1.0)
    shell.screenshot(work / "prefs.png")
    results.check("preferences window opens", True, json.dumps(window))
    # Manual exploration, e.g. HC_PREFS_STEPS="click:420,24;shot;keys:Control_L+Alt_L+k;shot"
    # (click coordinates are relative to the preferences window).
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
