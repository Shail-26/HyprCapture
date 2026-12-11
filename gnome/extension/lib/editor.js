// Hands a selection to the Qt helper's annotation editor.
//
// While the overlay is open, every monitor of the frozen screen is encoded to
// a PNG in the helper's private runtime folder (PNG encoding runs off the main
// thread). When the user confirms, the selection is encoded too, a small
// session file is written and the helper is started. The overlay stays up
// until the helper's fullscreen window has drawn its first frame, then goes
// away: the editor appears in place, over the same pixels.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {HelperProcess} from './helper.js';
import {findHelper} from './helperPath.js';
import {
    copyFileToClipboard, encodePngToFile, saveToDiskAllowed, screenshotDirectory,
    showNotification
} from './output.js';
import {
    isRuntimeFile, removeQuietly, removeStaleFiles, runtimeDirectory, runtimeFile
} from './runtime.js';
import {info, error as logError} from './log.js';

Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

function monitorForRect(monitors, rect) {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    return monitors.find(m => cx >= m.x && cy >= m.y && cx < m.x + m.width && cy < m.y + m.height) ??
        monitors[0];
}

/**
 * The frozen monitors, being encoded for the helper while the user selects.
 */
class Staging {
    /**
     * @param {string} dir
     * @param {object} snapshot
     * @param {(selection: object) => import('./output.js').CaptureRequest} buildRequest
     */
    constructor(dir, snapshot, buildRequest) {
        this.dir = dir;
        this._files = [];
        /** @type {Map<number, Promise<{file: Gio.File, width: number, height: number}|null>>} */
        this.monitors = new Map();
        for (const monitor of snapshot.monitors) {
            const file = this.newFile('monitor', '.png');
            const request = buildRequest({kind: 'screen', monitor});
            request.cursor = null; // The backdrop never shows the cursor.
            this.monitors.set(monitor.index, encodePngToFile(request, file)
                .then(size => ({file, ...size}))
                .catch(e => {
                    logError(e, `encoding monitor ${monitor.index} for the editor`);
                    return null;
                }));
        }
    }

    newFile(prefix, suffix) {
        const file = runtimeFile(this.dir, prefix, suffix);
        this._files.push(file);
        return file;
    }

    /** Deletes every staged file; safe while encodes are still running. */
    async discard() {
        await Promise.allSettled(this.monitors.values());
        for (const file of this._files)
            removeQuietly(file);
        this._files = [];
    }
}

/**
 * @typedef {object} EditorResult
 * @property {Gio.File|null} file - the saved capture
 * @property {GLib.Bytes|null} copied - the PNG put on the clipboard
 * @property {{mime: string, bytes: GLib.Bytes}|null} previousClipboard
 * @property {number} monitorIndex
 */

export class EditorLauncher {
    /**
     * @param {Gio.Settings} settings
     * @param {object} hooks
     * @param {(result: EditorResult) => void} hooks.onResult - the editor finished a capture
     * @param {(file: Gio.File, rect: object, monitorIndex: number) => Promise} hooks.onPin -
     *   pin an image; the file is deleted once the promise settles
     */
    constructor(settings, {onResult, onPin}) {
        this._settings = settings;
        this._onResult = onResult;
        this._onPin = onPin;
        /** @type {Set<HelperProcess>} */
        this._helpers = new Set();
        this._cleaned = false;
    }

    /** @returns {string|null} helper path when the editor should be used */
    get helperPath() {
        if (!this._settings.get_boolean('open-editor'))
            return null;
        const path = findHelper(this._settings);
        const configured = this._settings.get_string('helper-path').trim();
        if (!path && configured && this._warnedPath !== configured) {
            // Saying nothing here looks like "the editor doesn't exist".
            this._warnedPath = configured;
            showNotification({
                title: 'Frostshot editor not found',
                body: `“${configured}” is not an executable file given as an absolute path. ` +
                    'Captures are saved without the editor. Fix it in the preferences (Editor → Editor program).',
            });
        }
        return path;
    }

    /**
     * Starts encoding the frozen monitors. Call once the overlay is visible.
     *
     * @returns {Staging|null}
     */
    stage(snapshot, buildRequest) {
        if (!this.helperPath)
            return null;
        const dir = runtimeDirectory();
        if (!dir) {
            info('editor disabled: no private runtime folder');
            return null;
        }
        if (!this._cleaned) {
            this._cleaned = true;
            removeStaleFiles(dir);
        }
        return new Staging(dir, snapshot, buildRequest);
    }

