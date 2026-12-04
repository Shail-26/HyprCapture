// Decodes PNGs (from a file or from memory) into St.ImageContent for the
// thumbnail and pins. Decoding runs in a GdkPixbuf worker thread.

import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

Gio._promisify(Gio.File.prototype, 'load_contents_async');

/**
 * @typedef {object} ImageSource - exactly one of the two
 * @property {Gio.File} [file]
 * @property {GLib.Bytes} [bytes] - PNG data
 */

function openStream(source) {
    if (source.bytes)
        return Gio.MemoryInputStream.new_from_bytes(source.bytes);
    return source.file.read(null);
}

/**
 * @param {ImageSource} source
 * @param {{width: number, height: number}|null} [fit] - scale down to fit, keeping the aspect ratio
 * @returns {Promise<GdkPixbuf.Pixbuf>}
 */
export function decodePng(source, fit = null) {
    return new Promise((resolve, reject) => {
        const stream = openStream(source);
        const done = (o, res) => {
            try {
                resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
            } catch (e) {
                reject(e);
            } finally {
                stream.close_async(0, null, null);
            }
        };
        if (fit) {
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream,
                Math.max(1, Math.round(fit.width)), Math.max(1, Math.round(fit.height)),
                true, null, done);
        } else {
            GdkPixbuf.Pixbuf.new_from_stream_async(stream, null, done);
        }
    });
}

/** @returns {St.ImageContent} sized like the pixbuf */
export function contentFromPixbuf(pixbuf) {
    const context = global.stage.context.get_backend().get_cogl_context();
    const content = St.ImageContent.new_with_preferred_size(pixbuf.width, pixbuf.height);
    content.set_bytes(
        context,
        pixbuf.read_pixel_bytes(),
        pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
        pixbuf.width,
        pixbuf.height,
        pixbuf.rowstride);
    return content;
}

/**
 * PNG bytes of a source, reading the file if needed.
 *
 * @param {ImageSource} source
 * @returns {Promise<GLib.Bytes>}
 */
export async function sourceBytes(source) {
    if (source.bytes)
        return source.bytes;
    const [contents] = await source.file.load_contents_async(null);
    return new GLib.Bytes(contents);
}
