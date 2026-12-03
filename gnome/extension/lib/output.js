// Turns a capture request into a PNG and delivers it: file, clipboard,
// notification. Encoding runs in Shell.Screenshot.composite_to_stream, which
// reads the texture back on the main thread and writes the PNG off it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

Gio._promisify(Shell.Screenshot, 'composite_to_stream');
Gio._promisify(Gio.File.prototype, 'create_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async');
Gio._promisify(Gio.OutputStream.prototype, 'close_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');

/**
 * @typedef {object} CaptureRequest
 * @property {'region'|'window'|'screen'} kind
 * @property {Cogl.Texture} texture
 * @property {number[]|null} geometry - [x, y, w, h] in texture pixels, null = whole texture
 * @property {number} scale - texture pixels per logical pixel
 * @property {{texture: Cogl.Texture, x: number, y: number, scale: number}|null} cursor
 * @property {string} [description] - for logs
 */

/**
 * @param {CaptureRequest} request
 * @returns {Promise<{bytes: GLib.Bytes, width: number, height: number}>}
 */
export async function encodePng(request) {
    const stream = Gio.MemoryOutputStream.new_resizable();
    const [x, y, w, h] = request.geometry ?? [0, 0, -1, -1];
    const cursor = request.cursor ?? {texture: null, x: 0, y: 0, scale: 1};
    const pixbuf = await Shell.Screenshot.composite_to_stream(
        request.texture,
        x, y, w, h,
        request.scale,
        cursor.texture, cursor.x, cursor.y, cursor.scale,
        stream);
    stream.close(null);
    return {bytes: stream.steal_as_bytes(), width: pixbuf.width, height: pixbuf.height};
}

/**
 * Encodes straight into a new private file (mode 0600).
 *
 * @param {CaptureRequest} request
 * @param {Gio.File} file - must not exist yet
 * @returns {Promise<{width: number, height: number}>}
 */
export async function encodePngToFile(request, file) {
    const stream = file.create(Gio.FileCreateFlags.PRIVATE, null);
    const [x, y, w, h] = request.geometry ?? [0, 0, -1, -1];
    const cursor = request.cursor ?? {texture: null, x: 0, y: 0, scale: 1};
    try {
        const pixbuf = await Shell.Screenshot.composite_to_stream(
            request.texture,
            x, y, w, h,
            request.scale,
            cursor.texture, cursor.x, cursor.y, cursor.scale,
            stream);
        await stream.close_async(GLib.PRIORITY_DEFAULT, null);
        return {width: pixbuf.width, height: pixbuf.height};
    } catch (e) {
        stream.close(null);
        file.delete_async(GLib.PRIORITY_DEFAULT, null, null);
        throw e;
    }
}

const TEXT_MIME_TYPES = new Set(['text/plain', 'text/plain;charset=utf-8']);
const CLIPBOARD_MIME_TYPES = new Set([...TEXT_MIME_TYPES, 'image/png', 'image/heic', 'text/uri-list']);

/**
 * Puts a file's contents on the clipboard.
 *
 * @param {Gio.File} file
 * @param {string} mime
 * @returns {Promise<boolean>}
 */
export async function copyFileToClipboard(file, mime) {
    if (!CLIPBOARD_MIME_TYPES.has(mime))
        return false;
    const [contents] = await file.load_contents_async(null);
    const clipboard = St.Clipboard.get_default();
    if (TEXT_MIME_TYPES.has(mime))
        clipboard.set_text(St.ClipboardType.CLIPBOARD, new TextDecoder().decode(contents));
    else
        clipboard.set_content(St.ClipboardType.CLIPBOARD, mime, new GLib.Bytes(contents));
    return true;
}

function expandHome(path) {
    if (path === '~')
        return GLib.get_home_dir();
    if (path.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]);
    return path;
}

/**
 * @param {Gio.Settings} settings
 * @returns {Gio.File}
 */
export function screenshotDirectory(settings) {
    const configured = settings.get_string('save-directory').trim();
    if (configured)
        return Gio.File.new_for_path(expandHome(configured));
    const pictures = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) ??
        GLib.get_home_dir();
    return Gio.File.new_for_path(GLib.build_filenamev([pictures, 'Screenshots']));
}

/**
 * @param {Gio.Settings} settings
 * @param {GLib.DateTime} time
 * @returns {string} file name stem, safe to use as one path component
 */