    /**
     * Starts the helper on a selection. Resolves once its editor window has
     * drawn its first frame, or rejects; the caller then falls back to
     * saving the capture directly.
     *
     * @param {object} params
     * @param {object} params.snapshot
     * @param {object} params.selection - from the overlay
     * @param {import('./output.js').CaptureRequest} params.request - the selection, rendered
     * @param {Staging} params.staging
     * @param {number} [params.timeoutMs]
     * @returns {Promise<{window: Meta.Window, helper: HelperProcess}>}
     */
    async open({snapshot, selection, request, staging, timeoutMs = 8000}) {
        const helperPath = this.helperPath;
        if (!helperPath)
            throw new Error('helper not available');

        const window = selection.kind === 'window' ? selection.window : null;
        let rect;
        if (window)
            rect = this._settings.get_boolean('remove-window-shadow') ? window.frame : window.buffer;
        else
            rect = selection.kind === 'screen' ? selection.monitor : selection.rect;
        const monitor = monitorForRect(snapshot.monitors, rect);

        const editFile = staging.newFile('edit', '.png');
        await encodePngToFile(request, editFile);
        const backdrop = await staging.monitors.get(monitor.index);
        if (!backdrop)
            throw new Error('the frozen monitor could not be encoded');

        const save = this._settings.get_boolean('save-to-file') && saveToDiskAllowed();
        const template = this._settings.get_string('filename-template') || 'Screenshot from %Y-%m-%d %H-%M-%S';
        const session = {
            monitors: snapshot.monitors.map(m => ({
                name: `monitor-${m.index}`,
                x: m.x,
                y: m.y,
                width: m.width,
                height: m.height,
                scale: m.scale,
                focused: m.index === monitor.index,
                ...m.index === monitor.index
                    ? {png: backdrop.file.get_path(), pngWidth: backdrop.width, pngHeight: backdrop.height}
                    : {},
            })),
            // The helper opens on the monitor under this point.
            cursor: {x: monitor.x + monitor.width / 2, y: monitor.y + monitor.height / 2},
            settings: {
                save,
                saveDir: screenshotDirectory(this._settings).get_path(),
                // strftime in the helper; it keeps the name up to the last dot.
                filenameTemplate: `${template.replaceAll('/', '-')}.png`,
                clipboard: this._settings.get_boolean('copy-to-clipboard'),
                notification: this._settings.get_boolean('show-notification'),
                includeCursor: this._settings.get_boolean('include-cursor'),
            },
            edit: {
                png: editFile.get_path(),
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.max(1, Math.round(rect.width)),
                height: Math.max(1, Math.round(rect.height)),
                // Window images come from the window itself; re-cropping from
                // the frozen monitor would lose covered parts.
                fixed: window !== null,
            },
        };
        const sessionFile = staging.newFile('session', '.json');
        const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(session)));
        await sessionFile.replace_contents_bytes_async(bytes, null, false,
            Gio.FileCreateFlags.PRIVATE, null);

        // What this helper has done so far, for its result thumbnail.
        const state = {monitorIndex: monitor.index, copied: null, previousClipboard: null};
        // One event at a time: "result" must see what "copy" did.
        let queue = Promise.resolve();
        const onEvent = event => {
            queue = queue.then(() => this._onEvent(staging.dir, state, event));
        };
        const helper = new HelperProcess(
            [helperPath, '--gnome-bridge', '--gnome-session', sessionFile.get_path()],
            {monitorIndex: monitor.index, onEvent});
        this._helpers.add(helper);
        helper.exited.then(status => {
            this._helpers.delete(helper);
            if (status !== 0)
                info(`helper ${helper.pid} exited with status ${status}`);
        });

        let timeoutId = 0;
        const timeout = new Promise(resolve => {
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timeoutId = 0;
                resolve(null);
                return GLib.SOURCE_REMOVE;
            });
        });
        const shown = await Promise.race([helper.shown, timeout]);
        if (timeoutId)
            GLib.source_remove(timeoutId);
        if (!shown) {
            helper.quit();
            throw new Error(helper.running ? 'the editor did not appear in time' : 'the editor exited early');
        }
        return {window: shown, helper};
    }

    /** Quits every running helper (disable, screen lock). */
    destroy() {
        for (const helper of this._helpers)
            helper.quit();
        this._helpers.clear();
    }

    async _onEvent(dir, state, event) {
        try {
            switch (event.type) {
            case 'copy': {
                // Only files the helper made for us, in the private folder.
                if (!isRuntimeFile(dir, event.path))
                    return;
                const file = Gio.File.new_for_path(event.path);
                const mime = String(event.mime);
                try {
                    const copied = await copyFileToClipboard(file, mime, {
                        keepPrevious: this._settings.get_boolean('show-thumbnail'),
                    });
                    if (copied && mime === 'image/png') {
                        state.copied = copied.bytes;
                        state.previousClipboard = copied.previous;
                    }
                } finally {
                    removeQuietly(file);
                }
                break;
            }
            case 'notify': {
                const path = regularFile(event.path);
                showNotification({
                    title: String(event.title ?? 'Frostshot'),
                    body: String(event.body ?? ''),
                    file: path ? Gio.File.new_for_path(path) : null,
                });
                break;
            }
            case 'pin': {
                if (!isRuntimeFile(dir, event.path))
                    return;
                const file = Gio.File.new_for_path(event.path);
                const rect = ['x', 'y', 'width', 'height'].every(k => Number.isFinite(event[k])) &&
                    event.width > 0 && event.height > 0
                    ? {x: event.x, y: event.y, width: event.width, height: event.height} : null;
                try {
                    await this._onPin(file, rect, state.monitorIndex);
                } finally {
                    removeQuietly(file);
                }
                break;
            }
            case 'result': {
                const path = regularFile(event.path);
                this._onResult({
                    file: path ? Gio.File.new_for_path(path) : null,
                    copied: state.copied,
                    previousClipboard: state.previousClipboard,
                    monitorIndex: state.monitorIndex,
                });
                break;
            }
            default:
                info(`ignoring helper event "${event.type}"`);
            }
        } catch (e) {
            logError(e, `helper event ${event.type}`);
        }
    }
}

/** @returns {string|null} path, if it names an existing regular file */
function regularFile(path) {
    return typeof path === 'string' && GLib.path_is_absolute(path) &&
        GLib.file_test(path, GLib.FileTest.IS_REGULAR) ? path : null;
}
