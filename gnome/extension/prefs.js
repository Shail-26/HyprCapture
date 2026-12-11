import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {acceleratorForKeyPress} from './lib/accelerator.js';
import {HELPER_DOWNLOAD_URL, expandHome, findHelper, isUsableHelper} from './lib/helperPath.js';

const MODES = [
    ['fusion', 'Auto (drag for a region, click for a window)'],
    ['region', 'Region'],
    ['window', 'Window'],
    ['screen', 'Screen'],
];

const SCOPES = [
    ['monitor', 'Monitor under the pointer'],
    ['all', 'All monitors'],
];

const WINDOW_BACKGROUNDS = [
    ['transparent', 'Transparent'],
    ['follow-system', 'Follow the system style'],
    ['white', 'White'],
    ['black', 'Black'],
    ['real', 'What is behind the window'],
];

const THUMBNAIL_POSITIONS = [
    ['bottom-right', 'Bottom right'],
    ['bottom-left', 'Bottom left'],
    ['top-right', 'Top right'],
    ['top-left', 'Top left'],
];

const SHORTCUTS = [
    ['open-overlay', 'Open overlay'],
    ['open-overlay-window', 'Open overlay in window mode'],
    ['capture-fullscreen', 'Capture screen'],
];

function comboRow(settings, key, title, choices) {
    const row = new Adw.ComboRow({
        title,
        model: Gtk.StringList.new(choices.map(([, label]) => label)),
    });
    const sync = () => {
        const index = choices.findIndex(([value]) => value === settings.get_string(key));
        row.selected = Math.max(0, index);
    };
    sync();
    row.connect('notify::selected', () => {
        const value = choices[row.selected]?.[0];
        if (value && value !== settings.get_string(key))
            settings.set_string(key, value);
    });
    settings.connect(`changed::${key}`, sync);
    return row;
}

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper) {
    const row = Adw.SpinRow.new_with_range(lower, upper, 1);
    row.title = title;
    row.subtitle = subtitle;
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function entryRow(settings, key, title) {
    const row = new Adw.EntryRow({title});
    settings.bind(key, row, 'text', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/** Whether the editor was found, with a download link while it wasn't. */
function editorStatusRow(settings) {
    const row = new Adw.ActionRow({title: 'Editor', use_markup: false});
    const download = new Gtk.LinkButton({
        label: 'Get the editor',
        uri: HELPER_DOWNLOAD_URL,
        valign: Gtk.Align.CENTER,
    });
    row.add_suffix(download);
    const update = () => {
        const path = findHelper(settings);
        if (path)
            row.subtitle = `Using ${path}`;
        else if (settings.get_string('helper-path').trim())
            row.subtitle = 'The program set below can’t be used: choose the downloaded AppImage again.';
        else
            row.subtitle = 'Not installed: captures are saved directly. Download the AppImage, then choose it below.';
        download.visible = !path;
    };
    settings.connect('changed::helper-path', update);
    update();
    return row;
}

/** Makes a file the user picked as the editor executable for them. */
function makeExecutable(file) {
    const info = file.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null);
    const mode = info.get_attribute_uint32('unix::mode');
    if (!(mode & 0o100))
        file.set_attribute_uint32('unix::mode', mode | 0o100, Gio.FileQueryInfoFlags.NONE, null);
}

/** The helper path, flagged when it can't be used (it must be absolute). */
function helperRow(settings) {
    const row = entryRow(settings, 'helper-path', 'Editor program (empty: hyprcapture-ui from PATH or ~/.local/bin)');
    const warning = new Gtk.Image({
        icon_name: 'dialog-warning-symbolic',
        tooltip_text: 'Not an executable file. Give the full path, e.g. /home/you/Applications/Frostshot-Editor-x86_64.AppImage',
        css_classes: ['error'],
        visible: false,
    });
    row.add_suffix(warning);
    const choose = new Gtk.Button({
        icon_name: 'document-open-symbolic',
        tooltip_text: 'Choose…',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    choose.connect('clicked', () => {
        const dialog = new Gtk.FileDialog({title: 'Choose the Frostshot Editor', modal: true});
        dialog.open(row.get_root(), null, (_dialog, result) => {
            let file;
            try {
                file = dialog.open_finish(result);
            } catch {
                return; // cancelled
            }
            const path = file?.get_path();
            if (!path)
                return;
            try {
                makeExecutable(file);
            } catch (e) {
                console.warn(`[frostshot] could not make ${path} executable: ${e.message}`);
            }
            settings.set_string('helper-path', path);
        });
    });
    row.add_suffix(choose);
    const check = () => {
        const path = expandHome(row.text.trim());
        const bad = path !== '' && !isUsableHelper(path);
        warning.visible = bad;
        if (bad)
            row.add_css_class('error');
        else
            row.remove_css_class('error');
    };
    row.connect('notify::text', check);
    check();
    return row;
}

/** Opens a dialog that records the next key combination for key. */
function editShortcut(parent, settings, key, title) {
    const status = new Adw.StatusPage({
        icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        title: `Set “${title}”`,
        description: 'Press the new shortcut.\nEsc cancels, Backspace disables it.',
    });
    const dialog = new Adw.Dialog({
        title: 'Set Shortcut',
        content_width: 440,
        child: new Adw.ToolbarView({content: status}),
    });
    dialog.child.add_top_bar(new Adw.HeaderBar());

    const controller = new Gtk.EventControllerKey();
    controller.connect('key-pressed', (_controller, keyval, keycode, state) => {
        const result = acceleratorForKeyPress(keyval, keycode, state);
        if (!result)
            return Gdk.EVENT_STOP;
        if (result.error) {
            status.description = `${result.error}\nEsc cancels, Backspace disables it.`;
            return Gdk.EVENT_STOP;
        }
        if (result.clear)
            settings.set_strv(key, []);
        else if (result.accel)
            settings.set_strv(key, [result.accel]);
        dialog.close();
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(controller);
    dialog.present(parent);
}

function shortcutRow(settings, key, title) {
    const label = new Gtk.ShortcutLabel({
        disabled_text: 'Disabled',
        valign: Gtk.Align.CENTER,
    });
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: 'Reset to default',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    const row = new Adw.ActionRow({title, activatable: true});
    row.add_suffix(label);
    row.add_suffix(reset);

    const sync = () => {
        const accels = settings.get_strv(key);
        label.accelerator = accels[0] ?? '';
        reset.sensitive = settings.get_user_value(key) !== null;
    };
    sync();
    settings.connect(`changed::${key}`, sync);
    reset.connect('clicked', () => settings.reset(key));
    row.connect('activated', () => editShortcut(row, settings, key, title));
    return row;
}


export default class FrostshotPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'applets-screenshooter-symbolic',
        });
        window.add(page);

        const capture = new Adw.PreferencesGroup({title: 'Capture'});
        capture.add(comboRow(settings, 'default-mode', 'Default mode', MODES));
        capture.add(comboRow(settings, 'fullscreen-scope', 'Full-screen capture', SCOPES));
        capture.add(switchRow(settings, 'adjust-selection', 'Adjust regions before capturing',
            'Handles to resize, drag to move, arrow keys to nudge; Enter or double-click captures'));
        capture.add(switchRow(settings, 'show-magnifier', 'Magnifier',
            'A zoomed view next to the pointer while selecting'));
        capture.add(switchRow(settings, 'include-cursor', 'Include pointer'));
        capture.add(switchRow(settings, 'remove-window-shadow', 'Remove window shadows',
            'Crop window captures to the window outline'));
        capture.add(comboRow(settings, 'window-background', 'Window background', WINDOW_BACKGROUNDS));
        page.add(capture);

        const output = new Adw.PreferencesGroup({title: 'Output'});
        output.add(switchRow(settings, 'save-to-file', 'Save to file'));
        output.add(entryRow(settings, 'save-directory', 'Folder (empty: Pictures/Screenshots)'));
        output.add(entryRow(settings, 'filename-template', 'File name (date format, e.g. %Y-%m-%d)'));
        output.add(switchRow(settings, 'copy-to-clipboard', 'Copy to clipboard'));
        output.add(switchRow(settings, 'show-notification', 'Show notification'));
        page.add(output);

        const thumbnail = new Adw.PreferencesGroup({
            title: 'Thumbnail',
            description: 'Click to open, right-click for more. Swipe right to close, swipe down to delete.',
        });
        thumbnail.add(switchRow(settings, 'show-thumbnail', 'Show a thumbnail after capturing'));
        const position = comboRow(settings, 'thumbnail-position', 'Position', THUMBNAIL_POSITIONS);
        const timeout = spinRow(settings, 'thumbnail-timeout', 'Close after (seconds)',
            '0 keeps it until closed', 0, 60);
        for (const row of [position, timeout]) {
            settings.bind('show-thumbnail', row, 'sensitive', Gio.SettingsBindFlags.GET);
            thumbnail.add(row);
        }
        page.add(thumbnail);

        const editor = new Adw.PreferencesGroup({
            title: 'Editor',
            description: 'Annotating, OCR and pinning from the editor come from Frostshot Editor (hyprcapture-ui), a separate download.',
        });
        editor.add(editorStatusRow(settings));
        editor.add(switchRow(settings, 'open-editor', 'Open the editor after selecting',
            'Without the helper, captures are saved directly'));
        editor.add(helperRow(settings));
        page.add(editor);

        const development = new Adw.PreferencesGroup({title: 'Development'});
        development.add(switchRow(settings, 'log-timings', 'Log capture timings',
            'journalctl --user -f -o cat /usr/bin/gnome-shell | grep frostshot'));
        page.add(development);

        const shortcutsPage = new Adw.PreferencesPage({
            title: 'Shortcuts',
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
        });
        window.add(shortcutsPage);
        const shortcuts = new Adw.PreferencesGroup({
            title: 'Shortcuts',
            description: 'Click a shortcut to change it.',
        });
        for (const [key, title] of SHORTCUTS)
            shortcuts.add(shortcutRow(settings, key, title));
        shortcuts.add(switchRow(settings, 'use-print-key', 'Use the Print key',
            'Takes Print from GNOME\'s built-in screenshot tool while enabled'));
        const printRow = shortcutRow(settings, 'print-key-binding', 'Key taken from GNOME');
        settings.bind('use-print-key', printRow, 'sensitive', Gio.SettingsBindFlags.GET);
        shortcuts.add(printRow);
        shortcutsPage.add(shortcuts);
    }
}
