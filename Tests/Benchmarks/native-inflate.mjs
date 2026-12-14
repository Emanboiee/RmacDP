// Opt-in, offline estimate for the Thousands preset at each supported size.
// Compare the viewer's actual pako inflater to native zlib on identical
// independent frames. No socket, pixel conversion, bridge, or canvas costs.
import {readFileSync} from 'node:fs';
import {deflateSync, inflateSync} from 'node:zlib';
import assert from 'node:assert/strict';
import Inflate from '../../Vendor/noVNC-ARD/noVNC/core/inflator.js';

// Follow the launcher's validated fixed sizes. Never change viewer settings.
const source = readFileSync(new URL('../../Sources/DesktopViewer.swift', import.meta.url), 'utf8');
const list = source.match(/static let supportedSizes: Set<String> = \[([^\]]+)\]/)?.[1];
assert.ok(list, 'Missing supportedSizes in DesktopViewer.swift');
const sizes = Array.from(list.matchAll(/"(\d+)x(\d+)@1"/g), ([, w, h]) => [Number(w), Number(h)]);
assert.ok(sizes.length && sizes.length === list.split(',').filter(v => v.trim()).length,
          'Unexpected fixed resolution entry');

function measure(width, height, pattern) {
    const pixels = Buffer.alloc(width * height * 2);
    let seed = 10;
    for (let i = 0; i < pixels.length / 2; i++) {
        const x = i % width, y = Math.floor(i / width);
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const value = pattern === 'noise' ? seed >>> 17 : pattern === 'desktop'
            ? ((x >> 6) + (y >> 5) * 32) : ((x + y) & 31) | ((x >> 3 & 31) << 5) | ((y >> 2 & 31) << 10);
        pixels.writeUInt16BE(value, i * 2);
    }
    const data = deflateSync(pixels, {level: 3});
    const inflater = new Inflate();
    const samples = [[], []];
    const methods = [
        () => {
            inflater.reset();
            inflater.setInput(data);
            return inflater.inflate(pixels.length);
        },
        () => inflateSync(data),
    ];
    for (let round = 0; round < 15; round++) {
        for (const i of round % 2 ? [1, 0] : [0, 1]) {
            const start = performance.now();
            const out = methods[i]();
            const ms = performance.now() - start;
            assert.equal(pixels.compare(out), 0);
            if (round >= 4) samples[i].push(ms);
        }
    }
    const [pako, native] = samples.map(list => list.sort((a, b) => a - b)[5]);
    return {size: width + 'x' + height, pattern, pakoMs: pako.toFixed(2),
            nativeMs: native.toFixed(2), speedup: (pako / native).toFixed(2) + 'x'};
}

const rows = [];
for (const [width, height] of sizes) {
    for (const pattern of ['desktop', 'gradient', 'noise']) {
        rows.push(measure(width, height, pattern));
    }
}
console.table(rows);
