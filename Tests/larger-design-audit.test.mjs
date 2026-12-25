#!/usr/bin/env node
// Regression tests for the larger design audit items:
//   S3: Keychain-held master key for the password vault (with V1 migration)
//   R3: Idle auto-hibernation and adaptive latency activity
//   P7: MessageChannel resume lifecycle cleanup (no leaked MessagePorts)
//   S7: Hardened runtime signing with minimal entitlements
//
// Source-level checks run offline on any OS; Swift behavior probes compile
// with /usr/bin/swiftc on macOS.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'Sources/main.swift'), 'utf8');
const viewer = readFileSync(join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const rfb = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/core/rfb.js'), 'utf8');
const buildApp = readFileSync(join(root, 'build-app.sh'), 'utf8');
const buildAgent = readFileSync(join(root, 'build-logout-agent.sh'), 'utf8');
const signing = readFileSync(join(root, 'signing-identity.sh'), 'utf8');
const appEntitlements = readFileSync(join(root, 'Sources/RmacDP.entitlements.plist'), 'utf8');
const agentEntitlements = readFileSync(join(root, 'Sources/LogoutAgent.entitlements.plist'), 'utf8');

function markedBlock(source, name) {
    const start = source.indexOf(`// BEGIN ${name}`);
    const end = source.indexOf(`// END ${name}`, start);
    assert.notEqual(start, -1, `missing BEGIN ${name}`);
    assert.notEqual(end, -1, `missing END ${name}`);
    return source.slice(start, end);
}

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker}`);
    return source.slice(start, end);
}

const hasSwift = spawnSync('/usr/bin/swiftc', ['--version'], { encoding: 'utf8' }).status === 0;

test('S3: V2 vault seals with a Keychain master key and auto-migrates V1 and plaintext', () => {
    const vault = markedBlock(main, 'password-vault');
    assert.match(vault, /RMACDP-ENC-V2/);
    assert.match(vault, /kSecClassGenericPassword/);
    assert.match(vault, /kSecAttrAccessibleAfterFirstUnlock/);
    assert.match(vault, /SecItemAdd/);
    assert.match(vault, /errSecDuplicateItem/);
    assert.match(vault, /info: infoV2/);

    const reader = between(main, 'private func readSavedPasswordsResult() -> VaultReadResult',
        'private func readSavedPasswords() -> [String: String]');
    assert.match(reader, /PasswordKeychain\.masterKey\(\)/);
    assert.match(reader, /PasswordVault\.open\(data, masterKey: masterKey\)/);
    assert.match(reader, /if result\.migrated \{\s*writeSavedPasswords\(result\.passwords\)/);

    const writer = between(main, 'private func writeSavedPasswords(_ dict:', 'private func loadSavedPassword(');
    assert.match(writer, /guard let masterKey = PasswordKeychain\.masterKey\(\), masterKey\.count == 32 else/);
    assert.match(writer, /PasswordVault\.seal\(dict, masterKey: masterKey\)/);
    assert.doesNotMatch(writer, /magicV1|deriveKey\(machineID/);
});

test('R3: idle hibernation policy and viewer wiring', () => {
    const policy = markedBlock(viewer, 'idle-hibernation-policy');
    assert.match(policy, /shouldHibernateIdle/);
    assert.match(policy, /shouldWakeOnWindowFocus/);
    assert.match(policy, /shouldHoldLatencyActivity/);

    assert.match(viewer, /var idleHibernateMinutes: Int \{[\s\S]*?IdleHibernationPolicy\.normalizedIdleMinutes\(newValue\)/);
    assert.match(viewer, /func windowDidMiniaturize\(/);
    assert.match(viewer, /func windowDidDeminiaturize\(/);
    assert.match(viewer, /autoHibernated = true\s*hibernationGeneration \+= 1/);
    assert.match(viewer, /autoHibernated = false\s*wakeFromHibernation\(\)/);
    assert.match(viewer, /private func beginIdleHibernation\(\)/);
    assert.match(viewer, /beginIdleHibernation\(\)/);
    assert.doesNotMatch(viewer, /manualVideoPaused|toggleManualVideoPause|PauseVideoTitlebar/);

    // Macro forwarding never counts as human activity, so it never blocks or
    // defeats idle hibernation.
    const single = between(viewer, 'func forwardForeignInput(_ jsonPayload: String)',
        'func forwardForeignInputBatch');
    const batch = between(viewer, 'func forwardForeignInputBatch(_ jsonArrayPayload: String)',
        'private func relayControlRequest');
    assert.doesNotMatch(single, /noteHumanActivity/);
    assert.doesNotMatch(batch, /noteHumanActivity/);

    // Teardown stops the timer, removes the event monitor, and ends any held
    // latency activity.
    const stop = between(viewer, 'func stop() {', 'func windowShouldClose');
    assert.match(stop, /idleHibernateTimer\?\.invalidate\(\)/);
    assert.match(stop, /NSEvent\.removeMonitor\(localActivityMonitor\)/);
    assert.match(stop, /endActivity\(latencyActivity\)/);

    // Settings toggle wired to defaults and both new and running viewers.
    assert.match(main, /forKey: "idleAutoHibernate"/);
    assert.match(main, /viewer\.idleHibernateMinutes = idleAutoHibernate/);
    assert.match(main, /viewer\.idleHibernateMinutes = idleHibernateBox\.state == \.on/);
});

test('P7: MessageChannel resume ports are closed on disconnect', () => {
    const dispose = between(rfb, '    _disposeMessageResumeChannel() {', '    // Re-queue an already pending');
    assert.match(dispose, /port1\.close\(\)/);
    assert.match(dispose, /port2\.close\(\)/);
    assert.match(dispose, /_messageResumeChannel = null/);
    const disconnect = between(rfb, '    _disconnect() {', '    _fail(');
    assert.match(disconnect, /this\._disposeMessageResumeChannel\(\)/);

    // Runtime behavior with mocked MessageChannel: scheduling twice posts once,
    // disconnect closes both ports and clears references, and a stale message
    // after disposal never calls _handleMessage.
    function extractMethod(name) {
        const marker = `    ${name}(`;
        const start = rfb.indexOf(marker);
        assert.notEqual(start, -1, `missing ${name}`);
        let depth = 0;
        const open = rfb.indexOf('{', start);
        for (let i = open; i < rfb.length; i++) {
            if (rfb[i] === '{') depth++;
            else if (rfb[i] === '}') {
                depth--;
                if (depth === 0) return rfb.slice(start, i + 1);
            }
        }
        throw new Error(`unterminated ${name}`);
    }
    const posted = [];
    let closed = 0;
    class FakePort {
        constructor() { this.onmessage = null; }
        postMessage() { posted.push(this); }
        close() { closed++; }
    }
    class FakeMessageChannel {
        constructor() { this.port1 = new FakePort(); this.port2 = new FakePort(); }
    }
    const context = vm.createContext({
        MessageChannel: FakeMessageChannel,
        setTimeout, clearTimeout, Date,
        console,
    });
    const script = `
        this.handleCount = 0;
        this.handleCount = 0;
        this.rfb = {
            _messageResumePending: false,
            _messageResumeRun: null,
            _messageResumeTimer: null,
            _messageResumeChannel: null,
            _messageResumeChannelPending: false,
            _rfbConnectionState: 'connected',
            _handleMessage() { globalThis.handleCount++; },
            ${extractMethod('_scheduleMessageResume')},
            ${extractMethod('_cancelMessageResume')},
            ${extractMethod('_disposeMessageResumeChannel')},
        };
    `;
    vm.runInContext(script, context);
    const inst = context.rfb;
    inst._scheduleMessageResume();
    inst._scheduleMessageResume();
    assert.equal(posted.length, 1, 'duplicate scheduling must not post two resumes');
    const port1 = inst._messageResumeChannel.port1;
    inst._disposeMessageResumeChannel();
    assert.equal(closed, 2, 'both channel ports must be closed');
    assert.equal(inst._messageResumeChannel, null);
    assert.equal(inst._messageResumePending, false);
    if (port1.onmessage) port1.onmessage();
    assert.equal(context.handleCount, 0, 'disposed channel must never resume handling');
});

test('S7: builds sign with hardened runtime and minimal entitlements', () => {
    assert.match(appEntitlements, /com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/);
    assert.doesNotMatch(appEntitlements, /disable-library-validation|allow-dyld-environment-variables/);
    assert.match(agentEntitlements, /com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/);
    assert.doesNotMatch(agentEntitlements, /allow-jit/);
    const nodeEntitlements = readFileSync(join(root, 'Sources', 'Node.entitlements.plist'), 'utf8');
    assert.match(nodeEntitlements, /com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/);
    assert.doesNotMatch(nodeEntitlements, /apple-events|disable-library-validation|allow-unsigned-executable-memory/);
    assert.match(signing, /LogoutAgent\.entitlements\.plist/);
    assert.match(signing, /Node\.entitlements\.plist/);

    assert.match(signing, /rmacdp_sign_bundle\(\)/);
    assert.match(signing, /--options runtime/);
    assert.doesNotMatch(signing, /codesign_bin\}" --force --deep/);
    assert.match(buildApp, /rmacdp_sign_bundle "\$sign_identity" "\$stage_app" .*RmacDP\.entitlements\.plist/);
    assert.match(buildAgent, /--options runtime --entitlements .*LogoutAgent\.entitlements\.plist/);
});

test('Swift: IdleHibernationPolicy gates hibernation, wake, and latency priority', { skip: !hasSwift }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-idle-policy-'));
    try {
        const policy = markedBlock(viewer, 'idle-hibernation-policy');
        const harness = `
import Foundation
${policy}
let base = Date(timeIntervalSince1970: 1_000_000)
let later = { (sec: TimeInterval) in base.addingTimeInterval(sec) }

// Freshly active and focused: never hibernate.
assert(!IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(10), lastHumanActivity: base, miniaturizedSince: nil,
    stopped: false, connectionUp: true, frameSeen: true,
    webViewHibernated: false, windowIsKey: true))

