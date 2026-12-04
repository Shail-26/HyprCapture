// Owns one capture at a time: snapshot -> overlay -> selection -> output.

import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CaptureOverlay} from './overlay.js';
import {EditorLauncher} from './editor.js';
import {deliver} from './output.js';
import {PinManager} from './pins.js';
import {ResultThumbnail} from './thumbnail.js';
import {monitorAt, takeSnapshot} from './snapshot.js';
import {Timings, error as logError, info} from './log.js';

function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
}

/** @returns {number} index of the monitor showing most of the selection */
function selectionMonitor(snapshot, selection) {
    let rect;
    if (selection.kind === 'window')
        rect = selection.window.frame;
    else
        rect = selection.kind === 'screen' ? selection.monitor : selection.rect;
    return monitorAt(snapshot.monitors, rect.x + rect.width / 2, rect.y + rect.height / 2)?.index ?? -1;
}

export class CaptureController {
    /** @param {Gio.Settings} settings */
    constructor(settings) {
        this._settings = settings;
        this._overlay = null;
        this._grab = null;
        this._snapshot = null;
        this._staging = null;
        this._stagingIdleId = 0;
        this._opening = false;
        this._destroyed = false;
        this._thumbnail = null;
        this._pins = new PinManager(settings);
        this._editor = new EditorLauncher(settings, {
            onResult: result => this._onEditorResult(result),
            onPin: (file, rect, monitorIndex) => this._pins.pin({file}, {rect, monitorIndex}),
        });
    }

    get overlayOpen() {
        return this._overlay !== null;
    }

