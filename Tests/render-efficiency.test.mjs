#!/usr/bin/env node
// Offline checks for ARD decoder/render efficiency work.
//
// What is covered:
//   * pixel-exact output of the Halftone, Gray16 and Thousands decoders
//     against the straightforward per-pixel conversion they replaced,
//     including rect widths that are not a multiple of 8 or 2;
//   * queued asynchronous lifetime: noVNC's render queue copies a blit, so
//     a decoder may reuse its RGBA scratch (or framebuffer) while the queue
//     still holds the previous frame;
//   * scratch reuse: repeated rects of the same size keep one buffer
//     instead of allocating per rect;
//   * payload views: the decoders hand the socket receive-queue view to the
//     inflater instead of copying the compressed payload;
//   * MVS tile copy (whole tile and clipped tile), framebuffer region
//     scratch, and bitstream reads against their reference loops;
//   * representative 1366x768 timing for each conversion and kernel.
//
// No browser, socket, build, app launch or network: fake sockets, a fake
// display that mirrors noVNC's blitImage contract, and node's zlib.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, ok, strictEqual, throws } from 'node:assert';
import { deflateSync } from 'node:zlib';

// noVNC's logging module expects a browser. Set it before importing MVS.
globalThis.window = globalThis;

const { default: ArdMVSDecoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/mvs.js');
const { default: MvsBitstream } =
    await import('../Vendor/noVNC-ARD/ard/decoders/mvs-bitstream.js');
const { default: ArdHalftoneDecoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/zlib-halftone.js');
const { default: ArdGray16Decoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/zlib-16gray.js');
const { default: ArdThousandsDecoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/zlib-thousands.js');

const W = 1366;
const H = 768;

// --- helpers ---------------------------------------------------------------

// A fake noVNC display. blitImage mirrors core/display.js: when the render
// queue is not empty it copies the blit into the queue (ignoring the source
// byteOffset, as upstream does), otherwise it draws synchronously.
class Display {
    constructor(width, height) {
        this.width = width;
        this.height = height;
        this.canvas = new Uint8Array(width * height * 4);
        this.renderQ = [];
    }

    blitImage(x, y, width, height, arr, offset, fromQueue = false) {
        if (this.renderQ.length !== 0 && !fromQueue) {
            const copy = new Uint8Array(width * height * 4);
            copy.set(new Uint8Array(arr.buffer, 0, width * height * 4));
            this.renderQ.push({ x, y, width, height, pixels: copy });
            return;
        }
        const data = new Uint8Array(arr.buffer, arr.byteOffset + offset,
                                     width * height * 4);
        this._draw(x, y, width, height, data);
    }

    _draw(x, y, width, height, data) {
        for (let row = 0; row < height; row++) {
            this.canvas.set(
                data.subarray(row * width * 4, (row + 1) * width * 4),
                ((y + row) * this.width + x) * 4);
        }
    }

    // Make the next blit take the queued (copying) path.
    holdQueue() {
        this.renderQ.push({ held: true });
    }

    flush() {
        for (const entry of this.renderQ) {
            if (!entry.held) {
                this._draw(entry.x, entry.y, entry.width, entry.height,
                           entry.pixels);
            }
        }
        this.renderQ = [];
    }

    allPixels() {
        return Array.from(this.canvas);
    }
}

function zlibSock(view) {
    return {
        rQwait: () => false,
        rQshift32: () => view.length,
        rQshiftBytes: () => view,
    };
}

function mvsSock(payload) {
    return {
        rQwait: () => false,
        rQshift32: () => payload.length,
        rQshiftBytes: () => payload,
    };
}

// A payload framed like the wire: 4-byte length, then the zlib stream, with
// the stream starting at a non-zero offset so a view and a copy differ.
function framedZlib(raw) {
    const compressed = deflateSync(Buffer.from(raw));
    const framed = new Uint8Array(compressed.length + 8);
    framed.set(compressed, 4);
    return {
        view: framed.subarray(4, 4 + compressed.length),
        buffer: framed.buffer,
        offset: 4,
    };
}

class BitWriter {
    constructor() {
        this.bits = [];
    }

    write(value, n) {
        for (let i = n - 1; i >= 0; i--) this.bits.push((value >> i) & 1);
    }

    bytes() {
        const out = new Uint8Array(Math.ceil(this.bits.length / 8));
        this.bits.forEach((bit, i) => {
            if (bit) out[i >> 3] |= 0x80 >> (i & 7);
        });
        return out;
    }
}

const MARKER = 'm'.charCodeAt(0);

// Full MVS update: `runs` is [[tileType, count], ...], `body` is the body
// bitstream (before its end marker).
function mvsFullUpdate(runs, body) {
    const header = new BitWriter();
    header.write(0, 1);  // ignored leading bit
    for (const [type, count] of runs) {
        let left = count;
        while (left > 0) {
            const n = Math.min(16, left);
            header.write(type, 3);
            if (n === 1) {
                header.write(0, 1);
            } else {
                header.write(1, 1);
                header.write(n - 2, 4);
            }
            left -= n;
        }
    }
    header.write(MARKER, 8);

    const bodyBits = new BitWriter();
    for (const byte of body) bodyBits.write(byte, 8);
    bodyBits.write(MARKER, 8);

    const headerBytes = header.bytes();
    const bodyBytes = bodyBits.bytes();
    const bodyOffset = 6 + headerBytes.length;
    return Uint8Array.from([
        0x00, 15, 25,
        bodyOffset >> 16, (bodyOffset >> 8) & 0xff, bodyOffset & 0xff,
        ...headerBytes, ...bodyBytes,
    ]);
}

// Body bytes for a run of two-color BW tiles: each tile is a row selector,
// then 8 pixel bits for every row that is not solid.
function twoColorBody(tiles, rowSelector, pixelBits) {
    const bw = new BitWriter();
    for (let tile = 0; tile < tiles; tile++) {
        bw.write(rowSelector, 8);
        for (let row = 0; row < 8; row++) {
            if (!((rowSelector >> (7 - row)) & 1)) {
                bw.write(pixelBits, 8);
            }
        }
    }
    return bw.bytes();
}

// --- reference conversions (the "before" code) ----------------------------

function referenceHalftone(mono, width, height) {
    const rowBytes = Math.ceil(width / 8);
    const pixels = new Uint8Array(width * height * 4);
    let p = 0;
    for (let row = 0; row < height; row++) {
        const rowOff = row * rowBytes;
        for (let col = 0; col < width; col++) {
            const bit = (mono[rowOff + (col >> 3)] >> (7 - (col & 7))) & 1;
            const v = bit ? 255 : 0;
            pixels[p++] = v;
            pixels[p++] = v;
            pixels[p++] = v;
            pixels[p++] = 255;
        }
    }
    return pixels;
}

function referenceGray16(gray4, width, height) {
    const rowBytes = Math.ceil(width / 2);
    const pixels = new Uint8Array(width * height * 4);
    let p = 0;
    for (let row = 0; row < height; row++) {
        const rowOff = row * rowBytes;
        for (let col = 0; col < width; col++) {
            const byteVal = gray4[rowOff + (col >> 1)];
            const nibble = (col & 1) === 0 ? (byteVal >> 4) : (byteVal & 0x0f);
            const v = nibble * 17;
            pixels[p++] = v;
            pixels[p++] = v;
            pixels[p++] = v;
            pixels[p++] = 255;
        }
    }
    return pixels;
}

function referenceThousands(rgb555, width, height) {
    const pixels = new Uint8Array(width * height * 4);
    let p = 0;
    for (let i = 0; i < width * height; i++) {
        const word = (rgb555[i * 2] << 8) | rgb555[i * 2 + 1];
        const r = (word >> 10) & 0x1f;
        const g = (word >> 5) & 0x1f;
        const b = word & 0x1f;
        pixels[p++] = (r << 3) | (r >> 2);
        pixels[p++] = (g << 3) | (g >> 2);
        pixels[p++] = (b << 3) | (b >> 2);
        pixels[p++] = 255;
    }
    return pixels;
}

// A deterministic pseudo-random byte stream.
function noise(length, seed = 12345) {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        out[i] = seed >>> 24;
    }
    return out;
}

function medianMs(fn, iterations = 9) {
    fn();
    const samples = [];
    for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        fn();
        samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[samples.length >> 1];
}

// --- Halftone --------------------------------------------------------------

describe('ArdHalftone decoder', () => {
    it('converts 1-bit monochrome to RGBA pixel for pixel', () => {
        const width = 13;   // not a multiple of 8
        const height = 5;
        const rowBytes = Math.ceil(width / 8);
        const mono = noise(rowBytes * height, 7);
        const { view } = framedZlib(mono);

        const display = new Display(width, height);
        new ArdHalftoneDecoder().decodeRect(
            0, 0, width, height, zlibSock(view), display, 24);

        deepStrictEqual(display.allPixels(),
                        Array.from(referenceHalftone(mono, width, height)));
    });

    it('reuses one RGBA buffer for repeated rects of the same size', () => {
        const width = 32;
        const height = 8;
        const { view } = framedZlib(noise(Math.ceil(width / 8) * height, 11));
        const decoder = new ArdHalftoneDecoder();
        const display = new Display(width, height);

        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);
        const first = decoder._pixels;
        decoder._zlib.reset();  // a fresh zlib stream on the same decoder
        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);

        strictEqual(decoder._pixels, first);
    });

    it('hands the receive-queue view to the inflater without copying', () => {
        const width = 24;
        const height = 4;
        const { view, buffer, offset } =
            framedZlib(noise(Math.ceil(width / 8) * height, 13));
        const decoder = new ArdHalftoneDecoder();
        const display = new Display(width, height);

        let seen = null;
        const realSetInput = decoder._zlib.setInput.bind(decoder._zlib);
        decoder._zlib.setInput = (data) => {
            if (data) seen = data;
            realSetInput(data);
        };

        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);

        strictEqual(seen.buffer, buffer);
        strictEqual(seen.byteOffset, offset);
    });

    it('keeps queued pixels when the scratch is reused', () => {
        const width = 16;
        const height = 8;
        const first = framedZlib(new Uint8Array(Math.ceil(width / 8) * height)
            .fill(0xff));
        const second = framedZlib(new Uint8Array(Math.ceil(width / 8) * height)
            .fill(0x00));
        const decoder = new ArdHalftoneDecoder();
        const display = new Display(width, height);
        display.holdQueue();

        decoder.decodeRect(0, 0, width, height, zlibSock(first.view),
                           display, 24);
        decoder._zlib.reset();
        decoder.decodeRect(0, 0, width, height, zlibSock(second.view),
                           display, 24);

        // Both blits are queued copies: the first is still all white even
        // though the decoder scratch now holds the second, black, rect.
        equal(display.renderQ.length, 3);
        ok(display.renderQ[1].pixels.every(v => v === 255));
        ok(display.renderQ[2].pixels.every((v, i) => i % 4 === 3 || v === 0));
    });
});

