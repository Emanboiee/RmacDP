// Offline tests for 24/7 crash hardening and occlusion/memory hibernation.
//
// The pure policy blocks are extracted from Sources/*.swift and compiled with
// swiftc into small command-line harnesses; source wiring assertions check the
// production call sites. The runReadOnlyCommand deadline is proven by compiling
// the real function body against a minimal Foundation harness and driving it
// with a silent child. No app is built or launched, no WindowServer API is
// called, and no live session is touched.
//
// Coverage:
//   * srcUID bounds check (negative, > UInt32.max, valid 0 / 501 / 504);
//   * stderr EOF clears readabilityHandler before returning;
//   * runReadOnlyCommand wall-clock deadline kills a silent child and returns nil;
//   * WebContentRecoveryPolicy (1st crash recovers, 2nd aborts, healthy dwell
//     reset, stale generation / stopped / dead relay / unestablished refused);
//   * memory-warning hibernation trigger plus 60 s dwell guard;
//   * occlusion video pause -> 30 s hibernate debounce + visible resume/cancel.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const mainSource = fs.readFileSync(path.join(root, 'Sources/main.swift'), 'utf8');
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const readmeSource = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const SWIFTC = '/usr/bin/swiftc';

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

function compileAndRun(dir, name, swiftSource, args = []) {
    const sourcePath = path.join(dir, `${name}.swift`);
    const binary = path.join(dir, name);
    fs.writeFileSync(sourcePath, swiftSource);
    const compiled = spawnSync(SWIFTC, [sourcePath, '-o', binary], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `swiftc ${name} failed:\n${compiled.stderr}`);
    const run = spawnSync(binary, args, { encoding: 'utf8', timeout: 15_000 });
    assert.equal(run.status, 0, `${name} failed:\n${run.stdout}\n${run.stderr}`);
    return run.stdout.trim();
}

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-24x7-'));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------
// Swift harnesses for the pure policies and the real timeout loop

const uidHarness = `
import Foundation

private final class ForeignInputShield {
${between(mainSource, '    /// CGEventSourceUserID is an Int64', '    func reset(uid: uid_t) {')}
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let raw = Int64(arguments[0]) else { exit(64) }
if let uid = ForeignInputShield.validSourceUID(raw) {
    print("valid:\\(uid)")
} else {
    print("rejected")
}
`;

const recoveryHarness = `
import Foundation

${markedBlock(viewerSource, 'web-content-recovery-policy')}

let arguments = Array(CommandLine.arguments.dropFirst())
guard arguments.count >= 2 else { exit(64) }
let base = Date(timeIntervalSinceReferenceDate: 1_000_000)
func at(_ offset: TimeInterval) -> Date { base.addingTimeInterval(offset) }

var policy = WebContentRecoveryPolicy()
let generation = Int(arguments[0])!
policy.observeConnection(generation: generation, now: base)
for command in arguments.dropFirst() {
    let parts = command.split(separator: ":").map(String.init)
    switch parts[0] {
    case "connect":
        policy.observeConnection(generation: Int(parts[1])!,
                                 now: at(TimeInterval(parts[2])!))
    case "rebuild":
        policy.observeRecoveryRebuild(generation: Int(parts[1])!)
    case "crash":
        let decision = policy.decide(
            generation: Int(parts[1])!, now: at(TimeInterval(parts[2])!),
            stopped: parts[3] == "true", relayAlive: parts[4] == "true",
            connectionEstablished: parts[5] == "true")
        print(decision ? "recover" : "abort")
    case "healthy":
        policy.observeConnection(generation: generation,
                                 now: at(TimeInterval(parts[1])!))
    default:
        exit(64)
    }
}
`;

const memoryHarness = `
import Foundation

${markedBlock(viewerSource, 'memory-warning-policy')}

let arguments = Array(CommandLine.arguments.dropFirst())
let base = Date(timeIntervalSinceReferenceDate: 1_000_000)
var policy = MemoryWarningPolicy()
for command in arguments {
    let parts = command.split(separator: ":").map(String.init)
    let now = base.addingTimeInterval(TimeInterval(parts[1])!)
    if parts[0] == "warning" {
        print(policy.shouldHibernate(now: now, hasViewers: parts[2] == "true")
              ? "hibernate" : "skip")
    } else {
        exit(64)
    }
}
`;

