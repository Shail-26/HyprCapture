// Runs the Qt helper (hyprcapture-ui) as a Wayland client of the shell.
//
// Meta.WaylandClient gives the helper its own Wayland connection, so the
// extension can tell the helper's windows apart from every other window and
// manage them: no animation, above other windows, out of window lists.
//
// The helper's stdout is a private, one-way event channel (one JSON object
// per line, see src/ui/gnome_bridge.hpp); nobody else can write to it.
// Closing its stdin asks it to quit (the helper treats it as its lock channel).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {hideFromWindowList, spawnWaylandClient} from './compat.js';

Gio._promisify(Gio.Subprocess.prototype, 'wait_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');

const HELPER_NAME = 'hyprcapture-ui';
const MAX_EVENT_BYTES = 64 * 1024;
const QUIT_GRACE_MS = 2000;

function expandHome(path) {
    if (path === '~' || path.startsWith('~/'))
        return GLib.get_home_dir() + path.slice(1);
    return path;
}

/**
 * @param {Gio.Settings} settings
 * @returns {string|null} absolute path of the helper, or null if missing
 */
export function findHelper(settings) {
    const configured = expandHome(settings.get_string('helper-path').trim());
    if (configured) {
        return GLib.path_is_absolute(configured) &&
            GLib.file_test(configured, GLib.FileTest.IS_EXECUTABLE) &&
            !GLib.file_test(configured, GLib.FileTest.IS_DIR) ? configured : null;
    }
    return GLib.find_program_in_path(HELPER_NAME);
}

export class HelperProcess {
    /**
     * @param {string[]} argv - argv[0] is the helper path
     * @param {object} options
     * @param {number} options.monitorIndex - where the helper's window belongs
     * @param {(event: object) => void} options.onEvent - parsed stdout events
     */
    constructor(argv, {monitorIndex, onEvent}) {
        this._monitorIndex = monitorIndex;
        this._onEvent = onEvent;
        this._windows = new Set();
        this._finished = false;
        this._quitTimeoutId = 0;

        let resolveShown;
        this.shown = new Promise(resolve => {
            resolveShown = resolve;
        });
        this._resolveShown = resolveShown;

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
        });
        // Meta.WaylandClient passes WAYLAND_SOCKET; make Qt use it.
        launcher.setenv('QT_QPA_PLATFORM', 'wayland', true);
        launcher.unsetenv('QT_WAYLAND_SHELL_INTEGRATION');

        // Watch before launching: the first window can appear very quickly.
        global.display.connectObject('window-created',
            (display, window) => this._onWindowCreated(window), this);
        try {
            ({client: this._client, process: this._process} = spawnWaylandClient(launcher, argv));
        } catch (e) {
            global.display.disconnectObject(this);
            throw e;
        }
        this.pid = Number(this._process.get_identifier());
        this._stdin = this._process.get_stdin_pipe();

        /** Resolves to the exit status once the helper has exited. */
        this.exited = this._process.wait_async(null)
            .catch(() => {})
            .then(() => {
                const status = this._process.get_if_exited()
                    ? this._process.get_exit_status() : -1;
                this._finish();
                return status;
            });

        this._readEvents(new Gio.DataInputStream({
            base_stream: this._process.get_stdout_pipe(),
            close_base_stream: true,
        }));
    }

    get running() {
        return !this._finished;
    }

    /** Asks the helper to quit; kills it if it hasn't after a grace period. */
    quit() {
        if (this._finished)
            return;
        // Only close, never write: writing to a dead helper's pipe would mean
        // EPIPE (or SIGPIPE) inside the shell.
        try {
            this._stdin?.close(null);
        } catch {}
        this._stdin = null;
        if (!this._quitTimeoutId) {
            this._quitTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUIT_GRACE_MS, () => {
                this._quitTimeoutId = 0;
                if (!this._finished)
                    this._process.force_exit();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _onWindowCreated(window) {
        if (!this._client?.owns_window(window))
            return;
        this._windows.add(window);
        window.connectObject('unmanaged', () => this._windows.delete(window), this);

        const actor = window.get_compositor_private();
        // The helper's window replaces the frozen overlay pixel for pixel:
        // a map animation would show up as a flicker.
        Main.wm.skipNextEffect(actor);
        // GNOME 46 announces the window before stacking it, and raising it
        // then fails; raise it once it is shown.
        if (window.is_hidden())
            window.connectObject('shown', () => window.make_above(), this);
        else
            window.make_above();
        hideFromWindowList(this._client, window);
        if (this._monitorIndex >= 0 && window.get_monitor() !== this._monitorIndex)
            window.move_to_monitor(this._monitorIndex);

        actor.connectObject('first-frame', () => {
            // ...and no close animation either.
            Main.wm.skipNextEffect(actor);
            this._resolveShown(window);
        }, this);
    }

    async _readEvents(stream) {
        try {
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const [line] = await stream.read_line_async(GLib.PRIORITY_DEFAULT, null);
                if (line === null)
                    break;
                if (line.length > MAX_EVENT_BYTES)
                    continue;
                let event;
                try {
                    event = JSON.parse(new TextDecoder().decode(line));
                } catch {
                    continue;
                }
                if (event && typeof event === 'object' && typeof event.type === 'string')
                    this._onEvent(event);
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`[frostshot] helper events: ${e.message}`);
        } finally {
            stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
        }
    }

    _finish() {
        if (this._finished)
            return;
        this._finished = true;
        this._resolveShown(null);
        if (this._quitTimeoutId) {
            GLib.source_remove(this._quitTimeoutId);
            this._quitTimeoutId = 0;
        }
        global.display.disconnectObject(this);
        for (const window of this._windows) {
            window.disconnectObject(this);
            window.get_compositor_private()?.disconnectObject(this);
        }
        this._windows.clear();
        this._client = null;
    }
}
