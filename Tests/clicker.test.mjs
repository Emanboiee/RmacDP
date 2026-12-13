// Offline controller tests for Sources/remote-clicker.js.
//
// No browser, DOM, sockets, or real timers. The ARD session is a stub that
// mirrors the parts of noVNC-ARD the clicker depends on: the local viewOnly
// gate, ARD's separate control mode, and the held-button mask.

import { describe, it } from 'node:test';
import { deepStrictEqual, equal, ok } from 'node:assert';

import { createClicker } from '../Sources/remote-clicker.js';

function makeRfb({ viewOnly = true, ard = true } = {}) {
    const calls = {
        mouse: [], dropped: [], keys: [], modes: [],
        grabs: 0, ungrabs: 0, focus: 0, order: [],
    };
    const keyboard = { _keyDownList: {} };
    const rfb = {
        _viewOnly: viewOnly,
        _ardControlMode: viewOnly ? 0 : 1,
        _rfbAppleARD: ard,
        _mouseButtonMask: 0,
        _mousePos: { x: 0, y: 0 },
        _mouseMoveTimer: null,
        _keyboard: keyboard,
        _ardSelectedDisplay: null,
        _ardDisplays: [],
        failMask: null,
        _sendMouse(x, y, mask) {
            // Mirrors noVNC: viewOnly returns before anything reaches the wire.
            if (this._viewOnly) {
                calls.dropped.push({ x, y, mask });
                return;
            }
            calls.mouse.push({ x, y, mask, blocked: false });
            if (this.failMask === mask) throw new Error('send failed');
        },
        sendKey(keysym, code, down) {
            calls.keys.push({ keysym, code, down, blocked: this._viewOnly });
            // Mirrors noVNC's sendKey: the gate silently drops the event.
            if (this._viewOnly) return;
            calls.order.push('key:' + (down ? 'down' : 'up') + ':' + code);
            if (down) keyboard._keyDownList[code] = keysym;
            else delete keyboard._keyDownList[code];
        },
        focus() {
            calls.focus += 1;
        },
    };
    // Mirrors Keyboard._allKeysUp: key-ups go through sendKey, so the
    // viewOnly flag decides whether the server sees them.
    keyboard._allKeysUp = function () {
        for (const code of Object.keys(keyboard._keyDownList)) {
            const keysym = keyboard._keyDownList[code];
            delete keyboard._keyDownList[code];
            rfb.sendKey(keysym, code, false);
        }
    };
    Object.defineProperty(rfb, 'viewOnly', {
        get() { return this._viewOnly; },
        set(value) {
            // Mirrors noVNC: the flag is stored first, then the keyboard is
            // ungrabbed, so key-ups sent by the ungrab are already gated.
            this._viewOnly = value;
            if (value) {
                calls.ungrabs += 1;
                calls.order.push('ungrab');
                keyboard._allKeysUp();
            } else {
                calls.grabs += 1;
                calls.order.push('grab');
            }
        },
    });
    Object.defineProperty(rfb, 'ardControlMode', {
        get() { return this._ardControlMode; },
        set(mode) {
            this._ardControlMode = mode;
            this._viewOnly = (mode === 0);
            calls.modes.push(mode);
            calls.order.push('mode:' + mode);
        },
    });
    return { rfb, calls, keyboard };
}

function makeUi(rfb, { viewOnly = rfb.viewOnly, mirrorMode = false } = {}) {
    return {
        rfb,
        settings: { view_only: viewOnly },
        forceSetting(name, value) {
            this.settings[name] = value;
        },
        updateViewOnly() {
            this.rfb.viewOnly = this.settings.view_only;
            if (mirrorMode) this.rfb.ardControlMode = this.rfb.viewOnly ? 0 : 1;
        },
    };
}

