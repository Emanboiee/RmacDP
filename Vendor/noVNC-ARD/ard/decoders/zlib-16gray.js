/*
 * noVNC-ARD: ARD ArdGray16 (encoding 1001) decoder.
 * 4-bit grayscale (16 levels), zlib compressed.
 */

import Inflator from "../../noVNC/core/inflator.js";

// One nibble covers one pixel: 16 RGBA words, built endian-safe.
const GRAY16_LUT = new Uint32Array(16);
{
    const bytes = new Uint8Array(GRAY16_LUT.buffer);
    for (let value = 0; value < 16; value++) {
        const off = value * 4;
        const gray = value * 17;  // scale 0-15 to 0-255
        bytes[off] = gray;
        bytes[off + 1] = gray;
        bytes[off + 2] = gray;
        bytes[off + 3] = 255;
    }
}

const PIXELS_RETAIN_MAX = 1024 * 1024;

export default class ArdGray16Decoder {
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
            if (sock.rQwait("ArdGray16", 4)) {
                return false;
            }

            this._length = sock.rQshift32();
        }

        if (sock.rQwait("ArdGray16", this._length)) {
            return false;
        }

        const data = sock.rQshiftBytes(this._length, false);
        this._length = 0;

        const rowBytes = Math.ceil(width / 2);
        return this._zlib.inflateRect(data, rowBytes * height, native,
            pixels => this._paint(x, y, width, height, display, pixels, rowBytes));
    }

    dispose() {
        this._zlib.dispose();
        this._pixels = new Uint8Array(0);
        this._pixels32 = new Uint32Array(0);
    }

    _paint(x, y, width, height, display, gray4, rowBytes) {

        // Convert 4-bit grayscale (2 pixels per byte) to RGBA.
        const { pixels, pixels32 } = this._ensurePixels(width * height * 4);
        let pIdx = 0;
        for (let row = 0; row < height; row++) {
            const rowOff = row * rowBytes;
            for (let col = 0; col < width; ) {
                const byteVal = gray4[rowOff + (col >> 1)];
                pixels32[pIdx++] = GRAY16_LUT[byteVal >> 4];
                col++;
                if (col < width) {
                    pixels32[pIdx++] = GRAY16_LUT[byteVal & 0x0f];
                    col++;
                }
            }
        }

        display.blitImage(x, y, width, height, pixels, 0);

        return true;
    }
}
