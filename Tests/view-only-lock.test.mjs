// Offline regression tests for the View Only / Take Control lock.
//
// The lock is local-only: it keeps this viewer's mouse, scrolling and keyboard
// out of the remote session without telling screensharingd to change mode, so
// forwarded macro input keeps running. These tests exercise the real JS
// functions lifted from ard.html / ard-patch.js in a VM and check the Swift
// and README wiring. Pure JavaScript: no swiftc, no browser, no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const ardHtmlSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
const ardPatchSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
const readmeSource = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker} after ${startMarker}`);
    return source.slice(start, end);
}

function extractPatchFunction(marker, end = '\n};') {
    const start = ardPatchSource.indexOf(marker);
    assert.notEqual(start, -1, `missing in ard-patch.js: ${marker}`);
    const endAt = ardPatchSource.indexOf(end, start);
    assert.notEqual(endAt, -1, `unterminated in ard-patch.js: ${marker}`);
    return ardPatchSource.slice(start, endAt + end.length);
}

// ---------------------------------------------------------------------------
// ard.html runtime helpers

function ardHtmlWindowFunction(name) {
    const marker = `window.${name} = `;
    const start = ardHtmlSource.indexOf(marker);
    assert.notEqual(start, -1, `missing ${name} in ard.html`);
    const end = ardHtmlSource.indexOf('\n        };', start);
    assert.notEqual(end, -1, `unterminated ${name} in ard.html`);
    return ardHtmlSource.slice(start, end + '\n        };'.length);
}

// Loads one or more window.__rmacdp* functions into one shared context, the
// way the module keeps ardInputLocked beside UI.rfb.
function loadArdHtmlFunctions(names, { rfb, ...rest } = {}) {
    const classes = new Set();
    const document = {
        documentElement: {
            classList: {
                toggle(name, force) {
                    const on = force === undefined ? !classes.has(name) : !!force;
                    if (on) classes.add(name);
                    else classes.delete(name);
                    return on;
                },
            },
        },
    };
    const context = vm.createContext({
        UI: { rfb },
        window: {},
        document,
        ardInputLocked: false,
        ...rest,
    });
    for (const name of names) {
        vm.runInContext(ardHtmlWindowFunction(name), context);
    }
    return { window: context.window, classes, context };
}

function makeArdRfb(overrides = {}) {
    const calls = [];
    return {
        calls,
        _rfbAppleARD: true,
        viewOnly: false,
        ardControlMode: 1,
        _ardInputLocked: false,
        _ardPauseViewOnly: false,
        _ardDisplaySwitch: null,
        _ardReleaseHeldInput() { calls.push('release'); },
        ardSetMode(...args) { calls.push(['ardSetMode', ...args]); },
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// __rmacdpSetInputLocked / __rmacdpIsInputLocked

test('__rmacdpSetInputLocked blocks local input without sending ardSetMode', () => {
    const rfb = makeArdRfb();
    const { window, classes, context } = loadArdHtmlFunctions(
        ['__rmacdpSetInputLocked', '__rmacdpIsInputLocked'], { rfb });

    assert.equal(window.__rmacdpSetInputLocked(true), true);
    assert.equal(rfb._ardInputLocked, true);
    assert.equal(rfb.viewOnly, true, 'local input must be gated by viewOnly');
    assert.equal(context.ardInputLocked, true);
    assert.equal(classes.has('rmacdp_input_locked'), true);
    assert.deepEqual(rfb.calls, ['release'], 'held input is released, no ardSetMode');
    assert.equal(window.__rmacdpIsInputLocked(), true);

    assert.equal(window.__rmacdpSetInputLocked(false), true);
    assert.equal(rfb._ardInputLocked, false);
    assert.equal(rfb.viewOnly, false, 'unlocking restores local input in control mode');
    assert.equal(classes.has('rmacdp_input_locked'), false);
    assert.equal(window.__rmacdpIsInputLocked(), false);
    assert.deepEqual(rfb.calls, ['release'], 'unlocking never sends ardSetMode');
});

test('locking while already viewOnly does not release held input twice', () => {
    const rfb = makeArdRfb({ viewOnly: true });
    const { window } = loadArdHtmlFunctions(['__rmacdpSetInputLocked'], { rfb });
    assert.equal(window.__rmacdpSetInputLocked(true), true);
    assert.deepEqual(rfb.calls, []);
});

test('unlocking keeps viewOnly closed while Observe, pause, or a display switch owns it', () => {
    for (const overrides of [
        { ardControlMode: 0 },
        { _ardPauseViewOnly: true },
        { _ardDisplaySwitch: { displayId: 2 } },
    ]) {
        const rfb = makeArdRfb({ viewOnly: true, _ardInputLocked: true, ...overrides });
        const { window } = loadArdHtmlFunctions(['__rmacdpSetInputLocked'], { rfb });
        assert.equal(window.__rmacdpSetInputLocked(false), true);
        assert.equal(rfb._ardInputLocked, false, JSON.stringify(overrides));
        assert.equal(rfb.viewOnly, true, JSON.stringify(overrides));
    }
});

test('the lock state survives before UI.rfb exists and applies on connect', () => {
    const { window, context } = loadArdHtmlFunctions(
        ['__rmacdpSetInputLocked', '__rmacdpIsInputLocked'], { rfb: undefined });

    assert.equal(window.__rmacdpSetInputLocked(true), true);
    assert.equal(window.__rmacdpIsInputLocked(), true);
    assert.equal(context.ardInputLocked, true);
});

// ---------------------------------------------------------------------------
// Hibernation pause lock and View Only combine with OR semantics

test('releasing the hibernation pause keeps input locked while View Only is on', () => {
    const rfb = makeArdRfb({ viewOnly: true, _ardPauseViewOnly: true, _ardInputLocked: true });
    const { window } = loadArdHtmlFunctions(['__rmacdpSetLocalViewOnly'], { rfb });

    assert.equal(window.__rmacdpSetLocalViewOnly(true), true);
    assert.equal(rfb._ardPauseViewOnly, true);
    assert.equal(rfb.viewOnly, true);

    assert.equal(window.__rmacdpSetLocalViewOnly(false), true);
    assert.equal(rfb._ardPauseViewOnly, false);
    assert.equal(rfb.viewOnly, true, 'View Only keeps the local gate closed');
});

test('releasing the hibernation pause reopens input when View Only is off', () => {
    const rfb = makeArdRfb({ viewOnly: true, _ardPauseViewOnly: true, _ardInputLocked: false });
    const { window } = loadArdHtmlFunctions(['__rmacdpSetLocalViewOnly'], { rfb });

    assert.equal(window.__rmacdpSetLocalViewOnly(false), true);
    assert.equal(rfb._ardPauseViewOnly, false);
    assert.equal(rfb.viewOnly, false);
});

// ---------------------------------------------------------------------------
// Control-mode and display changes cannot reopen local input behind the lock

function loadArdControlMode(overrides = {}) {
    const sent = [];
    const RFB = {
        prototype: {},
        messages: {
            ardSetMode(s, mode) { sent.push(['ardSetMode', mode]); },
        },
    };
    vm.runInContext(
        extractPatchFunction(
            "Object.defineProperty(RFB.prototype, 'ardControlMode'", '\n});'),
        vm.createContext({ RFB, Log: { Warn() {} }, ardUpdateInfoPanel() {} }));
    const rfb = Object.assign(Object.create(RFB.prototype), {
        _ardControlMode: 0,
        _viewOnly: true,
        _ardDisplaySwitch: null,
        _ardPauseViewOnly: false,
        _ardInputLocked: true,
        _rfbConnectionState: 'connected',
        _rfbAppleARD: true,
        _sock: { flush() {} },
    }, overrides);
    return { rfb, sent };
}

test('ardControlMode keeps viewOnly on while View Only is locked', () => {
    const { rfb, sent } = loadArdControlMode();

    rfb.ardControlMode = 1;
    assert.equal(rfb._ardControlMode, 1);
    assert.equal(rfb._viewOnly, true, 'View Only owns the local gate');
    assert.deepEqual(sent, [['ardSetMode', 1]],
        'the requested server mode still reaches screensharingd');

    rfb.ardControlMode = 0;
    assert.equal(rfb._viewOnly, true);

    rfb.ardControlMode = 2;
    assert.equal(rfb._viewOnly, true, 'exclusive control cannot bypass the lock');
});

test('unlocking lets a later control-mode change drive viewOnly again', () => {
    const { rfb } = loadArdControlMode();
    rfb.ardControlMode = 1;
    assert.equal(rfb._viewOnly, true);
    rfb._ardInputLocked = false;
    rfb.ardControlMode = 2;
    assert.equal(rfb._viewOnly, false);
    rfb.ardControlMode = 0;
    assert.equal(rfb._viewOnly, true);
});

test('the control-mode UI carries the lock into the page state', () => {
    const start = ardHtmlSource.indexOf('function ardNormalizeControlMode(mode)');
    assert.notEqual(start, -1, 'missing ardNormalizeControlMode');
    const end = ardHtmlSource.indexOf('function ardUpdateControlSettings()', start);
    assert.notEqual(end, -1, 'missing ardUpdateControlSettings');
    const source = ardHtmlSource.slice(start, end);

    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) {
                elements.set(id, { checked: false, classList: { toggle() {} } });
            }
            return elements.get(id);
        },
    };
    const rfb = makeArdRfb({ viewOnly: true, _ardInputLocked: false });
    const context = vm.createContext({
        UI: { rfb },
        document,
        ardCurrentControlMode: 1,
        ardLastNonExclusiveMode: 1,
        ardInputLocked: true,
    });
    vm.runInContext(source, context);

    context.ardSetControlModeUI(1);
    assert.equal(rfb._ardInputLocked, true);
    assert.equal(rfb.viewOnly, true, 'mode UI must not clear the lock');
    assert.equal(context.ardCurrentControlMode, 1);
    assert.equal(elements.get('noVNC_setting_shared').checked, true);

    context.ardInputLocked = false;
    context.ardSetControlModeUI(1);
    assert.equal(rfb._ardInputLocked, false);
    assert.equal(rfb.viewOnly, false);

    // The hibernation pause still owns the gate while it is set.
    rfb._ardPauseViewOnly = true;
    rfb.viewOnly = true;
    context.ardSetControlModeUI(1);
    assert.equal(rfb.viewOnly, true);
});

test('ard.html starts locked from the launch URL and reads the same state on connect', () => {
    assert.match(ardHtmlSource,
        /let ardInputLocked = urlParams\.get\('inputLocked'\) === 'true';/);
    assert.match(ardHtmlSource,
        /document\.documentElement\.classList\.toggle\('rmacdp_input_locked', ardInputLocked\)/);
    const connect = between(ardHtmlSource, 'UI.rfb._ardControlMode = ardInitialControlMode;',
                            'UI.rfb.suppressPointerHover =');
    assert.match(connect, /UI\.rfb\._ardInputLocked = ardInputLocked;/);
});

// ---------------------------------------------------------------------------
// Synthetic macro input still forwards while locked

test('ardForwardForeignInput delivers macro input while View Only is locked', () => {
    const sent = [];
    const RFB = {
        prototype: {},
        messages: {
            ardSetMode(s, mode) { sent.push(['ardSetMode', mode]); },
            pointerEvent(s, x, y, mask) { sent.push(['pointerEvent', x, y, mask]); },
            keyEvent(s, keysym, down) { sent.push(['keyEvent', keysym, down]); },
            encryptedEvent(s, subType, bytes) {
                sent.push(['encryptedEvent', subType, Array.from(bytes)]);
            },
            ardGestureCompactScroll(s, sx, sy, sp, mp, x, y) {
                sent.push(['compactScroll', sx, sy, sp, mp, x, y]);
            },
            ardGestureScrollWheel(s, lx, ly, fx, fy, px, py, sp, mp, flags, x, y) {
                sent.push(['scrollWheel', lx, ly, fx, fy, px, py, sp, mp, flags, x, y]);
            },
        },
    };
    vm.runInContext(
        extractPatchFunction('RFB.prototype.ardForwardForeignInput = function'),
        vm.createContext({ RFB, ardScrollPixelsPerLine: 45, ardKeysym: (k) => k }));

    const rfb = Object.assign(Object.create(RFB.prototype), {
        _rfbAppleARD: true,
        _ardEmbeddedViewer: true,
        _rfbConnectionState: 'connected',
        _ardDisplaySwitch: null,
        _sock: { id: 'sock' },
        _fbWidth: 1920,
        _fbHeight: 1080,
        // Both locks are engaged: local input is blocked.
        _viewOnly: true,
        _ardInputLocked: true,
        _ardPauseViewOnly: true,
        _ardControlMode: 0,
        _ardServerControlMode: 1,
        _ardAuthKey: null,
        _ardEncryptionEnabled: true,
    });

    assert.equal(rfb.ardForwardForeignInput({ kind: 'mouse', x: 400, y: 300, mask: 1 }), true);
    assert.equal(rfb.ardForwardForeignInput({ kind: 'key', keysym: 0x0061, down: true }), true);
    assert.equal(rfb.ardForwardForeignInput({ kind: 'key', keysym: 0x0061, down: false }), true);
    assert.equal(rfb.ardForwardForeignInput({
        kind: 'scroll', x: 500, y: 600, dx: 0, dy: 90,
    }), true);
    assert.equal(rfb._viewOnly, true, 'macro forwarding must not clear the local gate');
    assert.deepEqual(sent, [
        ['pointerEvent', 400, 300, 1],
        ['keyEvent', 0x0061, 1],
        ['keyEvent', 0x0061, 0],
        ['compactScroll', 0, 2, 0, 0, 500, 600],
        ['scrollWheel', 0, 2, 0, 131072, 0, 90, 0, 0, 0, 500, 600],
    ]);
});

test('ard.html forwards macro input without consulting the local lock', () => {
    const single = between(ardHtmlSource, 'window.__rmacdpForwardForeignInput = (ev) => {',
                           'window.__rmacdpLogoutUser');
    assert.match(single, /UI\.rfb\.ardForwardForeignInput\(ev\)/);
    assert.doesNotMatch(single, /viewOnly|InputLocked/);

    const batch = between(ardHtmlSource, 'window.__rmacdpForwardForeignInputBatch = (events) => {',
                          'window.__rmacdpSetVideoPaused');
    assert.match(batch, /UI\.rfb\.ardForwardForeignInput\(ev\)/);
    assert.doesNotMatch(batch, /viewOnly|InputLocked/);
});

// ---------------------------------------------------------------------------
// ard-patch.js state and click-to-focus gate

test('ard-patch.js initializes the lock and gates canvas focus while locked', () => {
    assert.match(ardPatchSource, /this\._ardInputLocked = this\._ardInputLocked \?\? false;/);
    assert.match(ardPatchSource, /this\._viewOnly = \(mode === 0\) \|\| !!this\._ardInputLocked;/);

    const start = ardPatchSource.indexOf('const _origFocusCanvas = RFB.prototype._focusCanvas;');
    assert.notEqual(start, -1, 'missing _focusCanvas patch');
    const end = ardPatchSource.indexOf('// Patch sendKey', start);
    assert.notEqual(end, -1, 'missing sendKey patch after _focusCanvas');
    const source = ardPatchSource.slice(start, end);
    const focused = [];
    const RFB = {
        prototype: {
            _focusCanvas(event) { focused.push(event); },
        },
    };
    vm.runInContext(source, vm.createContext({ RFB }));

    RFB.prototype._focusCanvas.call({ _viewOnly: true }, 'locked-click');
    assert.deepEqual(focused, [], 'a locked canvas click must not steal focus');
    RFB.prototype._focusCanvas.call({ _viewOnly: false }, 'control-click');
    assert.deepEqual(focused, ['control-click']);
});

// ---------------------------------------------------------------------------
// Swift wiring

test('View Only titlebar button uses the measured layout helper and toggles labels', () => {
    const install = between(viewerSource, 'private func installTitlebarAccessories() {',
                            '@objc private func disconnectFromTitlebar()');
    assert.match(install,
        /NSButton\(title: "", target: self, action: #selector\(toggleViewOnlyLock\)\)/);
    assert.match(install, /setAccessibilityIdentifier\("rmacdp\.viewOnlyLock"\)/);
    assert.match(install, /View Only ignores your clicks, scrolling and typing in this window\. The macro keeps running\./);
    assert.match(install, /ViewerTitlebarLayout\.containerWidth\(buttonWidths: lockWidths\)/);
    assert.match(install, /ViewerTitlebarLayout\.install\(button: lockBtn, in: lockContainer\)/);
    assert.match(install, /lockAccessory\.layoutAttribute = \.trailing/);
    assert.match(install, /applyViewOnlyButtonContent\(lockBtn, locked: viewOnlyLocked\)/);
    assert.match(install, /viewOnlyLockButton = lockBtn/);

    const content = between(viewerSource, 'private func applyViewOnlyButtonContent(',
                            '@objc private func toggleViewOnlyLock()');
    assert.match(content, /let title = locked \? "Take Control" : "View Only"/);
    assert.match(content, /button\.setAccessibilityLabel\(title\)/);

    const toggle = between(viewerSource, '@objc private func toggleViewOnlyLock() {',
                           '/// Gives the page the current View Only lock');
    assert.match(toggle, /viewOnlyLocked\.toggle\(\)/);
    assert.match(toggle, /UserDefaults\.standard\.set\(viewOnlyLocked, forKey: "viewOnlyLock"\)/);
    assert.match(toggle, /applyViewOnlyButtonContent\(button, locked: viewOnlyLocked\)/);
    assert.match(toggle, /applyViewOnlyLock\(\)/);
    assert.match(toggle, /updateTitlebarButtons\(\)/);
});

test('View Only lock is persisted and pushed to the page after load and connect', () => {
    assert.match(viewerSource,
        /private\(set\) var viewOnlyLocked = UserDefaults\.standard\.bool\(forKey: "viewOnlyLock"\)/);

    const apply = between(viewerSource, 'private func applyViewOnlyLock() {',
                          'var acceptsViewerShortcuts: Bool {');
    assert.match(apply, /guard !stopped, !webViewHibernated, let webView else \{ return \}/);
    assert.match(apply,
        /window\.__rmacdpSetInputLocked && window\.__rmacdpSetInputLocked\(\\\(viewOnlyLocked\)\);/);

    const connection = between(viewerSource, 'private var connectionUp = false {',
                               'private var frameSeen');
    assert.match(connection, /if !connectionUp \{ resetIdleHibernationAttempt\(\) \} else \{\s*applyViewOnlyLock\(\)\s*updateTitlebarButtons\(\)\s*\}/);

    const didFinish = between(viewerSource, 'func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {',
                              'func webViewWebContentProcessDidTerminate');
    assert.match(didFinish, /applyViewOnlyLock\(\)/);
});

test('reconnect and wake URLs start locked and the lock survives hibernation', () => {
    const append = 'if viewOnlyLocked { queryItems.append(URLQueryItem(name: "inputLocked", value: "true")) }';
    assert.ok(viewerSource.split(append).length - 1 >= 2,
        'both the launch URL and the recreated WebView URL must carry inputLocked');

    const launch = between(viewerSource, '// Standard-quality virtual login in Observe mode, unchanged.',
                           'guard let url = address.url else { return false }');
    assert.match(launch, /if viewOnlyLocked \{ queryItems\.append\(URLQueryItem\(name: "inputLocked", value: "true"\)\) \}/);

    const recreate = between(viewerSource, 'private func recreateWebViewAndReconnect(port: UInt16, token: String) {',
                             'private func postHibernatedForeignInputBatch');
    assert.match(recreate, /if viewOnlyLocked \{ queryItems\.append\(URLQueryItem\(name: "inputLocked", value: "true"\)\) \}/);
});

test('titlebar availability and shortcuts respect the lock', () => {
    const update = between(viewerSource, 'private func updateTitlebarButtons() {',
                           'private func resetIdleHibernationAttempt');
    assert.match(update,
        /pasteClipboardButton\?\.isEnabled = !stopped && connectionUp && !webViewHibernated && !viewOnlyLocked/);
    assert.match(update, /viewOnlyLockButton\?\.isEnabled = !stopped/);
    assert.match(update, /disconnectTitlebarButton\?\.isEnabled = !stopped/);

    const shortcuts = between(viewerSource, 'var acceptsViewerShortcuts: Bool {',
                              'func windowDidBecomeKey');
    assert.match(shortcuts,
        /NSApp\.isActive && window\.isKeyWindow && connectionUp && !webViewHibernated && !stopped/);
    assert.match(shortcuts, /&& frameSeen && !waitingForUser && !viewOnlyLocked/);

    const paste = between(viewerSource, '@objc func pasteClipboardToRemote() {',
                          'private func updateTitlebarButtons()');
    assert.match(paste, /guard !stopped, connectionUp, !webViewHibernated, !viewOnlyLocked else \{ return \}/);
});

test('macro forwarding paths never consult the View Only lock', () => {
    const single = between(viewerSource, 'func forwardForeignInput(_ jsonPayload: String)',
                           'func forwardForeignInputBatch');
    const batch = between(viewerSource, 'func forwardForeignInputBatch(_ jsonArrayPayload: String)',
                          'private func relayControlRequest');
    const hibernated = between(viewerSource, 'private func postHibernatedForeignInputBatch(',
                               'func requestLogoutShortcut');
    for (const fn of [single, batch, hibernated]) {
        assert.doesNotMatch(fn, /viewOnlyLocked|__rmacdpSetInputLocked/);
    }
});

test('README documents the View Only / Take Control toggle', () => {
    const line = readmeSource.split('\n').find((l) => l.includes('View Only') && l.includes('Take Control'));
    assert.ok(line, 'README must have a View Only / Take Control bullet under Using the viewer');
    assert.match(line, /titlebar/);
    assert.match(line, /macro input/);
});