// --- Gray16 ----------------------------------------------------------------

describe('ArdGray16 decoder', () => {
    it('converts 4-bit grayscale to RGBA pixel for pixel', () => {
        const width = 9;    // odd width: half a byte on the last pixel
        const height = 4;
        const gray4 = noise(Math.ceil(width / 2) * height, 17);
        const { view } = framedZlib(gray4);

        const display = new Display(width, height);
        new ArdGray16Decoder().decodeRect(
            0, 0, width, height, zlibSock(view), display, 24);

        deepStrictEqual(display.allPixels(),
                        Array.from(referenceGray16(gray4, width, height)));
    });

    it('reuses one RGBA buffer for repeated rects of the same size', () => {
        const width = 32;
        const height = 8;
        const { view } = framedZlib(noise(Math.ceil(width / 2) * height, 19));
        const decoder = new ArdGray16Decoder();
        const display = new Display(width, height);

        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);
        const first = decoder._pixels;
        decoder._zlib.reset();
        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);

        strictEqual(decoder._pixels, first);
    });
});

// --- Thousands -------------------------------------------------------------

describe('ArdThousands decoder', () => {
    it('converts RGB555 to RGBA pixel for pixel', () => {
        const width = 5;
        const height = 3;
        const rgb555 = noise(width * height * 2, 23);
        const { view } = framedZlib(rgb555);

        const display = new Display(width, height);
        new ArdThousandsDecoder().decodeRect(
            0, 0, width, height, zlibSock(view), display, 24);

        deepStrictEqual(display.allPixels(),
                        Array.from(referenceThousands(rgb555, width, height)));
    });

    it('reuses one RGBA buffer for repeated rects of the same size', () => {
        const width = 32;
        const height = 8;
        const { view } = framedZlib(noise(width * height * 2, 29));
        const decoder = new ArdThousandsDecoder();
        const display = new Display(width, height);

        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);
        const first = decoder._pixels;
        decoder._zlib.reset();
        decoder.decodeRect(0, 0, width, height, zlibSock(view), display, 24);

        strictEqual(decoder._pixels, first);
    });
});

