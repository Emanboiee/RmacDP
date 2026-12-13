// Offline tests for the first-frame signal.
//
// Two pieces of real logic are exercised, with no browser, network, or app
// launch:
//
//   * The observer injected by Sources/DesktopViewer.swift. It is extracted
//     from the Swift source between its markers and run against a fake DOM and
//     message port.
//   * The Display hook in Vendor/noVNC-ARD/noVNC/core/display.js, imported for
//     real and driven with a fake canvas.
//
// The important negative case is a nominal-size canvas that never receives a
// remote frame: its nonzero dimensions must not look like a drawn frame.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// ---------------------------------------------------------------------------
// Injected observer

const swiftURL = new URL('../Sources/DesktopViewer.swift', import.meta.url);
const swiftSource = fs.readFileSync(swiftURL, 'utf8');
const observerMatch = swiftSource.match(
    /\/\/ BEGIN first-frame-observer\s*\n([\s\S]*?)\/\/ END first-frame-observer/);
assert.ok(observerMatch, 'first-frame observer markers are missing from DesktopViewer.swift');
const observerSource = observerMatch[1];

function makeDisplay() {
    return {
        _remotePixelFrames: 0,
        onremoteupdate: null,
        draw(count = 1) {
            this._remotePixelFrames += count;
            if (this.onremoteupdate) this.onremoteupdate(this._remotePixelFrames);
        },
    };
}

function makeObserverHarness() {
    const classes = new Set();
    const dialogs = new Map();
    const messages = [];
    const canvas = { width: 0, height: 0, _noVNCDisplay: null };
    let notify = () => {};

    class MutationObserver {
        constructor(callback) { notify = callback; }
        observe() {}
        disconnect() {}
    }

    const dialog = (id) => {
        if (!dialogs.has(id)) {
            const open = new Set();
            dialogs.set(id, {
                classList: {
                    contains: (name) => open.has(name),
                    add: (...names) => names.forEach((name) => open.add(name)),
                    remove: (...names) => names.forEach((name) => open.delete(name)),
                },
            });
        }
        return dialogs.get(id);
    };

    const document = {
        documentElement: {
            classList: { contains: (name) => classes.has(name) },
        },
        querySelector: (selector) =>
            selector === '#noVNC_container canvas' ? canvas : null,
        getElementById: (id) => dialog(id),
    };
    const window = {
        webkit: {
            messageHandlers: {
                framebuffer: { postMessage: (message) => messages.push(message) },
            },
        },
    };

    new Function('window', 'document', 'MutationObserver', observerSource)(
        window, document, MutationObserver);

    const harness = {
        canvas,
        messages,
        last: () => messages[messages.length - 1],
        mutate: () => notify(),
        setClass(name, value) {
            if (value) classes.add(name);
            else classes.delete(name);
            notify();
        },
        setConnected(value) {
            harness.setClass('noVNC_connected', value);
        },
        setDialog(id, open) {
            if (open) dialog(id).classList.add('noVNC_open');
            else dialog(id).classList.remove('noVNC_open');
            notify();
        },
    };
    return harness;
}

test('nominal-size canvas that never receives a frame reports no frame', () => {
    const harness = makeObserverHarness();
    harness.canvas.width = 1920;
    harness.canvas.height = 1080;
    harness.canvas._noVNCDisplay = makeDisplay();

    harness.mutate();
    harness.setConnected(true);

    const message = harness.last();
    assert.equal(message.connected, true);
    assert.equal(message.frame, false);
    assert.equal(message.width, 1920);
    assert.equal(message.height, 1080);
    assert.ok(!harness.messages.some((m) => m.frame),
              'nonzero dimensions alone must never be reported as a frame');
});

test('a frame racing the connected class is recognised', () => {
    const harness = makeObserverHarness();
    const display = makeDisplay();
    harness.canvas.width = 1280;
    harness.canvas.height = 800;
    harness.canvas._noVNCDisplay = display;
    harness.mutate();

    // The remote desktop draws before noVNC flips its connected class.
    display.draw();
    assert.ok(!harness.last().frame, 'a frame before connection is not published yet');

    harness.setConnected(true);
    assert.equal(harness.last().connected, true);
    assert.equal(harness.last().frame, true);
});

test('a frame after connection is reported once, not per frame', () => {
    const harness = makeObserverHarness();
    const display = makeDisplay();
    harness.canvas.width = 800;
    harness.canvas.height = 600;
    harness.canvas._noVNCDisplay = display;
    harness.mutate();
    harness.setConnected(true);
    assert.equal(harness.last().frame, false);

    display.draw();
    assert.equal(harness.last().frame, true);
    const count = harness.messages.length;

    for (let i = 0; i < 5; i++) display.draw();
    assert.equal(harness.messages.length, count,
                 'later frames must not produce more Swift messages');
});

