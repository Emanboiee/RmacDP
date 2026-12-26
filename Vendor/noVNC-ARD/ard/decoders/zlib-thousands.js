/*
 * noVNC-ARD: ARD ArdThousands (encoding 1002) decoder.
 * 16-bit RGB555, zlib compressed.
 */

import Inflator from "../../noVNC/core/inflator.js";

// RGB555 word -> RGBA word. 128 KB, built on first use. The bytes are
// written through a byte view so the table is correct on either endianness.
let THOUSANDS_LUT = null;

function thousandsLut() {
    if (THOUSANDS_LUT !== null) return THOUSANDS_LUT;
    const lut = new Uint32Array(32768);
    const bytes = new Uint8Array(lut.buffer);
    for (let word = 0; word < 32768; word++) {
        const r = (word >> 10) & 0x1f;
        const g = (word >> 5) & 0x1f;
        const b = word & 0x1f;
        const off = word * 4;
        bytes[off] = (r << 3) | (r >> 2);
        bytes[off + 1] = (g << 3) | (g >> 2);
        bytes[off + 2] = (b << 3) | (b >> 2);
        bytes[off + 3] = 255;
    }
    THOUSANDS_LUT = lut;
    return lut;
}

// RGBA scratch kept between rects. A full-screen frame is 4–16+ MiB; keeping
// it for the session pins that memory forever, so larger rects use a temporary.
const PIXELS_RETAIN_MAX = 1024 * 1024;

export default class ArdThousandsDecoder {
    constructor() {
        this._zlib = new Inflator();
        this._length = 0;
        this._pixels = new Uint8Array(0);
        this._pixels32 = new Uint32Array(0);
    }

    // Reuse one bounded RGBA buffer across small rects. blitImage consumes it
    // synchronously or copies it into the render queue.
    _ensurePixels(length) {
        if (length > PIXELS_RETAIN_MAX) {
            const pixels = new Uint8Array(length);
            return { pixels, pixels32: new Uint32Array(pixels.buffer) };
        }
        if (this._pixels.length < length) {
            this._pixels = new Uint8Array(length);
            this._pixels32 = new Uint32Array(this._pixels.buffer);
        }
        return { pixels: this._pixels, pixels32: this._pixels32 };
    }

    decodeRect(x, y, width, height, sock, display, depth, native = false) {
        if ((width === 0) || (height === 0)) {
            return true;
        }

        if (this._length === 0) {
            if (sock.rQwait("ArdThousands", 4)) {
                return false;
            }

            this._length = sock.rQshift32();
        }

        if (sock.rQwait("ArdThousands", this._length)) {
            return false;
        }

        const data = sock.rQshiftBytes(this._length, false);
        this._length = 0;

        return this._zlib.inflateRect(data, width * height * 2, native,
            pixels => this._paint(x, y, width, height, display, pixels));
    }

    dispose() {
        this._zlib.dispose();
        this._pixels = new Uint8Array(0);
        this._pixels32 = new Uint32Array(0);
    }

    _paint(x, y, width, height, display, rgb555) {

        // Convert RGB555 (big-endian) to RGBA with one table lookup per
        // pixel. Bit 15 is not part of any 5-bit field, so it is masked off
        // exactly as the field extraction did.
        const lut = thousandsLut();
        const { pixels, pixels32 } = this._ensurePixels(width * height * 4);
        for (let i = 0; i < width * height; i++) {
            pixels32[i] = lut[((rgb555[i * 2] << 8) | rgb555[i * 2 + 1]) & 0x7fff];
        }

        display.blitImage(x, y, width, height, pixels, 0);

        return true;
    }
}