// --- MVS -------------------------------------------------------------------

describe('ArdMVS decoder', () => {
    it('copies whole and clipped tiles into the framebuffer', () => {
        const decoder = new ArdMVSDecoder();
        decoder._fbWidth = 20;
        decoder._fbHeight = 8;
        decoder._fb = new Uint8Array(20 * 8 * 4);
        decoder._fb32 = new Uint32Array(decoder._fb.buffer);
        for (let i = 0; i < 64; i++) {
            decoder._tileBuf32[i] = (i * 2654435761) >>> 0;
        }

        decoder._putTile(0, 0, 8, 8);   // unrolled whole tile
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) {
                equal(decoder._fb32[row * 20 + col],
                      decoder._tileBuf32[row * 8 + col]);
            }
        }

        decoder._putTile(8, 0, 5, 8);   // clipped tile
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 5; col++) {
                equal(decoder._fb32[row * 20 + 8 + col],
                      decoder._tileBuf32[row * 8 + col]);
            }
        }
    });

    it('reuses the blit region scratch for a partial-width rect', () => {
        const decoder = new ArdMVSDecoder();
        const display = new Display(16, 8);
        const payload = mvsFullUpdate([[0, 1]], []);

        decoder.decodeRect(8, 0, 8, 8, mvsSock(payload), display, 24);
        const first = decoder._region;
        ok(first instanceof Uint8Array);
        decoder.decodeRect(8, 0, 8, 8, mvsSock(payload), display, 24);

        strictEqual(decoder._region, first);
    });

    it('keeps queued pixels when the framebuffer is reused', () => {
        const decoder = new ArdMVSDecoder();
        const display = new Display(16, 8);
        const black = mvsFullUpdate([[3, 2]], twoColorBody(2, 0x00, 0x00));
        const white = mvsFullUpdate([[3, 2]], twoColorBody(2, 0xff, 0x00));

        decoder.decodeRect(0, 0, 16, 8, mvsSock(black), display, 24);
        display.holdQueue();
        decoder.decodeRect(0, 0, 16, 8, mvsSock(white), display, 24);
        decoder.decodeRect(0, 0, 16, 8, mvsSock(black), display, 24);

        // Both blits are queued copies of the framebuffer: the white one
        // must stay white after the framebuffer is overwritten with black.
        equal(display.renderQ.length, 3);
        ok(display.renderQ[1].pixels.every(v => v === 255));
        ok(display.renderQ[2].pixels.every((v, i) => i % 4 === 3 || v === 0));
    });
});

