// Pinned images: a capture kept floating above every window, on every
// workspace, out of Alt+Tab. Drawn by the shell (chrome actors) rather than
// by the Qt helper: Wayland gives a client window no way to stay on top or
// to appear without taking keyboard focus.
//
// Drag to move, drag a corner to resize (keeping the aspect ratio), scroll
// to zoom around the pointer, right click for the menu, middle click or the
// close button to close.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {ContextMenu} from './contextMenu.js';
import {contentFromPixbuf, decodePng, sourceBytes} from './images.js';
import {saveBytes, showNotification} from './output.js';
import {error as logError} from './log.js';
import {resetCursor, setCursor} from './compat.js';

const MAX_ZOOM = 8;
const MIN_SIDE = 48; // logical px: the smallest a pin can be zoomed down to
const ZOOM_STEP = 1.15;
const FIT = 0.65; // share of the work area a pin without a position may take
const DRAG_THRESHOLD = 3;
const CLOSE_SIZE = 28;
const CLOSE_INSET = 6;

function raiseChrome(actor) {
    const group = Main.layoutManager.uiGroup;
    if (group.contains(global.top_window_group))
        group.set_child_below_sibling(actor, global.top_window_group);
    else
        group.set_child_above_sibling(actor, null);
}

// Corner handles: which edges each one moves.
const CORNERS = [
    {name: 'nw', left: true, top: true},
    {name: 'ne', left: false, top: true},
    {name: 'sw', left: true, top: false},
    {name: 'se', left: false, top: false},
];
const HANDLE_SIZE = 12;
const HANDLE_REACH = 16; // logical px from a corner that still grabs it