function makeTimers() {
    let next = 0;
    const tasks = new Map();
    return {
        setInterval(callback, delay) {
            const id = ++next;
            tasks.set(id, { callback, delay });
            return id;
        },
        clearInterval(id) {
            tasks.delete(id);
        },
        runAll() {
            for (const task of [...tasks.values()]) task.callback();
        },
        get size() {
            return tasks.size;
        },
        get delay() {
            return tasks.size ? [...tasks.values()][0].delay : null;
        },
    };
}

function makeCanvas({
    width = 1000, height = 700,
    left = 0, top = 0, rectWidth = 500, rectHeight = 350,
    connected = true,
} = {}) {
    return {
        tagName: 'CANVAS',
        width,
        height,
        isConnected: connected,
        getBoundingClientRect() {
            return { left, top, width: rectWidth, height: rectHeight };
        },
    };
}

function makeEvent(canvas, { x = 125, y = 70, button = 0 } = {}) {
    return {
        button,
        target: canvas,
        clientX: x,
        clientY: y,
        prevented: 0,
        stopped: 0,
        preventDefault() { this.prevented += 1; },
        stopImmediatePropagation() { this.stopped += 1; },
    };
}

function setup({
    viewOnly = true, ard = true, connected = true, mirrorMode = false,
    clock = () => Date.now(), clearTimeoutFn,
} = {}) {
    const { rfb, calls, keyboard } = makeRfb({ viewOnly, ard });
    const ui = makeUi(rfb, { viewOnly, mirrorMode });
    const timers = makeTimers();
    const connection = { connected };
    const clicker = createClicker({
        ui,
        isConnected: () => connection.connected && Boolean(ui.rfb),
        setIntervalFn: timers.setInterval,
        clearIntervalFn: timers.clearInterval,
        ...(clearTimeoutFn ? { clearTimeoutFn } : {}),
        now: clock,
    });
    return { clicker, rfb, ui, calls, timers, connection, keyboard };
}

function startAuto(clicker, canvas) {
    clicker.toggleControl();
    clicker.toggleAutoClick();
    const event = makeEvent(canvas);
    equal(clicker.selectTarget(event), true);
    return event;
}

describe('clicker defaults', () => {
    it('starts in Observe without changing mode or focus', () => {
        const { clicker, calls } = setup();
        const state = clicker.state();

        equal(state.hasConnection, true);
        equal(state.controlling, false);
        equal(state.autoClicking, false);
        deepStrictEqual(calls.modes, []);
        equal(calls.focus, 0);
    });

    it('does not start auto-click without explicit control', () => {
        const { clicker, calls, timers } = setup();
        clicker.toggleAutoClick();

        equal(clicker.state().choosing, false);
        equal(clicker.state().message, 'Choose Control remote first.');
        equal(timers.size, 0);
        deepStrictEqual(calls.modes, []);
    });

    it('never regains control on focus', () => {
        const { clicker, rfb, calls } = setup();
        clicker.onWindowFocus();

        equal(clicker.state().controlling, false);
        equal(rfb.viewOnly, true);
        equal(calls.focus, 0);
        deepStrictEqual(calls.modes, []);
    });
});

describe('control mode', () => {
    it('uses ARD SetMode and grabs the keyboard only on explicit control', () => {
        const { clicker, rfb, calls } = setup();
        clicker.toggleControl();

        equal(clicker.state().controlling, true);
        equal(rfb.viewOnly, false);
        deepStrictEqual(calls.modes, [1]);
        equal(calls.grabs, 1);
        equal(calls.focus, 1);
    });

    it('returns to Observe and releases held keys on explicit release', () => {
        const { clicker, rfb, calls } = setup();
        clicker.toggleControl();
        clicker.toggleControl();

        equal(clicker.state().controlling, false);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, [1, 0]);
        equal(calls.ungrabs, 1);
        equal(clicker.state().message, 'Control released.');
    });

    it('leaves ARD mode alone when the page is not ARD', () => {
        const { clicker, rfb, calls } = setup({ ard: false });
        clicker.toggleControl();

        equal(clicker.state().controlling, true);
        equal(rfb.viewOnly, false);
        deepStrictEqual(calls.modes, []);
    });
});

