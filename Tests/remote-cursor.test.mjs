// Offline unit tests for the visible second/remote cursor overlay.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    shouldShowRemoteCursor,
    computeOverlayTransform,
    isFullyTransparentRgba,
    createRemoteCursorOverlay,
} from '../Vendor/noVNC-ARD/ard/remote-cursor.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const ardPatchSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
const ardHtmlSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');

test('shouldShowRemoteCursor avoids double cursor while controlling and shows in View Only / unfocused / macro input', () => {
    const base = {
        connected: true,
        hasPosition: true,
        cursorVisible: true,
        hasVisibleSprite: true,
        paused: false,
        hpBakedCursor: false,
        localHovering: false,
        viewOnly: false,
        lastSource: 'server',
    };

    // Unhovered (working on main desktop): show remote cursor.
    assert.equal(shouldShowRemoteCursor(base), true);

    // Actively hovering & controlling with local pointer: hide to avoid double cursor.
    assert.equal(shouldShowRemoteCursor({ ...base, localHovering: true, lastSource: 'local' }), false);
    assert.equal(shouldShowRemoteCursor({ ...base, localHovering: true, lastSource: 'server' }), false);

    // Macro moved pointer while viewer is hovered: show immediately.
    assert.equal(shouldShowRemoteCursor({ ...base, localHovering: true, lastSource: 'foreign' }), true);

    // View Only / Observe: always show even while hovered.
    assert.equal(shouldShowRemoteCursor({ ...base, localHovering: true, viewOnly: true, lastSource: 'local' }), true);

    // Hidden on disconnect, no position yet, server hidden cursor, transparent sprite, pause, or HP baked cursor.
    assert.equal(shouldShowRemoteCursor({ ...base, connected: false }), false);
    assert.equal(shouldShowRemoteCursor({ ...base, hasPosition: false }), false);
    assert.equal(shouldShowRemoteCursor({ ...base, cursorVisible: false }), false);
    assert.equal(shouldShowRemoteCursor({ ...base, hasVisibleSprite: false }), false);
    assert.equal(shouldShowRemoteCursor({ ...base, paused: true }), false);
    assert.equal(shouldShowRemoteCursor({ ...base, hpBakedCursor: true }), false);
});

test('computeOverlayTransform scales hotspot cleanly and keeps cursor legible in small windows', () => {
    // 1:1 full-size 1920x1080 at offset (10, 20)
    const full = computeOverlayTransform({
        fbX: 960, fbY: 540,
        fbWidth: 1920, fbHeight: 1080,
        rectLeft: 10, rectTop: 20, rectWidth: 1920, rectHeight: 1080,
        hotX: 4, hotY: 3, spriteW: 24, spriteH: 24,
    });
    assert.deepEqual(full, {
        cssX: 966,
        cssY: 557,
        cssWidth: 24,
        cssHeight: 24,
        spriteScale: 1,
    });

    // Small 480x270 corner window (0.25x): spriteScale clamps to 0.65 so cursor stays readable.
    const mini = computeOverlayTransform({
        fbX: 1920, fbY: 1080, // clamped to fbWidth-1, fbHeight-1
        fbWidth: 1920, fbHeight: 1080,
        rectLeft: 0, rectTop: 0, rectWidth: 480, rectHeight: 270,
        hotX: 4, hotY: 3, spriteW: 24, spriteH: 24,
    });
    assert.equal(mini.spriteScale, 0.65);
    assert.ok(Math.abs(mini.cssWidth - 15.6) < 0.01);
    assert.ok(mini.cssX > 470 && mini.cssX < 480);

    // Invalid geometry returns null.
    assert.equal(computeOverlayTransform({
        fbX: 10, fbY: 10, fbWidth: 0, fbHeight: 1080,
        rectLeft: 0, rectTop: 0, rectWidth: 480, rectHeight: 270,
    }), null);
});

test('isFullyTransparentRgba distinguishes blank cursors from visible sprites', () => {
    assert.equal(isFullyTransparentRgba(null), true);
    assert.equal(isFullyTransparentRgba(new Uint8Array(4)), true);
    assert.equal(isFullyTransparentRgba(new Uint8Array([255, 255, 255, 0, 0, 0, 0, 0])), true);
    assert.equal(isFullyTransparentRgba(new Uint8Array([0, 0, 0, 0, 255, 255, 255, 255])), false);
});

