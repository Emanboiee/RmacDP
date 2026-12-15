// Offline tests for DesktopViewer's logout delivery.
//
// The `logout-delivery-core` block is extracted from Sources/DesktopViewer.swift
// and compiled with swiftc into a tiny command-line harness. Source wiring
// checks cover the request lifecycle, the identity gate, the real forwarded
// count, the timeout, and the exactly-once completion.
//
// Vendor facts are asserted against the checked-in noVNC-ARD sources so the
// identity signal and the forwarded count stay grounded in what the page
// actually exposes.
//
// No WKWebView is created, no page loads, no app is built or launched, nothing
// is installed, and no privileges are requested.

import test, { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const ardHtmlSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
const ardPatchSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');

function markedBlock(source, name) {
    const match = source.match(
        new RegExp(`// BEGIN ${name}\\s*\\n([\\s\\S]*?)\\n// END ${name}`));
    assert.ok(match, `${name} markers are missing`);
    return match[1];
}

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker} after ${startMarker}`);
    return source.slice(start, end);
}

const coreBlock = markedBlock(viewerSource, 'logout-delivery-core');

// ---------------------------------------------------------------------------
// Swift harness for the pure delivery rules

const harnessSource = `
import Foundation

${coreBlock}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let mode = arguments.first else { exit(64) }

