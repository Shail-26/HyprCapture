// HyprCapture for GNOME: the GNOME Shell side of the port.
//
// Shortcuts, frozen-screen overlay, region / window / screen capture and
// file + clipboard + notification output live here (Phase 1). After a
// selection, the Qt helper's annotation editor takes over in place when the
// helper is installed (Phase 2, lib/editor.js). The result thumbnail, pins and
// window backgrounds are drawn here too (Phase 3). See PLAN.md.

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {CaptureController} from './lib/controller.js';
import {destroyNotificationSource} from './lib/output.js';
import {PrintKeyTakeover} from './lib/printKey.js';

const KEYBINDING_MODES = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;

export default class HyprCaptureExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._controller = new CaptureController(this._settings);
        this._keybindings = [];

        const openDefault = () =>
            this._controller.openOverlay(this._settings.get_string('default-mode'));

        this._addKeybinding('open-overlay', openDefault);
        this._addKeybinding('open-overlay-window', () => this._controller.openOverlay('window'));
        this._addKeybinding('capture-fullscreen', () => this._controller.captureFullscreen());
        this._printKey = new PrintKeyTakeover(this._settings, openDefault, KEYBINDING_MODES);
    }

    disable() {
        // Runs on lock too (session-modes is "user" only), so everything the
        // overlay holds must go: grab, actors, GPU snapshots, notifications.
        this._printKey?.destroy();
        this._printKey = null;

        for (const name of this._keybindings ?? [])
            Main.wm.removeKeybinding(name);
        this._keybindings = null;

        this._controller?.destroy();
        this._controller = null;

        destroyNotificationSource();
        this._settings = null;
    }

    _addKeybinding(name, handler) {
        Main.wm.addKeybinding(name, this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, KEYBINDING_MODES, handler);
        this._keybindings.push(name);
    }
}
