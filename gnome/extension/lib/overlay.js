// The selection overlay: a frozen copy of the screen with region, window and
// screen picking on top. It only decides *what* to capture; the controller
// turns the selection into pixels.
//
// Modes (same as HyprCapture):
//   fusion - drag for a region, click for the window under the pointer
//   region - drag for a region
//   window - hover a window and click; scroll to walk down the window stack
//   screen - click a monitor
//
// After a drag the region stays adjustable (unless adjust-selection is off):
// drag a handle to resize, drag inside to move, click outside to start over;
// Enter, double-click or Capture takes it.
//
// Keys: Esc cancels, Enter captures the current selection or hover,
// A/R/W/S switch mode. Arrows move the region (Shift: 10 px), Ctrl+arrows
// resize it; without a region they move the pointer by one pixel. Right
// click cancels.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {monitorAt, windowsAt} from './snapshot.js';

export const Mode = Object.freeze({
    FUSION: 'fusion',
    REGION: 'region',
    WINDOW: 'window',
    SCREEN: 'screen',
});

const MODE_BUTTONS = [
    [Mode.FUSION, 'Auto'],
    [Mode.REGION, 'Region'],
    [Mode.WINDOW, 'Window'],
    [Mode.SCREEN, 'Screen'],
];

const MODE_KEYS = new Map([
    [Clutter.KEY_a, Mode.FUSION],
    [Clutter.KEY_r, Mode.REGION],
    [Clutter.KEY_w, Mode.WINDOW],
    [Clutter.KEY_s, Mode.SCREEN],
]);

/** Pointer travel (logical px) before a press becomes a drag. */
const DRAG_THRESHOLD = 4;
/** Width of the selection outline, drawn outside the selected pixels. */
const OUTLINE = 2;
/** Handle size, and how far from an edge a press still grabs it. */
const HANDLE_SIZE = 10;
const HANDLE_REACH = 8;
const DOUBLE_CLICK_US = 400 * 1000;

/** Magnifier: logical pixels shown across, and on-screen size of each. */
const MAGNIFIER_PIXELS = 17;
const MAGNIFIER_ZOOM = 8;
const MAGNIFIER_SIZE = MAGNIFIER_PIXELS * MAGNIFIER_ZOOM;
const MAGNIFIER_OFFSET = 24;

const ARROWS = new Map([
    [Clutter.KEY_Left, [-1, 0]],
    [Clutter.KEY_Right, [1, 0]],
    [Clutter.KEY_Up, [0, -1]],
    [Clutter.KEY_Down, [0, 1]],
    [Clutter.KEY_KP_Left, [-1, 0]],
    [Clutter.KEY_KP_Right, [1, 0]],
    [Clutter.KEY_KP_Up, [0, -1]],
    [Clutter.KEY_KP_Down, [0, 1]],
]);

// [name, left, top, right, bottom] for the eight handles.
const HANDLES = [
    ['nw', true, true, false, false],
    ['n', false, true, false, false],
    ['ne', false, true, true, false],
    ['e', false, false, true, false],
    ['se', false, false, true, true],
    ['s', false, false, false, true],
    ['sw', true, false, false, true],
    ['w', true, false, false, false],
];

function edgeCursor({left, top, right, bottom}) {
    if ((left && top) || (right && bottom))
        return Clutter.CursorType.NWSE_RESIZE;
    if ((right && top) || (left && bottom))
        return Clutter.CursorType.NESW_RESIZE;
    if (left || right)
        return Clutter.CursorType.EW_RESIZE;
    return Clutter.CursorType.NS_RESIZE;
}

function normalizedRect(x0, y0, x1, y1) {
    return {
        x: Math.min(x0, x1),
        y: Math.min(y0, y1),
        width: Math.abs(x1 - x0),
        height: Math.abs(y1 - y0),
    };
}

function roundRect(r) {
    const x = Math.round(r.x);
    const y = Math.round(r.y);
    return {x, y, width: Math.round(r.x + r.width) - x, height: Math.round(r.y + r.height) - y};
}