switch mode {
case "identity":
    guard arguments.count == 3 else { exit(64) }
    print(LogoutDelivery.identityMatches(target: arguments[1],
                                          remoteUser: arguments[2]) ? "match" : "reject")
case "identity-missing":
    guard arguments.count == 2 else { exit(64) }
    print(LogoutDelivery.identityMatches(target: arguments[1],
                                          remoteUser: nil) ? "match" : "reject")
case "delivered":
    guard arguments.count == 4 else { exit(64) }
    let forwarded = arguments[1] == "none" ? nil : Int(arguments[1])
    print(LogoutDelivery.delivered(forwarded: forwarded,
                                   connectionUp: arguments[2] == "true",
                                   stopped: arguments[3] == "true")
          ? "delivered" : "rejected")
case "count":
    print(LogoutDelivery.forwardedCount)
case "events":
    for event in LogoutDelivery.keyEvents {
        print("\\(event.keysym):\\(event.down ? 1 : 0)")
    }
case "payload":
    print(LogoutDelivery.payload)
default:
    exit(64)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-logout-delivery-'));
    const sourcePath = path.join(temporaryDirectory, 'LogoutDeliveryHarness.swift');
    harness = path.join(temporaryDirectory, 'logout-delivery-harness');
    fs.writeFileSync(sourcePath, harnessSource);
    const compiled = spawnSync('/usr/bin/swiftc', [sourcePath, '-o', harness],
                               { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `swiftc failed:\n${compiled.stderr}`);
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function run(...arguments_) {
    const result = spawnSync(harness, arguments_, { encoding: 'utf8' });
    assert.equal(result.status, 0,
                 `harness ${arguments_.join(' ')} failed:\n${result.stderr}`);
    return result.stdout.trim();
}

const identity = (target, remoteUser) => run('identity', target, remoteUser);
const delivered = (forwarded, connectionUp, stopped) =>
    run('delivered', String(forwarded), String(connectionUp), String(stopped));

// ---------------------------------------------------------------------------
// The chord

describe('LogoutDelivery chord', () => {
    it('is one balanced eight-event Option+Shift+Command+Q chord', () => {
        assert.equal(run('count'), '8');
        assert.deepEqual(run('events').split('\n'), [
            '65513:1', '65505:1', '65515:1',
            '113:1', '113:0',
            '65515:0', '65505:0', '65513:0',
        ]);
    });

    it('serializes to the batch payload the page helper accepts', () => {
        const payload = JSON.parse(run('payload'));
        assert.equal(payload.length, 8);
        for (const event of payload) assert.equal(event.kind, 'key');

        const qDown = payload.filter((event) => event.keysym === 113 && event.down);
        const qUp = payload.filter((event) => event.keysym === 113 && !event.down);
        assert.equal(qDown.length, 1, 'exactly one Q press');
        assert.equal(qUp.length, 1, 'exactly one Q release');

        for (const keysym of [65513, 65505, 65515]) {
            const down = payload.filter((event) => event.keysym === keysym && event.down);
            const up = payload.filter((event) => event.keysym === keysym && !event.down);
            assert.equal(down.length, 1, `one ${keysym} press`);
            assert.equal(up.length, 1, `one ${keysym} release`);
        }
    });
});

// ---------------------------------------------------------------------------
// Identity gate

describe('LogoutDelivery identity', () => {
    it('matches the target short name case-insensitively, around whitespace', () => {
        assert.equal(identity('owner', 'owner'), 'match');
        assert.equal(identity('Owner', 'oWnEr'), 'match');
        assert.equal(identity('  owner  ', '\towner\n'), 'match');
    });

    it('fails closed for another account, an empty side, or a placeholder', () => {
        assert.equal(identity('owner', 'someone-else'), 'reject');
        assert.equal(identity('', 'owner'), 'reject');
        assert.equal(identity('owner', ''), 'reject');
        assert.equal(identity('owner', '   '), 'reject');
        assert.equal(identity('owner', '—'), 'reject');
        assert.equal(identity('owner', 'System Administrator'), 'reject');
        assert.equal(run('identity-missing', 'owner'), 'reject');
    });
});

// ---------------------------------------------------------------------------
// Delivery proof

describe('LogoutDelivery delivery', () => {
    it('accepts only the complete count on a live connection', () => {
        assert.equal(delivered(8, true, false), 'delivered');
    });

    it('rejects a partial or over-count send', () => {
        assert.equal(delivered(7, true, false), 'rejected');
        assert.equal(delivered(9, true, false), 'rejected');
        assert.equal(delivered(0, true, false), 'rejected');
    });

    it('rejects a missing count, a disconnect, or a stopped viewer', () => {
        assert.equal(delivered('none', true, false), 'rejected');
        assert.equal(delivered(8, false, false), 'rejected');
        assert.equal(delivered(8, true, true), 'rejected');
    });
});

// ---------------------------------------------------------------------------
// Source wiring

test('the request checks identity before sending and is bounded by a timeout', () => {
    const request = between(viewerSource, 'func requestLogoutShortcut',
                            'private func forwardLogoutShortcut');

    assert.match(request, /guard !logoutRequested else \{\s*completion\(false\)\s*return\s*\}/,
                 'a second request must be refused, never sent twice');
    assert.match(request, /logoutRequested = true/);
    assert.match(request, /guard !stopped, connectionUp, !targetAccount\.isEmpty else \{\s*completion\(false\)/);
    assert.match(request, /LogoutDelivery\.identityMatches\(target: self\.targetAccount/);
    assert.match(request, /__rmacdpLogoutUser/);
    assert.match(request, /DispatchWorkItem \{ \[weak self\] in/);
    assert.match(request, /asyncAfter\(deadline: \.now\(\) \+ Self\.logoutForwardTimeout/);
    assert.ok(request.indexOf('identityMatches') < request.indexOf('self.forwardLogoutShortcut()'),
              'identity must be proven before anything is sent');
});

test('the chord is sent once and accepted only on the real forwarded count', () => {
    const forward = between(viewerSource, 'private func forwardLogoutShortcut',
                            'private func finishLogout');

    assert.match(forward, /__rmacdpForwardForeignInputBatch\(\\\(LogoutDelivery\.payload\)\)/);
    assert.match(forward, /\(result as\? NSNumber\)\?\.intValue/);
    assert.match(forward, /LogoutDelivery\.delivered\(forwarded: forwarded/);
    assert.doesNotMatch(forward, /asyncAfter|DispatchWorkItem/,
                        'the chord must not be re-sent on a timer');

    assert.equal((viewerSource.match(/__rmacdpForwardForeignInputBatch\(\\\(LogoutDelivery\.payload\)\)/g)
        ?? []).length, 1, 'exactly one chord send');
    for (const stale of ['0.45', '0.85', 'quitFrontmostBatch', 'logoutBatch']) {
        assert.ok(!viewerSource.includes(stale), `stale logout path remains: ${stale}`);
    }
});

test('the completion is settled exactly once, including on disconnect and stop', () => {
    const finish = between(viewerSource, 'private func finishLogout',
                           '// BEGIN logout-delivery-core');
    assert.match(finish, /logoutDeadline\?\.cancel\(\)/);
    assert.match(finish, /logoutDeadline = nil/);
    const guardAt = finish.indexOf('guard let completion = logoutCompletion else { return }');
    const clearAt = finish.indexOf('logoutCompletion = nil');
    const callAt = finish.indexOf('completion(delivered)');
    assert.ok(guardAt !== -1 && clearAt !== -1 && callAt !== -1);
    assert.ok(guardAt < clearAt && clearAt < callAt,
              'the completion must be removed before it is called');

    const stop = between(viewerSource, 'func stop() {', 'func windowShouldClose');
    assert.match(stop, /finishLogout\(false\)/);
    assert.match(stop, /onRequestClose = nil/);
    assert.ok(stop.indexOf('finishLogout(false)') < stop.indexOf('webView.stopLoading()'),
              'the request must settle before the page is torn down');

    const connection = between(viewerSource, 'private var connectionUp = false {',
                               'private var frameSeen');
    assert.match(connection, /if !connectionUp \{ finishLogout\(false\) \}/);
});

test('windowShouldClose delegates to main and releases the handler first', () => {
    assert.match(viewerSource, /var onRequestClose: \(\(\) -> Void\)\?/);

    const shouldClose = between(viewerSource, 'func windowShouldClose',
                                'func windowWillClose');
    const guardAt = shouldClose.indexOf('guard let handler = onRequestClose else { return true }');
    const clearAt = shouldClose.indexOf('onRequestClose = nil');
    const callAt = shouldClose.indexOf('handler()');
    const falseAt = shouldClose.indexOf('return false');
    assert.ok(guardAt !== -1 && clearAt !== -1 && callAt !== -1 && falseAt !== -1);
    assert.ok(guardAt < clearAt && clearAt < callAt && callAt < falseAt,
              'the handler must be cleared before it runs, then false returned');
    assert.doesNotMatch(shouldClose, /window\.close\(\)|asyncAfter/,
                        'main owns close orchestration');
});

test('the fire-and-forget logout API is gone', () => {
    for (const stale of [
        'sendImmediateLogoutShortcut', 'didSendLogoutShortcut',
        'shouldSendLogoutOnClose', 'logoutCloseScheduled',
    ]) {
        assert.ok(!viewerSource.includes(stale), `stale logout symbol remains: ${stale}`);
    }
});

test('vendor sources ground the identity signal and the forwarded count', () => {
    // The batch helper returns how many events it actually forwarded.
    assert.match(ardHtmlSource, /window\.__rmacdpForwardForeignInputBatch\s*=/);
    assert.match(ardHtmlSource, /forwarded \+= 1/);
    assert.match(ardHtmlSource, /return forwarded/);

    assert.match(ardPatchSource, /_ardRemoteUser = /);
    assert.match(viewerSource, /__rmacdpLogoutStillCurrent/);
    const UI = {rfb: {_ardRemoteUser: 'test'}};
    const page = {};
    const snippet = ardHtmlSource.slice(ardHtmlSource.indexOf('let logoutViewer'), ardHtmlSource.indexOf('window.__rmacdpForwardForeignInputBatch ='));
    new Function('window', 'UI', snippet)(page, UI);
    assert.equal(page.__rmacdpLogoutUser(), 'test');
    assert.equal(page.__rmacdpLogoutStillCurrent(), true);
    assert.equal(page.__rmacdpLogoutStillCurrent(), false);
    page.__rmacdpLogoutUser();
    UI.rfb = {...UI.rfb};
    assert.equal(page.__rmacdpLogoutStillCurrent(), false);
    page.__rmacdpLogoutUser();
    UI.rfb._ardRemoteUser = 'other';
    assert.equal(page.__rmacdpLogoutStillCurrent(), false);
});