    /** @param {string} mode - fusion, region, window or screen */
    async openOverlay(mode) {
        if (this._overlay || this._opening || this._destroyed || Main.sessionMode.isLocked)
            return;
        this._opening = true;
        // The previous thumbnail must not end up in the frozen screen.
        this._dismissThumbnail();
        const timings = new Timings(this._settings, `overlay(${mode})`);
        let snapshot = null;
        let overlay = null;
        let grab = null;
        try {
            snapshot = await takeSnapshot({timings});
            if (this._destroyed)
                return;

            // Close popup menus before grabbing; they are already in the snapshot.
            Main.layoutManager.emit('system-modal-opened');

            overlay = new CaptureOverlay(snapshot, {
                mode,
                adjustSelection: this._settings.get_boolean('adjust-selection'),
                showMagnifier: this._settings.get_boolean('show-magnifier'),
                onSelect: selection => this._onSelect(selection),
                onCancel: () => this.closeOverlay(),
            });
            const group = Main.layoutManager.screenshotUIGroup;
            group.add_child(overlay);
            group.get_parent().set_child_above_sibling(group, null);
            overlay.present();

            // Same as GNOME 51's GrabHelper: pushModal always returns a grab;
            // a grab revoked straight away means something else took over.
            grab = Main.pushModal(overlay, {actionMode: Shell.ActionMode.POPUP});
            if (grab.is_revoked()) {
                info('overlay not opened: input grab was revoked');
                return;
            }

            this._grab = grab;
            this._overlay = overlay;
            this._snapshot = snapshot;
            // Owned by the controller from here on.
            grab = null;
            overlay = null;
            snapshot = null;

            this._overlay.grab_key_focus();
            timings.mark('shown');

            const windowCount = this._snapshot.windows.length;
            const paintId = global.stage.connect('after-paint', () => {
                global.stage.disconnect(paintId);
                timings.mark('first-paint');
                timings.flush(`windows=${windowCount}`);
                // Encoding reads pixels back on the main thread: start it only
                // once the overlay is on screen.
                this._stagingIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._stagingIdleId = 0;
                    this._startStaging();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            logError(e, 'opening overlay');
        } finally {
            // Anything still set here was not handed over: undo it.
            if (grab)
                Main.popModal(grab);
            overlay?.destroy();
            snapshot?.release();
            this._opening = false;
        }
    }

    /** Captures without the overlay, per the fullscreen-scope setting. */
    async captureFullscreen() {
        if (this._overlay || this._opening || this._destroyed || Main.sessionMode.isLocked)
            return;
        this._dismissThumbnail();
        const timings = new Timings(this._settings, 'fullscreen');
        let snapshot = null;
        try {
            snapshot = await takeSnapshot({includeWindows: false, timings});
            let selection;
            if (this._settings.get_string('fullscreen-scope') === 'all') {
                selection = {kind: 'region', rect: {x: 0, y: 0, width: snapshot.stageWidth, height: snapshot.stageHeight}};
            } else {
                const [x, y] = global.get_pointer();
                selection = {kind: 'screen', monitor: monitorAt(snapshot.monitors, x, y)};
            }
            await this._deliver(snapshot, selection, timings);
        } catch (e) {
            logError(e, 'full-screen capture');
        } finally {
            snapshot?.release();
        }
    }

    _startStaging() {
        const snapshot = this._snapshot;
        if (!snapshot || this._staging)
            return;
        try {
            this._staging = this._editor.stage(snapshot,
                selection => this.buildRequest(snapshot, selection));
        } catch (e) {
            logError(e, 'preparing the editor');
        }
    }

    closeOverlay({releaseSnapshot = true} = {}) {
        if (this._stagingIdleId) {
            GLib.source_remove(this._stagingIdleId);
            this._stagingIdleId = 0;
        }
        this._staging?.discard();
        this._staging = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._overlay?.destroy();
        this._overlay = null;
        if (releaseSnapshot)
            this._snapshot?.release();
        this._snapshot = null;
    }

    destroy() {
        this._destroyed = true;
        this.closeOverlay();
        this._editor.destroy();
        this._dismissThumbnail();
        this._pins.destroy();
    }

    _dismissThumbnail() {
        this._thumbnail?.destroy();
        this._thumbnail = null;
    }

    /**
     * @param {object} params - see ResultThumbnail.show
     */
    async _showThumbnail(params) {
        if (this._destroyed || !this._settings.get_boolean('show-thumbnail'))
            return;
        try {
            const thumbnail = await ResultThumbnail.show({
                ...params,
                settings: this._settings,
                onPin: source => this._pinImage(source, params.monitorIndex),
                onClosed: t => {
                    if (this._thumbnail === t)
                        this._thumbnail = null;
                },
            });
            // A capture started meanwhile, or the extension went away.
            if (this._destroyed || this._overlay || this._opening) {
                thumbnail.destroy();
                return;
            }
            this._dismissThumbnail();
            this._thumbnail = thumbnail;
        } catch (e) {
            logError(e, 'showing the thumbnail');
        }
    }

    _pinImage(source, monitorIndex) {
        this._pins.pin(source, {monitorIndex}).catch(e => logError(e, 'pinning'));
    }

    _onEditorResult({file, copied, previousClipboard, monitorIndex}) {
        const image = file ? {file} : copied ? {bytes: copied} : null;
        if (!image)
            return;
        this._showThumbnail({image, file, previousClipboard, monitorIndex});
    }

    async _onSelect(selection) {
        const snapshot = this._snapshot;
        if (!snapshot)
            return;
        const timings = new Timings(this._settings, `capture(${selection.kind})`);

        // Without a staged backdrop (editor off, helper missing, or the user
        // was quicker than the first paint) the capture is saved directly.
        const staging = this._staging;
        if (staging && await this._openEditor(snapshot, selection, staging, timings))
            return;
        if (this._destroyed || this._snapshot !== snapshot)
            return;

        // Hide the UI right away; the snapshot lives until encoding is done.
        this.closeOverlay({releaseSnapshot: false});
        try {
            await this._deliver(snapshot, selection, timings);
        } catch (e) {
            logError(e, `capturing ${selection.kind}`);
        } finally {
            snapshot.release();
        }
    }

    /**
     * Keeps the overlay up until the editor has drawn over it.
     *
     * @returns {Promise<boolean>} false to fall back to saving directly
     */
    async _openEditor(snapshot, selection, staging, timings) {
        this._staging = null; // Ours now; discarded below either way.
        try {
            const request = this.buildRequest(snapshot, selection);
            const {window, helper} = await this._editor.open({snapshot, selection, request, staging});
            timings.mark('editor-shown');
            if (this._destroyed || this._snapshot !== snapshot) {
                helper.quit();
                return true;
            }
            this.closeOverlay();
            Main.activateWindow(window);
            timings.flush(`editor pid=${helper.pid}`);
            return true;
        } catch (e) {
            logError(e, 'opening the editor; saving the capture directly');
            return false;
        } finally {
            staging.discard();
        }
    }

    async _deliver(snapshot, selection, timings) {
        const request = this.buildRequest(snapshot, selection);
        const result = await deliver(request, this._settings, timings);
        const target = result.file ? ` -> ${result.file.get_path()}` : '';
        const detail = request.description ? ` (${request.description})` : '';
        timings.flush(`${result.width}x${result.height}${target}${detail}`);
        if (result.file || result.copied) {
            this._showThumbnail({
                image: {bytes: result.bytes},
                file: result.file,
                previousClipboard: result.previousClipboard,
                monitorIndex: selectionMonitor(snapshot, selection),
            });
        }
        return result;
    }

    /**
     * @param {object} snapshot
     * @param {{x: number, y: number, width: number, height: number}} rect -
     *   what the window image covers, in logical stage coordinates
     * @returns {import('./output.js').WindowBackground|null}
     */
    _windowBackground(snapshot, rect) {
        const mode = this._settings.get_string('window-background');
        if (mode === 'transparent')
            return null;
        let stage = null;
        if (mode === 'real') {
            const s = snapshot.scale;
            stage = {
                texture: snapshot.content.get_texture(),
                geometry: [
                    Math.round(rect.x * s), Math.round(rect.y * s),
                    Math.round(rect.width * s), Math.round(rect.height * s),
                ],
                scale: s,
            };
        }
        return {mode, stage};
    }

    /**
     * Maps a selection to texture pixels.
     *
     * @param {object} snapshot
     * @param {import('./overlay.js').Selection} selection
     * @returns {import('./output.js').CaptureRequest}
     */
    buildRequest(snapshot, selection) {
        if (selection.kind === 'window') {
            const w = selection.window;
            const texture = w.content.get_texture();
            const texWidth = texture.get_width();
            const texHeight = texture.get_height();
            // Texture pixels per logical pixel, measured rather than assumed.
            const texScale = w.buffer.width > 0 ? texWidth / w.buffer.width : w.resourceScale;

            let geometry = null;
            if (this._settings.get_boolean('remove-window-shadow')) {
                const x = clamp(Math.round((w.frame.x - w.buffer.x) * texScale), 0, texWidth);
                const y = clamp(Math.round((w.frame.y - w.buffer.y) * texScale), 0, texHeight);
                const width = clamp(Math.round(w.frame.width * texScale), 1, texWidth - x);
                const height = clamp(Math.round(w.frame.height * texScale), 1, texHeight - y);
                geometry = [x, y, width, height];
            }
            return {
                kind: 'window',
                texture,
                geometry,
                scale: texScale,
                cursor: null,
                background: this._windowBackground(snapshot, geometry ? w.frame : w.buffer),
                description: `window ${w.id} texture=${texWidth}x${texHeight} buffer=${w.buffer.width}x${w.buffer.height} frame=${w.frame.width}x${w.frame.height}`,
            };
        }

        const rect = selection.kind === 'screen' ? selection.monitor : selection.rect;
        const s = snapshot.scale;
        const texture = snapshot.content.get_texture();
        const x = Math.round(rect.x * s);
        const y = Math.round(rect.y * s);
        const geometry = [
            x,
            y,
            Math.max(1, Math.min(Math.round((rect.x + rect.width) * s), texture.get_width()) - x),
            Math.max(1, Math.min(Math.round((rect.y + rect.height) * s), texture.get_height()) - y),
        ];

        let cursor = null;
        if (this._settings.get_boolean('include-cursor') && snapshot.cursor) {
            cursor = {
                texture: snapshot.cursor.content.get_texture(),
                x: snapshot.cursor.x * s,
                y: snapshot.cursor.y * s,
                scale: snapshot.cursor.scale,
            };
        }
        return {kind: selection.kind, texture, geometry, scale: s, cursor};
    }
}
