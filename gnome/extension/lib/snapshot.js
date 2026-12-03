// Freezes what is on screen at the moment the overlay opens.
//
// Everything stays on the GPU: the stage and each window are kept as
// Clutter content, so the overlay can show the frozen screen without reading
// pixels back. Pixels are only downloaded and encoded for the final crop.

import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot_stage_to_content');

const CAPTURABLE_WINDOW_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
    Meta.WindowType.UTILITY,
]);

/**
 * @typedef {object} Rect
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 */

/**
 * @typedef {object} WindowSnapshot
 * @property {number} id - Meta.Window id (also Mutter ScreenCast's window-id)
 * @property {string} title
 * @property {string} appId
 * @property {Rect} frame - window outline without client-side shadows (stage coords)
 * @property {Rect} buffer - full surface including shadows (stage coords)
 * @property {number} resourceScale
 * @property {Clutter.Content} content - the window alone, painted when frozen
 * @property {boolean} focused
 */

function rect(r) {
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

/**
 * @param {Rect} r
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function rectContains(r, x, y) {
    return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

/**
 * Windows on the active workspace, top of the stack first.
 *
 * @returns {WindowSnapshot[]}
 */
function snapshotWindows() {
    const workspace = global.workspace_manager.get_active_workspace();
    const focusWindow = global.display.get_focus_window();
    const candidates = global.display.list_all_windows().filter(window =>
        !window.minimized &&
        window.showing_on_its_workspace() &&
        window.located_on_workspace(workspace) &&
        CAPTURABLE_WINDOW_TYPES.has(window.get_window_type()) &&
        window.get_compositor_private()?.visible);

    const stacked = global.display.sort_windows_by_stacking(candidates).reverse();
    const snapshots = [];
    for (const window of stacked) {
        const actor = window.get_compositor_private();
        let content = null;
        try {
            content = actor.paint_to_content(null);
        } catch (e) {
            console.warn(`[hyprcapture] could not paint window ${window.get_id()}: ${e.message}`);
        }
        if (!content)
            continue;

        snapshots.push({
            id: window.get_id(),
            title: window.get_title() ?? '',
            appId: window.get_gtk_application_id() ?? window.get_wm_class() ?? '',
            frame: rect(window.get_frame_rect()),
            buffer: rect(window.get_buffer_rect()),
            resourceScale: actor.get_resource_scale(),
            content,
            focused: window === focusWindow,
        });
    }
    return snapshots;
}

/**
 * @param {object} [options]
 * @param {boolean} [options.includeWindows] - paint each window separately
 * @param {import('./log.js').Timings} [options.timings]
 */
export async function takeSnapshot({includeWindows = true, timings = null} = {}) {
    const shooter = new Shell.Screenshot();
    const [content, scale, cursorContent, cursorPoint, cursorScale] =
        await shooter.screenshot_stage_to_content();
    timings?.mark('stage');

    const windows = includeWindows ? snapshotWindows() : [];
    timings?.mark('windows');

    const monitors = Main.layoutManager.monitors.map((m, index) => ({
        index,
        x: m.x,
        y: m.y,
        width: m.width,
        height: m.height,
        scale: m.geometry_scale,
    }));

    return {
        content,
        scale,
        cursor: cursorContent
            ? {content: cursorContent, x: cursorPoint.x, y: cursorPoint.y, scale: cursorScale}
            : null,
        monitors,
        windows,
        stageWidth: global.stage.width,
        stageHeight: global.stage.height,

        /** Drops GPU references; call once the snapshot is no longer needed. */
        release() {
            this.content = null;
            this.cursor = null;
            for (const w of this.windows)
                w.content = null;
            this.windows = [];
        },
    };
}

/**
 * Windows whose frame contains a stage point.
 *
 * @param {WindowSnapshot[]} windows - top first
 * @param {number} x
 * @param {number} y
 * @returns {WindowSnapshot[]} every window under the point, top first
 */
export function windowsAt(windows, x, y) {
    return windows.filter(w => rectContains(w.frame, x, y));
}

/**
 * @param {Array<Rect & {index: number}>} monitors
 * @param {number} x
 * @param {number} y
 */
export function monitorAt(monitors, x, y) {
    return monitors.find(m => rectContains(m, x, y)) ?? monitors[0] ?? null;
}
