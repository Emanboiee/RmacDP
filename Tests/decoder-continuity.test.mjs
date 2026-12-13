#!/usr/bin/env node
// Independent continuity checks for the ARD decoders.
//
// Per-rect tests cannot see either property checked here:
//   * zlib stream continuity: several rects share one inflate stream, and a
//     later rect's compressed bytes back-reference the earlier rect's
//     output. Each rect is fed separately, exactly as decodeRect does it.
//     The control asserts the later segment cannot be inflated on its own.
//   * MVS DPCM continuity: the DCT predictor is carried from tile to tile,
//     survives an intervening cache tile, and is reset at each full update.
//
// Offline only: node's zlib, a fake socket, a synchronous fake display.
// No browser, socket, build, app launch or network.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, notDeepStrictEqual, ok } from 'node:assert';
import { constants, createDeflate, inflateSync } from 'node:zlib';

// noVNC's logging module expects a browser.
globalThis.window = globalThis;

const { default: ArdMVSDecoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/mvs.js');
const { default: ArdHalftoneDecoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/zlib-halftone.js');
const { default: ArdGray16Decoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/zlib-16gray.js');
const { default: ArdThousandsDecoder } =
    await import('../Vendor/noVNC-ARD/ard/decoders/zlib-thousands.js');

// --- helpers ---------------------------------------------------------------

// Synchronous noVNC display: draws every blit immediately.
class Display {
    constructor(width, height) {
        this.width = width;
        this.height = height;
        this.canvas = new Uint8Array(width * height * 4);
    }

    blitImage(x, y, width, height, arr, offset) {
        for (let row = 0; row < height; row++) {
            const src = offset + row * width * 4;
            this.canvas.set(arr.subarray(src, src + width * 4),
                            ((y + row) * this.width + x) * 4);
        }
    }
}

function zlibSock(segment) {
    const payload = Uint8Array.from(segment);
    return {
        rQwait: () => false,
        rQshift32: () => payload.length,
        rQshiftBytes: () => payload,
    };
}

// Compress several raw rects into one deflate stream, split into one
// compressed segment per rect at Z_SYNC_FLUSH boundaries. The dictionary is
// kept across segments, so later segments may reference earlier bytes.
async function deflateSegments(rects) {
    const deflater = createDeflate();
    const segments = [];
    let pending = [];
    deflater.on('data', chunk => pending.push(chunk));
    for (const raw of rects) {
        await new Promise(resolve => {
            deflater.write(Buffer.from(raw));
            deflater.flush(constants.Z_SYNC_FLUSH, resolve);
        });
        segments.push(Buffer.concat(pending));
        pending = [];
    }
    deflater.end();
    return segments;
}

function noise(length, seed) {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        out[i] = seed >>> 24;
    }
    return out;
}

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

// --- zlib stream continuity ------------------------------------------------

// Each case decodes two rects from one stream. The second rect repeats the
// first rect's bytes, so deflate encodes it as a match into the history; the
// second rect is also larger, which exercises scratch growth.
const CONTINUITY_CASES = [
    {
        name: 'Gray16',
        Decoder: ArdGray16Decoder,
        reference: referenceGray16,
        first: { width: 6, height: 2, raw: noise(6, 1) },
        second: { width: 8, height: 2 },
    },
    {
        name: 'Halftone',
        Decoder: ArdHalftoneDecoder,
        reference: referenceHalftone,
        first: { width: 10, height: 2, raw: noise(4, 2) },
        second: { width: 12, height: 3 },
    },
    {
        name: 'Thousands',
        Decoder: ArdThousandsDecoder,
        reference: referenceThousands,
        first: { width: 3, height: 2, raw: noise(12, 3) },
        second: { width: 4, height: 2 },
    },
];

for (const c of CONTINUITY_CASES) {
    describe(`${c.name} zlib continuity`, () => {
        it('inflates each rect as a continuation of the same stream', async () => {
            const bytesPerPixel = c.name === 'Thousands' ? 2 : 1;
            const secondLen = c.second.width * c.second.height * bytesPerPixel;
            const raw2 = new Uint8Array(secondLen);
            raw2.set(c.first.raw);
            raw2.fill(0x5a, c.first.raw.length);

            const [seg1, seg2] = await deflateSegments([c.first.raw, raw2]);

            // Control: rect 2 cannot be decoded from its segment alone.
            let alone = null;
            try { alone = inflateSync(seg2); } catch (e) { alone = null; }
            ok(alone === null ||
               Buffer.compare(alone, Buffer.from(raw2)) !== 0,
               'rect 2 must depend on the bytes decoded for rect 1');

            const decoder = new c.Decoder();
            const firstDisplay = new Display(c.first.width, c.first.height);
            decoder.decodeRect(0, 0, c.first.width, c.first.height,
                               zlibSock(seg1), firstDisplay, 24);
            deepStrictEqual(
                firstDisplay.canvas,
                c.reference(c.first.raw, c.first.width, c.first.height));

            const secondDisplay = new Display(c.second.width, c.second.height);
            decoder.decodeRect(0, 0, c.second.width, c.second.height,
                               zlibSock(seg2), secondDisplay, 24);
            deepStrictEqual(secondDisplay.canvas,
                            c.reference(raw2, c.second.width, c.second.height));
        });
    });
}

// --- MVS DPCM continuity ----------------------------------------------------

class BitWriter {
    constructor() { this.bits = []; }
    write(value, n) {
        for (let i = n - 1; i >= 0; i--) this.bits.push((value >> i) & 1);
    }
    writeString(s) {
        for (const ch of s.replace(/\s/g, '')) this.bits.push(ch === '1' ? 1 : 0);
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

// Full update: `types` is one tile type per tile, `body` the body bit string.
function mvsFullUpdate(types, body) {
    const header = new BitWriter();
    header.write(0, 1);  // ignored leading bit
    for (const type of types) {
        header.write(type, 3);
        header.write(0, 1);  // run length 1
    }
    header.write(MARKER, 8);

    const bodyBits = new BitWriter();
    bodyBits.writeString(body);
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

// DC Rice code, the inverse of the decoder's decodeDCRice.
function dcRice(value) {
    const sign = value < 0 ? '1' : '0';
    const m = Math.abs(value);
    if (m === 0) return '00';
    if (m === 1) return '01' + sign;
    if (m <= 3) return '10' + (m - 2).toString(2).padStart(1, '0') + sign;
    if (m <= 7) return '110' + (m - 4).toString(2).padStart(2, '0') + sign;
    const n = (m + 16) >> 3;
    return '1'.repeat(n) + '0' +
        (m + 16 - 8 * n).toString(2).padStart(3, '0') + sign;
}

// One new DCT tile whose coefficients are `target`, encoded as deltas from
// the predictor `state`.
function dctTile(state, target) {
    let s = '0';        // not a repeat
    s += '0';           // chroma DC is coded
    s += '0';           // threshold 15
    const cbHalf = (state.cb + (state.cb < 0 ? 1 : 0)) >> 1;
    s += dcRice(cbHalf - target.cb / 2);
    const crHalf = (state.cr + (state.cr < 0 ? 1 : 0)) >> 1;
    s += dcRice(crHalf - target.cr / 2);
    s += dcRice(state.y - target.y);
    s += '0' + '01' + '0';  // Y AC: end of block
    return s;
}

function mvsSock(payload) {
    return {
        rQwait: () => false,
        rQshift32: () => payload.length,
        rQshiftBytes: () => payload,
    };
}

function tilePixels(display, tilesX, index) {
    const x0 = (index % tilesX) * 8;
    const y0 = Math.floor(index / tilesX) * 8;
    const out = [];
    for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
            const o = ((y0 + row) * display.width + x0 + col) * 4;
            out.push(...display.canvas.subarray(o, o + 4));
        }
    }
    return out;
}

function decodeMVS(decoder, display, payload) {
    decoder.decodeRect(0, 0, display.width, display.height,
                       mvsSock(payload), display, 24);
}

describe('ArdMVS DPCM continuity', () => {
    it('carries the predictor from one DCT tile to the next', () => {
        const display = new Display(24, 8);
        const decoder = new ArdMVSDecoder();
        const first = { y: 10, cb: 4, cr: -2 };
        const body =
            dctTile({ y: 0, cb: 0, cr: 0 }, first) +
            dctTile(first, first) +   // all deltas zero
            '1';                      // repeat the previous tile
        decodeMVS(decoder, display,
                  mvsFullUpdate([5, 5, 5], body));

        const tile0 = tilePixels(display, 3, 0);
        ok(tile0.some(v => v !== 0));
        deepStrictEqual(tilePixels(display, 3, 1), tile0);
        deepStrictEqual(tilePixels(display, 3, 2), tile0);
    });

    it('would render a different tile if the predictor were stale', () => {
        const display = new Display(16, 8);
        const decoder = new ArdMVSDecoder();
        const first = { y: 10, cb: 0, cr: 0 };
        const body =
            dctTile({ y: 0, cb: 0, cr: 0 }, first) +
            dctTile(first, { y: 18, cb: 0, cr: 0 });
        decodeMVS(decoder, display, mvsFullUpdate([5, 5], body));
        notDeepStrictEqual(tilePixels(display, 2, 1), tilePixels(display, 2, 0));
    });

    it('resets the predictor at the start of every full update', () => {
        const display = new Display(8, 8);
        const decoder = new ArdMVSDecoder();
        const target = { y: 10, cb: 4, cr: -2 };
        const body = dctTile({ y: 0, cb: 0, cr: 0 }, target);
        decodeMVS(decoder, display, mvsFullUpdate([5], body));
        const firstFrame = tilePixels(display, 1, 0);
        ok(firstFrame.some(v => v !== 0));

        // Same encoded deltas. If the predictor leaked from frame 1, the
        // Y DC would become 20 instead of 10.
        decodeMVS(decoder, display, mvsFullUpdate([5], body));
        deepStrictEqual(tilePixels(display, 1, 0), firstFrame);
    });

    it('keeps the predictor across a cache tile', () => {
        const display = new Display(24, 8);
        const decoder = new ArdMVSDecoder();
        const cached = { y: 10, cb: 0, cr: 0 };   // content of cache slot 1
        const target = { y: 30, cb: 0, cr: 0 };   // predictor for the next tile

        // Full update: one DCT tile, so tile 0 has valid descriptors.
        decodeMVS(decoder, display,
                  mvsFullUpdate([5, 0, 0],
                                dctTile({ y: 0, cb: 0, cr: 0 }, cached)));

        // Partial update: re-code tile 0 as DCT, which fills cache slot 1.
        const partialBody =
            '01' + '000000' +     // DCT, no Y AC coefficients
            '0' + '1010' +        // Cr DC delta 0, end of block
            '0' + '1010' +        // Cb DC delta 0, end of block
            '00' + '00';          // skip tiles 1 and 2
        const partial = Uint8Array.from([0x01, 64, 64,
            ...(() => {
                const w = new BitWriter();
                w.writeString(partialBody);
                for (const ch of 'mvs') w.write(ch.charCodeAt(0), 8);
                return w.bytes();
            })()]);
        decodeMVS(decoder, display, partial);
        equal(decoder._cacheCount, 1);

        // Full update: DCT, cache tile 1, then a zero-delta DCT. The cache
        // load must not disturb the predictor.
        const body =
            dctTile({ y: 0, cb: 0, cr: 0 }, target) +
            '0000000000000001' +           // cache slot 1
            dctTile(target, target);
        decodeMVS(decoder, display, mvsFullUpdate([5, 6, 5], body));
        const tile0 = tilePixels(display, 3, 0);
        // The cache tile really loaded slot 1 (a different color)...
        notDeepStrictEqual(tilePixels(display, 3, 1), tile0);
        // ...and did not become the predictor for the next DCT tile.
        deepStrictEqual(tilePixels(display, 3, 2), tile0);
    });
});