describe('target selection and clicking', () => {
    it('swallows the target click, refocuses the canvas, and clicks twice a second', () => {
        const { clicker, rfb, calls, timers } = setup();
        const canvas = makeCanvas();
        const event = startAuto(clicker, canvas);

        equal(event.prevented, 1);
        equal(event.stopped, 1);
        equal(timers.size, 1);
        equal(timers.delay, 500);
        equal(calls.focus, 2);
        equal(clicker.state().message, '2 clicks/sec');

        timers.runAll();
        deepStrictEqual(calls.mouse.map(call => call.mask), [1, 0]);
        for (const call of calls.mouse) {
            equal(call.blocked, false);
            equal(call.x, 125);
            equal(call.y, 70);
        }
        equal(rfb.viewOnly, false);
    });

    it('swallows only the selection release, not a stale later mouseup', () => {
        const clock = { value: 0 };
        const { clicker } = setup({ clock: () => clock.value });
        clicker.toggleControl();
        clicker.toggleAutoClick();
        clicker.selectTarget(makeEvent(makeCanvas()));

        equal(clicker.consumeSelectionRelease(0), true);
        equal(clicker.consumeSelectionRelease(0), false);

        clicker.toggleAutoClick();
        clicker.toggleAutoClick();
        clock.value = 2000;
        clicker.selectTarget(makeEvent(makeCanvas()));
        clock.value = 3500;
        equal(clicker.consumeSelectionRelease(0), false);
    });

    it('stops when the display changes', () => {
        const { clicker, calls, timers } = setup();
        const canvas = makeCanvas();
        startAuto(clicker, canvas);

        canvas.width = 1200;
        timers.runAll();

        equal(timers.size, 0);
        equal(clicker.state().autoClicking, false);
        equal(clicker.state().message, 'Desktop changed. Select the point again.');
        deepStrictEqual(calls.mouse, []);
    });

    it('stops when the canvas goes away', () => {
        const { clicker, calls, timers } = setup();
        const canvas = makeCanvas();
        startAuto(clicker, canvas);

        canvas.isConnected = false;
        timers.runAll();

        equal(timers.size, 0);
        deepStrictEqual(calls.mouse, []);
    });

    it('releases the button and restores the input gate if a click fails', () => {
        const { clicker, rfb, calls, timers } = setup();
        const canvas = makeCanvas();
        startAuto(clicker, canvas);

        rfb.failMask = 1;
        timers.runAll();

        equal(timers.size, 0);
        equal(rfb.viewOnly, false);
        equal(rfb._mouseButtonMask, 0);
        deepStrictEqual(calls.mouse.map(call => call.mask), [1, 0]);
        equal(clicker.state().message, 'Click failed. Select the point again.');
    });

    it('drops background control if a background click fails', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        rfb.failMask = 1;
        timers.runAll();

        equal(timers.size, 0);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 0);
        deepStrictEqual(calls.modes, [1, 0]);
    });
});

