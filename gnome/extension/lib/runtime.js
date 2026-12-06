// The helper's private runtime folder, shared with the extension.
//
// The Qt helper only reads input files from, and writes handoff files to,
// /dev/shm/hyprcapture-<uid> (or <tmp>/hyprcapture-<uid> without /dev/shm),
// a 0700 directory owned by the user; see privateRuntimeRoot() in
// src/ui/clipboard_utils.cpp. The extension uses the same folder.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');

const ATTRIBUTES = 'standard::type,unix::uid,unix::mode';

let counter = 0;

function uid() {
    return new Gio.Credentials().get_unix_user();
}

function ensurePrivateDirectory(path) {
    const dir = Gio.File.new_for_path(path);
    try {
        dir.make_directory(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) {
            console.warn(`[frostshot] runtime folder ${path}: ${e.message}`);
            return false;
        }
    }
    const info = dir.query_info(ATTRIBUTES, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() !== Gio.FileType.DIRECTORY ||
        info.get_attribute_uint32('unix::uid') !== uid()) {
        console.warn(`[frostshot] runtime folder ${path}: not a directory owned by uid ${uid()}`);
        return false;
    }
    if ((info.get_attribute_uint32('unix::mode') & 0o777) !== 0o700) {
        dir.set_attribute_uint32('unix::mode', 0o40700,
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    }
    return true;
}

/** @returns {string|null} the private folder, created if needed */
export function runtimeDirectory() {
    const name = `hyprcapture-${uid()}`;
    for (const base of ['/dev/shm', GLib.get_tmp_dir()]) {
        if (!GLib.file_test(base, GLib.FileTest.IS_DIR))
            continue;
        const path = GLib.build_filenamev([base, name]);
        try {
            if (ensurePrivateDirectory(path))
                return path;
        } catch (e) {
            console.warn(`[frostshot] runtime folder ${path}: ${e.message}`);
        }
    }
    return null;
}

/**
 * @param {string} dir - from runtimeDirectory()
 * @param {string} prefix
 * @param {string} suffix
 * @returns {Gio.File} a new, unused path in the folder
 */
export function runtimeFile(dir, prefix, suffix) {
    const name = `gnome-${prefix}-${GLib.get_monotonic_time()}-${counter++}${suffix}`;
    return Gio.File.new_for_path(GLib.build_filenamev([dir, name]));
}

/**
 * True when path is a regular file directly inside dir. Paths the helper
 * sends are checked with this before the extension reads or deletes them.
 *
 * @param {string} dir
 * @param {string} path
 */
export function isRuntimeFile(dir, path) {
    if (typeof path !== 'string' || !path.startsWith(`${dir}/`) || path.slice(dir.length + 1).includes('/'))
        return false;
    try {
        const info = Gio.File.new_for_path(path).query_info(ATTRIBUTES,
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        return info.get_file_type() === Gio.FileType.REGULAR &&
            info.get_attribute_uint32('unix::uid') === uid();
    } catch {
        return false;
    }
}

const STALE_SECONDS = 10 * 60;

/**
 * Deletes this extension's leftovers (gnome-* files older than ten minutes):
 * staged images whose encode was cut short when the shell stopped, or
 * clipboard handoffs from a helper that outlived it. Younger files may
 * belong to another shell of the same user, such as a nested test session.
 *
 * @param {string} dir - from runtimeDirectory()
 */
export function removeStaleFiles(dir) {
    const now = GLib.get_real_time() / 1e6;
    Gio.File.new_for_path(dir).enumerate_children_async(
        'standard::name,standard::type,time::modified,unix::uid',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_LOW, null,
        async (folder, res) => {
            try {
                const enumerator = folder.enumerate_children_finish(res);
                for (;;) {
                    // eslint-disable-next-line no-await-in-loop
                    const infos = await enumerator.next_files_async(64, GLib.PRIORITY_LOW, null);
                    if (infos.length === 0)
                        break;
                    for (const info of infos) {
                        if (info.get_name().startsWith('gnome-') &&
                            info.get_file_type() === Gio.FileType.REGULAR &&
                            info.get_attribute_uint32('unix::uid') === uid() &&
                            now - info.get_attribute_uint64('time::modified') > STALE_SECONDS)
                            removeQuietly(folder.get_child(info.get_name()));
                    }
                }
                enumerator.close_async(GLib.PRIORITY_LOW, null, null);
            } catch (e) {
                console.warn(`[frostshot] cleaning ${dir}: ${e.message}`);
            }
        });
}

/** Deletes a file, ignoring errors (it may already be gone). */
export function removeQuietly(file) {
    file?.delete_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
        try {
            f.delete_finish(res);
        } catch {}
    });
}
