#!/usr/bin/env node
// Offline regression tests for dual-display verification.
//
// Two layers:
//   1. rmacdp-dual.js on its own: the report rules, the status line and the
//      deduplicated reporter.
//   2. The real display-block and dual-report sections parsed out of
//      Vendor/noVNC-ARD/ard.html and run together in a vm with a fake DOM,
//      fake UI and fake window. This proves the dual check and the display
//      switch share one block without either unblocking the other.
//
// Offline only: no network, no browser, no build.

import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
import * as Dual from '../Vendor/noVNC-ARD/ard/rmacdp-dual.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARD_HTML = path.join(HERE, '..', 'Vendor', 'noVNC-ARD', 'ard.html');

const MAIN = {id: 3, main: true, w: 1366, h: 768};
const LEFT = {id: 5, main: false, w: 1366, h: 768};

// ---------------------------------------------------------------------------
// 1. The pure module
// ---------------------------------------------------------------------------

test('two distinct displays with real geometry are valid', () => {
    const report = Dual.dualDisplayReport([MAIN, LEFT]);
    assert.equal(report.valid, true);
    assert.equal(report.count, 2);
    assert.deepEqual(report.sizes, [{width: 1366, height: 768}, {width: 1366, height: 768}]);
});

test('nothing, one display, or a duplicate id is not valid', () => {
    assert.deepEqual(Dual.dualDisplayReport([]),
        {valid: false, count: 0, sizes: []});
    assert.equal(Dual.dualDisplayReport([MAIN]).valid, false);
    // The same display twice is one display, not two.
    const duplicate = Dual.dualDisplayReport([MAIN, {...MAIN}]);
    assert.equal(duplicate.valid, false);
    assert.equal(duplicate.count, 1);
});

test('a repeated id keeps the copy with real geometry', () => {
    const report = Dual.dualDisplayReport([
        {id: 3, w: 0, h: 0},
        MAIN,
        LEFT,
    ]);
    assert.equal(report.valid, true);
    assert.equal(report.count, 2);
});

test('a third display is not valid even when all have geometry', () => {
    const report = Dual.dualDisplayReport([MAIN, LEFT, {id: 7, w: 800, h: 600}]);
    assert.equal(report.valid, false);
    assert.equal(report.count, 3);
});

test('a bogus 0x0 display is rejected', () => {
    for (const bogus of [
        {id: 3, w: 0, h: 0},
        {id: 3, w: -10, h: 768},
        {id: 3, w: 1366, h: Number.NaN},
        {id: 3, w: 1366, h: 0},
    ]) {
        const report = Dual.dualDisplayReport([bogus, LEFT]);
        assert.equal(report.valid, false, JSON.stringify(bogus));
        assert.equal(report.count, 1, JSON.stringify(bogus));
    }
});

test('an unselected display with desktop geometry but no framebuffer rect is usable', () => {
    // display-info.js leaves fbX/fbY null for a display outside the current
    // framebuffer but still fills w/h from its desktop rectangle.
    const report = Dual.dualDisplayReport([
        {id: 3, w: 1366, h: 768, fbX: 0, fbY: 0},
        {id: 5, w: 1366, h: 768, fbX: null, fbY: null},
    ]);
    assert.equal(report.valid, true);
});

test('non-display entries are ignored', () => {
    const report = Dual.dualDisplayReport([
        null,
        {id: 'three', w: 100, h: 100},
        {id: -1, w: 100, h: 100},
        {id: 1.5, w: 100, h: 100},
        MAIN,
        LEFT,
    ]);
    assert.equal(report.valid, true);
    assert.equal(report.count, 2);
});

test('the status line shows actual against requested', () => {
    const requested = [{width: 1366, height: 768}, {width: 1366, height: 768}];
    const waiting = Dual.dualStatusText({
        valid: false, count: 1,
        sizes: [{width: 1366, height: 768}],
        requested,
    });
    assert.match(waiting, /waiting/);
    assert.match(waiting, /1 of 2/);
    assert.match(waiting, /actual 1366 × 768/);
    assert.match(waiting, /requested 1366 × 768 \+ 1366 × 768/);

    const verified = Dual.dualStatusText({
        valid: true, count: 2,
        sizes: [{width: 1366, height: 768}, {width: 1024, height: 768}],
        requested,
    });
    assert.match(verified, /verified/);
    assert.match(verified, /actual 1366 × 768 \+ 1024 × 768/);
    assert.match(verified, /requested 1366 × 768 \+ 1366 × 768/);
});