describe('blur and background clicking', () => {
    it('releases a held mouse button before dropping control', () => {
        const { clicker, rfb, calls } = setup();
        clicker.toggleControl();
        rfb._mouseButtonMask = 2;
        rfb._mousePos = { x: 44, y: 55 };

        clicker.onWindowBlur();

        const release = calls.mouse.find(call => call.mask === 0);
        ok(release, 'a zero-mask pointer event was sent');
        deepStrictEqual([release.x, release.y], [44, 55]);
        equal(rfb._mouseButtonMask, 0);
        equal(rfb.viewOnly, true);
        equal(clicker.state().controlling, false);
        deepStrictEqual(calls.modes, [1, 0]);
    });

    it('stops auto-click on blur unless background clicking was opted in', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());

        clicker.onWindowBlur();
        timers.runAll();

        equal(timers.size, 0);
        equal(clicker.state().autoClicking, false);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.mouse.map(call => call.mask), []);
        equal(clicker.state().message, 'Input paused.');
    });

    it('keeps clicking while ordinary input is blocked after an explicit opt-in', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);

        clicker.onWindowBlur();
        equal(timers.size, 1);
        equal(clicker.state().background, true);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 1);
        equal(calls.ungrabs, 1);

        timers.runAll();
        deepStrictEqual(calls.mouse.map(call => call.mask), [1, 0]);
        for (const call of calls.mouse) equal(call.blocked, false);
        equal(rfb.viewOnly, true);
    });

    it('keeps input blocked across focus until Control remote is pressed', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        clicker.onWindowFocus();
        equal(clicker.state().controlling, false);
        equal(rfb.viewOnly, true);
        equal(calls.focus, 2);
        deepStrictEqual(calls.modes, [1]);

        clicker.toggleControl();
        equal(clicker.state().controlling, true);
        equal(rfb.viewOnly, false);
        equal(timers.size, 0);
        deepStrictEqual(calls.modes, [1]);
        equal(calls.focus, 3);
    });

    it('drops background control when the opt-in is turned off', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        clicker.setBackgroundOptIn(false);

        equal(timers.size, 0);
        equal(clicker.state().optInBackground, false);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, [1, 0]);
    });

    it('cancels a selection when the window loses focus', () => {
        const { clicker, timers } = setup();
        clicker.toggleControl();
        clicker.toggleAutoClick();
        equal(clicker.state().choosing, true);

        clicker.onWindowBlur();

        equal(clicker.state().choosing, false);
        equal(timers.size, 0);
        equal(clicker.state().message, 'Selection cancelled.');
    });
});

describe('cancellation and disconnect', () => {
    it('stops background clicking and returns to Observe on cancel', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        clicker.cancel();

        equal(timers.size, 0);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 0);
        deepStrictEqual(calls.modes, [1, 0]);
        equal(clicker.state().message, 'Auto-click stopped.');
    });

    it('stops and releases control when the connection goes away', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());

        clicker.onDisconnect();

        equal(timers.size, 0);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, [1, 0]);
    });

    it('stops when the observer sees the connection drop', () => {
        const { clicker, connection, timers } = setup();
        startAuto(clicker, makeCanvas());

        connection.connected = false;
        clicker.refreshConnection();

        equal(timers.size, 0);
        equal(clicker.state().hasConnection, false);
    });
});

describe('held input release', () => {
    it('releases held keys before viewOnly suppresses key-up', () => {
        const { clicker, rfb, calls, keyboard } = setup();
        clicker.toggleControl();
        rfb.sendKey(0xFFE1, 'ShiftLeft', true);
        rfb.sendKey(0xFFE3, 'ControlLeft', true);
        calls.order.length = 0;

        clicker.toggleControl();

        const ups = calls.keys.filter(key => !key.down);
        equal(ups.length, 2);
        for (const up of ups) equal(up.blocked, false);
        deepStrictEqual(Object.keys(keyboard._keyDownList), []);
        const gateClose = calls.order.indexOf('ungrab');
        ok(gateClose >= 0, 'the keyboard was ungrabbed');
        for (const [index, entry] of calls.order.entries()) {
            if (entry.startsWith('key:up:')) ok(index < gateClose, entry + ' before the gate closed');
        }
    });

    it('releases held keys before blocking input for background clicks', () => {
        const { clicker, rfb, calls } = setup();
        startAuto(clicker, makeCanvas());
        rfb.sendKey(0xFFE1, 'ShiftLeft', true);

        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        const up = calls.keys.find(key => key.code === 'ShiftLeft' && !key.down);
        ok(up, 'ShiftLeft key-up was sent');
        equal(up.blocked, false);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 1);
    });

    it('releases a held button even when no pointer position is known', () => {
        const { clicker, rfb, calls } = setup();
        clicker.toggleControl();
        rfb._mouseButtonMask = 1;
        rfb._mousePos = {};

        clicker.onWindowBlur();

        const release = calls.mouse.find(call => call.mask === 0);
        ok(release, 'a zero-mask pointer event was sent');
        deepStrictEqual([release.x, release.y], [0, 0]);
        equal(rfb._mouseButtonMask, 0);
        equal(rfb.viewOnly, true);
    });

    it('cancels a pending delayed mouse move before dropping control', () => {
        const cleared = [];
        const { clicker, rfb } = setup({ clearTimeoutFn: id => cleared.push(id) });
        clicker.toggleControl();
        rfb._mouseMoveTimer = 42;

        clicker.onWindowBlur();

        deepStrictEqual(cleared, [42]);
        equal(rfb._mouseMoveTimer, null);
    });

    it('still returns to Observe when releasing a held button fails', () => {
        const { clicker, rfb, calls } = setup();
        clicker.toggleControl();
        rfb._mouseButtonMask = 1;
        rfb.failMask = 0;

        clicker.onWindowBlur();

        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, [1, 0]);
        equal(rfb._mouseButtonMask, 0);
        equal(clicker.state().controlling, false);
    });
});

