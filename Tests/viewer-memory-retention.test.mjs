#!/usr/bin/env node
// Regression tests for viewer-side memory retention that outlives its use:
// - HP AudioPipeline clears `_busy` when the decoder throws and bounds its queue
// - Inflator / TightDecoder keep only a bounded output/scratch buffer between rects
// - H264 contexts close their VideoDecoder and fail waiters on reset/eviction/error
// - Display drops failed video-frame actions instead of stalling the render queue
// - ARD ServerClipboard refuses a server-declared size above the cap

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fileUrl = (p) => 'file://' + join(root, p).replace(/\\/g, '/');

globalThis.window = { console, performance: { now: () => 1 } };
globalThis.self = globalThis;
Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'rmacdp-memory-retention-test' },
    configurable: true,
});
globalThis.ImageData = class ImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};

function makeCanvas() {
    const ctx = {
        fillStyle: '',
        imageSmoothingEnabled: true,
        fillRect() {},
        drawImage() {},
        getImageData() { throw new Error('getImageData must not be used on resize'); },
        putImageData() {},
    };
    return { width: 0, height: 0, style: {}, getContext: () => ctx, toDataURL: () => '' };
}
globalThis.document = { createElement: () => makeCanvas() };

// ---- AudioPipeline ------------------------------------------------------

function audioPacket(seq) {
    return { seq, timestamp: seq * 480, payload: new Uint8Array([seq & 0xff]) };
}