export function fileStem(settings, time) {
    const template = settings.get_string('filename-template') || 'Screenshot from %Y-%m-%d %H-%M-%S';
    const formatted = time.format(template) ?? time.format('%Y-%m-%d %H-%M-%S');
    const safe = formatted.replaceAll('/', '-').replaceAll('\0', '').trim();
    return safe && safe !== '.' && safe !== '..' ? safe : 'Screenshot';
}

/**
 * Writes bytes to a new file in dir, adding -1, -2, ... on name clashes.
 *
 * @param {GLib.Bytes} bytes
 * @param {Gio.File} dir
 * @param {string} stem
 * @returns {Promise<Gio.File>}
 */
async function writeUnique(bytes, dir, stem) {
    try {
        dir.make_directory_with_parents(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
            throw e;
    }

    for (let i = 0; i < 1000; i++) {
        const suffix = i === 0 ? '' : `-${i}`;
        const file = dir.get_child(`${stem}${suffix}.png`);
        let stream;
        try {
            stream = await file.create_async(Gio.FileCreateFlags.NONE, GLib.PRIORITY_DEFAULT, null);
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                continue;
            throw e;
        }
        await stream.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, null);
        await stream.close_async(GLib.PRIORITY_DEFAULT, null);
        return file;
    }
    throw new Error(`No free file name for ${stem} in ${dir.get_path()}`);
}

export function saveToDiskAllowed() {
    const lockdown = new Gio.Settings({schema_id: 'org.gnome.desktop.lockdown'});
    return !lockdown.get_boolean('disable-save-to-disk');
}

function showInFiles(file) {
    // Selects the file in the file manager; falls back to opening the folder.
    Gio.DBus.session.call(
        'org.freedesktop.FileManager1',
        '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1',
        'ShowItems',
        new GLib.Variant('(ass)', [[file.get_uri()], '']),
        null, Gio.DBusCallFlags.NONE, -1, null,
        (connection, result) => {
            try {
                connection.call_finish(result);
            } catch {
                Gio.app_info_launch_default_for_uri(
                    file.get_parent().get_uri(), global.create_app_launch_context(0, -1));
            }
        });
}

let notificationSource = null;

function getNotificationSource() {
    if (!notificationSource) {
        notificationSource = new MessageTray.Source({
            title: 'HyprCapture',
            iconName: 'applets-screenshooter-symbolic',
        });
        notificationSource.connect('destroy', () => {
            notificationSource = null;
        });
        Main.messageTray.add(notificationSource);
    }
    return notificationSource;
}

/** Call from Extension.disable(). */
export function destroyNotificationSource() {
    notificationSource?.destroy();
    notificationSource = null;
}

/**
 * @param {object} notification
 * @param {string} notification.title
 * @param {string} notification.body
 * @param {Gio.File|null} [notification.file] - saved image: icon, open, Show in Files
 */
export function showNotification({title, body, file = null}) {
    const notification = new MessageTray.Notification({
        source: getNotificationSource(),
        title,
        body,
        gicon: file ? new Gio.FileIcon({file}) : null,
        isTransient: true,
    });
    if (file) {
        notification.addAction('Show in Files', () => showInFiles(file));
        notification.connect('activated', () => {
            Gio.app_info_launch_default_for_uri(
                file.get_uri(), global.create_app_launch_context(0, -1));
        });
    }
    getNotificationSource().addNotification(notification);
}

function notify(file, copied) {
    const body = [
        file ? `Saved to ${file.get_parent().get_path()}` : null,
        copied ? 'Copied to the clipboard' : null,
    ].filter(Boolean).join('. ');
    showNotification({title: 'Screenshot captured', body, file});
}

/**
 * Encodes and delivers a capture according to the settings.
 *
 * @param {CaptureRequest} request
 * @param {Gio.Settings} settings
 * @param {import('./log.js').Timings} [timings]
 * @returns {Promise<{file: Gio.File|null, width: number, height: number}>}
 */
export async function deliver(request, settings, timings = null) {
    const {bytes, width, height} = await encodePng(request);
    timings?.mark('encode');

    const copy = settings.get_boolean('copy-to-clipboard');
    if (copy)
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);

    let file = null;
    if (settings.get_boolean('save-to-file') && saveToDiskAllowed()) {
        const stem = fileStem(settings, GLib.DateTime.new_now_local());
        file = await writeUnique(bytes, screenshotDirectory(settings), stem);
        timings?.mark('write');
    }

    if (settings.get_boolean('show-notification') && (file || copy))
        notify(file, copy);

    return {file, width, height};
}
