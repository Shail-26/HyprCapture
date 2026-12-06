// The few GNOME Shell / Mutter APIs that differ between the supported
// versions (46-51). Everything version-specific goes through here, detected
// by feature rather than by version number. The versions in the comments were
// checked against each release (gnome/tests/compat).

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

/** @returns {Clutter.Backend} */
export function clutterBackend() {
    // GNOME 47+: the stage's context has the backend; 46 only has the global
    // one, which 51 removed.
    return global.stage.get_context?.()?.get_backend() ?? Clutter.get_default_backend();
}

/** @returns {Cogl.Context} */
export function coglContext() {
    return clutterBackend().get_cogl_context();
}

/** @returns {Clutter.Seat} */
export function defaultSeat() {
    return clutterBackend().get_default_seat();
}

/**
 * St.ImageContent.set_bytes; GNOME 48 added a Cogl context argument.
 *
 * @param {St.ImageContent} content
 * @param {GLib.Bytes} bytes
 * @param {Cogl.PixelFormat} format
 * @param {number} width
 * @param {number} height
 * @param {number} rowstride
 */
export function setImageBytes(content, bytes, format, width, height, rowstride) {
    if (content.set_bytes.length >= 6)
        content.set_bytes(coglContext(), bytes, format, width, height, rowstride);
    else
        content.set_bytes(bytes, format, width, height, rowstride);
}

/**
 * Construct params for a vertical St.BoxLayout: `orientation` replaced
 * `vertical` in GNOME 48.
 *
 * @param {object} params
 */
export function verticalBox(params) {
    return GObject.Object.find_property.call(St.BoxLayout, 'orientation')
        ? {...params, orientation: Clutter.Orientation.VERTICAL}
        : {...params, vertical: true};
}

// ---- cursors --------------------------------------------------------------

/**
 * Cursor names (Clutter.CursorType keys) and their closest Meta.Cursor, for
 * GNOME versions without per-actor cursors.
 */
const META_CURSORS = {
    DEFAULT: ['DEFAULT'],
    CROSSHAIR: ['CROSSHAIR'],
    MOVE: ['MOVE', 'MOVE_OR_RESIZE_WINDOW'],
    GRAB: ['GRAB', 'MOVE_OR_RESIZE_WINDOW'],
    GRABBING: ['GRABBING', 'MOVE_OR_RESIZE_WINDOW'],
    NWSE_RESIZE: ['NWSE_RESIZE', 'NW_RESIZE'],
    NESW_RESIZE: ['NESW_RESIZE', 'NE_RESIZE'],
    EW_RESIZE: ['EW_RESIZE', 'EAST_RESIZE'],
    NS_RESIZE: ['NS_RESIZE', 'NORTH_RESIZE'],
};

const actorCursors = new WeakMap();

function metaCursor(name) {
    for (const candidate of META_CURSORS[name] ?? ['DEFAULT']) {
        if (Meta.Cursor?.[candidate] !== undefined)
            return Meta.Cursor[candidate];
    }
    return Meta.Cursor.DEFAULT;
}

/**
 * Shows cursor `name` while the pointer is over `actor`.
 *
 * GNOME 50+ has per-actor cursors. Before that there is only the global
 * cursor, so it is set while the actor is hovered (or grabbed: `force`) and
 * reset when the pointer leaves; call resetCursor when the actor goes away.
 *
 * @param {Clutter.Actor} actor
 * @param {string} name - a Clutter.CursorType key, e.g. 'CROSSHAIR'
 * @param {boolean} [force] - set it even if the actor isn't hovered
 */
export function setCursor(actor, name, force = false) {
    if (actor.set_cursor_type && Clutter.CursorType) {
        actor.set_cursor_type(Clutter.CursorType[name] ?? Clutter.CursorType.DEFAULT);
        return;
    }
    let state = actorCursors.get(actor);
    if (!state) {
        state = {name: 'DEFAULT', active: false};
        actorCursors.set(actor, state);
        actor.connect('enter-event', () => {
            state.active = true;
            global.display.set_cursor(metaCursor(state.name));
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('leave-event', () => {
            if (state.active && !state.held)
                global.display.set_cursor(Meta.Cursor.DEFAULT);
            state.active = false;
            return Clutter.EVENT_PROPAGATE;
        });
    }
    const wasHeld = state.held;
    state.name = name;
    state.held = force;
    if (force || state.active || actor.hover)
        global.display.set_cursor(metaCursor(name));
    else if (wasHeld)
        global.display.set_cursor(Meta.Cursor.DEFAULT); // a drag ended outside it
}

/** Puts the global cursor back if `actor` had set it (GNOME 46-49). */
export function resetCursor(actor) {
    const state = actorCursors.get(actor);
    if (!state)
        return;
    actorCursors.delete(actor);
    if (state.active || state.held || actor.hover)
        global.display.set_cursor(Meta.Cursor.DEFAULT);
}

// ---- helper processes -----------------------------------------------------

/**
 * Starts argv as a Wayland client of the shell.
 *
 * @param {Gio.SubprocessLauncher} launcher
 * @param {string[]} argv
 * @returns {{client: Meta.WaylandClient, process: Gio.Subprocess}}
 */
export function spawnWaylandClient(launcher, argv) {
    let client, process;
    if (Meta.WaylandClient.new_subprocess) { // GNOME 49+
        client = Meta.WaylandClient.new_subprocess(global.context, launcher, argv);
        process = client.get_subprocess();
    } else {
        client = Meta.WaylandClient.new(global.context, launcher);
        process = client.spawnv(global.display, argv);
    }
    // The launcher still holds the child's end of the Wayland socket. Close
    // it now, or a killed helper's window lingers until the launcher is
    // garbage-collected (and is then torn down in the middle of GC).
    launcher.close?.();
    return {client, process};
}

/**
 * Keeps a helper window out of Alt+Tab, the dash and the overview. GNOME 49
 * moved this from the client to the window.
 */
export function hideFromWindowList(client, window) {
    if (window.hide_from_window_list)
        window.hide_from_window_list();
    else
        client.hide_from_window_list(window);
}