async function settle() {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

test('AudioPipeline recovers after the decoder rejects a batch', async () => {
    const { AudioPipeline } = await import(fileUrl('Vendor/noVNC-ARD/ard/hp/audio.js'));
    const played = [];
    let calls = 0;
    const decoder = {
        async decode(units) {
            calls++;
            if (calls === 1) throw new Error('decoder failure');
            return units.map(u => ({
                left: new Float32Array(480).fill(u[0]),
                right: new Float32Array(480).fill(u[0]),
            }));
        },
        close() {},
    };
    const sink = { push(left) { played.push(left[0]); }, close() {} };
    const pipeline = new AudioPipeline(decoder, sink);
    for (const s of [1, 2, 3, 4, 5]) pipeline.push(audioPacket(s));
    await settle();
    assert.equal(pipeline.stats.decodeErrors, 1);
    assert.equal(pipeline._busy, false, '_busy must be cleared after a decode failure');
    assert.equal(pipeline._queue.length, 0);
    assert.deepEqual(played, [2, 3, 4, 5], 'later frames still decode after the failed batch');
});

test('AudioPipeline bounds its decode queue and drops the oldest frames', async () => {
    const { AudioPipeline } = await import(fileUrl('Vendor/noVNC-ARD/ard/hp/audio.js'));
    const decoder = {
        decode() { return new Promise(() => {}); },  // never resolves: decoder stalled
        close() {},
    };
    const sink = { push() {}, close() {} };
    const pipeline = new AudioPipeline(decoder, sink);
    for (let s = 1; s <= 250; s++) pipeline.push(audioPacket(s));
    assert.equal(pipeline._queue.length, 100, 'queue is capped at 100 frames');
    assert.equal(pipeline.stats.dropped, 149, 'frames beyond the cap were dropped');
    assert.equal(pipeline._queue[0].data[0], 151, 'the newest frames were kept');
    assert.equal(pipeline._queue[pipeline._queue.length - 1].data[0], 250 & 0xff);
});

// ---- Inflator / TightDecoder -------------------------------------------

test('Inflator keeps a large output buffer only for the call that needs it', async () => {
    const { default: Inflate } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/inflator.js'));
    const CAP = 1024 * 1024;
    const inflator = new Inflate();

    const big = Buffer.alloc(2 * 1024 * 1024, 0x5a);
    inflator.setInput(new Uint8Array(zlib.deflateSync(big)));
    const out = inflator.inflate(big.length);
    inflator.setInput(null);
    assert.equal(out.length, big.length);
    assert.equal(out[0], 0x5a);
    assert.equal(out[out.length - 1], 0x5a);
    assert.ok(inflator.strm.output.byteLength <= CAP,
        `retained output ${inflator.strm.output.byteLength} must stay <= ${CAP}`);
    assert.ok(inflator._retained.byteLength <= CAP);

    // A smaller rectangle grows the retained buffer (up to the cap) and reuses it.
    inflator.reset();
    const small = Buffer.alloc(500 * 1024, 0x11);
    inflator.setInput(new Uint8Array(zlib.deflateSync(small)));
    const out2 = inflator.inflate(small.length);
    inflator.setInput(null);
    assert.equal(out2.length, small.length);
    assert.equal(out2[0], 0x11);
    assert.equal(out2.buffer, inflator._retained.buffer);
    assert.equal(inflator.strm.output, inflator._retained);

    inflator.reset();
    inflator.setInput(new Uint8Array(zlib.deflateSync(small)));
    const out3 = inflator.inflate(small.length);
    assert.equal(out3.buffer, inflator._retained.buffer, 'small rects reuse the retained buffer');
    assert.ok(inflator._retained.byteLength <= CAP);
});

test('Inflator keeps a zlib stream continuous across a large and a small rect', async () => {
    const { default: Inflate } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/inflator.js'));
    const deflate = zlib.createDeflate({ level: 6 });
    const parts = [];
    deflate.on('data', c => parts.push(c));
    const first = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const second = Buffer.alloc(64 * 1024, 0x42);
    deflate.write(first);
    await new Promise(r => deflate.flush(zlib.constants.Z_SYNC_FLUSH, r));
    const flushA = Buffer.concat(parts.splice(0));
    deflate.write(second);
    await new Promise(r => deflate.flush(zlib.constants.Z_SYNC_FLUSH, r));
    const flushB = Buffer.concat(parts.splice(0));
    deflate.end();

    const inflator = new Inflate();
    inflator.setInput(new Uint8Array(flushA));
    const outA = inflator.inflate(first.length);
    assert.equal(outA.length, first.length);
    assert.equal(outA[0], 0x41);
    assert.ok(inflator.strm.output.byteLength <= 1024 * 1024);

    inflator.setInput(new Uint8Array(flushB));
    const outB = inflator.inflate(second.length);
    assert.equal(outB.length, second.length);
    assert.equal(outB[0], 0x42);
    assert.equal(inflator.strm.output, inflator._retained);
});

test('TightDecoder does not retain a large scratch buffer', async () => {
    const { default: TightDecoder } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/decoders/tight.js'));
    const decoder = new TightDecoder();
    const small = decoder._getScratchBuffer(1000);
    const grown = decoder._getScratchBuffer(2000);
    assert.equal(grown.length, 2000);
    assert.equal(decoder._scratchBuffer, grown, 'small scratch buffers are retained and reused');

    const big = decoder._getScratchBuffer(2 * 1024 * 1024);
    assert.equal(big.length, 2 * 1024 * 1024);
    assert.notEqual(big, decoder._scratchBuffer, 'a large scratch buffer is temporary');
    assert.equal(decoder._scratchBuffer, grown, 'the retained scratch buffer is unchanged');

    const source = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/core/decoders/tight.js'), 'utf8');
    assert.match(source, /const SCRATCH_RETAIN_MAX = 1024 \* 1024;/);
    assert.match(source, /let rgbx = this\._getScratchBuffer\(width \* height \* 4\);/);
    assert.match(source, /let rgbx = this\._getScratchBuffer\(4 \* width \* height\);/);
    assert.doesNotMatch(source, /new Uint8Array\(width \* height \* 4\)/);
});

// ---- H264 decoder -------------------------------------------------------

class FakeVideoDecoder {
    constructor({ output, error }) {
        this.output = output;
        this.error = error;
        this.state = 'unconfigured';
        this.chunks = [];
        this.closed = false;
    }
    configure(config) { this.config = config; this.state = 'configured'; }
    decode(chunk) { this.chunks.push(chunk); }
    close() { this.state = 'closed'; this.closed = true; }
}
globalThis.VideoDecoder = FakeVideoDecoder;
globalThis.EncodedVideoChunk = class EncodedVideoChunk {
    constructor(init) { Object.assign(this, init); }
};

const H264_SPS = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f];
const H264_IDR = [0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21];
const H264_KEY_PAYLOAD = Uint8Array.from([...H264_SPS, ...H264_IDR]);