test('the reporter posts once per distinct report and again after reset', () => {
    const posted = [];
    const seen = [];
    const reporter = Dual.createDualReporter({
        post: (message) => posted.push(message),
        onChange: (state) => seen.push(state),
        requested: [{width: 1366, height: 768}],
    });

    reporter.update([MAIN, LEFT]);
    assert.deepEqual(posted, [{valid: true, count: 2}]);
    // The same report is not posted twice...
    reporter.update([MAIN, LEFT]);
    assert.equal(posted.length, 1);
    // ...but onChange still sees every update.
    assert.equal(seen.length, 2);

    reporter.update([MAIN]);
    assert.deepEqual(posted[1], {valid: false, count: 1});

    // A reconnect forgets the last report and posts the same state again.
    reporter.reset();
    assert.equal(reporter.state().connected, false);
    reporter.update([MAIN, LEFT]);
    assert.deepEqual(posted[2], {valid: true, count: 2});
    assert.equal(posted.length, 3);

    // The wire message carries exactly the app's two fields.
    for (const message of posted) {
        assert.deepEqual(Object.keys(message).sort(), ['count', 'valid']);
    }
});

// ---------------------------------------------------------------------------
// 2. The real ard.html sections
// ---------------------------------------------------------------------------

function section(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.ok(start >= 0, 'missing ' + startMarker);
    const end = source.indexOf(endMarker, start);
    assert.ok(end >= 0, 'missing ' + endMarker);
    return source.slice(start, end + endMarker.length);
}

function makeElement(id) {
    const classes = new Set();
    const attrs = new Map();
    return {
        id,
        disabled: false,
        inert: false,
        textContent: '',
        style: {pointerEvents: ''},
        classList: {
            add(...names) { names.forEach((name) => classes.add(name)); },
            remove(...names) { names.forEach((name) => classes.delete(name)); },
            contains(name) { return classes.has(name); },
        },
        setAttribute(name, value) { attrs.set(name, value); },
        getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
        removeAttribute(name) { attrs.delete(name); },
        querySelectorAll() { return []; },
    };
}

function loadPage({ dual = false } = {}) {
    const html = fs.readFileSync(ARD_HTML, 'utf8');
    const code = section(html, 'const ARD_SWITCH_BLOCKED_IDS',
        "window.addEventListener('rmacdp-display-timeout', ardOnDisplayTimeout);") +
        '\n' + section(html, '// BEGIN dual-display-report',
        '// END dual-display-report');

    const elements = new Map();
    const document = {
        documentElement: makeElement('html'),
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, makeElement(id));
            return elements.get(id);
        },
    };
    const clicker = document.getElementById('rmacdp-clicker');
    const clickerButton = makeElement('clicker button');
    const clickerInput = makeElement('clicker input');
    clicker.querySelectorAll = () => [clickerButton, clickerInput];

    const statuses = [];
    const UI = {
        rfb: {viewOnly: true},
        connected: true,
        showStatus(...args) { statuses.push(args); },
    };
    const listeners = new Map();
    const posted = [];
    const window = {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        webkit: {
            messageHandlers: {
                dualDisplays: {
                    postMessage(message) { posted.push({valid: message.valid, count: message.count}); },
                },
            },
        },
    };
    const params = dual
        ? {rmacdpdual: '1', ardresolution: '1366x768@1', ardseconddisplay: '1366x768@1'}
        : {};
    const context = {
        window,
        document,
        UI,
        Dual,
        getParamCI: (name) => params[name.toLowerCase()] ?? null,
        parseDisplayRequest: (text) => text ? {width: 1366, height: 768, scale: 1} : null,
        ardHpDisplay: () => params.ardresolution ? {width: 1366, height: 768, scale: 1} : null,
        ardUpdateDisplayMenu: () => {},
    };
    vm.createContext(context);
    vm.runInContext(code + `
        globalThis.__test = {
            dualMode: ardDualMode,
            reasons: () => [...ardControlBlockReasons].join('|'),
            switchBlocked: (blocked) => ardSetSwitchControlsBlocked(blocked),
            saved: () => ardSwitchBlocked,
            onTimeout: ardOnDisplayTimeout,
            dualUpdate: (displays) => ardUpdateDualReport(displays),
            dualReset: () => ardResetDualReport(),
        };
    `, context);

    return {
        test: context.__test,
        document,
        elements,
        UI,
        posted,
        statuses,
        clicker,
        clickerButton,
        clickerInput,
    };
}

