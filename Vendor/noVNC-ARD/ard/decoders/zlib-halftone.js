/*
 * noVNC-ARD: ARD ArdHalftone (encoding 1000) decoder.
 * 1-bit monochrome (halftone dithered), zlib compressed.
 */

import Inflator from "../../noVNC/core/inflator.js";

// One byte of monochrome covers 8 pixels: 8 RGBA words per entry. The table
// is built through a byte view so it is correct on either endianness.
const MONO_LUT = new Uint32Array(256 * 8);
{
    const bytes = new Uint8Array(MONO_LUT.buffer);
    for (let value = 0; value < 256; value++) {
        for (let bit = 0; bit < 8; bit++) {
            const on = (value >> (7 - bit)) & 1;
            const off = (value * 8 + bit) * 4;
            bytes[off] = on ? 255 : 0;
            bytes[off + 1] = on ? 255 : 0;
            bytes[off + 2] = on ? 255 : 0;
            bytes[off + 3] = 255;
        }
    }
}

const PIXELS_RETAIN_MAX = 1024 * 1024;

export default class ArdHalftoneDecoder {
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
            if (sock.rQwait("ArdHalftone", 4)) {
                return false;
            }

            this._length = sock.rQshift32();
        }

        if (sock.rQwait("ArdHalftone", this._length)) {
            return false;
        }

        const data = sock.rQshiftBytes(this._length, false);
        this._length = 0;

        const rowBytes = Math.ceil(width / 8);
        return this._zlib.inflateRect(data, rowBytes * height, native,
            pixels => this._paint(x, y, width, height, display, pixels, rowBytes));
    }

    dispose() {
        this._zlib.dispose();
        this._pixels = new Uint8Array(0);
        this._pixels32 = new Uint32Array(0);
    }

    _paint(x, y, width, height, display, mono, rowBytes) {

        // Convert 1-bit monochrome (MSB first) to RGBA, eight pixels at a
        // time through the lookup table.
        const { pixels, pixels32 } = this._ensurePixels(width * height * 4);
        let pIdx = 0;
        for (let row = 0; row < height; row++) {
            const rowOff = row * rowBytes;
            for (let col = 0; col < width; ) {
                const base = mono[rowOff + (col >> 3)] << 3;
                const n = Math.min(8, width - col);
                for (let i = 0; i < n; i++) {
                    pixels32[pIdx++] = MONO_LUT[base + i];
                }
                col += n;
            }
        }

        display.blitImage(x, y, width, height, pixels, 0);

        return true;
    }
}
