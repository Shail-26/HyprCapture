// Turns a capture request into a PNG and delivers it: file, clipboard,
// notification. Encoding runs in Shell.Screenshot.composite_to_stream, which
// reads the texture back on the main thread and writes the PNG off it.

import GdkPixbuf from 'gi://GdkPixbuf';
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
 * @property {WindowBackground|null} [background] - fills transparent window pixels
 * @property {string} [description] - for logs
 */

/**
 * @typedef {object} WindowBackground
 * @property {'white'|'black'|'follow-system'|'real'} mode
 * @property {{texture: Cogl.Texture, geometry: number[], scale: number}|null} stage -
 *   for 'real': the frozen screen under the window; geometry may reach past
 *   the texture and is clipped
 */

/**
 * Reads the request back and encodes it; the pixbuf is the decoded result.
 *
 * @param {CaptureRequest} request
 * @param {Gio.OutputStream} stream
 * @returns {Promise<GdkPixbuf.Pixbuf>}
 */
function compositeToStream(request, stream) {
    const [x, y, w, h] = request.geometry ?? [0, 0, -1, -1];
    const cursor = request.cursor ?? {texture: null, x: 0, y: 0, scale: 1};
    return Shell.Screenshot.composite_to_stream(
        request.texture,
        x, y, w, h,
        request.scale,
        cursor.texture, cursor.x, cursor.y, cursor.scale,
        stream);
}