const PinActor = GObject.registerClass(
class PinActor extends St.Widget {
    /**
     * @param {object} params
     * @param {St.ImageContent} params.content
     * @param {{x: number, y: number, width: number, height: number}} params.rect - logical, at zoom 1
     * @param {(pin: PinActor, x: number, y: number) => void} params.onMenu
     * @param {(pin: PinActor) => void} params.onClose
     */
    _init({content, rect, onMenu, onClose}) {
        super._init({
            style_class: 'hc-pin',
            reactive: true,
            track_hover: true,
        });
        this._baseWidth = rect.width;
        this._baseHeight = rect.height;
        this._zoom = 1;
        this._onMenu = onMenu;
        this._onClose = onClose;
        this._press = null;
        this._grab = null;

        this._image = new Clutter.Actor({content});
        this._image.set_content_scaling_filters(
            Clutter.ScalingFilter.TRILINEAR, Clutter.ScalingFilter.LINEAR);
        this.add_child(this._image);

        // Visual only: every press is hit-tested here, so one grab handles
        // move, resize and close alike.
        this._handles = CORNERS.map(corner => {
            const handle = new St.Widget({
                style_class: 'hc-pin-handle',
                width: HANDLE_SIZE,
                height: HANDLE_SIZE,
                opacity: 0,
            });
            handle.corner = corner;
            this.add_child(handle);
            return handle;
        });

        this._close = new St.Widget({
            style_class: 'hc-pin-close',
            layout_manager: new Clutter.BinLayout(),
            width: CLOSE_SIZE,
            height: CLOSE_SIZE,
            opacity: 0,
            accessible_name: 'Close pin',
        });
        this._close.add_child(new St.Icon({
            icon_name: 'window-close-symbolic',
            icon_size: 14,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this.add_child(this._close);
        this.connect('notify::hover', () => this._updateHover());

        setCursor(this, 'GRAB');
        // A 'destroy' handler, not vfunc_destroy: GNOME 46 runs a JS
        // vfunc_destroy again when the actor is finalized, during GC.
        this.connect('destroy', () => this._onDestroy());
        this.set_position(Math.round(rect.x), Math.round(rect.y));
        this._applyZoom();
    }

    get zoom() {
        return this._zoom;
    }

    _updateHover() {
        const shown = this.hover || this._press ? 255 : 0;
        for (const actor of [this._close, ...this._handles]) {
            actor.ease({
                opacity: shown,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        if (!shown)
            this._setCloseHover(false);
    }

    _setCloseHover(hover) {
        if (hover)
            this._close.add_style_pseudo_class('hover');
        else
            this._close.remove_style_pseudo_class('hover');
    }

    _minZoom() {
        return Math.min(1, MIN_SIDE / Math.max(this._baseWidth, this._baseHeight));
    }

    _clampZoom(zoom) {
        return Math.max(this._minZoom(), Math.min(zoom, MAX_ZOOM));
    }

    _applyZoom() {
        const width = Math.max(1, Math.round(this._baseWidth * this._zoom));
        const height = Math.max(1, Math.round(this._baseHeight * this._zoom));
        this._image.set_size(width, height);
        this.set_size(width, height);
        this._close.set_position(Math.max(0, width - CLOSE_SIZE - CLOSE_INSET), CLOSE_INSET);
        // Handles sit on the corners, half outside the image.
        for (const handle of this._handles) {
            const {left, top} = handle.corner;
            handle.set_position(
                Math.round((left ? 0 : width) - HANDLE_SIZE / 2),
                Math.round((top ? 0 : height) - HANDLE_SIZE / 2));
        }
    }

    /** Zooms keeping the image point under (x, y) (stage coordinates) in place. */
    setZoom(zoom, x = null, y = null) {
        zoom = this._clampZoom(zoom);
        if (x === null) {
            x = this.x + this.width / 2;
            y = this.y + this.height / 2;
        }
        const ratio = zoom / this._zoom;
        this.set_position(
            Math.round(x - (x - this.x) * ratio),
            Math.round(y - (y - this.y) * ratio));
        this._zoom = zoom;
        this._applyZoom();
    }

    /** @returns {'close'|object|'move'} what a press at stage (x, y) grabs */
    _hitTest(x, y) {
        const lx = x - this.x;
        const ly = y - this.y;
        const c = this._close;
        if (c.opacity > 0 && lx >= c.x && lx < c.x + c.width && ly >= c.y && ly < c.y + c.height)
            return 'close';
        const reach = Math.min(HANDLE_REACH, this.width / 3, this.height / 3);
        const nearLeft = lx < reach;
        const nearRight = lx > this.width - reach;
        const nearTop = ly < reach;
        const nearBottom = ly > this.height - reach;
        if ((nearLeft || nearRight) && (nearTop || nearBottom))
            return CORNERS.find(k => k.left === nearLeft && k.top === nearTop);
        return 'move';
    }

    _updateCursor(hit) {
        let cursor = 'GRAB';
        if (hit === 'close')
            cursor = 'DEFAULT';
        else if (hit !== 'move')
            cursor = hit.left === hit.top ? 'NWSE_RESIZE' : 'NESW_RESIZE';
        setCursor(this, cursor, !!this._press);
        this._setCloseHover(hit === 'close');
    }

    vfunc_button_press_event(event) {
        const button = event.get_button();
        const [x, y] = event.get_coords();
        if (button === Clutter.BUTTON_SECONDARY) {
            this._onMenu(this, x, y);
            return Clutter.EVENT_STOP;
        }
        if (button === Clutter.BUTTON_MIDDLE) {
            this._onClose(this);
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        raiseChrome(this);
        const hit = this._hitTest(x, y);
        this._press = {
            kind: hit === 'close' || hit === 'move' ? hit : 'resize',
            corner: typeof hit === 'object' ? hit : null,
            x,
            y,
            originX: this.x,
            originY: this.y,
            width: this.width,
            height: this.height,
            moved: false,
        };
        this._grab = global.stage.grab(this);
        return Clutter.EVENT_STOP;
    }

    vfunc_motion_event(event) {
        const [x, y] = event.get_coords();
        const press = this._press;
        if (!press) {
            this._updateCursor(this._hitTest(x, y));
            return Clutter.EVENT_PROPAGATE;
        }
        if (press.kind === 'close') {
            this._setCloseHover(this._hitTest(x, y) === 'close');
            return Clutter.EVENT_STOP;
        }
        const dx = x - press.x;
        const dy = y - press.y;
        if (!press.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD)
            return Clutter.EVENT_STOP;
        if (!press.moved && press.kind === 'move')
            setCursor(this, 'GRABBING', true);
        press.moved = true;
        if (press.kind === 'move')
            this.set_position(Math.round(press.originX + dx), Math.round(press.originY + dy));
        else
            this._resizeTo(x, y);
        return Clutter.EVENT_STOP;
    }

    /** Resizes from the pressed corner, keeping the opposite corner and the aspect ratio. */
    _resizeTo(x, y) {
        const {corner, originX, originY, width, height} = this._press;
        const anchorX = corner.left ? originX + width : originX;
        const anchorY = corner.top ? originY + height : originY;
        // The corner moves with the pointer, keeping where it was grabbed.
        const dx = x - this._press.x;
        const dy = y - this._press.y;
        const wantWidth = corner.left ? width - dx : width + dx;
        const wantHeight = corner.top ? height - dy : height + dy;
        // Follow whichever direction the pointer moved more.
        const start = width / this._baseWidth;
        const byWidth = wantWidth / this._baseWidth;
        const byHeight = wantHeight / this._baseHeight;
        const zoom = this._clampZoom(
            Math.abs(byWidth - start) >= Math.abs(byHeight - start) ? byWidth : byHeight);
        this._zoom = zoom;
        this._applyZoom();
        this.set_position(
            Math.round(corner.left ? anchorX - this.width : anchorX),
            Math.round(corner.top ? anchorY - this.height : anchorY));
    }

    vfunc_button_release_event(event) {
        if (!this._press || event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const close = this._press.kind === 'close' && this._hitTest(x, y) === 'close';
        this._endDrag();
        if (close)
            this._onClose(this);
        else
            this._updateCursor(this._hitTest(x, y));
        return Clutter.EVENT_STOP;
    }

    vfunc_scroll_event(event) {
        // A wheel step arrives twice: as itself and emulated as the other
        // kind (discrete <-> smooth). Count it once.
        if (event.is_pointer_emulated())
            return Clutter.EVENT_STOP;
        let delta = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:
            delta = 1;
            break;
        case Clutter.ScrollDirection.DOWN:
            delta = -1;
            break;
        case Clutter.ScrollDirection.SMOOTH:
            delta = -event.get_scroll_delta()[1];
            break;
        }
        if (delta === 0)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        this.setZoom(this._zoom * ZOOM_STEP ** delta, x, y);
        return Clutter.EVENT_STOP;
    }

    _endDrag() {
        this._press = null;
        this._grab?.dismiss();
        this._grab = null;
        setCursor(this, 'GRAB');
        this._updateHover();
    }

    _onDestroy() {
        this._press = null;
        this._grab?.dismiss();
        this._grab = null;
        resetCursor(this);
    }
});

export class PinManager {
    /** @param {Gio.Settings} settings */
    constructor(settings) {
        this._settings = settings;
        /** @type {Map<PinActor, {bytes: GLib.Bytes|null}>} */
        this._pins = new Map();
        this._menu = null;
        this._menuPin = null;

        Main.overview.connectObject(
            'showing', () => this._setVisible(false),
            'hidden', () => this._setVisible(true), this);
    }

    get count() {
        return this._pins.size;
    }

    /**
     * Pins an image.
     *
     * @param {import('./images.js').ImageSource} source
     * @param {object} [where]
     * @param {{x: number, y: number, width: number, height: number}} [where.rect] -
     *   logical desktop rectangle the image covers; without it the pin is
     *   fitted and centred on the monitor
     * @param {number} [where.monitorIndex]
     * @returns {Promise<PinActor>}
     */
    async pin(source, {rect = null, monitorIndex = -1} = {}) {
        const pixbuf = await decodePng(source);
        if (this._destroyed)
            return null;

        if (!rect) {
            const layout = Main.layoutManager;
            const index = monitorIndex >= 0 && monitorIndex < layout.monitors.length
                ? monitorIndex : layout.primaryIndex;
            const scale = layout.monitors[index]?.geometry_scale ?? 1;
            const area = layout.getWorkAreaForMonitor(index);
            let width = pixbuf.width / scale;
            let height = pixbuf.height / scale;
            const fit = Math.min(1, area.width * FIT / width, area.height * FIT / height);
            width *= fit;
            height *= fit;
            rect = {
                x: area.x + (area.width - width) / 2,
                y: area.y + (area.height - height) / 2,
                width,
                height,
            };
        }

        const pin = new PinActor({
            content: contentFromPixbuf(pixbuf),
            rect,
            onMenu: (actor, x, y) => this._openMenu(actor, x, y),
            onClose: actor => this.unpin(actor),
        });
        // The file may be a private handoff that is deleted right after;
        // keep the PNG bytes for Copy and Save.
        const bytes = await sourceBytes(source).catch(e => {
            logError(e, 'reading the pinned image');
            return null;
        });
        if (this._destroyed) {
            pin.destroy();
            return null;
        }
        this._pins.set(pin, {bytes});
        Main.layoutManager.addChrome(pin);
        pin.visible = !Main.overview.visible;
        return pin;
    }

    unpin(pin) {
        if (!this._pins.delete(pin))
            return;
        if (this._menuPin === pin)
            this._menu?.close();
        Main.layoutManager.removeChrome(pin);
        pin.destroy();
    }

    unpinAll() {
        for (const pin of [...this._pins.keys()])
            this.unpin(pin);
    }

    _setVisible(visible) {
        for (const pin of this._pins.keys())
            pin.visible = visible;
    }

    _openMenu(pin, x, y) {
        this._menu?.close();
        const {bytes} = this._pins.get(pin) ?? {};
        this._menuPin = pin;
        this._menu = new ContextMenu({
            x,
            y,
            build: menu => {
                if (bytes) {
                    menu.addAction('Copy image', () => {
                        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);
                    });
                    menu.addAction('Save', () => this._save(bytes));
                }
                if (Math.abs(pin.zoom - 1) > 0.001)
                    menu.addAction('Actual size', () => pin.setZoom(1));
                menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                menu.addAction('Close', () => this.unpin(pin));
                if (this._pins.size > 1)
                    menu.addAction('Close all pins', () => this.unpinAll());
            },
            onClosed: () => {
                this._menu = null;
                this._menuPin = null;
            },
        });
    }

    async _save(bytes) {
        try {
            const file = await saveBytes(bytes, this._settings);
            showNotification({
                title: 'Pinned image saved',
                body: `Saved to ${file.get_parent().get_path()}`,
                file,
            });
            return file;
        } catch (e) {
            logError(e, 'saving a pinned image');
            showNotification({title: 'Could not save the pinned image', body: e.message});
            return null;
        }
    }

    destroy() {
        this._destroyed = true;
        Main.overview.disconnectObject(this);
        this._menu?.close();
        this.unpinAll();
    }
}
