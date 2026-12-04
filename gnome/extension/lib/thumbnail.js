// The result thumbnail: a small preview in a corner of the screen after a
// capture, like HyprCapture's (src/ui/result_thumbnail.cpp). Drawn by the
// shell because a Qt window would take keyboard focus when it appears.
//
//   click          open the file (no file yet: the menu)
//   right click    menu: open, open with, copy, pin, save, show in Files,
//                  delete, close
//   swipe right    close (two-finger scroll, or the mouse wheel)
//   swipe down     delete the file and put the previous clipboard back
//
// It closes by itself after thumbnail-timeout seconds unless the pointer is
// on it or its menu is open.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {ContextMenu} from './contextMenu.js';
import {contentFromPixbuf, decodePng, sourceBytes} from './images.js';
import {restoreClipboard, saveBytes, showInFiles, showNotification} from './output.js';
import {error as logError} from './log.js';

const MAX_WIDTH = 180;
const FRAME = 6; // border (2) + padding (4), see .hc-thumbnail
const BIN_SIZE = 32;
const BIN_HOLD_MS = 550;
const MAX_HEIGHT = 120;
const MARGIN = 24;
Gio._promisify(Gio.File.prototype, 'trash_async');
Gio._promisify(Gio.File.prototype, 'delete_async');

const SWIPE_CLOSE = 120;
const SWIPE_DELETE = 90;
const SWIPE_RESET_MS = 180;
const WHEEL_STEP = 15; // px per wheel notch, as Qt's angleDelta / 8
const SMOOTH_STEP = 10; // px per smooth-scroll unit
const DRAG_THRESHOLD = 4;
const MAX_OPEN_WITH = 16;

export const Position = Object.freeze({
    BOTTOM_RIGHT: 'bottom-right',
    BOTTOM_LEFT: 'bottom-left',
    TOP_RIGHT: 'top-right',
    TOP_LEFT: 'top-left',
});

function launchContext() {
    return global.create_app_launch_context(0, -1);
}