test('reconnect on the same display does not reuse old frames', () => {
    const harness = makeObserverHarness();
    const display = makeDisplay();
    harness.canvas.width = 640;
    harness.canvas.height = 480;
    harness.canvas._noVNCDisplay = display;
    harness.mutate();

    harness.setConnected(true);
    display.draw();
    assert.equal(harness.last().frame, true);

    harness.setConnected(false);
    assert.equal(harness.last().connected, false);
    assert.equal(harness.last().frame, false);

    harness.setConnected(true);
    assert.equal(harness.last().frame, false,
                 'frames from the previous connection must not count');
});

test('reconnect on a new display waits for its own first frame', () => {
    const harness = makeObserverHarness();
    const first = makeDisplay();
    harness.canvas.width = 640;
    harness.canvas.height = 480;
    harness.canvas._noVNCDisplay = first;
    harness.mutate();
    harness.setConnected(true);
    first.draw();

    harness.setConnected(false);
    const second = makeDisplay();
    harness.canvas._noVNCDisplay = second;
    harness.mutate();
    harness.setConnected(true);
    assert.equal(harness.last().frame, false);

    second.draw();
    assert.equal(harness.last().frame, true);
});

test('0x0 canvas is reported without pretending a frame arrived', () => {
    const harness = makeObserverHarness();
    harness.canvas._noVNCDisplay = makeDisplay();
    harness.setConnected(true);

    const message = harness.last();
    assert.equal(message.connected, true);
    assert.equal(message.frame, false);
    assert.equal(message.width, 0);
    assert.equal(message.height, 0);
});

test('resize-only canvas changes never report a frame', () => {
    const harness = makeObserverHarness();
    harness.canvas._noVNCDisplay = makeDisplay();
    harness.setConnected(true);

    for (const [width, height] of [[100, 100], [0, 0], [1920, 1080]]) {
        harness.canvas.width = width;
        harness.canvas.height = height;
        harness.mutate();
        assert.equal(harness.last().frame, false);
    }
});

// ---------------------------------------------------------------------------
// Connection phase and waiting dialogs
//
// The Swift side bounds only an active "connecting" phase. These tests pin
// the observer's half: every noVNC phase transition is published even when
// the connected boolean does not change, and open dialogs are reported so
// the deadline can be suspended while the user is being asked something.

test('connecting is reported before the connection is up', () => {
    const harness = makeObserverHarness();
    harness.setClass('noVNC_connecting', true);

    const message = harness.last();
    assert.equal(message.phase, 'connecting');
    assert.equal(message.connected, false);
    assert.equal(message.dialog, false);
});

test('connected wins over a stale connecting class', () => {
    const harness = makeObserverHarness();
    harness.setClass('noVNC_connecting', true);
    harness.setClass('noVNC_connected', true);

    assert.equal(harness.last().phase, 'connected');
    assert.equal(harness.last().connected, true);
});

test('credentials and server-verification dialogs are reported', () => {
    const harness = makeObserverHarness();
    harness.setClass('noVNC_connecting', true);

    harness.setDialog('noVNC_credentials_dlg', true);
    assert.equal(harness.last().phase, 'connecting');
    assert.equal(harness.last().dialog, true);

    harness.setDialog('noVNC_credentials_dlg', false);
    assert.equal(harness.last().dialog, false);

    harness.setDialog('noVNC_verify_server_dlg', true);
    assert.equal(harness.last().dialog, true);
});

test('authentication failure returns to disconnected without a frame', () => {
    const harness = makeObserverHarness();
    harness.setClass('noVNC_connecting', true);
    harness.setDialog('noVNC_credentials_dlg', true);
    harness.setDialog('noVNC_credentials_dlg', false);
    harness.setClass('noVNC_connecting', false);

    const message = harness.last();
    assert.equal(message.phase, 'disconnected');
    assert.equal(message.connected, false);
    assert.equal(message.dialog, false);
});

test('manual reconnect reports a fresh connecting phase', () => {
    const harness = makeObserverHarness();
    harness.setClass('noVNC_connecting', true);
    harness.setClass('noVNC_connecting', false);
    const before = harness.messages.length;

    harness.setClass('noVNC_connecting', true);
    assert.equal(harness.messages.length, before + 1,
                 'a new connection must be published even though connected never changed');
    assert.equal(harness.last().phase, 'connecting');
});

