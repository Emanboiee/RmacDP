import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createDeflate, constants, deflateSync} from 'node:zlib';
import Thousands from '../Vendor/noVNC-ARD/ard/decoders/zlib-thousands.js';
import Gray from '../Vendor/noVNC-ARD/ard/decoders/zlib-16gray.js';
import Mono from '../Vendor/noVNC-ARD/ard/decoders/zlib-halftone.js';
import Zlib from '../Vendor/noVNC-ARD/noVNC/core/decoders/zlib.js';
import NativeInflate from '../Vendor/noVNC-ARD/noVNC/core/native-inflate.js';

function socket(bytes) {
    return {rQwait: () => false, rQshift32: () => bytes.length, rQshiftBytes: () => bytes};
}

async function segments(raw) {
    const encoder = createDeflate();
    const parts = [];
    encoder.on('data', part => parts.push(part));
    const result = [];
    for (const data of raw) {
        encoder.write(data);
        await new Promise(resolve => encoder.flush(constants.Z_SYNC_FLUSH, resolve));
        result.push(Buffer.concat(parts.splice(0)));
    }
    encoder.destroy();
    return result;
}

for (const [Decoder, rowBytes] of [[Thousands, w => 2*w], [Gray, w => Math.ceil(w/2)],
                                   [Mono, w => Math.ceil(w/8)], [Zlib, w => 4*w]]) {
    test(Decoder.name + ' preserves dictionary, odd widths and receive queue lifetime', async () => {
        const w = 303, h = 31;
        const raw = Buffer.alloc(rowBytes(w)*h);
        for (let i = 0; i < raw.length; i++) raw[i] = (i * 37 + (i >> 7)) & 255;
        const native = new Decoder(), original = new Decoder();
        const draws = [];
        const display = {blitImage(x,y,width,height,data) {
            draws.push(Buffer.from(data.subarray(0, width * height * 4)));
        }};
        for (const payload of await segments([raw, raw, raw])) {
            assert.equal(original.decodeRect(0,0,w,h,socket(payload),display,24), true);
            const work = native.decodeRect(0,0,w,h,socket(payload),display,24,true);
            assert.ok(work instanceof Promise);
            payload.fill(0);
            const paint = await work;
            assert.equal(draws.length, 1);
            paint();
            assert.deepEqual(draws[0], draws[1]);
            draws.length = 0;
        }
        native.dispose();
    });
}

for (const [w,h] of [[1280,720],[1366,768],[1600,900],[1920,1080]]) {
    test('native RGB555 full frame ' + w + 'x' + h, async () => {
        const raw = Buffer.alloc(w*h*2, '7c00', 'hex');
        const decoder = new Thousands();
        const display = {blitImage(x,y,width,height,data) {
            assert.equal(width, w);
            assert.equal(height, h);
            assert.equal(Buffer.from(data.buffer).compare(Buffer.alloc(w*h*4,'ff0000ff','hex')), 0);
        }};
        const paint = await decoder.decodeRect(0,0,w,h,socket(deflateSync(raw)),display,24,true);
        assert.equal(paint(), true);
        decoder.dispose();
    });
}

test('unsupported native format falls back before consuming the stream', () => {
    const original = globalThis.DecompressionStream;
    try {
        globalThis.DecompressionStream = class { constructor() { throw Error('unsupported'); } };
        const decoder = new Thousands();
        const payload = deflateSync(Buffer.alloc(2));
        const display = {blitImage() {}};
        assert.equal(decoder.decodeRect(0,0,1,1,socket(payload),display,24,true), true);
        assert.equal(decoder._zlib._native, null);
    } finally {
        globalThis.DecompressionStream = original;
    }
});

test('native errors never deliver partial pixels', async () => {
    await assert.rejects(new NativeInflate().inflate(Uint8Array.of(1,2,3,4), 2));
    await assert.rejects(new NativeInflate().inflate(deflateSync(Buffer.alloc(20)), 10), /Oversized/);
    const decoder = new NativeInflate();
    const work = decoder.inflate(Uint8Array.of(120,156), 10);
    decoder.dispose();
    await assert.rejects(work);
});

// Run the production message loop with a real decoder, a fake wire and no DOM.
const src = readFileSync(new URL('../Vendor/noVNC-ARD/noVNC/core/rfb.js', import.meta.url), 'utf8');
function method(name) {
    const start = src.indexOf('    ' + name + '(');
    assert.ok(start >= 0);
    const end = src.indexOf('\n    }', start);
    return src.slice(start, end + 6);
}
const RFB = Function('Log', 'return class RFB {\n' +
    ['_handleMessage','_normalMsg','_framebufferUpdate','_handleDataRect'].map(method).join('\n') +
    '\n}')({Warn: assert.fail});

function harness(bytes) {
    let at = 0;
    const events = [];
    const rfb = Object.assign(new RFB(), {
        _rfbConnectionState: 'connected', _rfbAppleARD: true, _ardEmbeddedViewer: true,
        _enabledContinuousUpdates: true, _decoders: {1002: new Thousands()},
        _FBU: {rects:0, encoding:null},
        _sock: {
            rQwait: (label,n) => bytes.length-at < n,
            rQskipBytes(n) { at += n; },
            rQshift8() { return bytes[at++]; },
            rQshift16() { at += 2; return bytes.readUInt16BE(at-2); },
            rQshift32() { at += 4; return bytes.readUInt32BE(at-4); },
            rQshiftBytes(n) { at += n; return bytes.subarray(at-n,at); },
        },
        _display: {pending: () => false, flip: () => events.push('flip'),
                   blitImage(x,y,w,h,data) { events.push(data[0]); }},
        _handleRect() { return this._handleDataRect(); },
        _messageWorkBudget: () => ({ms:12, updates:1}),
        _scheduleMessageResume() { setImmediate(() => this._handleMessage()); },
        _fail(msg) { events.push(msg); },
    });
    return {rfb,events};
}

test('two rectangles pause FIFO parsing and flip once without more bytes', async () => {
    const packets = await segments([Buffer.from([124,0]), Buffer.from([0,0])]);
    const bytes = Buffer.concat([Buffer.from([0,0,0,2]), ...packets.flatMap(p => {
        const header = Buffer.alloc(16);
        header.writeUInt16BE(1,4);
        header.writeUInt16BE(1,6);
        header.writeUInt32BE(1002,8);
        header.writeUInt32BE(p.length,12);
        return [header,p];
    })]);
    const {rfb,events} = harness(bytes);
    const flipped = new Promise(resolve => {
        const flip = rfb._display.flip;
        rfb._display.flip = () => { flip(); resolve(); };
    });
    rfb._handleMessage();
    assert.equal(rfb._flushing,true);
    rfb._handleMessage();
    assert.deepEqual(events,[]);
    await flipped;
    assert.deepEqual(events,[255,0,'flip']);
    assert.equal(rfb._FBU.rects,0);
    rfb._decoders[1002].dispose();
});

test('late decode after disconnect cannot paint or resume', async () => {
    const {rfb,events} = harness(Buffer.alloc(0));
    rfb._FBU.encoding = 1002;
    rfb._decoders[1002] = {decodeRect: () => Promise.resolve(() => events.push('paint'))};
    rfb._scheduleMessageResume = () => events.push('resume');
    assert.equal(rfb._handleDataRect(),false);
    rfb._rfbConnectionState = 'disconnected';
    await Promise.resolve();
    assert.deepEqual(events,[]);
});