test('H264Context.decode fails the waiter when the decoder rejects the chunk', async () => {
    const { H264Context } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/decoders/h264.js'));
    const context = new H264Context(64, 64);
    let rejectNext = true;
    const decoder = new FakeVideoDecoder({});
    decoder.decode = function (chunk) {
        if (rejectNext) { rejectNext = false; throw new Error('decode rejected'); }
        this.chunks.push(chunk);
    };
    context._decoder = decoder;
    decoder.state = 'configured';

    const failed = context.decode(H264_KEY_PAYLOAD);
    assert.equal(failed.failed, true);
    assert.equal(failed.ready, false);
    await failed.promise;   // resolves, so the render queue cannot hang

    const ok = context.decode(H264_KEY_PAYLOAD);
    assert.equal(ok.failed, false);
    assert.equal(context._pendingFrames.length, 2, 'failed waiter stays until a frame skips it');
    let closed = 0;
    context._handleFrame({ timestamp: ok.timestamp, close() { closed++; } });
    assert.equal(ok.ready, true);
    assert.equal(ok.frame.timestamp, ok.timestamp);
    assert.equal(context._pendingFrames.length, 0);
    assert.equal(closed, 0, 'the kept last frame is not closed');
});

test('H264Context caps pending frames and fails the oldest waiters', async () => {
    const { H264Context } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/decoders/h264.js'));
    const context = new H264Context(16, 16);
    const waiters = [];
    for (let i = 0; i < 12; i++) waiters.push(context._preparePendingFrame(i));
    assert.equal(context._pendingFrames.length, 8, 'pending frames are capped at 8');
    assert.equal(waiters.filter(w => w.failed).length, 4);
    await Promise.all(waiters.slice(0, 4).map(w => w.promise));

    // A failed waiter in front is skipped, not given the next frame.
    const live = waiters[4];
    let closed = 0;
    context._handleFrame({ timestamp: live.timestamp, close() { closed++; } });
    assert.equal(live.ready, true);
    assert.equal(live.frame.timestamp, 4);
    assert.equal(context._pendingFrames.length, 7);
    assert.equal(closed, 1, 'non-kept frame is closed after use');
});

test('H264Context handles stray, mismatched and error frames without throwing', async () => {
    const { H264Context } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/decoders/h264.js'));
    const context = new H264Context(16, 16);
    let closed = 0;
    context._handleFrame({ timestamp: 1, close() { closed++; } });
    assert.equal(closed, 1, 'a frame with no waiter is closed');

    const pending = context._preparePendingFrame(10);
    context._handleFrame({ timestamp: 99, close() { closed++; } });
    assert.equal(pending.failed, true);
    assert.equal(closed, 2);
    await pending.promise;

    const second = context._preparePendingFrame(20);
    const decoder = new FakeVideoDecoder({});
    decoder.state = 'configured';
    context._decoder = decoder;
    context._handleError(new Error('hardware decoder lost'));
    assert.equal(second.failed, true);
    assert.equal(decoder.closed, true);
    assert.equal(context._decoder, null);
    assert.equal(context._pendingFrames.length, 0);
    await second.promise;
});

test('H264Context.close releases its decoder and fails waiters', async () => {
    const { H264Context } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/decoders/h264.js'));
    const context = new H264Context(16, 16);
    const decoder = new FakeVideoDecoder({});
    decoder.state = 'configured';
    context._decoder = decoder;
    const pending = context._preparePendingFrame(5);
    context.close();
    assert.equal(decoder.closed, true);
    assert.equal(context._decoder, null);
    assert.equal(pending.failed, true);
    await pending.promise;
});