// --- Bitstream -------------------------------------------------------------

describe('MvsBitstream', () => {
    // The bit-by-bit reader the fast readBits replaced.
    function referenceReadBits(data, offset, length, ops) {
        let bytePos = 0;
        let bitPos = 0;
        const readBit = () => {
            if (bytePos >= length) throw new Error('MvsBitstream: read past end');
            const bit = (data[offset + bytePos] >> (7 - bitPos)) & 1;
            bitPos++;
            if (bitPos > 7) {
                bitPos = 0;
                bytePos++;
            }
            return bit;
        };
        const out = [];
        for (const n of ops) {
            let value = 0;
            for (let i = 0; i < n; i++) value = (value << 1) | readBit();
            out.push(value);
        }
        return out;
    }

    it('reads the same bits as the bit-by-bit reference', () => {
        const data = noise(8192, 31);
        const ops = [];
        let seed = 59;
        for (let i = 0; i < 3000; i++) {
            seed = (seed * 1103515245 + 12345) >>> 0;
            ops.push(seed % 17);   // 0..16 bits
        }

        const fast = new MvsBitstream(data, 0, data.length);
        const fastValues = ops.map(n => fast.readBits(n));
        deepStrictEqual(fastValues, referenceReadBits(data, 0, data.length, ops));
    });

    it('throws at the same point as the bit-by-bit reference', () => {
        const data = noise(2, 37);
        const fast = new MvsBitstream(data, 0, data.length);
        fast.readBits(9);
        throws(() => fast.readBits(8), /read past end/);

        // 17 bits do not fit in 2 bytes either way.
        const reference = new MvsBitstream(data, 0, data.length);
        throws(() => reference.readBits(17), /read past end/);
    });
});

