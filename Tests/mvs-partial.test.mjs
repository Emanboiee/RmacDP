import {test} from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;
const {default: Decoder} = await import('../Vendor/noVNC-ARD/ard/decoders/mvs.js');
const {default: Bitstream} = await import('../Vendor/noVNC-ARD/ard/decoders/mvs-bitstream.js');

test('skip runs preserve the next tile and trailer at every bit alignment', () => {
    for (let offset = 0; offset < 8; offset++) {
        for (let zeros = 0; zeros < 40; zeros++) {
            const data = new Uint8Array(10);
            data[1 + ((zeros + offset) >> 3)] = 128 >> ((zeros + offset) & 7);
            for (const limit of [0, 1, 6, 30]) {
                const bs = new Bitstream(data, 1, 9);
                bs.readBits(offset);
                const skipped = bs.skipZeroPairs(limit);
                // A nonzero byte can be left for the regular tile reader.
                assert.ok(skipped <= limit && skipped * 2 <= zeros);
                assert.equal(bs.readBits(zeros - skipped * 2), 0);
                assert.equal(bs.readBit(), 1);
            }
        }
    }
    const truncated = new Bitstream(new Uint8Array(2), 0, 1);
    truncated.readBit();
    assert.equal(truncated.skipZeroPairs(100), 3);
    assert.throws(() => truncated.readBits(2), /read past end/);
});

test('matched tiles agree with row copies for whole, clipped and overlapping regions', () => {
    const decoder = new Decoder();
    decoder._ensureScreenState({width: 35, height: 19});
    for (const [x, y, dx, dy, w, h] of [
        [0, 0, 8, 0, 8, 8], [3, 1, 3, 9, 8, 8], [4, 3, 6, 3, 8, 8],
        [2, 1, 4, 2, 8, 8], [30, 15, 1, 1, 8, 8], [3, 0, 32, 16, 3, 3],
        [36, 0, 0, 0, 8, 8], [-1, 0, 0, 0, 8, 8],
    ]) {
        const pixels = decoder._fb32;
        for (let i = 0; i < pixels.length; i++) pixels[i] = i * 31337;
        const expected = pixels.slice();
        for (let row = 0; x >= 0 && x < 35 && row < h && y + row < 19; row++) {
            const from = (y + row) * 35 + x;
            expected.copyWithin((dy + row) * 35 + dx, from, from + Math.min(w, 35 - x));
        }
        decoder._copyTile(x, y, dx, dy, w, h);
        assert.deepEqual(pixels, expected);
    }
});

function partialFrame(period) {
    const data = new Uint8Array(3 + 32400 / 4 + 3);
    data[0] = 1;
    data.set([109, 118, 115], data.length - 3);
    if (period) {
        for (let i = 1; i < 32400; i += period) {
            data[3 + (i >> 2)] |= 2 << (6 - 2 * (i % 4));
        }
    }
    return data;
}

test('mixed 1080p skip and match updates preserve pixel order and unchanged tiles', () => {
    const decoder = new Decoder();
    let draws = 0;
    const display = {width: 1920, height: 1080, blitImage() { draws++; }};
    decoder._ensureScreenState(display);
    for (let i = 1; i < 32400; i++) {
        decoder._tileDescRefIndex[i] = i - 1;
        decoder._tileDescMatchX[i] = ((i - 1) % 240) * 8;
        decoder._tileDescMatchY[i] = Math.floor((i - 1) / 240) * 8;
    }
    for (const period of [0, 1024, 64, 8, 2, 1]) {
        const data = partialFrame(period);
        const decode = () => decoder._handlePartialUpdate(data, 0, 0, 1920, 1080, display);
        const pos = i => Math.floor(i / 240) * 8 * 1920 + (i % 240) * 8;
        for (let i = 0; i < 32400; i++) decoder._fb32[pos(i)] = i;
        draws = 0;
        decode();
        assert.equal(draws, period ? 1 : 0);
        let previous = 0;
        for (let i = 0; i < 32400; i++) {
            if (!period || (i - 1) % period !== 0) previous = i;
            assert.equal(decoder._fb32[pos(i)], previous);
        }
        if (process.env.RMACDP_BENCH) {
            const samples = [];
            for (let j = 0; j < 15; j++) {
                const t = performance.now();
                for (let k = 0; k < 10; k++) decode();
                samples.push((performance.now() - t) / 10);
            }
            console.log({period, medianMs: samples.slice(4).sort((a,b) => a-b)[5]});
        }
    }
});