test('H264Decoder closes contexts it resets or evicts', async () => {
    const { default: H264Decoder } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/decoders/h264.js'));
    const decoder = new H264Decoder();
    const attach = (context) => {
        const fake = new FakeVideoDecoder({});
        fake.state = 'configured';
        context._decoder = fake;
        return fake;
    };

    const first = decoder._getContext(0, 0, 16, 16);
    const firstFake = attach(first);
    for (let i = 0; i < 64; i++) decoder._getContext(i + 1, 0, 16, 16);
    assert.equal(firstFake.closed, true, 'the oldest context decoder is closed on eviction');
    assert.equal(first._decoder, null);

    const reset = decoder._getContext(1, 0, 16, 16);
    const resetFake = attach(reset);
    decoder._resetContext(1, 0, 16, 16);
    assert.equal(resetFake.closed, true, 'a reset context decoder is closed');
    assert.equal(decoder._contexts['1,0,16,16'], undefined);

    const a = decoder._getContext(1, 0, 16, 16);
    const b = decoder._getContext(2, 0, 16, 16);
    const aFake = attach(a);
    const bFake = attach(b);
    decoder._resetAllContexts();
    assert.equal(aFake.closed, true);
    assert.equal(bFake.closed, true);
    assert.deepEqual(decoder._contexts, {});
});

// ---- Display ------------------------------------------------------------

test('Display drops failed video-frame actions instead of waiting for ever', async () => {
    const { default: Display } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/display.js'));
    const view = new Display(makeCanvas());
    let closed = 0;
    // A videoFrame action carries the H264Context waiter: { ready, promise, frame }
    // where `frame` is the decoded VideoFrame.
    const pending = (fields) => ({
        ready: false,
        promise: new Promise(() => {}),
        frame: { codedWidth: 1, codedHeight: 1, close() { closed++; } },
        ...fields,
    });
    const action = (waiter) => ({ type: 'frame', frame: waiter, x: 0, y: 0, width: 1, height: 1 });

    const failed = action(pending({ failed: true }));
    view._renderQPush(failed);
    assert.equal(view._renderQ.length, 0);
    assert.equal(view._renderQFrames, 0);
    assert.equal(closed, 1);

    // A failed frame queued behind a blocked head is dropped once the head is done.
    const blocked = action(pending({}));
    const behind = action(pending({ failed: true, promise: Promise.resolve() }));
    view._renderQPush(blocked);
    view._renderQPush(behind);
    assert.equal(view._renderQ.length, 2);
    blocked.frame.ready = true;
    view._scanRenderQ();
    assert.equal(view._renderQ.length, 0, 'both the head and the failed frame leave the queue');
    assert.equal(view._renderQFrames, 0);
    assert.equal(closed, 3);
});

// ---- ARD ServerClipboard -----------------------------------------------

