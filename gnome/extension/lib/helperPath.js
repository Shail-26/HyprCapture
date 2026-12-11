// Where the editor (the hyprcapture-ui helper) is. GLib only, so that the
// preferences window can use it too.

import GLib from 'gi://GLib';

export const HELPER_NAME = 'hyprcapture-ui';

/** Where to get the editor: the AppImage on the project's releases page. */
export const HELPER_DOWNLOAD_URL = 'https://github.com/Shail-26/HyprCapture/releases/latest';

export function expandHome(path) {
    if (path === '~' || path.startsWith('~/'))
        return GLib.get_home_dir() + path.slice(1);
    return path;
}

/** @returns {boolean} whether path can be run as the helper */
export function isUsableHelper(path) {
    return GLib.path_is_absolute(path) &&
        GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE) &&
        !GLib.file_test(path, GLib.FileTest.IS_DIR);
}

/**
 * The configured helper, or else hyprcapture-ui from PATH or ~/.local/bin
 * (which the session's PATH often lacks).
 *
 * @param {Gio.Settings} settings
 * @returns {string|null} absolute path of the helper, or null if missing
 */
export function findHelper(settings) {
    const configured = expandHome(settings.get_string('helper-path').trim());
    if (configured)
        return isUsableHelper(configured) ? configured : null;
    const local = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', HELPER_NAME]);
    return GLib.find_program_in_path(HELPER_NAME) ?? (isUsableHelper(local) ? local : null);
}