const occlusionHarness = `
import Foundation

${markedBlock(viewerSource, 'occlusion-hibernation-policy')}

let arguments = Array(CommandLine.arguments.dropFirst())
let base = Date(timeIntervalSinceReferenceDate: 1_000_000)
var policy = OcclusionHibernationPolicy()
for command in arguments {
    let parts = command.split(separator: ":").map(String.init)
    let now = base.addingTimeInterval(TimeInterval(parts[1])!)
    switch parts[0] {
    case "occluded":
        let pausedNow = policy.observe(occluded: true, at: now)
        print("pause:\\(pausedNow) hibernate:\\(policy.shouldHibernate(at: now))")
    case "check":
        print("hibernate:\\(policy.shouldHibernate(at: now))")
    case "visible":
        let pausedBefore = policy.paused
        policy.observe(occluded: false, at: now)
        print("wasPaused:\\(pausedBefore) hibernate:\\(policy.shouldHibernate(at: now))")
    case "hide":
        let pausedNow = policy.observe(occluded: true, at: now)
        policy.reset()
        print("paused:\\(pausedNow) hibernate:\\(policy.shouldHibernate(at: now))")
    default:
        exit(64)
    }
}
`;

// ---------------------------------------------------------------------------
// 1. srcUID bounds check

test('srcUID bounds check rejects out-of-range Int64 values and keeps valid uids', () => {
    const helper = between(mainSource, '    /// CGEventSourceUserID is an Int64', '    func reset(uid: uid_t) {');
    assert.match(helper, /static func validSourceUID\(_ sourceUID: Int64\) -> uid_t\?/);
    assert.match(helper, /sourceUID >= 0, sourceUID <= Int64\(UInt32\.max\)/);

    const callback = between(mainSource, 'let srcPID = event.getIntegerValueField', 'if shield.handleFocusedViewerShortcut');
    assert.match(callback, /if ForeignInputShield\.shouldDrop\([\s\S]*?guard let uid = ForeignInputShield\.validSourceUID\(srcUID\) else \{\s*return nil\s*\}/);
    assert.doesNotMatch(callback, /uid_t\(srcUID\)/);

    withTempDir((dir) => {
        for (const [value, expected] of [
            ['-2', 'rejected'],
            ['-1', 'rejected'],
            ['-501', 'rejected'],
            ['4294967296', 'rejected'],
            ['9223372036854775807', 'rejected'],
            ['0', 'valid:0'],
            ['501', 'valid:501'],
            ['504', 'valid:504'],
            ['4294967295', 'valid:4294967295'],
        ]) {
            assert.equal(compileAndRun(dir, 'uid', uidHarness, [value]), expected,
                `validSourceUID(${value})`);
        }
    });
});

// ---------------------------------------------------------------------------
// 2. Stderr EOF handler

test('stderr EOF clears readabilityHandler to avoid a 100% CPU spin', () => {
    const handler = between(viewerSource,
        'errorOutput.fileHandleForReading.readabilityHandler = {',
        'process.terminationHandler =');
    assert.match(handler, /let data = handle\.availableData/);
    assert.match(handler, /if data\.isEmpty \{\s*handle\.readabilityHandler = nil\s*return\s*\}/);
    assert.match(handler, /let count = data\.count/);
    assert.doesNotMatch(handler, /let count = handle\.availableData\.count/);

    // The stdout handler already cleared itself on empty read; keep that guard.
    const stdoutHandler = between(viewerSource,
        'output.fileHandleForReading.readabilityHandler = {',
        '// Drain stderr');
    assert.match(stdoutHandler, /data\.isEmpty \|\| self\.response\.count > Self\.maxResponseBytes/);
    assert.match(stdoutHandler, /self\.output\.fileHandleForReading\.readabilityHandler = nil/);
});

// ---------------------------------------------------------------------------
// 3. runReadOnlyCommand wall-clock deadline

test('runReadOnlyCommand wall-clock deadline kills a silent sleeping child promptly', () => {
    const signature = 'nonisolated private static func runReadOnlyCommand(';
    const body = between(mainSource, signature, '    /// Reads SCDynamicStore');
    assert.match(body, /timeout: TimeInterval = readOnlyCommandTimeout/);
    assert.match(body, /readGroup\.wait\(timeout: \.now\(\) \+ max\(0\.05, timeout\)\)/);
    assert.match(body, /process\.terminate\(\)/);
    assert.match(body, /kill\(process\.processIdentifier, SIGKILL\)/);
    assert.match(body, /if timedOut \{[\s\S]*?readGroup\.wait\(\)[\s\S]*?return nil/);
    assert.match(mainSource, /readOnlyCommandTimeout: TimeInterval = 10/);
    assert.match(mainSource, /readOnlyCommandKillGrace: TimeInterval =/);
    assert.match(mainSource, /maxReadOnlyOutputBytes = 1024 \* 1024/);

    withTempDir((dir) => {
        const harness = `
import Foundation

private let readOnlyCommandTimeout: TimeInterval = 10

final class CommandRunner {
    static let maxReadOnlyOutputBytes = 1024 * 1024
    static let readOnlyCommandKillGrace: TimeInterval = 1.5
    static var result: (status: Int32, output: String)? = nil
    static var elapsed: TimeInterval = 0
${body.replace('nonisolated private static func runReadOnlyCommand', 'static func runReadOnlyCommand')}
}

let arguments = Array(CommandLine.arguments.dropFirst())
let path = arguments[0]
let args = Array(arguments.dropFirst())
let timeoutString = ProcessInfo.processInfo.environment["RMACDP_TEST_TIMEOUT"]
let timeout = timeoutString.flatMap(TimeInterval.init)
let start = Date()
CommandRunner.result = CommandRunner.runReadOnlyCommand(path, args, timeout: timeout ?? 10)
CommandRunner.elapsed = Date().timeIntervalSince(start)
if CommandRunner.result == nil {
    print("nil \\\(CommandRunner.elapsed)")
} else {
    let status = CommandRunner.result!.status
    let output = CommandRunner.result!.output.trimmingCharacters(in: .whitespacesAndNewlines)
    print("ok \\\(status) \\\(output) \\\(CommandRunner.elapsed)")
}
`;
        const sourcePath = path.join(dir, 'CommandRunner.swift');
        const binary = path.join(dir, 'command-runner');
        fs.writeFileSync(sourcePath, harness);
        const compiled = spawnSync(SWIFTC, [sourcePath, '-o', binary], { encoding: 'utf8' });
        assert.equal(compiled.status, 0, `CommandRunner swiftc failed:\n${compiled.stderr}`);

        const silent = spawnSync(binary, ['/bin/sleep', '30'],
            { encoding: 'utf8', timeout: 10_000, env: { ...process.env, RMACDP_TEST_TIMEOUT: '0.4' } });
        assert.equal(silent.signal, null, `silent child harness crashed: ${silent.signal}`);
        assert.equal(silent.status, 0, silent.stderr);
        const [outcome, elapsedText] = silent.stdout.trim().split(' ');
        assert.equal(outcome, 'nil', 'a silent wedged child must return nil on timeout');
        assert.ok(Number(elapsedText) < 3, `timeout took too long: ${elapsedText}s`);

        const fast = spawnSync(binary, ['/bin/echo', 'hello'],
            { encoding: 'utf8', timeout: 10_000, env: { ...process.env, RMACDP_TEST_TIMEOUT: '3' } });
        assert.equal(fast.status, 0, fast.stderr);
        assert.match(fast.stdout, /^ok 0 hello /);

        const loud = spawnSync(binary, ['/bin/sh', '-c', 'yes abcdefghij'],
            { encoding: 'utf8', timeout: 10_000, env: { ...process.env, RMACDP_TEST_TIMEOUT: '3' } });
        assert.equal(loud.status, 0, loud.stderr);
        assert.match(loud.stdout.slice(0, 80), /^ok (13|15|9) /, 'output cap must terminate the child');
    });
});

// ---------------------------------------------------------------------------
// 4. WebContentRecoveryPolicy

test('WebContentRecoveryPolicy allows one recovery, aborts on second, resets after dwell', () => {
    const block = markedBlock(viewerSource, 'web-content-recovery-policy');
    assert.match(block, /static let healthyDwell: TimeInterval = 300/);
    assert.match(viewerSource, /webViewWebContentProcessDidTerminate\(_\s*webView: WKWebView\)/);

    withTempDir((dir) => {
        const run = (generation, ...commands) =>
            compileAndRun(dir, 'recovery', recoveryHarness, [String(generation), ...commands]);

        // First crash recovers, second inside the budget aborts.
        assert.equal(
            run(1,
                'crash:1:10:false:true:true',
                'crash:1:20:false:true:true'),
            'recover\nabort');

        // Healthy dwell of 300 s clears the budget.
        assert.equal(
            run(1,
                'crash:1:10:false:true:true',
                'crash:1:310:false:true:true',
                'crash:1:320:false:true:true'),
            'recover\nrecover\nabort');

        // A recovery rebuild advances the generation without clearing the
        // attempt budget, so a second crash inside the dwell still aborts.
        assert.equal(
            run(1,
                'crash:1:10:false:true:true',
                'rebuild:2',
                'crash:2:20:false:true:true'),
            'recover\nabort');

        // A new connection generation resets the budget.
        assert.equal(
            run(1,
                'crash:1:10:false:true:true',
                'connect:2:20',
                'crash:2:30:false:true:true'),
            'recover\nrecover');

        // Stale generation, stopped viewer, dead relay and unestablished
        // connection never recover.
        assert.equal(
            run(1,
                'crash:2:10:false:true:true',
                'crash:1:20:true:true:true',
                'crash:1:30:false:false:true',
                'crash:1:40:false:true:false'),
            'abort\nabort\nabort\nabort');
    });

    const handler = between(viewerSource,
        'func webViewWebContentProcessDidTerminate(',
        'func webView(_ webView: WKWebView, didFailProvisionalNavigation');
    assert.match(handler, /webContentRecovery\.decide\(generation: generation/);
    assert.match(handler, /pendingRecoveryRebuild = true/);
    assert.match(handler, /abort\("web-content-terminated"/);
    assert.match(handler, /recreateWebViewAndReconnect\(port: port, token: token\)/);
    assert.doesNotMatch(handler, /ardResolution/);
    assert.doesNotMatch(viewerSource, /recreateWebViewAndReconnect[\s\S]{0,3000}ardResolution/);
    assert.match(viewerSource, /viewerGeneration \+= 1/);
});

// ---------------------------------------------------------------------------
// 5. Memory-pressure .warning hibernation + 60 s dwell

test('memory-warning hibernates live viewers with a 60 s dwell guard', () => {
    const policy = markedBlock(viewerSource, 'memory-warning-policy');
    assert.match(policy, /static let dwell: TimeInterval = 60/);
    withTempDir((dir) => {
        assert.equal(
            compileAndRun(dir, 'memory', memoryHarness, [
                'warning:0:true',    // first warning hibernates
                'warning:10:true',   // inside dwell -> skip
                'warning:59:true',   // just inside dwell -> skip
                'warning:60:true',   // at dwell -> hibernate
                'warning:120:false', // no viewers -> skip
            ]),
            'hibernate\nskip\nskip\nhibernate\nskip');
    });

    const mainHandler = between(mainSource, 'private func handleMemoryPressure(', 'private func handleMemoryPressureWarning()');
    assert.match(mainHandler, /event\.contains\(\.critical\)/);
    assert.match(mainHandler, /disconnectViewers\(loggingOut: false\)/);
    assert.match(mainHandler, /handleMemoryPressureWarning\(\)/);
    const warningHandler = between(mainSource, 'private func handleMemoryPressureWarning()', '@objc private func reconnectViewer()');
    assert.match(warningHandler, /hibernateForMemoryPressure\(\)/);
    assert.match(mainSource, /memoryWarningHibernateDwell: TimeInterval = 60/);
    assert.match(mainSource, /if canHibernate \{[\s\S]*?hibernateForMemoryPressure\(\)/);
    assert.match(mainSource, /if hibernated > 0 \{ lastMemoryWarningHibernate = now \}/);

    const viewerMethod = between(viewerSource, 'func hibernateForMemoryPressure()', '/// Schedules the covered-window');
    assert.match(viewerMethod, /beginAutomaticHibernation\(\)/);
    assert.match(viewerMethod, /guard !stopped, connectionUp, !webViewHibernated/);
    const automatic = between(viewerSource, 'private func beginAutomaticHibernation()', '/// Invokes a private single-BOOL');
    assert.match(automatic, /__rmacdpSetVideoPaused/);
    assert.match(automatic, /hibernateWebViewIfPossible\(generation: generation\)/);
    assert.match(viewerSource, /relayControlRequest\(path: "\/__rmacdp\/hibernate"/);
});

// ---------------------------------------------------------------------------
// 6. Occlusion pause -> 30 s hibernate debounce + visible resume/cancel

test('occlusion pauses video, debounces 30 s to hibernation, and resumes on visible', () => {
    const policy = markedBlock(viewerSource, 'occlusion-hibernation-policy');
    assert.match(policy, /static let hibernateDebounce: TimeInterval = 30/);
    withTempDir((dir) => {
        assert.equal(
            compileAndRun(dir, 'occlusion', occlusionHarness, [
                'occluded:0',      // first occluded tick pauses video
                'check:10',        // not yet
                'check:29',        // still inside debounce
                'check:30',        // 30 s -> hibernate
                'visible:31',      // resume/cancel
                'check:100',       // no hibernation after visible
            ]),
            'pause:true hibernate:false\n' +
            'hibernate:false\n' +
            'hibernate:false\n' +
            'hibernate:true\n' +
            'wasPaused:true hibernate:false\n' +
            'hibernate:false');

        assert.equal(
            compileAndRun(dir, 'occlusion', occlusionHarness, [
                'occluded:0',
                'visible:5',       // cancel before debounce
                'check:100',
            ]),
            'pause:true hibernate:false\n' +
            'wasPaused:true hibernate:false\n' +
            'hibernate:false');
    });

    const occlusion = between(viewerSource, 'func windowDidChangeOcclusionState(', 'private func installLocalActivityMonitor()');
    assert.match(occlusion, /!window\.occlusionState\.contains\(\.visible\)/);
    assert.match(occlusion, /occlusionPolicy\.observe\(occluded: true/);
    assert.match(occlusion, /setPageVideoPaused\(true\)/);
    assert.match(occlusion, /armOcclusionHibernateDebounce\(\)/);
    assert.match(occlusion, /cancelOcclusionDebounce\(\)/);
    assert.match(occlusion, /setPageVideoPaused\(false\)/);
    assert.match(occlusion, /wakeFromHibernation\(\)/);

    const debounce = between(viewerSource, 'private func armOcclusionHibernateDebounce()', 'private func cancelOcclusionDebounce()');
    assert.match(debounce, /OcclusionHibernationPolicy\.hibernateDebounce/);
    assert.match(debounce, /occlusionPolicy\.shouldHibernate\(at: Date\(\)\)/);
    assert.match(debounce, /beginAutomaticHibernation\(\)/);

    const hide = between(viewerSource, 'func hideViewer()', '/// Invokes a private single-BOOL WebKit setter');
    assert.match(hide, /window\.orderOut\(nil\)/);
    assert.match(hide, /setPageVideoPaused\(true\)/);
    assert.match(hide, /beginAutomaticHibernation\(\)/);
    assert.match(hide, /armOcclusionHibernateDebounce\(\)/);
    assert.match(viewerSource, /cancelOcclusionDebounce\(\)[\s\S]*?occlusionPolicy\.reset\(\)/);
});

// ---------------------------------------------------------------------------
// 7. keepAwake default, display guard safety, and README 24/7 guidance

test('keepAwake defaults on, display guard stays intact, and README documents 24/7 setup', () => {
    assert.match(mainSource, /defaults\.object\(forKey: "keepAwake"\) as\? Bool \?\? true/);
    assert.match(mainSource, /options: \.idleSystemSleepDisabled/);
    assert.match(mainSource, /UserDefaults\.standard\.object\(forKey: "logOutOnClose"\) as\? Bool \?\? true/);
    assert.match(mainSource, /BuiltInDisplayGuard\.shouldMonitor/);
    assert.match(mainSource, /builtInDisplayGuard\.observe\(state, isOffConsole: offConsole\)/);
    assert.match(mainSource, /self\.disconnectViewers\(loggingOut: false\)/);

    assert.match(readmeSource, /## 24\/7 unattended sessions/);
    assert.match(readmeSource, /Turn \*\*Log the account out when the viewer closes\*\* \*\*off\*\*/);
    assert.match(readmeSource, /Prevent idle sleep while RmacDP is open/);
    assert.match(readmeSource, /restart the Mac/);
    assert.match(readmeSource, /built-in display guard stays active/);
});