test('createRemoteCursorOverlay tracks position, hover, View Only, pause, and cleans up DOM/listeners on destroy', () => {
    const listeners = new Map();
    const winListeners = new Map();
    const appended = [];

    const makeCanvas = () => ({
        id: '',
        width: 0,
        height: 0,
        style: {},
        parentNode: null,
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        getContext() {
            return {
                clearRect() {},
                save() {}, restore() {},
                beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
                fill() {}, stroke() {},
                putImageData() {},
            };
        },
    });

    const body = {
        appendChild(el) { el.parentNode = body; appended.push(el); },
        removeChild(el) {
            el.parentNode = null;
            const i = appended.indexOf(el);
            if (i >= 0) appended.splice(i, 1);
        },
    };
    const doc = {
        body,
        createElement() { return makeCanvas(); },
        getElementById(id) { return appended.find((e) => e.id === id) || null; },
    };
    const win = {
        addEventListener(ev, fn) { winListeners.set(ev, fn); },
        removeEventListener(ev, fn) { if (winListeners.get(ev) === fn) winListeners.delete(ev); },
    };
    const viewerCanvas = {
        getBoundingClientRect() { return { left: 100, top: 50, width: 960, height: 540 }; },
        addEventListener(ev, fn) { listeners.set(ev, fn); },
        removeEventListener(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
    };
    const rfb = {
        _rfbConnectionState: 'connected',
        _fbWidth: 1920,
        _fbHeight: 1080,
        _ardManualVideoPaused: false,
        _ardUpdatesPaused: false,
        viewOnly: false,
        _ardHideLocalCursorInHp() { return false; },
    };

    const overlay = createRemoteCursorOverlay({ doc, win, canvas: viewerCanvas, rfb });
    assert.equal(appended.length, 1);
    assert.equal(overlay.element.style.visibility, 'hidden');

    // Foreign macro move shows cursor immediately.
    overlay.setPosition(960, 540, 'foreign');
    assert.equal(overlay.element.style.visibility, 'visible');
    assert.match(overlay.element.style.transform, /^translate3d\(/);

    // Local mouse move while controlling seeds remote position (without showing
    // a double cursor), so entering View Only immediately reveals the cursor at
    // the exact spot the user left it even without a server CursorPos echo.
    listeners.get('mousemove')({ clientX: 580, clientY: 320 });
    assert.equal(overlay.element.style.visibility, 'hidden');

    // Switching to View Only while hovered brings remote cursor back immediately
    // at the seeded coordinates.
    rfb.viewOnly = true;
    overlay.refresh();
    assert.equal(overlay.element.style.visibility, 'visible');
    assert.match(overlay.element.style.transform, /^translate3d\(577\.40px, 318\.05px, 0\)$/);

    // Pausing video for hibernation hides overlay.
    rfb._ardManualVideoPaused = true;
    overlay.refresh();
    assert.equal(overlay.element.style.visibility, 'hidden');

    // Resuming restores it; leaving viewer also keeps it visible.
    rfb._ardManualVideoPaused = false;
    rfb.viewOnly = false;
    listeners.get('mouseleave')();
    assert.equal(overlay.element.style.visibility, 'visible');

    // Destroy removes element and all listeners.
    overlay.destroy();
    assert.equal(appended.length, 0);
    assert.equal(listeners.size, 0);
    assert.equal(winListeners.size, 0);
});

test('ard-patch.js and ard.html wire CursorPos, foreign input, View Only, pause, and disconnect teardown', () => {
    assert.match(ardPatchSource, /import \{ createRemoteCursorOverlay \} from '\.\/remote-cursor\.js'/);
    assert.match(ardPatchSource, /_ardEnsureRemoteCursor\(\)\?\.setPosition\(this\._FBU\.x, this\._FBU\.y, 'server'\)/);
    assert.match(ardPatchSource, /_ardEnsureRemoteCursor\?\.\(\)\?\.setPosition\(x, y, 'foreign'\)/);
    assert.match(ardPatchSource, /_ardDestroyRemoteCursor/);
    assert.match(ardHtmlSource, /_ardEnsureRemoteCursor\?\.\(\)/);
    assert.match(ardHtmlSource, /_ardDestroyRemoteCursor\?\.\(\)/);
    assert.match(ardHtmlSource, /_ardRemoteCursor\?\.refresh\(\)/);
});