// Unfocused 16 minutes: hibernate. Focused 16 minutes: do not.
assert(IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(16 * 60), lastHumanActivity: base, miniaturizedSince: nil,
    stopped: false, connectionUp: true, frameSeen: true,
    webViewHibernated: false, windowIsKey: false))
assert(!IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(16 * 60), lastHumanActivity: base, miniaturizedSince: nil,
    stopped: false, connectionUp: true, frameSeen: true,
    webViewHibernated: false, windowIsKey: true))

// Minimized for over a minute: hibernate even if key state is transiently true.
assert(IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(75), lastHumanActivity: later(70), miniaturizedSince: base,
    stopped: false, connectionUp: true, frameSeen: true,
    webViewHibernated: false, windowIsKey: false))

// 0 (off), missing first frame, already hibernated, or stopped never trigger.
assert(!IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 0, now: later(3600), lastHumanActivity: base, miniaturizedSince: base,
    stopped: false, connectionUp: true, frameSeen: true,
    webViewHibernated: false, windowIsKey: false))
assert(!IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(3600), lastHumanActivity: base, miniaturizedSince: base,
    stopped: false, connectionUp: true, frameSeen: false,
    webViewHibernated: false, windowIsKey: false))
assert(!IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(3600), lastHumanActivity: base, miniaturizedSince: base,
    stopped: false, connectionUp: true, frameSeen: true,
    webViewHibernated: true, windowIsKey: false))