describe('selection release', () => {
    it('forgets a pending selection release when a new press arrives', () => {
        const clock = { value: 0 };
        const { clicker } = setup({ clock: () => clock.value });
        clicker.toggleControl();
        clicker.toggleAutoClick();
        clicker.selectTarget(makeEvent(makeCanvas()));

        clock.value = 100;
        clicker.onPointerDown(makeEvent(makeCanvas()));

        equal(clicker.consumeSelectionRelease(0), false);
    });

    it('keeps the swallow for the selection press itself', () => {
        const { clicker } = setup();
        clicker.toggleControl();
        clicker.toggleAutoClick();
        const canvas = makeCanvas();
        clicker.onPointerDown(makeEvent(canvas)); // choosing on the canvas
        clicker.selectTarget(makeEvent(canvas));
        equal(clicker.consumeSelectionRelease(0), true);
    });
});

describe('ARD display identity', () => {
    const display = (id, overrides = {}) => ({
        id, x: 0, y: 0, fbX: 0, fbY: 0, w: 1000, h: 700, ...overrides,
    });

    it('cancels the target when the selected display id changes at the same size', () => {
        const { clicker, rfb, timers, calls } = setup();
        rfb._ardSelectedDisplay = 1;
        rfb._ardDisplays = [display(1)];
        startAuto(clicker, makeCanvas());

        rfb._ardSelectedDisplay = 2;
        timers.runAll();

        equal(timers.size, 0);
        equal(clicker.state().autoClicking, false);
        equal(clicker.state().message, 'Desktop changed. Select the point again.');
        deepStrictEqual(calls.mouse, []);
    });

    it('cancels the target when the display topology changes at the same size', () => {
        const { clicker, rfb, timers, calls } = setup();
        rfb._ardDisplays = [display(1)];
        startAuto(clicker, makeCanvas());

        rfb._ardDisplays = [display(1), display(2)];
        timers.runAll();

        equal(timers.size, 0);
        equal(clicker.state().autoClicking, false);
        deepStrictEqual(calls.mouse, []);
    });

    it('keeps clicking while the display stays the same', () => {
        const { clicker, rfb, timers, calls } = setup();
        rfb._ardDisplays = [display(1)];
        startAuto(clicker, makeCanvas());

        timers.runAll();

        equal(timers.size, 1);
        deepStrictEqual(calls.mouse.map(call => call.mask), [1, 0]);
    });

    it('does not invent a display target for plain VNC', () => {
        const { clicker, timers } = setup({ ard: false });
        startAuto(clicker, makeCanvas());
        timers.runAll();
        equal(timers.size, 1);
    });
});