function rectContainsPoint(r, x, y) {
    return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

function clampRect(r, width, height) {
    const x = Math.max(0, Math.min(r.x, width));
    const y = Math.max(0, Math.min(r.y, height));
    return {
        x,
        y,
        width: Math.max(0, Math.min(r.x + r.width, width) - x),
        height: Math.max(0, Math.min(r.y + r.height, height) - y),
    };
}

/**
 * @typedef {{kind: 'region', rect: object}
 *   | {kind: 'window', window: import('./snapshot.js').WindowSnapshot}
 *   | {kind: 'screen', monitor: object}} Selection
 */

export const CaptureOverlay = GObject.registerClass(
class CaptureOverlay extends St.Widget {
    /**
     * @param {object} snapshot - from takeSnapshot()
     * @param {object} params
     * @param {string} params.mode
     * @param {boolean} [params.adjustSelection] - keep a dragged region adjustable
     * @param {boolean} [params.showMagnifier]
     * @param {(selection: Selection) => void} params.onSelect
     * @param {() => void} params.onCancel
     */
    constructor(snapshot, {mode, adjustSelection = true, showMagnifier = true, onSelect, onCancel}) {
        super({
            name: 'hyprcapture-overlay',
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: snapshot.stageWidth,
            height: snapshot.stageHeight,
        });

        this._snapshot = snapshot;
        this._onSelect = onSelect;
        this._onCancel = onCancel;
        this._mode = Object.values(Mode).includes(mode) ? mode : Mode.FUSION;
        this._adjustSelection = adjustSelection;
        this._showMagnifier = showMagnifier;
        this._finished = false;

        this._pointer = null;
        /** The press being handled: {kind: 'new'|'move'|'resize', x, y, rect?, edges?} */
        this._press = null;
        this._dragging = false;
        this._selection = null;
        /** True while a finished drag waits for adjustments and confirmation. */
        this._pending = false;
        this._lastClick = null;
        this._hoverWindow = null;
        this._hoverMonitor = null;
        this._stackKey = '';
        this._stackDepth = 0;
        this._scrollAccumulator = 0;

        this._backdrop = new St.Widget({width: snapshot.stageWidth, height: snapshot.stageHeight});
        this._backdrop.set_content(snapshot.content);
        this.add_child(this._backdrop);

        this._shades = ['top', 'bottom', 'left', 'right'].map(() => {
            const shade = new St.Widget({style_class: 'hc-shade'});
            this.add_child(shade);
            return shade;
        });

        this._outline = new St.Widget({style_class: 'hc-selection', visible: false});
        this.add_child(this._outline);

        this._handles = HANDLES.map(([name]) => {
            const handle = new St.Widget({
                style_class: 'hc-handle',
                name: `hc-handle-${name}`,
                width: HANDLE_SIZE,
                height: HANDLE_SIZE,
                visible: false,
            });
            this.add_child(handle);
            return handle;
        });

        this._label = new St.Label({style_class: 'hc-size-label', visible: false});
        this.add_child(this._label);

        this._buildMagnifier();
        this._buildToolbar();

        const [x, y] = global.get_pointer();
        this._pointer = {x, y};
        this._placeToolbar(monitorAt(snapshot.monitors, x, y));
    }

    get mode() {
        return this._mode;
    }

    /** Call once the overlay is on the stage (St styling needs it there). */
    present() {
        this._refresh();
        this._updateCursor();
    }

    _buildMagnifier() {
        const {stageWidth: W, stageHeight: H} = this._snapshot;
        this._magnifier = new St.BoxLayout({
            style_class: 'hc-magnifier',
            orientation: Clutter.Orientation.VERTICAL,
            visible: false,
        });
        const loupe = new St.Widget({
            style_class: 'hc-magnifier-loupe',
            width: MAGNIFIER_SIZE,
            height: MAGNIFIER_SIZE,
            clip_to_allocation: true,
        });
        // The frozen screen again, scaled up with nearest-neighbour filtering
        // so every pixel stays a sharp square. The GPU clips it to the loupe.
        this._zoomed = new Clutter.Actor({width: W * MAGNIFIER_ZOOM, height: H * MAGNIFIER_ZOOM});
        this._zoomed.set_content(this._snapshot.content);
        this._zoomed.set_content_scaling_filters(Clutter.ScalingFilter.NEAREST,
            Clutter.ScalingFilter.NEAREST);
        loupe.add_child(this._zoomed);
        const center = (MAGNIFIER_SIZE - MAGNIFIER_ZOOM) / 2;
        loupe.add_child(new St.Widget({
            style_class: 'hc-magnifier-pixel',
            x: center - 1,
            y: center - 1,
            width: MAGNIFIER_ZOOM + 2,
            height: MAGNIFIER_ZOOM + 2,
        }));
        this._loupe = loupe;
        this._magnifier.add_child(loupe);
        this._magnifierLabel = new St.Label({
            style_class: 'hc-magnifier-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._magnifier.add_child(this._magnifierLabel);
        this.add_child(this._magnifier);
    }

    _buildToolbar() {
        // A non-reactive box per monitor would also work; one box placed on the
        // pointer's monitor is enough and keeps picking simple.
        this._toolbarBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'hc-toolbar-area',
        });
        this.add_child(this._toolbarBox);

        this._toolbar = new St.BoxLayout({
            style_class: 'hc-toolbar',
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            x_expand: true,
            y_expand: true,
        });
        this._toolbarBox.add_child(this._toolbar);

        this._modeButtons = new Map();
        for (const [mode, label] of MODE_BUTTONS) {
            const button = new St.Button({
                label,
                style_class: 'hc-toolbar-button',
                toggle_mode: true,
                can_focus: false,
            });
            button.connect('clicked', () => this.setMode(mode));
            this._toolbar.add_child(button);
            this._modeButtons.set(mode, button);
        }

        this._toolbar.add_child(new St.Widget({
            style_class: 'hc-toolbar-separator',
            y_expand: true,
        }));

        const capture = new St.Button({
            label: 'Capture',
            style_class: 'hc-toolbar-button hc-toolbar-capture',
            can_focus: false,
        });
        capture.connect('clicked', () => this.confirm());
        this._toolbar.add_child(capture);

        const cancel = new St.Button({
            label: 'Cancel',
            style_class: 'hc-toolbar-button',
            can_focus: false,
        });
        cancel.connect('clicked', () => this.cancel());
        this._toolbar.add_child(cancel);

        this._syncModeButtons();
    }

    _placeToolbar(monitor) {
        if (!monitor)
            return;
        this._toolbarBox.set_position(monitor.x, monitor.y);
        this._toolbarBox.set_size(monitor.width, monitor.height);
    }

    _syncModeButtons() {
        for (const [mode, button] of this._modeButtons)
            button.checked = mode === this._mode;
    }

    setMode(mode) {
        if (!Object.values(Mode).includes(mode))
            return;
        this._mode = mode;
        this._selection = null;
        this._pending = false;
        this._press = null;
        this._dragging = false;
        this._stackDepth = 0;
        this._syncModeButtons();
        this._refresh();
    }

    /** Captures the current selection, hovered window or monitor. */
    confirm() {
        if (this._selection && this._selection.width >= 1 && this._selection.height >= 1) {
            this._finish({kind: 'region', rect: this._selection});
            return;
        }
        if ((this._mode === Mode.WINDOW || this._mode === Mode.FUSION) && this._hoverWindow) {
            this._finish({kind: 'window', window: this._hoverWindow});
            return;
        }
        if (this._mode === Mode.SCREEN || this._mode === Mode.FUSION) {
            const monitor = this._pointer
                ? monitorAt(this._snapshot.monitors, this._pointer.x, this._pointer.y)
                : this._snapshot.monitors[0];
            if (monitor)
                this._finish({kind: 'screen', monitor});
        }
    }

    cancel() {
        if (this._finished)
            return;
        this._finished = true;
        this._onCancel();
    }

    _finish(selection) {
        if (this._finished)
            return;
        this._finished = true;
        this._onSelect(selection);
    }

    // ---- drawing ----------------------------------------------------------

    _highlight(rect, text) {
        const {stageWidth: W, stageHeight: H} = this._snapshot;
        const [top, bottom, left, right] = this._shades;

        if (!rect) {
            top.set_position(0, 0);
            top.set_size(W, H);
            for (const shade of [bottom, left, right])
                shade.set_size(0, 0);
            this._outline.hide();
            this._label.hide();
            this._placeHandles(null);
            return;
        }

        const r = clampRect(rect, W, H);
        top.set_position(0, 0);
        top.set_size(W, r.y);
        bottom.set_position(0, r.y + r.height);
        bottom.set_size(W, H - r.y - r.height);
        left.set_position(0, r.y);
        left.set_size(r.x, r.height);
        right.set_position(r.x + r.width, r.y);
        right.set_size(W - r.x - r.width, r.height);

        this._outline.set_position(r.x - OUTLINE, r.y - OUTLINE);
        this._outline.set_size(r.width + 2 * OUTLINE, r.height + 2 * OUTLINE);
        this._outline.show();

        this._label.text = text;
        this._label.show();
        const [, labelHeight] = this._label.get_preferred_height(-1);
        const above = r.y - labelHeight - 8 - (this._pending ? HANDLE_SIZE / 2 : 0);
        this._label.set_position(r.x, above >= 0 ? above : r.y + 8);
        this._placeHandles(this._pending && rect === this._selection ? r : null);
    }

    _placeHandles(r) {
        if (!r) {
            for (const handle of this._handles)
                handle.hide();
            return;
        }
        const xs = {left: r.x, middle: r.x + r.width / 2, right: r.x + r.width};
        const ys = {top: r.y, middle: r.y + r.height / 2, bottom: r.y + r.height};
        HANDLES.forEach(([, left, top, right, bottom], i) => {
            const x = left ? xs.left : right ? xs.right : xs.middle;
            const y = top ? ys.top : bottom ? ys.bottom : ys.middle;
            const handle = this._handles[i];
            handle.set_position(Math.round(x - HANDLE_SIZE / 2), Math.round(y - HANDLE_SIZE / 2));
            handle.show();
        });
    }

    _pointerOnToolbar() {
        const p = this._pointer;
        if (!p || !this._toolbar.visible)
            return false;
        const [x, y] = this._toolbar.get_transformed_position();
        const [width, height] = this._toolbar.get_transformed_size();
        return rectContainsPoint({x, y, width, height}, p.x, p.y);
    }

    _updateMagnifier() {
        const p = this._pointer;
        const picking = this._mode === Mode.REGION || this._mode === Mode.FUSION;
        const precise = !this._pending || (this._dragging && this._press?.kind !== 'move');
        const visible = this._showMagnifier && !this._finished && p !== null && picking &&
            precise && !(this._press?.kind === 'move') && !this._pointerOnToolbar();
        this._magnifier.visible = visible;
        if (!visible)
            return;

        const px = Math.floor(p.x);
        const py = Math.floor(p.y);
        const half = MAGNIFIER_SIZE / 2;
        this._zoomed.set_position(
            Math.round(half - (px + 0.5) * MAGNIFIER_ZOOM),
            Math.round(half - (py + 0.5) * MAGNIFIER_ZOOM));
        const s = this._snapshot.scale;
        this._magnifierLabel.text = `${Math.round(px * s)}, ${Math.round(py * s)}`;

        // Beside the pointer, flipped to stay on its monitor.
        const [, width] = this._magnifier.get_preferred_width(-1);
        const [, height] = this._magnifier.get_preferred_height(width);
        const m = monitorAt(this._snapshot.monitors, p.x, p.y);
        let x = p.x + MAGNIFIER_OFFSET;
        let y = p.y + MAGNIFIER_OFFSET;
        if (m && x + width > m.x + m.width)
            x = p.x - MAGNIFIER_OFFSET - width;
        if (m && y + height > m.y + m.height)
            y = p.y - MAGNIFIER_OFFSET - height;
        this._magnifier.set_position(Math.round(x), Math.round(y));
    }

    _physicalSize(width, height, scale) {
        return `${Math.round(width * scale)} × ${Math.round(height * scale)}`;
    }

    _refresh() {
        this._updateMagnifier();
        if (this._selection) {
            const s = this._selection;
            const size = this._physicalSize(s.width, s.height, this._snapshot.scale);
            this._highlight(s, this._pending ? `${size}  ·  Enter to capture` : size);
            return;
        }

        const p = this._pointer;
        this._hoverWindow = null;
        this._hoverMonitor = null;

        if (p && (this._mode === Mode.WINDOW || this._mode === Mode.FUSION)) {
            const stack = windowsAt(this._snapshot.windows, p.x, p.y);
            const key = stack.map(w => w.id).join(',');
            if (key !== this._stackKey) {
                this._stackKey = key;
                this._stackDepth = 0;
            }
            this._hoverWindow = stack[Math.min(this._stackDepth, stack.length - 1)] ?? null;
        } else if (p && this._mode === Mode.SCREEN) {
            this._hoverMonitor = monitorAt(this._snapshot.monitors, p.x, p.y);
        }

        if (this._hoverWindow) {
            const w = this._hoverWindow;
            const size = this._physicalSize(w.frame.width, w.frame.height, w.resourceScale);
            this._highlight(w.frame, w.title ? `${w.title} · ${size}` : size);
        } else if (this._hoverMonitor) {
            const m = this._hoverMonitor;
            this._highlight(m, this._physicalSize(m.width, m.height, m.scale));
        } else {
            this._highlight(null);
        }
    }

    // ---- input ------------------------------------------------------------

    _isToolbarEvent(event) {
        const target = global.stage.get_event_actor(event);
        return target !== null && this._toolbar.contains(target);
    }

    /**
     * What a press at (x, y) grabs on the pending region.
     *
     * @returns {{left, top, right, bottom}|'move'|null}
     */
    _hitTest(x, y) {
        const r = this._pending ? this._selection : null;
        if (!r)
            return null;
        const reach = HANDLE_REACH;
        if (x < r.x - reach || y < r.y - reach || x > r.x + r.width + reach || y > r.y + r.height + reach)
            return null;
        const dl = Math.abs(x - r.x);
        const dr = Math.abs(x - (r.x + r.width));
        const dt = Math.abs(y - r.y);
        const db = Math.abs(y - (r.y + r.height));
        const edges = {
            left: dl <= reach && dl <= dr,
            right: dr <= reach && dr < dl,
            top: dt <= reach && dt <= db,
            bottom: db <= reach && db < dt,
        };
        if (edges.left || edges.right || edges.top || edges.bottom)
            return edges;
        return rectContainsPoint(r, x, y) ? 'move' : null;
    }

    _updateCursor() {
        let cursor = Clutter.CursorType.DEFAULT;
        if (this._dragging && this._press?.kind === 'resize') {
            cursor = edgeCursor(this._press.edges);
        } else if (this._dragging && this._press?.kind === 'move') {
            cursor = Clutter.CursorType.MOVE;
        } else if (this._pointer && !this._pointerOnToolbar()) {
            const hit = this._hitTest(this._pointer.x, this._pointer.y);
            if (hit === 'move')
                cursor = Clutter.CursorType.MOVE;
            else if (hit)
                cursor = edgeCursor(hit);
            else if (this._mode === Mode.REGION || this._mode === Mode.FUSION)
                cursor = Clutter.CursorType.CROSSHAIR;
        }
        if (cursor !== this._cursor) {
            this._cursor = cursor;
            this.set_cursor_type(cursor);
        }
    }

    _clampToStage(rect) {
        const {stageWidth: W, stageHeight: H} = this._snapshot;
        return clampRect(rect, W, H);
    }

    /** Moves a rect by (dx, dy), keeping its size and keeping it on the stage. */
    _moved(rect, dx, dy) {
        const {stageWidth: W, stageHeight: H} = this._snapshot;
        return {
            x: Math.round(Math.max(0, Math.min(rect.x + dx, W - rect.width))),
            y: Math.round(Math.max(0, Math.min(rect.y + dy, H - rect.height))),
            width: rect.width,
            height: rect.height,
        };
    }

    _resized(rect, edges, x, y) {
        let left = rect.x;
        let top = rect.y;
        let right = rect.x + rect.width;
        let bottom = rect.y + rect.height;
        if (edges.left)
            left = x;
        if (edges.right)
            right = x;
        if (edges.top)
            top = y;
        if (edges.bottom)
            bottom = y;
        return this._clampToStage(roundRect(normalizedRect(left, top, right, bottom)));
    }

    vfunc_button_press_event(event) {
        if (this._finished || this._isToolbarEvent(event))
            return Clutter.EVENT_PROPAGATE;

        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY) {
            this.cancel();
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        this._pointer = {x, y};
        const hit = this._hitTest(x, y);
        if (hit === 'move')
            this._press = {kind: 'move', x, y, rect: {...this._selection}};
        else if (hit)
            this._press = {kind: 'resize', x, y, rect: {...this._selection}, edges: hit};
        else
            this._press = {kind: 'new', x, y};
        this._dragging = false;
        return Clutter.EVENT_STOP;
    }

    vfunc_motion_event(event) {
        if (this._finished)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        this._pointer = {x, y};

        const press = this._press;
        const canDrag = press && (press.kind !== 'new' || this._mode === Mode.REGION || this._mode === Mode.FUSION);
        if (canDrag) {
            const moved = Math.hypot(x - press.x, y - press.y);
            if (!this._dragging && moved >= DRAG_THRESHOLD)
                this._dragging = true;
            if (this._dragging) {
                if (press.kind === 'move') {
                    this._selection = this._moved(press.rect, x - press.x, y - press.y);
                } else if (press.kind === 'resize') {
                    this._selection = this._resized(press.rect, press.edges, x, y);
                } else {
                    this._pending = false;
                    this._selection = this._clampToStage(
                        normalizedRect(press.x, press.y, x, y));
                }
            }
        }
        this._refresh();
        this._updateCursor();
        return Clutter.EVENT_STOP;
    }

    vfunc_button_release_event(event) {
        if (this._finished || event.get_button() !== Clutter.BUTTON_PRIMARY || !this._press)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        this._pointer = {x, y};
        const press = this._press;
        const wasDrag = this._dragging;
        this._press = null;
        this._dragging = false;

        if (wasDrag) {
            if (press.kind === 'new' && !this._adjustSelection) {
                // Releasing a drag captures it, as in HyprCapture.
                this.confirm();
                return Clutter.EVENT_STOP;
            }
            this._selection = roundRect(this._selection);
            this._pending = this._selection.width >= 1 && this._selection.height >= 1;
            if (!this._pending)
                this._selection = null;
            this._refresh();
            this._updateCursor();
            return Clutter.EVENT_STOP;
        }

        if (press.kind !== 'new') {
            // A click on the pending region: a double click takes it.
            const now = GLib.get_monotonic_time();
            const last = this._lastClick;
            this._lastClick = {time: now, x, y};
            if (last && now - last.time <= DOUBLE_CLICK_US &&
                Math.hypot(x - last.x, y - last.y) < DRAG_THRESHOLD) {
                this._lastClick = null;
                this.confirm();
            }
            return Clutter.EVENT_STOP;
        }

        if (this._pending) {
            // A click outside the region drops it; the next click picks again.
            this._selection = null;
            this._pending = false;
            this._refresh();
            this._updateCursor();
            return Clutter.EVENT_STOP;
        }

        // A click picks the window under the pointer (fusion/window) or the
        // monitor (screen). A click on bare desktop in fusion mode does
        // nothing; Enter or the Capture button takes the whole monitor.
        this._selection = null;
        this._refresh();
        if (this._mode === Mode.SCREEN && this._hoverMonitor)
            this._finish({kind: 'screen', monitor: this._hoverMonitor});
        else if ((this._mode === Mode.WINDOW || this._mode === Mode.FUSION) && this._hoverWindow)
            this._finish({kind: 'window', window: this._hoverWindow});
        return Clutter.EVENT_STOP;
    }

    vfunc_scroll_event(event) {
        // A wheel step arrives twice: as itself and emulated as the other
        // kind (discrete <-> smooth). Count it once.
        if (event.is_pointer_emulated())
            return Clutter.EVENT_STOP;
        if (this._finished || this._press)
            return Clutter.EVENT_PROPAGATE;
        if (this._mode !== Mode.WINDOW && this._mode !== Mode.FUSION)
            return Clutter.EVENT_PROPAGATE;

        let steps = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.DOWN:
            steps = 1;
            break;
        case Clutter.ScrollDirection.UP:
            steps = -1;
            break;
        case Clutter.ScrollDirection.SMOOTH: {
            const [, dy] = event.get_scroll_delta();
            this._scrollAccumulator += dy;
            steps = Math.trunc(this._scrollAccumulator);
            this._scrollAccumulator -= steps;
            break;
        }
        }
        if (steps === 0)
            return Clutter.EVENT_STOP;

        // Down walks to lower windows; stops at each end of the stack.
        const p = this._pointer;
        const depth = p ? windowsAt(this._snapshot.windows, p.x, p.y).length : 0;
        this._stackDepth = Math.max(0, Math.min(this._stackDepth + steps, Math.max(0, depth - 1)));
        this._refresh();
        return Clutter.EVENT_STOP;
    }

    vfunc_key_press_event(event) {
        if (this._finished)
            return Clutter.EVENT_PROPAGATE;

        const symbol = event.get_key_symbol();
        if (symbol === Clutter.KEY_Escape) {
            this.cancel();
            return Clutter.EVENT_STOP;
        }
        if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
            symbol === Clutter.KEY_ISO_Enter) {
            this.confirm();
            return Clutter.EVENT_STOP;
        }
        const arrow = ARROWS.get(symbol);
        if (arrow) {
            this._nudge(arrow, event.get_state());
            return Clutter.EVENT_STOP;
        }
        const mode = MODE_KEYS.get(symbol);
        if (mode) {
            this.setMode(mode);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _nudge([dx, dy], state) {
        if (this._press)
            return;
        const step = state & Clutter.ModifierType.SHIFT_MASK ? 10 : 1;
        if (this._pending) {
            const r = this._selection;
            if (state & Clutter.ModifierType.CONTROL_MASK) {
                // Right/Down grow, Left/Up shrink; never below one pixel.
                const {stageWidth: W, stageHeight: H} = this._snapshot;
                this._selection = {
                    ...r,
                    width: Math.max(1, Math.min(r.width + dx * step, W - r.x)),
                    height: Math.max(1, Math.min(r.height + dy * step, H - r.y)),
                };
            } else {
                this._selection = this._moved(r, dx * step, dy * step);
            }
            this._refresh();
            return;
        }
        // No region yet: move the pointer, for a pixel-exact starting point.
        const p = this._pointer ?? {x: 0, y: 0};
        const {stageWidth: W, stageHeight: H} = this._snapshot;
        const x = Math.max(0, Math.min(Math.floor(p.x) + dx * step, W - 1));
        const y = Math.max(0, Math.min(Math.floor(p.y) + dy * step, H - 1));
        global.stage.context.get_backend().get_default_seat().warp_pointer(x, y);
    }
});