assert(!IdleHibernationPolicy.shouldHibernateIdle(
    idleMinutes: 15, now: later(3600), lastHumanActivity: base, miniaturizedSince: base,
    stopped: true, connectionUp: true, frameSeen: true,
    webViewHibernated: false, windowIsKey: false))

// Auto-hibernation wakes on focus; an already cleared claim never wakes.
assert(IdleHibernationPolicy.shouldWakeOnWindowFocus(
    webViewHibernated: true, autoHibernated: true, stopped: false))
assert(!IdleHibernationPolicy.shouldWakeOnWindowFocus(
    webViewHibernated: true, autoHibernated: false, stopped: false))
assert(!IdleHibernationPolicy.shouldWakeOnWindowFocus(
    webViewHibernated: true, autoHibernated: true, stopped: true))

// Latency priority: active/recent stays on, idle unfocused drops it.
assert(IdleHibernationPolicy.shouldHoldLatencyActivity(
    stopped: false, webViewHibernated: false, windowIsKey: false,
    now: later(30), lastHumanActivity: base))
assert(!IdleHibernationPolicy.shouldHoldLatencyActivity(
    stopped: false, webViewHibernated: false, windowIsKey: false,
    now: later(300), lastHumanActivity: base))
assert(!IdleHibernationPolicy.shouldHoldLatencyActivity(
    stopped: false, webViewHibernated: true, windowIsKey: true,
    now: later(10), lastHumanActivity: base))

assert(IdleHibernationPolicy.normalizedIdleMinutes(999) == 15)
print("ok")
`;
        const file = join(dir, 'idle.swift');
        writeFileSync(file, harness);
        const compile = spawnSync('/usr/bin/swiftc', [file, '-o', join(dir, 'idle')], { encoding: 'utf8' });
        assert.equal(compile.status, 0, compile.stderr);
        const run = spawnSync(join(dir, 'idle'), [], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /ok/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
