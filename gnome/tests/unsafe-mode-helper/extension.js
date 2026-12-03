// TEST ONLY: used by gnome/tests/nested_smoke.py inside a throwaway headless
// GNOME Shell. Unsafe mode lets any session-bus client run code in the shell,
// so this must never be installed in a real session.

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class UnsafeModeHelper extends Extension {
    enable() {
        this._previous = global.context.unsafe_mode;
        global.context.unsafe_mode = true;
    }

    disable() {
        global.context.unsafe_mode = this._previous ?? false;
    }
}
