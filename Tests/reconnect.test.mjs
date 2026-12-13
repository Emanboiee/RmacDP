#!/usr/bin/env node
// Offline regression tests for reconnect handling in ard.html.
//
// The reconnect policy is wired into the page's inline module, so testing a
// copy of it would prove nothing about the page. Instead this harness parses
// the real inline script out of Vendor/noVNC-ARD/ard.html, replaces its imports
// with fakes and runs it against a fake DOM, fake UI and fake timers. The
// tests then drive the same wrappers the browser drives: UI.connect,
// UI.setCredentials, UI.disconnectFinished and the Cancel reconnect button.
//
// Offline only: no network, no browser, no build.

import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {reconnectDelay} from '../Vendor/noVNC-ARD/ard/reconnect-delay.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARD_HTML = path.join(HERE, '..', 'Vendor', 'noVNC-ARD', 'ard.html');

const EMBEDDED_SEARCH =
    '?ardSessionType=virtual&ardControlMode=0&view_only=true';

// ---------------------------------------------------------------------------
// The real inline module, with its imports made injectable.
// ---------------------------------------------------------------------------

function viewerSource() {
    const html = fs.readFileSync(ARD_HTML, 'utf8');
    const blocks = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
    for (const [, attrs, body] of blocks) {
        if (!/type\s*=\s*["']module["']/i.test(attrs)) continue;
        if (!/import\s+UI\s+from/.test(body)) continue;
        return rewriteImports(body);
    }
    throw new Error('inline viewer module not found in ' + ARD_HTML);
}

function rewriteImports(body) {
    // Side-effect imports (the ARD patch and the message-port transport).
    body = body.replace(/^\s*import\s+['"][^'"]+['"];\s*$/gm, '');
    // `import X from`, `import * as X from`, `import {...} from`.
    body = body.replace(
        /^\s*import\s+([\s\S]*?)\s+from\s+['"][^'"]+['"];\s*$/gm,
        (whole, clause) => {
            clause = clause.trim();
            if (clause.startsWith('* as ')) {
                const name = clause.slice('* as '.length).trim();
                return `const ${name} = __imports.${name};`;
            }
            if (clause === 'UI') return 'const UI = __imports.UI;';
            if (clause.startsWith('{')) return `const ${clause} = __imports;`;
            throw new Error('unhandled import: ' + whole.trim());
        });
    return body;
}

// Runs after the real script: hands the test the wrappers' closed-over state.
const EPILOGUE = `
    return {
        UI,
        embedded: ardEmbeddedMode,
        policy: {ardIsEmbeddedViewer, ardAutoReconnectAllowed},
        elements: __elements,
        timers: __timers,
        reconnectDelay,
        state() {
            return {
                attempt: ardReconnectAttempt,
                credentials: ardReconnectCredentials,
                inhibit: ardInhibitReconnect,
                callback: ardReconnectCallback,
                connectedBefore: ardConnectedBefore,
            };
        },
        setState(patch) {
            if ('attempt' in patch) ardReconnectAttempt = patch.attempt;
            if ('credentials' in patch) ardReconnectCredentials = patch.credentials;
            if ('inhibit' in patch) ardInhibitReconnect = patch.inhibit;
            if ('callback' in patch) ardReconnectCallback = patch.callback;
        },
    };
`;

// ---------------------------------------------------------------------------
// Fakes: a DOM that absorbs page wiring, a UI that behaves like upstream's.
// ---------------------------------------------------------------------------

function makeElement(id, elements) {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    const target = {
        id,
        dataset: {},
        style: {setProperty() {}},
        classList: {
            add(...names) { names.forEach((n) => classes.add(n)); },
            remove(...names) { names.forEach((n) => classes.delete(n)); },
            toggle(name, force) {
                const on = force === undefined ? !classes.has(name) : !!force;
                if (on) classes.add(name);
                else classes.delete(name);
                return on;
            },
            contains(name) { return classes.has(name); },
        },
    };
    const proxy = new Proxy(target, {
        get(t, prop) {
            if (prop in t) return t[prop];
            switch (prop) {
            case 'addEventListener':
                return (type, fn) => {
                    if (!listeners.has(type)) listeners.set(type, []);
                    listeners.get(type).push(fn);
                };
            case 'removeEventListener':
                return (type, fn) => {
                    const fns = listeners.get(type) || [];
                    const i = fns.indexOf(fn);
                    if (i >= 0) fns.splice(i, 1);
                };
            case 'dispatchEvent': return () => true;
            case 'closest': return () => proxy;
            case 'querySelector': return (sel) => makeElement(`${id} ${sel}`, elements).proxy;
            case 'querySelectorAll': return () => makeNodeList();
            case 'getBoundingClientRect':
                return () => ({top: 0, left: 0, width: 100, height: 100});
            case 'getContext': return () => makeElement(`${id} context`, elements).proxy;
            case 'setAttribute': return (name, value) => attrs.set(name, value);
            case 'getAttribute': return (name) => attrs.get(name) ?? null;
            case 'removeAttribute': return (name) => attrs.delete(name);
            case 'append':
            case 'appendChild':
            case 'insertBefore':
            case 'replaceChildren':
            case 'remove':
            case 'focus':
            case 'blur':
            case 'click':
            case 'select':
            case 'scrollIntoView':
                return () => {};
            case 'value': return '';
            case 'checked': return false;
            case 'textContent':
            case 'innerHTML':
                return '';
            case 'options': return [];
            case 'selectedIndex': return 0;
            case 'files':
            case 'children':
                return [];
            case 'parentElement':
            case 'parentNode':
                return null;
            case 'type': return 'checkbox';
            case 'disabled': return false;
            case Symbol.iterator: return function* () {};
            case Symbol.toPrimitive: return () => '';
            default:
                // Unknown member: a no-op function keeps load-time wiring alive.
                return () => undefined;
            }
        },
        set(t, prop, value) { t[prop] = value; return true; },
});
    const state = {proxy, classes, listeners, target};
    elements.set(id, state);
    return state;
}

function makeNodeList() {
    return {
        length: 0,
        forEach() {},
        [Symbol.iterator]: function* () {},
    };
}

function makeDocument(elements) {
    const docTarget = {
        getElementById: (id) => (elements.get(id) || makeElement(id, elements)).proxy,
        querySelector: (sel) => makeElement(`query:${sel}`, elements).proxy,
        querySelectorAll: () => makeNodeList(),
        createElement: (tag) => makeElement(`new:${tag}`, elements).proxy,
        documentElement: makeElement('html', elements).proxy,
        activeElement: makeElement('activeElement', elements).proxy,
        title: '',
        addEventListener() {},
    };
    return new Proxy(docTarget, {
        get(t, prop) {
            if (prop in t) return t[prop];
            return () => undefined;
        },
        set(t, prop, value) { t[prop] = value; return true; },
});
}

function makeTimers() {
    let nextId = 1;
    const pending = new Map();
    const schedule = (kind) => (fn, delay, ...args) => {
        const id = nextId++;
        pending.set(id, {kind, fn, delay, args});
        return id;
    };
    return {
        pending,
        setTimeout: schedule('timeout'),
        clearTimeout: (id) => pending.delete(id),
        setInterval: schedule('interval'),
        clearInterval: (id) => pending.delete(id),
        runAll() {
            let guard = 0;
            while (pending.size && guard++ < 100) {
                const [id, timer] = pending.entries().next().value;
                pending.delete(id);
                timer.fn(...timer.args);
            }
        },
    };
}

function makeRFB() {
    const listeners = new Map();
    return {
        _rfbAppleARD: true,
        _rfbConnectionState: 'connecting',
        ardControlMode: 1,
        viewOnly: false,
        listeners,
        sentCredentials: [],
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        sendCredentials(credentials) { this.sentCredentials.push(credentials); },
        focus() {},
        disconnect() { this.disconnected = true; },
        ardOnVirtualDisplay() { return false; },
        _ardHpOffered() { return true; },
    };
}

// Behaves like the upstream UI for everything reconnect touches: connect()
// stores the password for a retry, disconnect() inhibits one, and
// disconnectFinished() schedules one when the setting allows it.
function makeUI(timers, settings = {}) {
    const ui = {
        connected: false,
        desktopName: 'Test Mac',
        rfb: undefined,
        inhibitReconnect: true,
        reconnectCallback: null,
        reconnectPassword: null,
        settings: {...settings},
        calls: {connect: 0, disconnect: 0, connectFinished: 0, disconnectFinished: 0},
        connectArgs: [],
        forced: [],
        updated: [],
        disabled: [],
        statuses: [],
        visualState: null,
        start() {},
        updateVisualState(state) { this.visualState = state; },
        showStatus(...args) { this.statuses.push(args); },
        openControlbar() {},
        keepControlbar() {},
        openConnectPanel() {},
        closeControlbar() {},
        updateViewOnly() { this.updateViewOnlyCalls = (this.updateViewOnlyCalls || 0) + 1; },
        getSetting(name) { return this.settings[name]; },
        forceSetting(name, value) { this.forced.push([name, value]); this.settings[name] = value; },
        updateSetting(name) { this.updated.push(name); },
        disableSetting(name) { this.disabled.push(name); },
        setCredentials() { this.setCredentialsCalls = (this.setCredentialsCalls || 0) + 1; },
        credentials() { this.credentialsCalls = (this.credentialsCalls || 0) + 1; },
        connect(evt, password) {
            this.calls.connect++;
            this.connectArgs.push([evt, password]);
            if (typeof this.rfb !== 'undefined') return;
            if (typeof password === 'undefined') {
                password = this.getSetting('password');
                this.reconnectPassword = password;
            }
            if (password === null) password = undefined;
            this.rfb = makeRFB();
        },
        disconnect() {
            this.calls.disconnect++;
            if (this.rfb) this.rfb.disconnect();
            this.connected = false;
            this.inhibitReconnect = true;
        },
        connectFinished() {
            this.calls.connectFinished++;
            this.connected = true;
            this.inhibitReconnect = false;
        },
        disconnectFinished() {
            this.calls.disconnectFinished++;
            this.connected = false;
            this.rfb = undefined;
            if (this.getSetting('reconnect', false) === true && !this.inhibitReconnect) {
                this.upstreamReconnects = (this.upstreamReconnects || 0) + 1;
                this.reconnectCallback = timers.setTimeout(() => {
                    this.reconnectCallback = null;
                    if (this.inhibitReconnect) return;
                    this.connect(null, this.reconnectPassword);
                }, parseInt(this.getSetting('reconnect_delay') || 5000, 10));
            }
        },
    };
    return ui;
}

function makeLocalStorage() {
    const data = new Map();
    return {
        data,
        getItem: (key) => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => data.set(key, String(value)),
        removeItem: (key) => data.delete(key),
        clear: () => data.clear(),
    };
}

// ---------------------------------------------------------------------------
// Load one viewer page.
// ---------------------------------------------------------------------------

async function loadViewer({search = '', settings = {}} = {}) {
    const elements = new Map();
    const timers = makeTimers();
    const document = makeDocument(elements);
    const window = {
        location: {
            search,
            href: 'http://localhost/ard.html' + search,
            protocol: 'http:',
            hostname: 'localhost',
            port: '',
            pathname: '/ard.html',
        },
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener() {},
    };
    const UI = makeUI(timers, settings);
    const Log = {Error() {}, Warn() {}, Info() {}, Debug() {}};
    const imports = {
        UI,
        Log,
        encodingArdHalftone: 9,
        encodingArdGray16: 10,
        encodingArdThousands: 11,
        displayPanelEntries: () => [],
        displayStatus: () => ({text: ''}),
        displayPickerVisible: () => true,
        resolutionModel: () => ({note: '', instructions: [], remoteAvailable: false}),
        localScaleChoices: () => [],
        localScaleId: (id) => id,
        lowResourceQualityChoices: () => [],
        additionalDisplayModel: () => ({summary: '', steps: []}),
        VideoSink: {isSupported: () => Promise.resolve(false)},
        MEDIA_SUBPROTOCOL: 'media',
        parseDisplayRequest: () => null,
        reconnectDelay,
    };
    const clock = {now: 0};
    const performance = {now: () => clock.now};
    const localStorage = makeLocalStorage();
    const navigator = {clipboard: {readText: async () => ''}};
    const fetch = async () => ({ok: true, json: async () => ({})});

    const factory = new Function(
        '__imports', '__elements', '__timers',
        'window', 'document', 'localStorage', 'navigator', 'performance', 'fetch',
        'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Image',
        'return (async () => {\n' + viewerSource() + EPILOGUE + '\n})();');

    const viewer = await factory(
        imports, elements, timers,
        window, document, localStorage, navigator, performance, fetch,
        timers.setTimeout, timers.clearTimeout, timers.setInterval,
        timers.clearInterval, () => makeElement('image', elements).proxy);

    return {viewer, UI, elements, timers, localStorage, clock};
}

// Hidden controls after load, so one mode can be compared with another.
function hiddenIds(viewer) {
    const hidden = new Set();
    for (const [id, state] of viewer.elements) {
        if (state.classes.has('noVNC_hidden')) hidden.add(id);
    }
    return hidden;
}

// The login dialog's credential submit, as the page wires it.
function submitCredentials(viewer, username, password) {
    // The dialog elements exist only once something asks for them.
    for (const [id, value] of [['noVNC_username_input', username],
                               ['noVNC_password_input', password]]) {
        const element = viewer.elements.get(id) || makeElement(id, viewer.elements);
        element.target.value = value;
    }
    viewer.UI.setCredentials({});
}

function connectAndLose(viewer, {connected = true} = {}) {
    viewer.UI.connect();
    viewer.UI.connectFinished({});
    viewer.UI.connected = connected;
    viewer.UI.disconnectFinished({detail: {clean: false}});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('embedded viewer detection accepts only the embedded URL triple', async () => {
    const {viewer} = await loadViewer();
    const {ardIsEmbeddedViewer} = viewer.policy;

    assert.equal(ardIsEmbeddedViewer('virtual', '0', 'true'), true);
    assert.equal(ardIsEmbeddedViewer('VIRTUAL', 0, 'TRUE'), true);
    assert.equal(ardIsEmbeddedViewer('virtual', 0, true), true);
    assert.equal(ardIsEmbeddedViewer('virtual', '0', 'false'), false);
    assert.equal(ardIsEmbeddedViewer('virtual', '1', 'true'), false);
    assert.equal(ardIsEmbeddedViewer('share', '0', 'true'), false);
    assert.equal(ardIsEmbeddedViewer(undefined, undefined, undefined), false);
});

test('embedded viewer never auto-reconnects, even with credentials', async () => {
    const {viewer} = await loadViewer({search: EMBEDDED_SEARCH});
    const {ardAutoReconnectAllowed} = viewer.policy;

    assert.equal(ardAutoReconnectAllowed(true, true, false, true), false);
    assert.equal(ardAutoReconnectAllowed(true, true, false, false), false);
    // The old behavior outside the embedded viewer is unchanged.
    assert.equal(ardAutoReconnectAllowed(false, true, false, true), true);
    assert.equal(ardAutoReconnectAllowed(false, true, true, true), false);
    assert.equal(ardAutoReconnectAllowed(false, true, false, false), false);
    assert.equal(ardAutoReconnectAllowed(false, false, false, true), false);
});

test('embedded viewer keeps no credentials for a retry', async () => {
    const {viewer, UI} = await loadViewer({search: EMBEDDED_SEARCH});

    assert.equal(viewer.embedded, true);
    UI.connect();
    assert.equal(UI.reconnectPassword, null,
        'a password stored by upstream connect() must not survive');

    submitCredentials(viewer, 'alice', 'secret');
    assert.equal(viewer.state().credentials, null,
        'login credentials must not be cached for an automatic retry');

    viewer.UI.connected = true;
    viewer.UI.disconnectFinished({detail: {clean: false}});
    assert.equal(UI.reconnectPassword, null);
    assert.equal(viewer.state().credentials, null);
});

test('embedded viewer disables upstream and ARD retries after a credentialless disconnect', async () => {
    const {viewer, UI, timers} = await loadViewer({
        search: EMBEDDED_SEARCH,
        settings: {reconnect: true, reconnect_delay: 1},
});

    // Connecting is still allowed; the guard must not block the first one.
    UI.connect();
    assert.equal(UI.calls.connect, 1);
    UI.connectFinished({});
    assert.equal(UI.connected, true);

    // Lost without ever carrying credentials.
    viewer.setState({attempt: 0, credentials: null});
    UI.disconnectFinished({detail: {clean: false}});

    assert.equal(timers.pending.size, 0, 'no timer may be left to retry');
    assert.equal(UI.reconnectCallback, null, 'upstream retry timer must be cleared');
    assert.equal(viewer.state().callback, null, 'ARD retry timer must be cleared');
    assert.equal(viewer.state().credentials, null);
    assert.equal(viewer.state().attempt, 0);
    assert.equal(viewer.state().inhibit, true);
    assert.equal(UI.inhibitReconnect, true);
    assert.equal(UI.settings.reconnect, false,
        'the upstream reconnect setting must be turned off');
});

test('embedded viewer disables retries even when retry state already exists', async () => {
    const {viewer, UI, timers} = await loadViewer({search: EMBEDDED_SEARCH});

    UI.connect();
    UI.connectFinished({});
    // Adversarial: pretend an earlier path cached credentials and an attempt.
    const staleTimer = timers.setTimeout(() => {}, 500);
    viewer.setState({
        attempt: 3,
        credentials: {username: 'alice', password: 'secret'},
        callback: staleTimer,
        inhibit: false,
});
    UI.reconnectCallback = timers.setTimeout(() => {}, 500);

    UI.disconnectFinished({detail: {clean: false}});

    assert.equal(timers.pending.size, 0);
    assert.equal(viewer.state().credentials, null);
    assert.equal(viewer.state().attempt, 0);
    assert.equal(viewer.state().callback, null);
    assert.equal(UI.reconnectCallback, null);
});

test('embedded viewer still connects at first and by hand', async () => {
    const {viewer, UI} = await loadViewer({search: EMBEDDED_SEARCH});

    // Initial autoconnect: upstream calls UI.connect() with no event.
    UI.connect();
    assert.equal(UI.calls.connect, 1);
    assert.notEqual(UI.rfb, undefined);
    UI.connectFinished({});
    UI.connected = true;

    // Unexpected loss: retries are off, but the user may connect again.
    UI.disconnectFinished({detail: {clean: false}});
    assert.equal(viewer.state().inhibit, true);
    UI.connect();
    assert.equal(UI.calls.connect, 2, 'manual reconnect must not be blocked');
    assert.notEqual(UI.rfb, undefined);
    assert.equal(viewer.state().inhibit, false,
        'a fresh manual connection clears the retry block');

    // Manual disconnect still cleans up ARD retry state.
    viewer.setState({attempt: 2, credentials: {username: 'a', password: 'b'}});
    const stale = viewer.timers.setTimeout(() => {}, 500);
    viewer.setState({callback: stale});
    UI.disconnect();
    assert.equal(UI.calls.disconnect, 1);
    assert.equal(viewer.state().attempt, 0);
    assert.equal(viewer.state().credentials, null);
    assert.equal(viewer.state().callback, null);
    assert.equal(viewer.timers.pending.size, 0);
});

test('embedded viewer hides only the reconnect controls', async () => {
    const embedded = await loadViewer({search: EMBEDDED_SEARCH});
    const plain = await loadViewer();

    const embeddedHidden = hiddenIds(embedded.viewer);
    const plainHidden = hiddenIds(plain.viewer);
    const onlyEmbedded = [...embeddedHidden].filter((id) => !plainHidden.has(id));
    const onlyPlain = [...plainHidden].filter((id) => !embeddedHidden.has(id));

    assert.deepEqual(onlyEmbedded.sort(),
        ['noVNC_setting_reconnect', 'noVNC_setting_reconnect_delay']);
    assert.deepEqual(onlyPlain, [], 'embedded mode must not hide anything else');

    // The hidden control is also off, so it cannot claim retries are on.
    embedded.UI.connect();
    assert.equal(embedded.UI.settings.reconnect, false);
});

test('outside the embedded viewer ARD still retries with credentials', async () => {
    const {viewer, UI, timers} = await loadViewer();

    assert.equal(viewer.embedded, false);
    submitCredentials(viewer, 'alice', 'secret');
    assert.deepEqual(viewer.state().credentials,
        {username: 'alice', password: 'secret'});

    UI.connect();
    UI.connectFinished({});
    UI.connected = true;
    UI.disconnectFinished({detail: {clean: false}});

    assert.equal(viewer.state().attempt, 1);
    assert.notEqual(viewer.state().callback, null);
    assert.equal(timers.pending.size, 1);
    const [timer] = timers.pending.values();
    assert.equal(timer.delay, reconnectDelay(1, false));
    assert.equal(UI.upstreamReconnects, undefined,
        'ARD owns the retry when it has credentials');

    timers.runAll();
    assert.equal(UI.calls.connect, 2, 'the retry reconnects');
    assert.equal(UI.connectArgs[1][1], 'secret', 'the cached password is reused');
});

test('outside the embedded viewer a credentialless disconnect falls back to upstream', async () => {
    const {UI, timers} = await loadViewer({
        settings: {reconnect: true, reconnect_delay: 7},
});

    UI.connect();
    UI.connectFinished({});
    UI.connected = true;
    UI.disconnectFinished({detail: {clean: false}});

    assert.equal(UI.upstreamReconnects, 1);
    assert.equal(timers.pending.size, 1);
    assert.equal([...timers.pending.values()][0].delay, 7);
});

test('manual disconnect and Cancel reconnect stop a pending ARD retry', async () => {
    const manual = await loadViewer();
    submitCredentials(manual.viewer, 'alice', 'secret');
    connectAndLose(manual.viewer);
    assert.equal(manual.viewer.state().callback !== null, true);
    manual.UI.disconnect();
    manual.UI.disconnectFinished({detail: {clean: true}});
    assert.equal(manual.timers.pending.size, 0);
    assert.equal(manual.viewer.state().attempt, 0);
    assert.equal(manual.viewer.state().credentials, null);

    const cancelled = await loadViewer();
    submitCredentials(cancelled.viewer, 'alice', 'secret');
    connectAndLose(cancelled.viewer);
    assert.equal(cancelled.timers.pending.size, 1);
    for (const click of cancelled.elements.get('noVNC_cancel_reconnect_button')
            .listeners.get('click') || []) {
        click();
    }
    assert.equal(cancelled.timers.pending.size, 0);
    assert.equal(cancelled.viewer.state().callback, null);
    assert.equal(cancelled.viewer.state().attempt, 0);
    assert.equal(cancelled.viewer.state().credentials, null);
});