describe('background safety', () => {
    it('keeps input blocked without grabbing the keyboard on every tick', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        const grabs = calls.grabs;
        const ungrabs = calls.ungrabs;
        for (let i = 0; i < 3; i++) {
            timers.runAll();
            equal(rfb.viewOnly, true);
            rfb.sendKey(0xFFE1, 'ShiftLeft', true);
            rfb.sendKey(0xFFE1, 'ShiftLeft', false);
        }

        equal(calls.grabs, grabs);
        equal(calls.ungrabs, ungrabs);
        deepStrictEqual(calls.dropped, []);
        ok(calls.keys.filter(key => key.blocked).length >= 6, 'manual keys stayed blocked');
        deepStrictEqual(Object.keys(rfb._keyboard._keyDownList), []);
        equal(rfb.viewOnly, true);
    });

    it('restores Observe when background clicking stops and never regains on focus', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        clicker.onWindowFocus();
        equal(clicker.state().controlling, false);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 1);
        equal(calls.grabs, 1); // only the explicit Control remote press
        equal(timers.size, 1);

        clicker.cancel();

        equal(timers.size, 0);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 0);
        deepStrictEqual(calls.modes, [1, 0]);
        equal(clicker.state().background, false);
    });

    it('restores Observe when a background target is cancelled by a display change', () => {
        // Covered again through ARD's synchronous switch event below.
        const { clicker, rfb, calls, timers } = setup();
        rfb._ardSelectedDisplay = 1;
        rfb._ardDisplays = [{ id: 1, x: 0, y: 0, fbX: 0, fbY: 0, w: 1000, h: 700 }];
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();

        rfb._ardSelectedDisplay = 2;
        timers.runAll();

        equal(timers.size, 0);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 0);
        deepStrictEqual(calls.modes, [1, 0]);
        clicker.onWindowFocus();
        equal(clicker.state().controlling, false);
        equal(calls.grabs, 1);
    });
});

