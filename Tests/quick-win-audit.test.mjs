#!/usr/bin/env node
// Regression tests for the security/performance quick-win fixes.
// Source-level assertions run offline everywhere; Swift behavior probes run
// when swiftc is available (macOS).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'Sources/main.swift'), 'utf8');
const agent = readFileSync(join(root, 'Sources/LogoutAgent/main.swift'), 'utf8');
const viewer = readFileSync(join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const relay = readFileSync(join(root, 'Vendor/noVNC-ARD/relay/relay.mjs'), 'utf8');

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, `missing ${endMarker}`);
    return source.slice(start, end);
}

const hasSwift = spawnSync('/usr/bin/swiftc', ['--version'], { encoding: 'utf8' }).status === 0;

test('S1: no unauthenticated --relay-only entrypoint', () => {
    assert.doesNotMatch(main, /--relay-only/);
    assert.doesNotMatch(main, /dispatchMain\(\)/);
});

test('S3: vault temp file is created 0600 before writing and uses a Keychain master key', () => {
    const writer = between(main, 'private func writeSavedPasswords(', 'private func loadSavedPassword(');
    assert.doesNotMatch(writer, /data\.write\(to: url, options: \.atomic\)/);
    assert.match(writer, /O_WRONLY \| O_CREAT \| O_EXCL \| O_NOFOLLOW, 0o600/);
    assert.match(writer, /fsync\(descriptor\)/);
    assert.match(writer, /rename\(temporary\.path, url\.path\)/);
    assert.match(writer, /guard let masterKey = PasswordKeychain\.masterKey\(\)/);
    assert.match(main, /SecItemAdd\(item as CFDictionary, nil\)/);
    assert.match(main, /RMACDP-ENC-V2/);
});

test('S4/P2: password saves are debounced and flushed before connect', () => {
    assert.match(main, /private static let passwordSaveDelay: TimeInterval = 0\.6/);
    assert.match(main, /private func schedulePasswordSave\(_ password: String, for account: String\)/);
    const changed = between(main, 'func controlTextDidChange(', 'func comboBoxSelectionDidChange(');
    assert.match(changed, /schedulePasswordSave\(val, for: username\)/);
    assert.doesNotMatch(changed, /else \{\s*savePassword\(val, for: username\)/);
    assert.match(main, /flushPendingPasswordSave\(\)/);
});

test('R1: relay Node flags and FrameReader bound heap', () => {
    assert.match(viewer, /--max-old-space-size=48/);
    const frame = between(relay, 'export const MAX_TCP_MESSAGE', '// One channel byte');
    const cap = Number(frame.match(/= (\d+) \* 1024 \* 1024/)[1]);
    assert.ok(cap <= 2, `MAX_TCP_MESSAGE ${cap} MiB is too large for the 48 MiB relay`);
    assert.match(relay, /this\.chunks\.length > 64/);
});

test('P1: display guard samples off the main thread at 0.5 s', () => {
    const monitor = between(main, 'private func monitorBuiltInDisplay()', 'private func monitorMemoryPressure()');
    assert.match(monitor, /DispatchSource\.makeTimerSource/);
    assert.match(monitor, /repeating: 0\.5/);
    assert.match(monitor, /DispatchQueue\.main\.async/);
    assert.match(monitor, /private let queue = DispatchQueue|queue: DispatchQueue/);
    assert.equal((main.match(/Timer\(timeInterval: 0\.25/g) || []).length, 0);
});

test('P6: logout agent fallback poll slowed without delaying requests', () => {
    assert.match(agent, /Timer\.scheduledTimer\(withTimeInterval: 2\.0, repeats: true\)/);
    assert.match(agent, /DispatchSource\.makeFileSystemObjectSource/);
    assert.equal((agent.match(/withTimeInterval: 0\.5/g) || []).length, 0);
    assert.equal((agent.match(/nextCheck = Date\(\)\.addingTimeInterval\(10\)/g) || []).length, 1);
});

test('P3/P5: live session commands are cached and output is bounded', () => {
    const cache = between(main, 'private final class LiveSessionCommandCache', 'nonisolated private let liveSessionCommandCache');
    assert.match(cache, /private static let ttl: TimeInterval = 1\.5/);
    const collect = between(main, 'nonisolated private func collectLiveSessionCommands(', '/// Runs a read-only diagnostic command');
    assert.match(collect, /liveSessionCommandCache\.get\(/);
    assert.match(collect, /liveSessionCommandCache\.set\(/);
    const fixed = between(main, 'nonisolated private func fixedResolutionProblem(', 'private func openViewer(');
    assert.match(fixed, /await collectLiveSessionCommands\(userID: userID, includePID: false\)/);
    assert.match(main, /private static let maxReadOnlyOutputBytes = 1024 \* 1024/);
    assert.match(main, /Timer\(timeInterval: 2\.0, repeats: true\)/);
});

test('Swift: cached live-session commands reuse results and expire on TTL', { skip: !hasSwift }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-quick-win-'));
    try {
        // Extract the pure cache class and verify its behavior under swiftc.
        const start = main.indexOf('    private final class LiveSessionCommandCache');
        const end = main.indexOf('    nonisolated private let liveSessionCommandCache', start);
        const cls = main.slice(start, end)
            .replace('private final class', 'final class')
            .replace('private struct Entry', 'struct Entry')
            .replace('private let lock', 'let lock')
            .replace('private var entry', 'var entry');
        const swift = `
import Foundation
${cls}
typealias ReadOnlyCommandResult = (status: Int32, output: String)
typealias Result = (who: ReadOnlyCommandResult?, domain: ReadOnlyCommandResult?, processTable: ReadOnlyCommandResult?)
let cache = LiveSessionCommandCache()
let first: Result = ((0, "who1"), (0, "domain1"), (0, "ps1"))
let second: Result = ((0, "who2"), (0, "domain2"), (0, "ps2"))
let t0 = Date()
cache.set(userID: 504, includePID: false, result: first, now: t0)
assert(cache.get(userID: 504, includePID: false, now: t0.addingTimeInterval(1))?.who?.output == "who1")
assert(cache.get(userID: 505, includePID: false, now: t0.addingTimeInterval(1)) == nil)
assert(cache.get(userID: 504, includePID: true, now: t0.addingTimeInterval(1)) == nil)
cache.set(userID: 504, includePID: false, result: second, now: t0.addingTimeInterval(1))
assert(cache.get(userID: 504, includePID: false, now: t0.addingTimeInterval(2))?.who?.output == "who2")
assert(cache.get(userID: 504, includePID: false, now: t0.addingTimeInterval(10)) == nil)
print("ok")
`;
        writeFileSync(join(dir, 'cache.swift'), swift);
        const compiled = spawnSync('/usr/bin/swiftc', [join(dir, 'cache.swift'), '-o', join(dir, 'cache')], { encoding: 'utf8' });
        assert.equal(compiled.status, 0, compiled.stderr);
        const run = spawnSync(join(dir, 'cache'), [], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /ok/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