// --- Representative 1366x768 measurement -----------------------------------

describe('representative measurement', () => {
    it('reports conversion, tile copy and bitstream timings', () => {
        const screen = new Display(W, H);

        // The "before" case is the old decode path: inflate, then the
        // per-pixel conversion loop (plus the per-rect allocation). The
        // "after" case is the real decoder, which also reuses its buffer and
        // reads the payload as a view.
        function inflateAndConvert(Decoder, view, expected, convert) {
            const decoder = new Decoder();
            decoder._zlib.setInput(view);
            const raw = decoder._zlib.inflate(expected);
            decoder._zlib.setInput(null);
            return convert(raw);
        }

        // Halftone
        const mono = noise(Math.ceil(W / 8) * H, 41);
        const halftone = framedZlib(mono);
        const halftoneBefore = medianMs(() => inflateAndConvert(
            ArdHalftoneDecoder, halftone.view, Math.ceil(W / 8) * H,
            raw => referenceHalftone(raw, W, H)));
        const halftoneAfter = medianMs(() => new ArdHalftoneDecoder()
            .decodeRect(0, 0, W, H, zlibSock(halftone.view), screen, 24));
        console.log(`halftone 1366x768: before ${halftoneBefore.toFixed(2)} ms,` +
                    ` after ${halftoneAfter.toFixed(2)} ms`);

        // Gray16
        const gray4 = noise(Math.ceil(W / 2) * H, 43);
        const gray = framedZlib(gray4);
        const grayBefore = medianMs(() => inflateAndConvert(
            ArdGray16Decoder, gray.view, Math.ceil(W / 2) * H,
            raw => referenceGray16(raw, W, H)));
        const grayAfter = medianMs(() => new ArdGray16Decoder()
            .decodeRect(0, 0, W, H, zlibSock(gray.view), screen, 24));
        console.log(`gray16 1366x768: before ${grayBefore.toFixed(2)} ms,` +
                    ` after ${grayAfter.toFixed(2)} ms`);

        // Thousands
        const rgb555 = noise(W * H * 2, 47);
        const thousands = framedZlib(rgb555);
        const thousandsBefore = medianMs(() => inflateAndConvert(
            ArdThousandsDecoder, thousands.view, W * H * 2,
            raw => referenceThousands(raw, W, H)));
        const thousandsAfter = medianMs(() => new ArdThousandsDecoder()
            .decodeRect(0, 0, W, H, zlibSock(thousands.view), screen, 24));
        console.log(`thousands 1366x768: before ${thousandsBefore.toFixed(2)} ms,` +
                    ` after ${thousandsAfter.toFixed(2)} ms`);

        // MVS: whole-frame decode of a fill/match frame.
        const mvsFrame = mvsFullUpdate(
            [[0, Math.ceil(W / 8) * Math.ceil(H / 8)]], []);
        const mvsDecoder = new ArdMVSDecoder();
        const mvsAfter = medianMs(() => mvsDecoder
            .decodeRect(0, 0, W, H, mvsSock(mvsFrame), screen, 24));
        console.log(`mvs 1366x768 fill/match: decoder ${mvsAfter.toFixed(2)} ms`);

        // Tile copy: reference pixel loop vs the unrolled whole-tile path.
        const tileDecoder = new ArdMVSDecoder();
        tileDecoder._fbWidth = W;
        tileDecoder._fbHeight = H;
        tileDecoder._fb = new Uint8Array(W * H * 4);
        tileDecoder._fb32 = new Uint32Array(tileDecoder._fb.buffer);
        for (let i = 0; i < 64; i++) tileDecoder._tileBuf32[i] = i * 3 + 1;

        const tilesX = Math.ceil(W / 8);
        const tilesY = Math.ceil(H / 8);
        const putTileBefore = medianMs(() => {
            for (let y = 0; y < tilesY; y++) {
                for (let x = 0; x < tilesX; x++) {
                    const dstRow = y * 8 * W + x * 8;
                    for (let row = 0; row < 8; row++) {
                        for (let col = 0; col < 8; col++) {
                            tileDecoder._fb32[dstRow + row * W + col] =
                                tileDecoder._tileBuf32[row * 8 + col];
                        }
                    }
                }
            }
        });
        const putTileAfter = medianMs(() => {
            for (let y = 0; y < tilesY; y++) {
                for (let x = 0; x < tilesX; x++) {
                    tileDecoder._putTile(x * 8, y * 8, 8, 8);
                }
            }
        });
        console.log(`mvs putTile 1366x768: reference ${putTileBefore.toFixed(2)} ms,` +
                    ` unrolled ${putTileAfter.toFixed(2)} ms`);

        // Bitstream: bit-by-bit reference vs readBits.
        const bits = noise(1 << 16, 53);
        const ops = [];
        for (let i = 0; i < 50000; i++) ops.push(2 + (i & 7));
        const bitBefore = medianMs(() => referenceReadBitsBits(bits, ops));
        const bitAfter = medianMs(() => {
            const bs = new MvsBitstream(bits, 0, bits.length);
            let acc = 0;
            for (const n of ops) acc ^= bs.readBits(n);
            return acc;
        });
        console.log(`bitstream 50k reads: reference ${bitBefore.toFixed(2)} ms,` +
                    ` readBits ${bitAfter.toFixed(2)} ms`);
    });
});

// Bit-by-bit reference for the timing above.
function referenceReadBitsBits(data, ops) {
    let bytePos = 0;
    let bitPos = 0;
    let acc = 0;
    for (const n of ops) {
        let value = 0;
        for (let i = 0; i < n; i++) {
            if (bytePos >= data.length) throw new Error('read past end');
            const bit = (data[bytePos] >> (7 - bitPos)) & 1;
            bitPos++;
            if (bitPos > 7) {
                bitPos = 0;
                bytePos++;
            }
            value = (value << 1) | bit;
        }
        acc ^= value;
    }
    return acc;
}