describe('display switch events', () => {
    const display = (id, overrides = {}) => ({
        id, x: 0, y: 0, fbX: 0, fbY: 0, w: 1000, h: 700, ...overrides,
    });

    it('stops clicking, returns held input, and stays in Observe on a switch', () => {
        const { clicker, rfb, calls, timers, keyboard } = setup();
        rfb._ardSelectedDisplay = 1;
        rfb._ardDisplays = [display(1)];
        startAuto(clicker, makeCanvas());
        rfb.sendKey(0xFFE1, 'ShiftLeft', true);
        rfb._mouseButtonMask = 1;
        rfb._mousePos = { x: 12, y: 34 };

        clicker.onDisplaySwitch();

        equal(timers.size, 0);
        equal(clicker.state().autoClicking, false);
        equal(clicker.state().displaySwitch, 'pending');
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 0);
        equal(rfb._mouseButtonMask, 0);
        deepStrictEqual(Object.keys(keyboard._keyDownList), []);
        const keyUp = calls.keys.find(key => key.code === 'ShiftLeft' && !key.down);
        ok(keyUp, 'the held key was released');
        equal(keyUp.blocked, false);
        const release = calls.mouse.find(call => call.mask === 0);
        ok(release, 'the held button was released');
        deepStrictEqual([release.x, release.y], [12, 34]);
        deepStrictEqual(calls.modes, [1, 0]);
        equal(clicker.state().message,
              'Display switching. Input is off until the Mac confirms.');
    });

    it('cancels a selection that is still choosing', () => {
        const { clicker, rfb, timers } = setup();
        clicker.toggleControl();
        clicker.toggleAutoClick();
        equal(clicker.state().choosing, true);

        clicker.onDisplaySwitch();

        equal(clicker.state().choosing, false);
        equal(timers.size, 0);
        equal(clicker.state().displaySwitch, 'pending');
        equal(rfb.viewOnly, true);
    });

    it('stays cancelled when the display goes A to B and back between ticks', () => {
        const { clicker, rfb, calls, timers } = setup();
        rfb._ardSelectedDisplay = 1;
        rfb._ardDisplays = [display(1)];
        startAuto(clicker, makeCanvas());

        // Leave A for B and return to A before any tick runs.
        clicker.onDisplaySwitch();
        clicker.onDisplayReady();
        clicker.onDisplaySwitch();
        clicker.onDisplayReady();

        timers.runAll();

        deepStrictEqual(calls.mouse, []);
        equal(timers.size, 0);
        equal(clicker.state().autoClicking, false);
        equal(clicker.state().displaySwitch, 'idle');
    });

    it('disables control actions while a switch is pending', () => {
        const { clicker, rfb, calls } = setup();
        clicker.onDisplaySwitch();

        clicker.toggleControl();
        clicker.toggleAutoClick();

        equal(clicker.state().controlling, false);
        equal(clicker.state().choosing, false);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, []);
        equal(calls.grabs, 0);
        equal(clicker.state().message,
              'Display switching. Input is off until the Mac confirms.');
    });

    it('never resumes control on ready', () => {
        const { clicker, rfb, calls } = setup();
        clicker.toggleControl();
        clicker.onDisplaySwitch();
        clicker.onDisplayReady();

        equal(clicker.state().displaySwitch, 'idle');
        equal(clicker.state().controlling, false);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, [1, 0]);
        equal(calls.grabs, 1);
        equal(clicker.state().message,
              'Display ready. Press Control remote to resume.');

        // Only an explicit press takes control again.
        clicker.toggleControl();
        equal(clicker.state().controlling, true);
        deepStrictEqual(calls.modes, [1, 0, 1]);
    });

    it('stays blocked after a timeout, even on a late ready, until disconnect', () => {
        const { clicker, rfb, calls } = setup();
        clicker.onDisplaySwitch();
        clicker.onDisplayTimeout({ message: 'The Mac did not confirm the display change.' });

        equal(clicker.state().displaySwitch, 'blocked');
        equal(clicker.state().message, 'The Mac did not confirm the display change.');

        clicker.onDisplayReady();
        equal(clicker.state().displaySwitch, 'blocked');

        clicker.toggleControl();
        clicker.toggleAutoClick();
        equal(clicker.state().controlling, false);
        equal(clicker.state().choosing, false);
        equal(rfb.viewOnly, true);
        deepStrictEqual(calls.modes, []);
        equal(calls.grabs, 0);

        clicker.onDisconnect();
        equal(clicker.state().displaySwitch, 'idle');
    });

    it('uses the blocked message when a timeout has no detail', () => {
        const { clicker } = setup();
        clicker.onDisplaySwitch();

        clicker.onDisplayTimeout();

        equal(clicker.state().displaySwitch, 'blocked');
        equal(clicker.state().message,
              'Display change was not confirmed. Reconnect to the Mac.');
    });

    it('resets the block when the connection drops', () => {
        const { clicker, connection } = setup();
        clicker.onDisplaySwitch();
        clicker.onDisplayTimeout();
        equal(clicker.state().displaySwitch, 'blocked');

        connection.connected = false;
        clicker.refreshConnection();

        equal(clicker.state().displaySwitch, 'idle');
        equal(clicker.state().hasConnection, false);
    });

    it('stops background clicking and restores Observe on a switch', () => {
        const { clicker, rfb, calls, timers } = setup();
        startAuto(clicker, makeCanvas());
        clicker.setBackgroundOptIn(true);
        clicker.onWindowBlur();
        equal(timers.size, 1);
        equal(clicker.state().background, true);

        clicker.onDisplaySwitch();

        equal(timers.size, 0);
        equal(clicker.state().background, false);
        equal(rfb.viewOnly, true);
        equal(rfb.ardControlMode, 0);
        deepStrictEqual(calls.modes, [1, 0]);
    });
});
