#!/usr/bin/env node
// Regression tests for bounded viewer/relay memory growth:
// - relay FrameReader releases large buffers instead of pinning them via tails/fragments
// - Websock shrinks its receive queue back to the initial size once fully drained
// - Display bounds queued images/video frames and releases dropped resources
// - HP VideoAssembler bounds buffered bytes and frees per-packet references after assembly
// - HP HpSession bounds pre-key packets by bytes and caps in-flight SRTP work
// - ARD cursor cache and HP VideoSink stripe tracking are bounded (source checks)

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fileUrl = (p) => 'file://' + join(root, p).replace(/\\/g, '/');

globalThis.window = { console };
Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'rmacdp-ram-bounds-test' },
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

// Client-to-relay WebSocket frames are masked. A zero mask keeps payload bytes unchanged.
function maskedFrame(opcode, payload, fin = true) {
    const bytes = Buffer.from(payload);
    assert.ok(bytes.length < 126);
    const first = (fin ? 0x80 : 0) | opcode;
    return Buffer.concat([Buffer.from([first, 0x80 | bytes.length, 0, 0, 0, 0]), bytes]);
}

test('relay FrameReader copies small tails instead of pinning the coalesced buffer', async () => {
    const { FrameReader } = await import(fileUrl('Vendor/noVNC-ARD/relay/relay.mjs'));
    const messages = [];
    const reader = new FrameReader(1024 * 1024, {
        onMessage: (opcode, payload) => messages.push({ opcode, payload }),
        onControl() {},
        onError() {},
    });
    const first = maskedFrame(0x1, 'hello', true);
    const next = maskedFrame(0x1, 'world', true);
    const big = Buffer.alloc(200000, 0x41);
    first.copy(big, 0);
    // Only the first two bytes of the next frame follow, so `rest` is tiny.
    next.copy(big, first.length, 0, 2);
    const total = first.length + 2;
    reader.push(big.subarray(0, total));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.toString(), 'hello');
    assert.equal(reader.chunks.length, 1);
    assert.equal(reader.chunks[0].length, 2);
    assert.notEqual(reader.chunks[0].buffer, big.buffer,
        'small tail must be copied out of the large buffer');
});

test('relay FrameReader copies non-final fragments instead of pinning the read buffer', async () => {
    const { FrameReader } = await import(fileUrl('Vendor/noVNC-ARD/relay/relay.mjs'));
    const messages = [];
    const reader = new FrameReader(1024 * 1024, {
        onMessage: (opcode, payload) => messages.push({ opcode, payload }),
        onControl() {},
        onError() {},
    });
    const first = maskedFrame(0x1, 'abc', false);
    const big = Buffer.alloc(200000, 0x42);
    first.copy(big, 0);
    reader.push(big.subarray(0, first.length));
    assert.equal(reader.fragments.length, 1);
    assert.notEqual(reader.fragments[0].buffer, big.buffer,
        'non-final fragment must not pin the read buffer');
    reader.push(maskedFrame(0x0, 'de', true));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.toString(), 'abcde');
});

test('Websock shrinks a grown receive queue back to the initial size once drained', async () => {
    const { default: Websock } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/websock.js'));
    const sock = new Websock();
    sock.init();
    const initial = 2 * 1024 * 1024;
    assert.equal(sock._rQbufferSize, initial);
    sock._rQbufferSize = 6 * 1024 * 1024;
    sock._rQ = new Uint8Array(sock._rQbufferSize);
    sock._rQlen = 100;
    sock._rQi = 100;
    sock._recvMessage({ data: new ArrayBuffer(0) });
    assert.equal(sock._rQbufferSize, initial);
    assert.equal(sock._rQ.byteLength, initial);
    assert.equal(sock._rQlen, 0);
    assert.equal(sock._rQi, 0);
});

test('Display bounds queued images and releases dropped and rendered sources', async () => {
    const { default: Display } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/display.js'));
    const view = new Display(makeCanvas());
    view._maxRenderQImageBytes = 300;
    const makeImg = () => ({
        complete: false, width: 1, height: 1, src: 'data:image/jpeg;base64,AAAA',
        addEventListener() {},
    });
    const pushImg = (bytes) => {
        const img = makeImg();
        view._renderQPush({ type: 'img', img, byteLength: bytes, x: 0, y: 0, width: 1, height: 1 });
        return img;
    };
    const head = pushImg(200);
    const second = pushImg(200);
    const third = pushImg(200);
    // First action is the head barrier and must stay; the other two exceed the cap.
    assert.equal(view._renderQ.length, 1);
    assert.equal(view._renderQ[0].img, head);
    assert.equal(second.src, '');
    assert.equal(third.src, '');
    assert.equal(view._renderQImageBytes, 200);

    head.complete = true;
    view._scanRenderQ();
    assert.equal(view._renderQ.length, 0);
    assert.equal(head.src, '');
    assert.equal(view._renderQImageBytes, 0);

    // Dimension mismatch must drop the bad image instead of stalling the queue.
    const bad = pushImg(50);
    bad.complete = true;
    bad.width = 2;
    view._scanRenderQ();
    assert.equal(view._renderQ.length, 0);
    assert.equal(bad.src, '');
    assert.equal(view._renderQImageBytes, 0);
});