const ThumbnailActor = GObject.registerClass({
    Signals: {
        'activate': {},
        'menu': {param_types: [GObject.TYPE_DOUBLE, GObject.TYPE_DOUBLE]},
        'swipe': {param_types: [GObject.TYPE_DOUBLE, GObject.TYPE_DOUBLE]},
    },
}, class ThumbnailActor extends St.Widget {
    /**
     * A framed card: border and shadow (outer, from CSS) around a clipped
     * area holding the image, with the delete bin underneath it.
     *
     * @param {St.ImageContent} content
     * @param {number} width - image size, logical px
     * @param {number} height
     */
    _init(content, width, height) {
        super._init({
            style_class: 'hc-thumbnail',
            reactive: true,
            track_hover: true,
            width: width + 2 * FRAME,
            height: height + 2 * FRAME,
        });
        this.imageWidth = width;
        this.imageHeight = height;

        const clip = new St.Widget({
            style_class: 'hc-thumbnail-clip',
            clip_to_allocation: true,
            x: FRAME,
            y: FRAME,
            width,
            height,
        });
        this.add_child(clip);

        // Revealed above the image as it is swiped down.
        this.deleteBackdrop = new St.Widget({
            style_class: 'hc-thumbnail-delete',
            width,
            height,
            opacity: 0,
        });
        this.bin = new St.Icon({
            style_class: 'hc-thumbnail-bin',
            icon_name: 'user-trash-symbolic',
            icon_size: BIN_SIZE,
            width: BIN_SIZE,
            height: BIN_SIZE,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this.deleteBackdrop.add_child(this.bin);
        clip.add_child(this.deleteBackdrop);

        this.image = new Clutter.Actor({
            content,
            width,
            height,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this.image.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);
        clip.add_child(this.image);
        this.setDeleteProgress(0, 0);
        this._press = null;
    }

    /**
     * @param {number} offset - how far the image is pushed down, px
     * @param {number} progress - 0..1 towards deleting
     */
    setDeleteProgress(offset, progress) {
        this.deleteBackdrop.opacity = Math.round(255 * Math.min(1, progress * 1.6));
        // The bin sits in the strip the image uncovers, growing as it opens.
        const scale = 0.6 + 0.4 * Math.min(1, progress);
        this.bin.set_scale(scale, scale);
        this.bin.set_position(
            Math.round((this.imageWidth - BIN_SIZE) / 2),
            Math.round(Math.max(offset / 2, BIN_SIZE / 2 + 4) - BIN_SIZE / 2));
    }

    vfunc_button_press_event(event) {
        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY) {
            const [x, y] = event.get_coords();
            this.emit('menu', x, y);
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        this._press = {x, y};
        return Clutter.EVENT_STOP;
    }

    vfunc_motion_event(event) {
        if (this._press) {
            const [x, y] = event.get_coords();
            if (Math.abs(x - this._press.x) + Math.abs(y - this._press.y) > DRAG_THRESHOLD)
                this._press = null; // A drag, not a click.
        }
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_button_release_event(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY || !this._press)
            return Clutter.EVENT_PROPAGATE;
        this._press = null;
        this.emit('activate');
        return Clutter.EVENT_STOP;
    }

    vfunc_scroll_event(event) {
        // A wheel step arrives twice: as itself and emulated as the other
        // kind (discrete <-> smooth). Count it once.
        if (event.is_pointer_emulated())
            return Clutter.EVENT_STOP;
        let dx = 0, dy = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
            dy = -WHEEL_STEP;
            break;
        case Clutter.ScrollDirection.DOWN:
            dy = WHEEL_STEP;
            break;
        case Clutter.ScrollDirection.LEFT:
            dx = -WHEEL_STEP;
            break;
        case Clutter.ScrollDirection.RIGHT:
            dx = WHEEL_STEP;
            break;
        case Clutter.ScrollDirection.SMOOTH: {
            const [sx, sy] = event.get_scroll_delta();
            dx = sx * SMOOTH_STEP;
            dy = sy * SMOOTH_STEP;
            // Natural scrolling: follow the fingers, as upstream does.
            if (event.get_scroll_flags() & Clutter.ScrollFlags.INVERTED) {
                dx = -dx;
                dy = -dy;
            }
            break;
        }
        }
        if (dx === 0 && dy === 0)
            return Clutter.EVENT_PROPAGATE;
        this.emit('swipe', dx, dy);
        return Clutter.EVENT_STOP;
    }
});

export class ResultThumbnail {
    /**
     * Decodes the preview and shows it; resolves once it is on screen.
     *
     * @param {object} params
     * @param {Gio.Settings} params.settings
     * @param {import('./images.js').ImageSource} params.image - the full capture
     * @param {Gio.File|null} params.file - the saved file, if any
     * @param {{mime: string, bytes: GLib.Bytes}|null} params.previousClipboard -
     *   put back when the capture is deleted
     * @param {number} params.monitorIndex
     * @param {(source: import('./images.js').ImageSource) => void} params.onPin
     * @param {(thumbnail: ResultThumbnail) => void} params.onClosed
     * @returns {Promise<ResultThumbnail>}
     */
    static async show(params) {
        const layout = Main.layoutManager;
        const index = params.monitorIndex >= 0 && params.monitorIndex < layout.monitors.length
            ? params.monitorIndex : layout.primaryIndex;
        const scale = layout.monitors[index]?.geometry_scale ?? 1;
        const pixbuf = await decodePng(params.image, {width: MAX_WIDTH * scale, height: MAX_HEIGHT * scale});
        return new ResultThumbnail({...params, monitorIndex: index, pixbuf, scale});
    }

    constructor({settings, image, file, previousClipboard, monitorIndex, onPin, onClosed, pixbuf, scale}) {
        this._settings = settings;
        this._image = image;
        this._file = file;
        this._previousClipboard = previousClipboard;
        this._onPin = onPin;
        this._onClosed = onClosed;
        this._swipe = {x: 0, y: 0};
        this._closing = false;
        this._timeoutId = 0;
        this._swipeResetId = 0;
        this._holdId = 0;
        this._menu = null;
        // Set before the menu opens: opening it moves the pointer grab, which
        // reports the pointer as leaving the thumbnail.
        this._menuOpen = false;

        const width = Math.max(1, Math.round(pixbuf.width / scale));
        const height = Math.max(1, Math.round(pixbuf.height / scale));
        this.actor = new ThumbnailActor(contentFromPixbuf(pixbuf), width, height);
        this.actor.connect('activate', () => this._activate());
        this.actor.connect('menu', (a, x, y) => this._openMenu(x, y));
        this.actor.connect('swipe', (a, dx, dy) => this._onSwipe(dx, dy));
        this.actor.connect('notify::hover', () => this._restartTimeout());
        this.actor.connect('destroy', () => this._cleanup());
        this.actor.set_pivot_point(0.5, 0.5);

        const outerWidth = this.actor.width;
        const outerHeight = this.actor.height;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
        const position = settings.get_string('thumbnail-position');
        const right = position.endsWith('right');
        const bottom = position.startsWith('bottom');
        this._menuSide = bottom ? St.Side.BOTTOM : St.Side.TOP;
        this.actor.set_position(
            Math.round(right ? area.x + area.width - MARGIN - outerWidth : area.x + MARGIN),
            Math.round(bottom ? area.y + area.height - MARGIN - outerHeight : area.y + MARGIN));

        Main.layoutManager.addChrome(this.actor);
        this.actor.opacity = 0;
        this.actor.translation_x = right ? MARGIN : -MARGIN;
        this.actor.ease({
            opacity: 255,
            translation_x: 0,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        Main.overview.connectObject('showing', () => this.close(), this.actor);
        this._restartTimeout();
    }

    get file() {
        return this._file;
    }

    /** Closes at once, without animation. */
    destroy() {
        if (this.actor) {
            this._menu?.close();
            Main.layoutManager.removeChrome(this.actor);
            this.actor.destroy();
        }
    }

    /** Animates out, then destroys. */
    close({towards = 'right'} = {}) {
        if (this._closing || !this.actor)
            return;
        this._closing = true;
        this._menu?.close();
        this._stopTimeout();
        const props = towards === 'down'
            ? {translation_y: this.actor.height + MARGIN}
            : {translation_x: this.actor.width + MARGIN};
        this.actor.image.ease({
            ...props,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
        });
        this.actor.ease({
            opacity: 0,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => this.destroy(),
        });
    }

    _cleanup() {
        this._stopTimeout();
        if (this._holdId) {
            GLib.source_remove(this._holdId);
            this._holdId = 0;
        }
        if (this._swipeResetId) {
            GLib.source_remove(this._swipeResetId);
            this._swipeResetId = 0;
        }
        this.actor = null;
        this._onClosed?.(this);
        this._onClosed = null;
    }

    _stopTimeout() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    _restartTimeout() {
        this._stopTimeout();
        const seconds = this._settings.get_int('thumbnail-timeout');
        if (seconds <= 0 || this._closing || !this.actor || this.actor.hover || this._menuOpen)
            return;
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._timeoutId = 0;
            // Never close under the pointer or with the menu open; leaving
            // or closing the menu starts the countdown again.
            if (!this.actor?.hover && !this._menuOpen)
                this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _activate() {
        if (this._closing)
            return;
        if (!this._file) {
            const [x, y] = this.actor.get_transformed_position();
            this._openMenu(x + this.actor.width / 2, y + (this._menuSide === St.Side.BOTTOM ? 0 : this.actor.height));
            return;
        }
        this._open();
    }

    _open(app = null) {
        try {
            if (app)
                app.launch([this._file], launchContext());
            else
                Gio.app_info_launch_default_for_uri(this._file.get_uri(), launchContext());
            this.close();
        } catch (e) {
            logError(e, 'opening the capture');
        }
    }

    _onSwipe(dx, dy) {
        if (this._closing)
            return;
        this._stopTimeout();
        if (this._swipeResetId) {
            GLib.source_remove(this._swipeResetId);
            this._swipeResetId = 0;
        }
        const width = this.actor.imageWidth;
        const height = this.actor.imageHeight;
        this._swipe.x += dx;
        this._swipe.y += dy;
        // One axis at a time, and only right or down.
        if (Math.abs(this._swipe.x) >= Math.abs(this._swipe.y)) {
            this._swipe.x = Math.max(0, Math.min(this._swipe.x, width + 80));
            this._swipe.y = 0;
        } else {
            this._swipe.x = 0;
            this._swipe.y = this._file ? Math.max(0, Math.min(this._swipe.y, height + 80)) : 0;
        }
        const deleteAt = Math.min(SWIPE_DELETE, height * 0.55);
        this.actor.image.translation_x = this._swipe.x;
        this.actor.image.translation_y = this._swipe.y;
        this.actor.setDeleteProgress(this._swipe.y, this._swipe.y / deleteAt);

        if (this._swipe.x >= Math.min(SWIPE_CLOSE, width * 0.55)) {
            this.close();
        } else if (this._file && this._swipe.y >= deleteAt) {
            this._delete();
        } else {
            this._swipeResetId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SWIPE_RESET_MS, () => {
                this._swipeResetId = 0;
                this._resetSwipe();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _resetSwipe() {
        if (this._closing || !this.actor)
            return;
        this._swipe = {x: 0, y: 0};
        this.actor.image.ease({
            translation_x: 0,
            translation_y: 0,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this.actor.deleteBackdrop.ease({
            opacity: 0,
            duration: 150,
            onStopped: () => this.actor?.setDeleteProgress(0, 0),
        });
        this._restartTimeout();
    }

    async _delete() {
        const file = this._file;
        if (!file || this._closing)
            return;
        this._dropIntoBin();
        try {
            // To the trash rather than gone: it was one swipe away. Some
            // file systems have no trash; then it is deleted.
            try {
                await file.trash_async(GLib.PRIORITY_DEFAULT, null);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_SUPPORTED))
                    throw e;
                await file.delete_async(GLib.PRIORITY_DEFAULT, null);
            }
            restoreClipboard(this._previousClipboard);
        } catch (e) {
            logError(e, 'deleting the capture');
            showNotification({title: 'Could not delete the screenshot', body: e.message});
        }
    }

    /**
     * The image shrinks into the bin, the bin fills and bounces, stays a
     * moment so it reads as "deleted", then the card fades away.
     */
    _dropIntoBin() {
        const a = this.actor;
        if (!a)
            return;
        this._closing = true;
        this._menu?.close();
        this._stopTimeout();
        if (this._swipeResetId) {
            GLib.source_remove(this._swipeResetId);
            this._swipeResetId = 0;
        }
        const easeOut = Clutter.AnimationMode.EASE_OUT_QUAD;
        a.deleteBackdrop.remove_all_transitions();
        a.deleteBackdrop.opacity = 255;
        // The bin moves to the middle of the card...
        a.bin.ease({
            x: Math.round((a.imageWidth - BIN_SIZE) / 2),
            y: Math.round((a.imageHeight - BIN_SIZE) / 2),
            scale_x: 1.3,
            scale_y: 1.3,
            duration: 200,
            mode: easeOut,
        });
        // ...and the image falls into it.
        a.image.ease({
            translation_x: 0,
            translation_y: 0,
            scale_x: 0.08,
            scale_y: 0.08,
            opacity: 0,
            duration: 260,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                if (!this.actor)
                    return;
                a.bin.icon_name = 'user-trash-full-symbolic';
                a.bin.set_scale(1.55, 1.55);
                a.bin.ease({
                    scale_x: 1.3,
                    scale_y: 1.3,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
                this._holdId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, BIN_HOLD_MS, () => {
                    this._holdId = 0;
                    this.actor?.ease({
                        opacity: 0,
                        scale_x: 0.9,
                        scale_y: 0.9,
                        duration: 220,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                        onStopped: () => this.destroy(),
                    });
                    return GLib.SOURCE_REMOVE;
                });
            },
        });
    }

    async _copy() {
        try {
            const bytes = await sourceBytes(this._image);
            St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);
        } catch (e) {
            logError(e, 'copying the capture');
        }
    }

    async _save() {
        try {
            const bytes = await sourceBytes(this._image);
            this._file = await saveBytes(bytes, this._settings);
            // Later actions work on the saved file.
            this._image = {file: this._file};
            showNotification({
                title: 'Screenshot saved',
                body: `Saved to ${this._file.get_parent().get_path()}`,
                file: this._file,
            });
        } catch (e) {
            logError(e, 'saving the capture');
            showNotification({title: 'Could not save the screenshot', body: e.message});
        }
    }

    _openMenu(x, y) {
        if (this._closing)
            return;
        this._menu?.close();
        this._stopTimeout();
        this._menuOpen = true;
        this._menu = new ContextMenu({
            x,
            y,
            side: this._menuSide,
            build: menu => this._buildMenu(menu),
            onClosed: () => {
                this._menu = null;
                this._menuOpen = false;
                this._restartTimeout();
            },
        });
    }

    _buildMenu(menu) {
        const file = this._file;
        if (file) {
            menu.addAction('Open', () => this._open());
            const apps = Gio.AppInfo.get_all_for_type('image/png')
                .filter(app => app.should_show())
                .slice(0, MAX_OPEN_WITH);
            if (apps.length > 0) {
                const openWith = new PopupMenu.PopupSubMenuMenuItem('Open with');
                for (const app of apps)
                    openWith.menu.addAction(app.get_display_name(), () => this._open(app), app.get_icon());
                menu.addMenuItem(openWith);
            }
        }
        menu.addAction('Copy image', () => this._copy());
        menu.addAction('Pin', () => {
            this._onPin?.(this._image);
            this.close();
        });
        if (file) {
            menu.addAction('Show in Files', () => showInFiles(file));
            menu.addAction('Delete', () => this._delete());
        } else {
            menu.addAction('Save', () => this._save());
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Close', () => this.close());
    }
}