test('ARD ServerClipboard refuses a server-declared size above the cap', () => {
    const ard = readFileSync(join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
    assert.match(ard, /const ARD_CLIPBOARD_MAX_BYTES = 8 \* 1024 \* 1024;/);
    assert.match(ard, /if \(uncompSize > ARD_CLIPBOARD_MAX_BYTES\) \{/);
    assert.match(ard, /const compData = this\._sock\.rQshiftBytes\(compressedSize\);\s*\n\s*if \(uncompSize > ARD_CLIPBOARD_MAX_BYTES\)/);
});

// ---- MVS, ARD zlib decoders, lazy Inflator, encrypted rQ & Display ------

test('ArdMVSDecoder defers cache allocation, bounds rendered cache & region, and releases on dispose', async () => {
    const { default: ArdMVSDecoder } = await import(fileUrl('Vendor/noVNC-ARD/ard/decoders/mvs.js'));
    const decoder = new ArdMVSDecoder();
    assert.equal(decoder._cache, null, '6.4 MiB ring buffer must not allocate before first partial DCT');
    assert.equal(decoder._cachePixels, null);
    assert.equal(decoder._region, null);

    // Ensure screen state at 1920x1080 and exercise full-width y > 0 zero-copy blit.
    const blits = [];
    const display = {
        width: 1920,
        height: 1080,
        blitImage(x, y, w, h, arr, offset) {
            blits.push({ x, y, w, h, arr, offset });
        },
    };
    decoder._ensureScreenState(display);
    decoder._blitRegion(display, 0, 100, 1920, 200);
    assert.equal(decoder._region, null, 'full-width y > 0 band must blit directly from _fb without allocating _region');
    assert.equal(blits[0].arr, decoder._fb);
    assert.equal(blits[0].offset, 100 * 1920 * 4);

    // Partial-width rect > 1 MiB uses a temporary buffer instead of pinning _region.
    decoder._blitRegion(display, 8, 0, 1000, 500); // 2,000,000 bytes > 1 MiB
    assert.equal(decoder._region, null, 'oversized partial blit must not be retained in _region');

    // Small partial-width rect reuses _region.
    decoder._blitRegion(display, 8, 0, 64, 64);
    assert.ok(decoder._region instanceof Uint8Array);
    assert.equal(decoder._region.byteLength, 64 * 64 * 4);

    // Rendered tile cache is bounded to 2048 slots (512 KiB) and handles collisions cleanly.
    decoder._cache = new Int8Array(65000 * 99);
    decoder._cacheCount = 3000;
    decoder._cache[1 * 99] = 10;     // slot 1 -> rSlot 1
    decoder._cache[2049 * 99] = -20; // slot 2049 -> collides with rSlot 1
    assert.equal(decoder._loadCacheAndRender(1), true);
    assert.equal(decoder._cachePixels.byteLength, 2048 * 64 * 4);
    const tile1 = decoder._tileBuf[0];
    assert.equal(decoder._loadCacheAndRender(2049), true);
    const tile2049 = decoder._tileBuf[0];
    assert.notEqual(tile1, tile2049, 'colliding direct-mapped cache slot must re-render from _cache');
    assert.equal(decoder._loadCacheAndRender(1), true);
    assert.equal(decoder._tileBuf[0], tile1, 're-loading evicted slot restores exact pixels');

    decoder.dispose();
    assert.equal(decoder._cache, null);
    assert.equal(decoder._cachePixels, null);
    assert.equal(decoder._cachePixelSlot, null);
    assert.equal(decoder._cachePixelGen, null);
    assert.equal(decoder._fb, null);
    assert.equal(decoder._region, null);
    assert.equal(decoder._tileDescYCoeffs, null);
});

test('ARD zlib decoders cap retained _pixels at 1 MiB and release on dispose', async () => {
    const { default: ArdThousandsDecoder } = await import(fileUrl('Vendor/noVNC-ARD/ard/decoders/zlib-thousands.js'));
    const { default: ArdGray16Decoder } = await import(fileUrl('Vendor/noVNC-ARD/ard/decoders/zlib-16gray.js'));
    const { default: ArdHalftoneDecoder } = await import(fileUrl('Vendor/noVNC-ARD/ard/decoders/zlib-halftone.js'));
    const CAP = 1024 * 1024;
    for (const Decoder of [ArdThousandsDecoder, ArdGray16Decoder, ArdHalftoneDecoder]) {
        const d = new Decoder();
        const small = d._ensurePixels(32 * 32 * 4);
        assert.equal(small.pixels, d._pixels);
        const big = d._ensurePixels(1920 * 1080 * 4);
        assert.equal(big.pixels.byteLength, 1920 * 1080 * 4);
        assert.notEqual(big.pixels, d._pixels, `${Decoder.name} must not retain >1 MiB _pixels`);
        assert.ok(d._pixels.byteLength <= CAP);
        d.dispose();
        assert.equal(d._pixels.byteLength, 0);
        assert.equal(d._pixels32.byteLength, 0);
    }
});

test('Inflator defers pako ZStream/buffer allocation until fallback inflate and frees on dispose', async () => {
    const { default: Inflate } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/inflator.js'));
    const inf = new Inflate();
    assert.equal(inf.strm, null, 'unused Inflator must not allocate ZStream eagerly');
    assert.equal(inf._retained, null, 'unused Inflator must not allocate 100 KiB buffer eagerly');
    inf.reset();
    assert.equal(inf.strm, null, 'reset on unused Inflator must not force pako init');

    const payload = Buffer.alloc(64, 0x33);
    inf.setInput(new Uint8Array(zlib.deflateSync(payload)));
    const out = inf.inflate(64);
    assert.equal(out[0], 0x33);
    assert.ok(inf.strm !== null && inf._retained !== null);

    inf.dispose();
    assert.equal(inf.strm, null);
    assert.equal(inf._retained, null);
});

test('Streaming SHA1 matches Node crypto across block boundaries and non-zero subarray offsets', async () => {
    const { SHA1 } = await import(fileUrl('Vendor/noVNC-ARD/ard/crypto/sha1.js'));
    for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 65500]) {
        const padded = Buffer.alloc(len + 13);
        for (let i = 0; i < padded.length; i++) padded[i] = (i * 31 + 7) & 0xff;
        const view = new Uint8Array(padded.buffer, padded.byteOffset + 7, len);
        const actual = Buffer.from(SHA1(view));
        const expected = crypto.createHash('sha1').update(view).digest();
        assert.deepEqual(actual, expected, `SHA1 mismatch for len=${len}`);
    }
});