test('Display bounds queued video frames and closes dropped frames', async () => {
    const { default: Display } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/display.js'));
    const view = new Display(makeCanvas());
    view._maxRenderQFrames = 2;
    let closed = 0;
    const makeAction = () => ({
        type: 'frame',
        frame: {
            ready: false,
            promise: new Promise(() => {}),
            frame: { codedWidth: 1, codedHeight: 1, close() { closed++; } },
        },
        x: 0, y: 0, width: 1, height: 1,
    });
    const head = makeAction();
    view._renderQPush(head);
    for (let i = 0; i < 4; i++) view._renderQPush(makeAction());
    assert.equal(view._renderQFrames, 2);
    assert.equal(view._renderQ.length, 2);
    assert.equal(view._renderQ[0], head);
    assert.equal(closed, 3, 'oldest non-head frames above the cap were closed');

    // Mark remaining frames ready and drain: all counters return to zero.
    for (const a of view._renderQ) a.frame.ready = true;
    view._scanRenderQ();
    assert.equal(view._renderQ.length, 0);
    assert.equal(view._renderQFrames, 0);
    assert.equal(closed, 5);
});

test('VideoAssembler frees packet references and keeps byte accounting bounded', async () => {
    const { VideoAssembler } = await import(fileUrl('Vendor/noVNC-ARD/ard/hp/rtp-video.js'));
    const BASE = 0x5a000010;
    const u16 = (v) => [(v >> 8) & 0xff, v & 0xff];
    const concat = (...chunks) => {
        const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let o = 0;
        for (const c of chunks) { out.set(c, o); o += c.length; }
        return out;
    };
    const nal = (type, size) => {
        const out = new Uint8Array(2 + size);
        out[0] = type << 1; out[1] = 0x01;
        return out;
    };
    const single = (unit, don) => concat(unit.subarray(0, 2), u16(don), unit.subarray(2));
    const extension = (count, frame) => Uint8Array.of(0x93, 0x11, 0x00, 0x01, ...u16(count), ...u16(frame));
    const pictures = [];
    const stalls = [];
    const asm = new VideoAssembler({
        baseSsrc: BASE, stripes: 4,
        onPicture: (p) => pictures.push(p),
        onStall: (s) => stalls.push(s),
    });
    const packet = (don, payload, seq = 1) => ({
        ssrc: BASE, seq, marker: true, extension: extension(1, 0), payload,
    });

    // Normal picture: emitted and byte accounting returns to zero.
    asm.push(packet(10, single(nal(20, 12), 10)), 0);
    assert.equal(pictures.length, 1);
    assert.equal(asm._bufferedBytes, 0);
    assert.equal(asm._pictures.size, 0);

    // Duplicate after assembly is still detected (parts were cleared).
    asm.push(packet(10, single(nal(20, 12), 10)), 1);
    assert.equal(asm.stats.duplicates, 1);
    assert.equal(asm._bufferedBytes, 0);

    // Oversized single picture is rejected and not left in the map.
    const huge = single(nal(20, 9 * 1024 * 1024), 20);
    asm.push(packet(20, huge, 2), 2);
    assert.equal(asm._pictures.size, 0);
    assert.equal(asm._bufferedBytes, 0);
    assert.equal(asm.stats.malformed, 1);

    // Aggregate byte budget triggers a stall and clears accounting.
    asm._bufferedBytes = 65 * 1024 * 1024;
    asm.tick(3);
    assert.equal(stalls.length, 1);
    assert.equal(asm._bufferedBytes, 0);
});

test('HpSession bounds pre-key packets by bytes and caps in-flight SRTP work', async () => {
    const { HpSession } = await import(fileUrl('Vendor/noVNC-ARD/ard/hp/session.js'));
    const session = new HpSession({
        mediaUrl: 'ws://relay.test/media',
        WebSocketImpl: class {},
        now: () => 0,
        sendOffer() {},
        createSink: () => ({ push() {}, close() {} }),
    });
    session.state = 'offering';
    const MiB = 1024 * 1024;
    for (let i = 0; i < 10; i++) session._onMedia(new ArrayBuffer(MiB));
    assert.ok(session._earlyBytes <= 2 * MiB, `early bytes ${session._earlyBytes} must be <= 2 MiB`);
    assert.ok(session._early.length <= 2, 'oldest early packets were evicted');

    session.state = 'waiting';
    session._early = [];
    const never = () => new Promise(() => {});
    session._ctx = {
        videoIn: { unprotectRtp: never, unprotectRtcp: never },
        audioIn: { unprotectRtp: never, unprotectRtcp: never },
    };
    session._answer = { video: { ssrc: 1 }, audio: { ssrc: 2 } };
    const pkt = new Uint8Array(20); // channel 0 (audio), non-RTCP
    for (let i = 0; i < 5000; i++) session._onMedia(pkt.buffer);
    assert.equal(session._decrypting, 4000, 'in-flight decryptions are capped at 2x overload packets');
});