test('rmacdpDual absent: no report, no block, the switch still works', () => {
    const page = loadPage();
    assert.equal(page.test.dualMode, false);
    page.test.dualUpdate([MAIN, LEFT]);
    assert.deepEqual(page.posted, []);
    assert.equal(page.test.reasons(), '');

    page.test.switchBlocked(true);
    assert.equal(page.test.reasons(), 'display-switch');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, true);
    page.test.switchBlocked(false);
    assert.equal(page.test.reasons(), '');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, false);
});

test('rmacdpDual=1: verified list posts and leaves controls available', () => {
    const page = loadPage({dual: true});
    assert.equal(page.test.dualMode, true);

    page.test.dualUpdate([MAIN, LEFT]);
    assert.deepEqual(page.posted, [{valid: true, count: 2}]);
    assert.equal(page.test.reasons(), '');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, false);
    assert.match(page.document.getElementById('rmacdp_dual_status').textContent, /verified/);
    assert.match(page.document.getElementById('rmacdp_dual_status').textContent,
        /requested 1366 × 768 \+ 1366 × 768/);
});

test('rmacdpDual=1: a lost display blocks input until it is back', () => {
    const page = loadPage({dual: true});
    page.test.dualUpdate([MAIN, LEFT]);
    assert.equal(page.test.reasons(), '');

    // One display left: report the loss and hold the controls.
    page.test.dualUpdate([MAIN]);
    assert.deepEqual(page.posted.at(-1), {valid: false, count: 1});
    assert.equal(page.test.reasons(), 'dual-display');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, true);
    assert.equal(page.clicker.inert, true);
    assert.equal(page.clicker.style.pointerEvents, 'none');
    assert.match(page.document.getElementById('rmacdp_dual_status').textContent, /waiting/);

    // Both displays back.
    page.test.dualUpdate([MAIN, LEFT]);
    assert.equal(page.test.reasons(), '');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, false);
    assert.equal(page.clicker.inert, false);
});

test('rmacdpDual=1 and a display switch share the block without unblocking each other', () => {
    const page = loadPage({dual: true});
    page.test.dualUpdate([MAIN]);

    page.test.switchBlocked(true);
    assert.equal(page.test.reasons(), 'dual-display|display-switch');
    // The switch ending must not release the dual hold...
    page.test.switchBlocked(false);
    assert.equal(page.test.reasons(), 'dual-display');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, true);

    // ...and the dual check passing must not release the switch hold.
    page.test.switchBlocked(true);
    page.test.dualUpdate([MAIN, LEFT]);
    assert.equal(page.test.reasons(), 'display-switch');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, true);

    page.test.switchBlocked(false);
    assert.equal(page.test.reasons(), '');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, false);
});

test('the timeout status uses the event message when there is no reason', () => {
    const page = loadPage();
    page.test.onTimeout({detail: {
        displayId: 5,
        message: 'The Mac did not confirm the display change. Reconnect to the Mac to choose a display again.',
    }});
    const [text] = page.statuses.at(-1);
    assert.match(text, /timed out/);
    assert.match(text, /The Mac did not confirm the display change/);
    assert.match(text, /Reconnect/);
    assert.match(text, /Observe mode stays on/);
    assert.equal(page.test.reasons(), 'display-switch');
});

test('an older timeout reason still reads the same', () => {
    const page = loadPage();
    page.test.onTimeout({detail: {displayId: 5, reason: 'no frame'}});
    assert.match(page.statuses.at(-1)[0], /\(no frame\)/);
});

test('reset unblocks and lets the next connection report the same state again', () => {
    const page = loadPage({dual: true});
    page.test.dualUpdate([MAIN, LEFT]);
    assert.equal(page.posted.length, 1);

    page.test.dualReset();
    assert.equal(page.test.reasons(), '');
    assert.equal(page.document.getElementById('noVNC_setting_shared').disabled, false);

    page.test.dualUpdate([MAIN, LEFT]);
    assert.equal(page.posted.length, 2);
    assert.deepEqual(page.posted[1], {valid: true, count: 2});
});