/** Encodes a pixbuf as PNG in a worker thread. */
function savePixbufToStream(pixbuf, stream) {
    return new Promise((resolve, reject) => {
        pixbuf.save_to_streamv_async(stream, 'png', [], [], null, (p, res) => {
            try {
                resolve(GdkPixbuf.Pixbuf.save_to_stream_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/** @returns {Promise<GdkPixbuf.Pixbuf>} the request's pixels, PNG output discarded */
async function readPixbuf(request) {
    const scratch = Gio.MemoryOutputStream.new_resizable();
    const pixbuf = await compositeToStream(request, scratch);
    scratch.close(null);
    return pixbuf;
}

const LIGHT_BACKGROUND = 0xfafafa;
const DARK_BACKGROUND = 0x242424;

function systemBackgroundColor() {
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    return iface.get_string('color-scheme') === 'prefer-dark' ? DARK_BACKGROUND : LIGHT_BACKGROUND;
}

function withAlpha(pixbuf) {
    return pixbuf.get_has_alpha() ? pixbuf : pixbuf.add_alpha(false, 0, 0, 0);
}

/**
 * The frozen screen under the window, at the window image's size. Parts
 * outside the screen stay transparent.
 *
 * @returns {Promise<GdkPixbuf.Pixbuf|null>}
 */
async function stageBackdrop(stage, width, height) {
    const texWidth = stage.texture.get_width();
    const texHeight = stage.texture.get_height();
    const [gx, gy, gw, gh] = stage.geometry;
    const x0 = Math.max(0, gx);
    const y0 = Math.max(0, gy);
    const x1 = Math.min(texWidth, gx + gw);
    const y1 = Math.min(texHeight, gy + gh);
    if (x1 <= x0 || y1 <= y0 || gw <= 0 || gh <= 0)
        return null;

    let crop = withAlpha(await readPixbuf({
        texture: stage.texture, geometry: [x0, y0, x1 - x0, y1 - y0], scale: stage.scale, cursor: null,
    }));
    // Stage and window textures can differ in scale: map stage pixels onto
    // window pixels.
    const sx = width / gw;
    const sy = height / gh;
    const dx = Math.round((x0 - gx) * sx);
    const dy = Math.round((y0 - gy) * sy);
    const dw = Math.min(width - dx, Math.max(1, Math.round((x1 - x0) * sx)));
    const dh = Math.min(height - dy, Math.max(1, Math.round((y1 - y0) * sy)));
    if (dw <= 0 || dh <= 0)
        return null;
    if (crop.get_width() !== dw || crop.get_height() !== dh)
        crop = crop.scale_simple(dw, dh, GdkPixbuf.InterpType.BILINEAR);

    const backdrop = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, width, height);
    backdrop.fill(0);
    crop.copy_area(0, 0, dw, dh, backdrop, dx, dy);
    return backdrop;
}

/**
 * Keeps opaque window pixels and takes every other pixel (rounded corners,
 * shadows, translucent parts) from the screen as it was shown. Blending
 * instead would draw a shadow over a screen that already has it.
 */
function mergeOverBackdrop(window, backdrop) {
    const width = window.get_width();
    const height = window.get_height();
    const stride = window.get_rowstride();
    // A copy: the pixbuf's own bytes are immutable.
    const pixels = new Uint8Array(window.read_pixel_bytes().toArray());
    const under = backdrop.read_pixel_bytes().toArray();
    const underStride = backdrop.get_rowstride();
    for (let y = 0; y < height; y++) {
        let i = y * stride;
        let j = y * underStride;
        for (let x = 0; x < width; x++, i += 4, j += 4) {
            if (pixels[i + 3] === 255 || under[j + 3] === 0)
                continue;
            pixels[i] = under[j];
            pixels[i + 1] = under[j + 1];
            pixels[i + 2] = under[j + 2];
            pixels[i + 3] = under[j + 3];
        }
    }
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(pixels),
        GdkPixbuf.Colorspace.RGB, true, 8, width, height, stride);
}

/**
 * @param {CaptureRequest} request - with a background
 * @returns {Promise<GdkPixbuf.Pixbuf>}
 */
async function renderWithBackground(request) {
    const window = withAlpha(await readPixbuf(request));
    const {mode, stage} = request.background;
    const width = window.get_width();
    const height = window.get_height();
    if (mode === 'real') {
        const backdrop = stage ? await stageBackdrop(stage, width, height) : null;
        if (backdrop)
            return mergeOverBackdrop(window, backdrop);
        // Nothing of the window was on screen: a plain fill is the best guess.
    }
    const color = mode === 'white' ? 0xffffff : mode === 'black' ? 0x000000 : systemBackgroundColor();
    return window.composite_color_simple(width, height, GdkPixbuf.InterpType.NEAREST,
        255, 64, color, color);
}

/**
 * @param {CaptureRequest} request
 * @returns {Promise<{bytes: GLib.Bytes, width: number, height: number}>}
 */
export async function encodePng(request) {
    const stream = Gio.MemoryOutputStream.new_resizable();
    let pixbuf;
    if (request.background) {
        pixbuf = await renderWithBackground(request);
        await savePixbufToStream(pixbuf, stream);
    } else {
        pixbuf = await compositeToStream(request, stream);
    }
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
    try {
        let pixbuf;
        if (request.background) {
            pixbuf = await renderWithBackground(request);
            await savePixbufToStream(pixbuf, stream);
        } else {
            pixbuf = await compositeToStream(request, stream);
        }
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
 * @param {object} [options]
 * @param {boolean} [options.keepPrevious] - snapshot the clipboard first
 * @returns {Promise<{bytes: GLib.Bytes, previous: {mime: string, bytes: GLib.Bytes}|null}|null>}
 *   null when the type is not allowed
 */
export async function copyFileToClipboard(file, mime, {keepPrevious = false} = {}) {
    if (!CLIPBOARD_MIME_TYPES.has(mime))
        return null;
    const [contents] = await file.load_contents_async(null);
    const bytes = new GLib.Bytes(contents);
    const previous = keepPrevious ? await snapshotClipboard().catch(() => null) : null;
    const clipboard = St.Clipboard.get_default();
    if (TEXT_MIME_TYPES.has(mime))
        clipboard.set_text(St.ClipboardType.CLIPBOARD, new TextDecoder().decode(contents));
    else
        clipboard.set_content(St.ClipboardType.CLIPBOARD, mime, bytes);
    return {bytes, previous};
}

// Clipboard contents worth putting back, best first.
const RESTORE_MIME_TYPES = [
    'image/png', 'text/uri-list', 'text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING',
];
const MAX_RESTORE_BYTES = 64 * 1024 * 1024;

/**
 * What the clipboard holds now, so deleting a capture from the thumbnail can
 * put it back. One format only: the best one offered.
 *
 * @returns {Promise<{mime: string, bytes: GLib.Bytes}|null>}
 */
export function snapshotClipboard() {
    const clipboard = St.Clipboard.get_default();
    const offered = clipboard.get_mimetypes(St.ClipboardType.CLIPBOARD) ?? [];
    const mime = RESTORE_MIME_TYPES.find(m => offered.includes(m));
    if (!mime)
        return Promise.resolve(null);
    return new Promise(resolve => {
        clipboard.get_content(St.ClipboardType.CLIPBOARD, mime, (c, bytes) => {
            const size = bytes?.get_size() ?? 0;
            // Copied: the callback's bytes are only borrowed.
            resolve(size > 0 && size <= MAX_RESTORE_BYTES
                ? {mime, bytes: new GLib.Bytes(bytes.toArray())} : null);
        });
    });
}

/** @param {{mime: string, bytes: GLib.Bytes}|null} snapshot */
export function restoreClipboard(snapshot) {
    if (!snapshot)
        return;
    const clipboard = St.Clipboard.get_default();
    if (snapshot.mime.startsWith('text/plain') || snapshot.mime === 'UTF8_STRING')
        clipboard.set_text(St.ClipboardType.CLIPBOARD, new TextDecoder().decode(snapshot.bytes.toArray()));
    else
        clipboard.set_content(St.ClipboardType.CLIPBOARD, snapshot.mime, snapshot.bytes);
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

export function showInFiles(file) {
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
 * @typedef {object} Delivery
 * @property {Gio.File|null} file - the saved file
 * @property {GLib.Bytes} bytes - the PNG
 * @property {number} width
 * @property {number} height
 * @property {boolean} copied
 * @property {{mime: string, bytes: GLib.Bytes}|null} previousClipboard -
 *   only taken when a thumbnail will be shown
 */

/**
 * Encodes and delivers a capture according to the settings.
 *
 * @param {CaptureRequest} request
 * @param {Gio.Settings} settings
 * @param {import('./log.js').Timings} [timings]
 * @returns {Promise<Delivery>}
 */
export async function deliver(request, settings, timings = null) {
    const {bytes, width, height} = await encodePng(request);
    timings?.mark('encode');

    const copied = settings.get_boolean('copy-to-clipboard');
    let previousClipboard = null;
    if (copied) {
        if (settings.get_boolean('show-thumbnail'))
            previousClipboard = await snapshotClipboard().catch(() => null);
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);
    }

    let file = null;
    if (settings.get_boolean('save-to-file') && saveToDiskAllowed()) {
        const stem = fileStem(settings, GLib.DateTime.new_now_local());
        file = await writeUnique(bytes, screenshotDirectory(settings), stem);
        timings?.mark('write');
    }

    if (settings.get_boolean('show-notification') && (file || copied))
        notify(file, copied);

    return {file, bytes, width, height, copied, previousClipboard};
}

/**
 * Saves PNG bytes into the screenshot folder (thumbnail and pin "Save").
 *
 * @param {GLib.Bytes} bytes
 * @param {Gio.Settings} settings
 * @returns {Promise<Gio.File>}
 */
export async function saveBytes(bytes, settings) {
    if (!saveToDiskAllowed())
        throw new Error('saving to disk is disabled by the system administrator');
    const stem = fileStem(settings, GLib.DateTime.new_now_local());
    return writeUnique(bytes, screenshotDirectory(settings), stem);
}