test('ARD cursor cache and HP VideoSink stripe tracking are bounded in source', () => {
    const ard = readFileSync(join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
    assert.match(ard, /const ARD_CURSOR_MAX_ENTRIES = 32;/);
    assert.match(ard, /const ARD_CURSOR_MAX_BYTES = 4 \* 1024 \* 1024;/);
    assert.match(ard, /const ARD_CURSOR_MAX_DIM = 512;/);
    assert.match(ard, /this\._ardCursorCacheBytes/);
    assert.match(ard, /const oldest = this\._ardCursorCache\.keys\(\)\.next\(\)\.value;/);
    assert.match(ard, /this\._ardCursorCache\.delete\(oldest\)/);
    const sink = readFileSync(join(root, 'Vendor/noVNC-ARD/ard/hp/video-sink.js'), 'utf8');
    assert.match(sink, /const MAX_PENDING_STRIPES = 512;/);
    assert.match(sink, /while \(this\._stripeOf\.size >= MAX_PENDING_STRIPES\)/);
});

test('Dropping queued blits counts drops and requests a full refresh once per stall', async () => {
    const { default: Display } = await import(fileUrl('Vendor/noVNC-ARD/noVNC/core/display.js'));
    const view = new Display(makeCanvas());
    view._maxRenderQBlitBytes = 64;
    let refreshes = 0;
    view._requestFullRefreshCallback = () => { refreshes++; };

    // Hold the queue behind an unloaded image barrier.
    view._renderQPush({ type: 'img', img: { complete: false, addEventListener() {} },
        x: 0, y: 0, width: 1, height: 1 });
    const pixels = new Uint8Array(64);
    for (let i = 0; i < 6; i++) {
        view.blitImage(0, 0, 2, 2, pixels, 0, false);
    }
    assert.ok(view._renderQBlitBytes <= 64);
    assert.ok(view._droppedRenderQBlits > 0, 'drops are counted');
    assert.equal(refreshes, 1, 'one full refresh requested for the stall');
    assert.equal(view._fullRefreshPending, true);

    // Additional blits while still stalled do not spam refreshes.
    view.blitImage(0, 0, 2, 2, pixels, 0, false);
    assert.equal(refreshes, 1);
    assert.ok(view._droppedRenderQBlits > 0);

    // A new render pass clears the pending flag so future stalls can refresh.
    view._scanRenderQ();
    assert.equal(view._fullRefreshPending, false);
    view.blitImage(0, 0, 2, 2, pixels, 0, false);
    assert.equal(refreshes, 2, 'a later stall can request another refresh');
});

test('relay FrameReader ignores empty non-final fragments so they cannot accumulate outside the byte cap', async () => {
    const { FrameReader } = await import(fileUrl('Vendor/noVNC-ARD/relay/relay.mjs'));
    const messages = [];
    let failed = null;
    const reader = new FrameReader(1024 * 1024, {
        onMessage: (opcode, payload) => messages.push(payload),
        onControl() {},
        onError(code) { failed = code; },
    });
    // Masked 0-byte non-final binary frame: 82 80 + 4-byte mask = 6 bytes.
    const emptyFrame = (firstByte) => Buffer.from([firstByte, 0x80, 0, 0, 0, 0]);
    reader.push(emptyFrame(0x02)); // non-final masked binary frame starts fragments
    for (let i = 0; i < 20000; i++) reader.push(emptyFrame(0x00)); // non-final masked continuations
    assert.equal(failed, null, '20k empty fragments stay within the byte cap');
    assert.equal(reader.fragments.length, 0, 'empty non-final fragments must not be retained in the array');
    reader.push(emptyFrame(0x80));
    assert.equal(failed, null);
    assert.equal(messages.length, 1, 'empty message still completes');
});

test('non-ARD _negotiateServerInit transitions to connected and returns true', () => {
    const rfbSrc = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/core/rfb.js'), 'utf8');
    const fnStart = rfbSrc.indexOf('    _negotiateServerInit() {');
    assert.ok(fnStart >= 0);
    const fnEnd = rfbSrc.indexOf('    _sendEncodings() {', fnStart);
    const body = rfbSrc.slice(fnStart, fnEnd);
    assert.match(body, /this\._updateConnectionState\('connected'\);\s*\n\s*RFB\.messages\.fbUpdateRequest\(this\._sock, false, 0, 0, this\._fbWidth, this\._fbHeight\);[\s\S]*return true;/);
});
