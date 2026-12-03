// gjs -m gnome/tests/accelerator_test.js
import Gdk from 'gi://Gdk?version=4.0';
import System from 'system';

import {acceleratorForKeyPress} from '../extension/lib/accelerator.js';

const M = Gdk.ModifierType;
let failures = 0;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
    if (!ok)
        failures++;
}

check('Super+Shift+S', acceleratorForKeyPress(Gdk.KEY_S, 0, M.SUPER_MASK | M.SHIFT_MASK), {accel: '<Shift><Super>s'});
check('Ctrl+Alt+Print', acceleratorForKeyPress(Gdk.KEY_Print, 0, M.CONTROL_MASK | M.ALT_MASK), {accel: '<Control><Alt>Print'});
check('bare Print', acceleratorForKeyPress(Gdk.KEY_Print, 0, 0), {accel: 'Print'});
check('bare F9', acceleratorForKeyPress(Gdk.KEY_F9, 0, 0), {accel: 'F9'});
check('Caps Lock is ignored', acceleratorForKeyPress(Gdk.KEY_a, 0, M.CONTROL_MASK | M.LOCK_MASK), {accel: '<Control>a'});
check('Shift+Tab', acceleratorForKeyPress(Gdk.KEY_ISO_Left_Tab, 0, M.SHIFT_MASK | M.SUPER_MASK), {accel: '<Shift><Super>Tab'});
check('bare letter needs a modifier', 'error' in acceleratorForKeyPress(Gdk.KEY_a, 0, 0), true);
check('modifier alone waits', acceleratorForKeyPress(Gdk.KEY_Super_L, 0, M.SUPER_MASK), null);
check('Escape cancels', acceleratorForKeyPress(Gdk.KEY_Escape, 0, 0), {cancel: true});
check('BackSpace disables', acceleratorForKeyPress(Gdk.KEY_BackSpace, 0, 0), {clear: true});
check('Ctrl+BackSpace is a shortcut', acceleratorForKeyPress(Gdk.KEY_BackSpace, 0, M.CONTROL_MASK), {accel: '<Control>BackSpace'});

System.exit(failures ? 1 : 0);
