// Optional takeover of the Print key from GNOME's built-in screenshot tool.
//
// Mutter cannot give one accelerator to two bindings, so while use-print-key
// is on, the accelerators in print-key-binding are removed from
// org.gnome.shell.keybindings show-screenshot-ui and handed back when the
// setting is turned off or the extension is disabled.
//
// GNOME's original value is stored in saved-print-binding the first time only.
// If the shell crashes while the takeover is active, the next enable must not
// record the already-modified value as the original.

import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SHELL_KEYBINDINGS_SCHEMA = 'org.gnome.shell.keybindings';
const BUILTIN_KEY = 'show-screenshot-ui';
const OUR_KEY = 'print-key-binding';
const SAVED_KEY = 'saved-print-binding';

export class PrintKeyTakeover {
    /**
     * @param {Gio.Settings} settings - the extension's settings
     * @param {() => void} handler
     * @param {number} actionModes - Shell.ActionMode flags
     */
    constructor(settings, handler, actionModes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW) {
        this._settings = settings;
        this._handler = handler;
        this._actionModes = actionModes;
        this._shellSettings = new Gio.Settings({schema_id: SHELL_KEYBINDINGS_SCHEMA});
        this._active = false;
        this._changedIds = [
            settings.connect('changed::use-print-key', () => this._sync()),
            // A new key (from the preferences): give the old one back, take the new one.
            settings.connect(`changed::${OUR_KEY}`, () => {
                if (!this._active)
                    return;
                this._release();
                this._take();
            }),
        ];
        this._sync();
    }

    _sync() {
        const wanted = this._settings.get_boolean('use-print-key');
        if (wanted && !this._active)
            this._take();
        else if (!wanted && this._active)
            this._release();
    }

    _take() {
        const ours = this._settings.get_strv(OUR_KEY);
        const builtin = this._shellSettings.get_strv(BUILTIN_KEY);

        if (this._settings.get_strv(SAVED_KEY).length === 0) {
            const taken = builtin.filter(accel => ours.includes(accel));
            if (taken.length > 0)
                this._settings.set_strv(SAVED_KEY, taken);
        }

        const remaining = builtin.filter(accel => !ours.includes(accel));
        if (remaining.length !== builtin.length)
            this._shellSettings.set_strv(BUILTIN_KEY, remaining);

        Main.wm.addKeybinding(OUR_KEY, this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, this._actionModes, this._handler);
        this._active = true;
    }

    _release() {
        Main.wm.removeKeybinding(OUR_KEY);

        // Give back only what we took, keeping any changes made meanwhile.
        const saved = this._settings.get_strv(SAVED_KEY);
        if (saved.length > 0) {
            const current = this._shellSettings.get_strv(BUILTIN_KEY);
            const restored = [...current, ...saved.filter(accel => !current.includes(accel))];
            if (restored.length !== current.length)
                this._shellSettings.set_strv(BUILTIN_KEY, restored);
            this._settings.set_strv(SAVED_KEY, []);
        }
        this._active = false;
    }

    destroy() {
        for (const id of this._changedIds)
            this._settings.disconnect(id);
        if (this._active)
            this._release();
    }
}