test('reconnecting and disconnecting are not active connects', () => {
    const harness = makeObserverHarness();

    harness.setClass('noVNC_reconnecting', true);
    assert.equal(harness.last().phase, 'reconnecting');

    harness.setClass('noVNC_reconnecting', false);
    harness.setClass('noVNC_disconnecting', true);
    assert.equal(harness.last().phase, 'disconnecting');
});

test('the observer depends on classes and dialogs noVNC actually sets', () => {
    const ui = fs.readFileSync(
        new URL('../Vendor/noVNC-ARD/noVNC/app/ui.js', import.meta.url), 'utf8');
    for (const token of ['noVNC_connecting', 'noVNC_connected',
                         'noVNC_disconnecting', 'noVNC_reconnecting',
                         'noVNC_credentials_dlg', 'noVNC_verify_server_dlg',
                         'noVNC_open']) {
        assert.ok(ui.includes(token), `noVNC UI no longer uses ${token}`);
    }
});

// ---------------------------------------------------------------------------
// Display hook

// display.js expects a browser-ish global environment even though the hook
// itself is pure arithmetic.
globalThis.window = { console };
Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'rmacdp-first-frame-test' },
    configurable: true,
});
globalThis.document = { createElement: () => makeCanvas() };
globalThis.ImageData = class ImageData {
    constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
    }
};

function makeCanvas() {
    const context = {
        fillStyle: '',
        imageSmoothingEnabled: true,
        fillRect() {},
        drawImage() {},
        getImageData() { return { data: new Uint8ClampedArray(0) }; },
        putImageData() {},
    };
    return {
        width: 0,
        height: 0,
        style: {},
        getContext: () => context,
        toDataURL: () => '',
    };
}

const { default: Display } = await import(
    '../Vendor/noVNC-ARD/noVNC/core/display.js');

function makeDisplayHarness() {
    const target = makeCanvas();
    const display = new Display(target);
    const updates = [];
    display.onremoteupdate = (count) => updates.push(count);
    return { target, display, updates };
}

test('nominal-size Display that never receives a frame raises no update', () => {
    const { display, updates } = makeDisplayHarness();

    display.resize(1920, 1080);
    display.flip();
    display.viewportChangeSize(800, 600);
    display.viewportChangePos(10, 10);
    display.flip();

    assert.deepEqual(updates, []);
    assert.equal(display._remotePixelFrames, 0);
});

test('empty and zero-area writes raise no update', () => {
    const { display, updates } = makeDisplayHarness();

    display.fillRect(0, 0, 0, 10, [1, 2, 3]);
    display.fillRect(0, 0, 10, 0, [1, 2, 3]);
    display.flip();
    display.flip();

    assert.deepEqual(updates, []);
});

test('remote pixel writes are counted once per flip', () => {
    const { display, updates } = makeDisplayHarness();
    display.resize(100, 100);

    display.fillRect(0, 0, 10, 10, [1, 2, 3]);
    display.fillRect(20, 20, 5, 5, [4, 5, 6]);
    assert.deepEqual(updates, [], 'the counter updates on flip, not on the write');

    display.flip();
    assert.deepEqual(updates, [1]);

    display.flip();
    assert.deepEqual(updates, [1], 'an empty flip must not count');
});

test('blit, copy and image draws all count as remote pixels', () => {
    const { display, updates } = makeDisplayHarness();
    display.resize(100, 100);

    display.blitImage(0, 0, 2, 2, new Uint8Array(16), 0);
    display.flip();

    display.copyImage(0, 0, 1, 1, 2, 2);
    display.flip();

    display.drawImage({ width: 3, height: 3 }, 0, 0);
    display.flip();

    assert.deepEqual(updates, [1, 2, 3]);
});

test('resize after a frame does not raise another update', () => {
    const { display, updates } = makeDisplayHarness();

    display.resize(320, 200);
    display.fillRect(0, 0, 8, 8, [1, 2, 3]);
    display.flip();
    assert.deepEqual(updates, [1]);

    display.resize(640, 480);
    display.flip();
    assert.deepEqual(updates, [1]);
});

test('remote pixels clipped out of a 0x0 viewport are not a frame', () => {
    const { display, updates } = makeDisplayHarness();

    display.resize(0, 0);
    display.blitImage(0, 0, 4, 4, new Uint8Array(64), 0);
    display.flip();
    assert.deepEqual(updates, []);

    display.resize(50, 50);
    display.blitImage(0, 0, 4, 4, new Uint8Array(64), 0);
    display.flip();
    assert.deepEqual(updates, [1]);
});