test('Encrypted _encryptedRecv shrinks a grown 6 MiB receive queue and reuses scratch buffers', async () => {
    const { default: Websock } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/websock.js'));
    const { AES128CBC } = await import(fileUrl('Vendor/noVNC-ARD/ard/crypto/aes128.js'));
    const { SHA1 } = await import(fileUrl('Vendor/noVNC-ARD/ard/crypto/sha1.js'));
    const ard = readFileSync(join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
    const Log = { Info() {}, Debug() {}, Warn() {}, Error(m) { throw new Error(m); }, getLogging: () => 'warn' };
    class TestSock extends Websock {}
    for (const name of ['enableEncryption', '_encryptedRecv']) {
        const start = ard.indexOf('Websock.prototype.' + name + ' = function');
        assert.ok(start >= 0);
        Function('Websock', 'Log', ard.slice(start, ard.indexOf('\n};', start) + 3))(TestSock, Log);
    }
    const key = Buffer.alloc(16, 5);
    const iv = Buffer.alloc(16, 11);
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
    const makeRecord = (seq, payload) => {
        const plain = Buffer.alloc(Math.ceil((payload.length + 22) / 16) * 16);
        plain.writeUInt16BE(payload.length, 0);
        payload.copy(plain, 2);
        const seqBuf = Buffer.alloc(4);
        seqBuf.writeUInt32BE(seq, 0);
        crypto.createHash('sha1').update(seqBuf).update(plain.subarray(0, -20)).digest()
            .copy(plain, plain.length - 20);
        const len = Buffer.alloc(2);
        len.writeUInt16BE(plain.length, 0);
        return Buffer.concat([len, cipher.update(plain)]);
    };

    const sock = new TestSock();
    sock.init();
    sock._websocket = { readyState: WebSocket.OPEN };
    sock.enableEncryption(new AES128CBC(key), SHA1, iv);
    sock.on('message', () => { sock.rQskipBytes(sock.rQlen()); });

    // Simulate a prior burst that grew _rQ to 6 MiB, now drained.
    sock._rQbufferSize = 6 * 1024 * 1024;
    sock._rQ = new Uint8Array(sock._rQbufferSize);
    sock._rQlen = 100;
    sock._rQi = 100;

    sock._encryptedRecv(new Uint8Array(makeRecord(0, Buffer.from('hello'))));
    assert.equal(sock._rQbufferSize, 2 * 1024 * 1024, 'drained encrypted receive queue shrinks back to 2 MiB');
    assert.equal(sock._rQ.byteLength, 2 * 1024 * 1024);
    const plainBuf = sock._encPlainBuf;
    const hashBuf = sock._encHashBuf;
    assert.ok(plainBuf instanceof Uint8Array);
    assert.ok(hashBuf instanceof Uint8Array);

    // Second record of same size reuses the exact same scratch buffers.
    sock._encryptedRecv(new Uint8Array(makeRecord(1, Buffer.from('world'))));
    assert.equal(sock._encPlainBuf, plainBuf);
    assert.equal(sock._encHashBuf, hashBuf);
});

test('Display releases temporary resize canvas and zeros canvases on dispose with tightened caps', async () => {
    const { default: Display } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/display.js'));
    const created = [];
    const origCreate = globalThis.document.createElement;
    globalThis.document.createElement = (tag) => {
        const c = makeCanvas();
        created.push(c);
        return c;
    };
    try {
        const target = makeCanvas();
        const view = new Display(target);
        assert.ok(view._maxRenderQBlitBytes <= 12 * 1024 * 1024);
        assert.ok(view._maxRenderQImageBytes <= 8 * 1024 * 1024);

        view.resize(1280, 720);
        const before = created.length;
        view.resize(1920, 1080);
        assert.equal(created.length, before + 1);
        const preserved = created[created.length - 1];
        assert.equal(preserved.width, 0, 'temporary resize canvas must be zeroed immediately');
        assert.equal(preserved.height, 0);

        let closed = 0;
        const img = { complete: false, src: 'data:image/jpeg;base64,AAAA', addEventListener() {} };
        view._renderQPush({ type: 'img', img, byteLength: 32, x: 0, y: 0, width: 1, height: 1 });
        view._renderQPush({
            type: 'frame',
            frame: { ready: false, promise: new Promise(() => {}), frame: { close() { closed++; } } },
            x: 0, y: 0, width: 1, height: 1,
        });
        view.dispose();
        assert.equal(target.width, 0);
        assert.equal(target.height, 0);
        assert.equal(view._backbuffer.width, 0);
        assert.equal(view._backbuffer.height, 0);
        assert.equal(view._renderQ.length, 0);
        assert.equal(img.src, '');
        assert.equal(closed, 1);
    } finally {
        globalThis.document.createElement = origCreate;
    }
});

test('DesktopViewer teardown, MutationObserver cleanup, and disconnect hygiene are wired', () => {
    const viewer = readFileSync(join(root, 'Sources/DesktopViewer.swift'), 'utf8');
    assert.match(viewer, /"--max-semi-space-size=1"/);
    const stopStart = viewer.indexOf('    func stop() {');
    const stopEnd = viewer.indexOf('    func windowShouldClose(', stopStart);
    const stopBody = viewer.slice(stopStart, stopEnd);
    assert.match(stopBody, /webView\.configuration\.userContentController\.removeAllUserScripts\(\)/);
    assert.match(stopBody, /webView\.removeFromSuperview\(\)/);
    assert.match(viewer, /if \(obs\) \{ obs\.disconnect\(\); obs = null; \}/);
    assert.match(viewer, /p\.value = pass;\s*\n\s*pass = null;/);
    assert.match(viewer, /if \(enabledForConnection && document\.documentElement\.classList\.contains\('noVNC_connected'\)\) return;/);

    const ard = readFileSync(join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
    assert.match(ard, /this\._ardUserAvatarPng = new Uint8Array\(pngBytes\);/);
    assert.match(ard, /this\._ardCursorCache\.clear\(\);/);
    const rfb = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/core/rfb.js'), 'utf8');
    assert.match(rfb, /this\._display\?\.dispose\?\.\(\);/);
});
