// Key press -> GSettings accelerator, for the shortcut editor in prefs.js.
// Kept free of Shell and Adw imports so it can be tested with plain gjs.

import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';

// Keys that make sense as a shortcut without Ctrl, Alt, Shift or Super.
const BARE_KEYS = new Set([
    Gdk.KEY_Print, Gdk.KEY_Pause, Gdk.KEY_Menu,
    ...Array.from({length: 24}, (_, i) => Gdk.KEY_F1 + i),
]);

/**
 * Turns a key press into an accelerator string, as GNOME Settings does.
 *
 * @returns {{accel?: string, clear?: boolean, cancel?: boolean, error?: string}|null}
 *   null while only modifiers are held
 */
export function acceleratorForKeyPress(keyval, keycode, state) {
    const mask = state & Gtk.accelerator_get_default_mod_mask() & ~Gdk.ModifierType.LOCK_MASK;
    if (mask === 0 && keyval === Gdk.KEY_Escape)
        return {cancel: true};
    if (mask === 0 && keyval === Gdk.KEY_BackSpace)
        return {clear: true};

    const lower = Gdk.keyval_to_lower(keyval);
    // Shift+Tab arrives as ISO_Left_Tab.
    const key = lower === Gdk.KEY_ISO_Left_Tab ? Gdk.KEY_Tab : lower;
    if ([Gdk.KEY_Shift_L, Gdk.KEY_Shift_R, Gdk.KEY_Control_L, Gdk.KEY_Control_R,
        Gdk.KEY_Alt_L, Gdk.KEY_Alt_R, Gdk.KEY_Super_L, Gdk.KEY_Super_R, Gdk.KEY_Meta_L,
        Gdk.KEY_Meta_R, Gdk.KEY_Hyper_L, Gdk.KEY_Hyper_R, Gdk.KEY_ISO_Level3_Shift].includes(key))
        return null;
    if (mask === 0 && !BARE_KEYS.has(key))
        return {error: 'Add Ctrl, Alt, Shift or Super, so the key still types normally.'};
    // GTK refuses Tab, but Mutter binds it fine (think Super+Tab).
    if (key !== Gdk.KEY_Tab && !Gtk.accelerator_valid(key, mask))
        return {error: 'That key cannot be used as a shortcut.'};
    return {accel: Gtk.accelerator_name_with_keycode(null, key, keycode, mask)};
}
