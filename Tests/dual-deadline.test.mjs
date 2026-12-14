// Offline tests for the dual-display and first-frame deadlines.
//
// The deadline/epoch methods are extracted by declaration out of
// Sources/DesktopViewer.swift, transplanted into a Foundation-only harness
// class that keeps the production property names, and driven with a
// deterministic fake clock and fake DispatchWorkItems.
//
// The fake scheduler runs a cancelled item anyway, exactly like a
// DispatchWorkItem already submitted with asyncAfter: cancel() marks the item
// but does not remove it from the queue. That is deliberate - the epoch and
// generation guards in the production code are what must reject a stale item,
// not the cancel flag.
//
// No app, display, browser, network, or live session is involved.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const SWIFTC = '/usr/bin/swiftc';

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

// Extraction is scoped to DesktopViewer itself. Auxiliary message handlers
// (for example FixedResolutionReporter) also implement
// userContentController(_:didReceive:), so searching the whole file would make
// the uniqueness check ambiguous and could silently extract the wrong method.
const viewerClassMarker = 'final class DesktopViewer';
const viewerClassStart = viewerSource.indexOf(viewerClassMarker);
assert.ok(viewerClassStart >= 0, `missing "${viewerClassMarker}" in Sources/DesktopViewer.swift`);
assert.equal(viewerSource.indexOf(viewerClassMarker, viewerClassStart + viewerClassMarker.length), -1,
              `"${viewerClassMarker}" appears more than once`);
const viewerClassEnd = matchingBrace(viewerSource, viewerSource.indexOf('{', viewerClassStart));
const viewerClassSource = viewerSource.slice(viewerClassStart, viewerClassEnd + 1);

// Finds a declaration, then brace-matches its body. Braces inside strings and
// comments are ignored, so the extraction survives message text changes.
function declaration(marker) {
    const start = viewerClassSource.indexOf(marker);
    assert.ok(start >= 0, `missing "${marker}" in Sources/DesktopViewer.swift`);
    assert.equal(viewerClassSource.indexOf(marker, start + marker.length), -1,
                 `"${marker}" appears more than once`);
    const open = viewerClassSource.indexOf('{', start);
    assert.ok(open >= 0, `missing body for "${marker}"`);
    const end = matchingBrace(viewerClassSource, open);
    return viewerClassSource.slice(start, end + 1);
}

function matchingBrace(source, open) {
    let depth = 0;
    let index = open;
    let inString = false;
    let inLineComment = false;
    let inBlockComment = false;
    while (index < source.length) {
        const character = source[index];
        const next = source[index + 1];
        if (inLineComment) {
            if (character === '\n') inLineComment = false;
            index++;
            continue;
        }
        if (inBlockComment) {
            if (character === '*' && next === '/') {
                inBlockComment = false;
                index += 2;
                continue;
            }
            index++;
            continue;
        }
        if (inString) {
            if (character === '\\') {
                index += 2;
                continue;
            }
            if (character === '"') inString = false;
            index++;
            continue;
        }
        if (character === '/' && next === '/') {
            inLineComment = true;
            index += 2;
            continue;
        }
        if (character === '/' && next === '*') {
            inBlockComment = true;
            index += 2;
            continue;
        }
        if (character === '"') {
            inString = true;
            index++;
            continue;
        }
        if (character === '{') depth++;
        if (character === '}') {
            depth--;
            if (depth === 0) return index;
        }
        index++;
    }
    throw new Error(`unbalanced braces after offset ${open}`);
}

// DispatchWorkItem/DispatchQueue become the harness scheduler; OSLog's
// privacy interpolation is not part of a plain String parameter.
function port(source) {
    const ported = source
        .replace(/DispatchWorkItem/g, 'FakeWorkItem')
        .replace(
            /DispatchQueue\.main\.asyncAfter\(deadline: \.now\(\) \+ ([\w.]+),\s*execute: (\w+)\)/g,
            'self.schedule(after: $1, execute: $2)')
        .replace(/, privacy: \.public/g, '');
    assert.ok(!/DispatchWorkItem|DispatchQueue/.test(ported),
              'every dispatch primitive must be ported to the fake scheduler');
    return ported;
}

// All methods that carry the deadline, epoch, and dual-verification state.
const DECLARATIONS = [
    'private enum ConnectionPhase',
    'private func armFirstFrameDeadline',
    'private func cancelFirstFrameDeadline',
    'private func apply(phase: ConnectionPhase',
    'private func armConnectingDeadline',
    'private func cancelConnectingDeadline',
    'private func handleDualDisplays',
    'private func dualCheckpoint',
    'private func armDualDeadline',
    'private func cancelDualDeadline',
    'private func resetDualVerification',
    'private var dualTimeoutMessage',
    'private func refreshDualSubtitle',
    'private func dualSubtitle',
    'func userContentController(_ userContentController: WKUserContentController',
];

const extracted = DECLARATIONS.map((marker) => port(declaration(marker))).join('\n\n');

// ---------------------------------------------------------------------------
// Swift harness
// ---------------------------------------------------------------------------

const harnessSource = `import Foundation

// Minimal stand-ins for the WebKit message plumbing used by the production
// method signature. The harness never loads a page.
final class WKUserContentController {}

final class WKFrameInfo {
    var isMainFrame = true
}

final class WKScriptMessage {
    var frameInfo = WKFrameInfo()
    var name = ""
    var body: Any = [:]
}

final class FakeWindow {
    var subtitle = ""
}

final class StubLogger {
    func notice(_ message: String) {}
    func debug(_ message: String) {}
    func error(_ message: String) {}
}

/// A DispatchWorkItem stand-in. Like the real one, cancel() only marks the
/// item; a queued item still runs and the deadlines' own guards must reject it.
final class FakeWorkItem {
    private let body: () -> Void
    private(set) var isCancelled = false

    init(_ body: @escaping () -> Void) {
        self.body = body
    }

    func cancel() {
        isCancelled = true
    }

    func perform() {
        body()
    }
}

/// Deterministic main-queue clock. Items run in submission order at their
/// deadline whether or not they were cancelled, matching asyncAfter.
final class FakeScheduler {
    private struct Entry {
        let fireAt: TimeInterval
        let sequence: Int
        let item: FakeWorkItem
    }

    private var entries: [Entry] = []
    private var sequence = 0
    private(set) var now: TimeInterval = 0

    var pendingCount: Int { entries.count }

    func schedule(after delay: TimeInterval, execute item: FakeWorkItem) {
        sequence += 1
        entries.append(Entry(fireAt: now + delay, sequence: sequence, item: item))
    }

    func advance(by delta: TimeInterval) {
        let target = now + delta
        while true {
            var nextIndex: Int?
            for (index, entry) in entries.enumerated() where entry.fireAt <= target {
                guard let current = nextIndex else {
                    nextIndex = index
                    continue
                }
                let other = entries[current]
                if (entry.fireAt, entry.sequence) < (other.fireAt, other.sequence) {
                    nextIndex = index
                }
            }
            guard let index = nextIndex else { break }
            let entry = entries.remove(at: index)
            now = entry.fireAt
            entry.item.perform()
        }
        now = target
    }
}

final class ViewerHarness {
    // Production constants, same names and values as DesktopViewer.
    static let messageName = "framebuffer"
    static let dualMessageName = "dualDisplays"
    static let firstFrameTimeout: TimeInterval = 20
    static let firstFrameRecheckDelay: TimeInterval = 0.5
    static let connectingTimeout: TimeInterval = 20
    static let dualDisplayTimeout: TimeInterval = 20

    let scheduler = FakeScheduler()
    let window = FakeWindow()
    let logger = StubLogger()
    var aborts: [(time: TimeInterval, diagnostic: String, message: String)] = []

    // Production state, same names. The runner reads the non-private ones.
    var stopped = false
    var failureReported = false
    var firstFrameDeadline: FakeWorkItem?
    var firstFrameRecheck: FakeWorkItem?
    var connectingDeadline: FakeWorkItem?
    private var connectionPhase: ConnectionPhase = .disconnected
    private var waitingForUser = false
    var connectionEpoch = 0
    var connectionUp = false
    var frameSeen = false
    var dualMode = false
    var dualVerified = false
    var dualDeadline: FakeWorkItem?
    var dualRecheck: FakeWorkItem?
    var dualDeadlineGeneration = 0
    var remotePixelSize: (width: Int, height: Int)?

    func schedule(after delay: TimeInterval, execute item: FakeWorkItem) {
        scheduler.schedule(after: delay, execute: item)
    }

    /// Mirrors abort(): report once, then stop()'s deadline teardown.
    func abort(_ diagnostic: String, message: String) {
        guard !stopped, !failureReported else { return }
        failureReported = true
        aborts.append((time: scheduler.now, diagnostic: diagnostic, message: message))
        stopped = true
        cancelFirstFrameDeadline()
        cancelConnectingDeadline()
        cancelDualDeadline()
    }

    func deliver(connected: Bool, frame: Bool, width: Int, height: Int,
                 phase: String, dialog: Bool) {
        let message = WKScriptMessage()
        message.name = Self.messageName
        message.body = ["connected": connected, "frame": frame, "width": width,
                        "height": height, "phase": phase, "dialog": dialog]
        userContentController(WKUserContentController(), didReceive: message)
    }

    func deliverReport(valid: Bool, count: Int) {
        handleDualDisplays(["valid": valid, "count": count] as [String: Any])
    }

    private func refreshSessionProgress() {} // AppKit is covered by session-progress.test.mjs
    func openDialog() { apply(phase: .connected, dialog: true) }
    func closeDialog() { apply(phase: .connected, dialog: false) }

    /// Runs one comma-separated scenario, then prints the recorded failures and
    /// the final state. Inside the class so the production methods keep their
    /// real \`private\` access level.
    func run(script: String) {
        for raw in script.split(separator: ",") {
            let parts = raw.split(separator: ":", omittingEmptySubsequences: false)
                .map(String.init)
            guard let command = parts.first else { continue }
            switch command {
            case "single":
                dualMode = false
            case "dual":
                dualMode = true
            case "connect":
                deliver(connected: true, frame: false, width: 1920, height: 1080,
                        phase: "connected", dialog: false)
            case "connect-frame":
                deliver(connected: true, frame: true, width: 1280, height: 800,
                        phase: "connected", dialog: false)
            case "connect-zero":
                deliver(connected: true, frame: true, width: 0, height: 0,
                        phase: "connected", dialog: false)
            case "frame":
                deliver(connected: true, frame: true, width: 1280, height: 800,
                        phase: "connected", dialog: false)
            case "disconnect":
                deliver(connected: false, frame: false, width: 0, height: 0,
                        phase: "disconnected", dialog: false)
            case "dialog-open":
                openDialog()
            case "dialog-close":
                closeDialog()
            case "report":
                deliverReport(valid: parts.count > 1 && parts[1] == "true",
                              count: parts.count > 2 ? Int(parts[2]) ?? 0 : 0)
            case "advance":
                scheduler.advance(by: parts.count > 1 ? Double(parts[1]) ?? 0 : 0)
            case "stop":
                // Same order as stop(): freeze first, then cancel.
                stopped = true
                cancelFirstFrameDeadline()
                cancelConnectingDeadline()
                cancelDualDeadline()
            default:
                FileHandle.standardError.write(Data(("unknown command: " + command + "\\n").utf8))
                exit(64)
            }
        }
        for abort in aborts {
            print("abort@" + String(format: "%.1f", abort.time) + "|" + abort.diagnostic
                  + "|" + abort.message)
        }
        print("state:stopped=" + (stopped ? "1" : "0")
              + ",connectionUp=" + (connectionUp ? "1" : "0")
              + ",frameSeen=" + (frameSeen ? "1" : "0")
              + ",dualVerified=" + (dualVerified ? "1" : "0")
              + ",epoch=" + String(connectionEpoch)
              + ",generation=" + String(dualDeadlineGeneration)
              + ",pending=" + String(scheduler.pendingCount))
    }

${extracted}
}

@main
struct Runner {
    static func main() {
        ViewerHarness().run(script: CommandLine.arguments.dropFirst().first ?? "")
    }
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-dual-deadline-'));
    const sourcePath = path.join(temporaryDirectory, 'DeadlineHarness.swift');
    harness = path.join(temporaryDirectory, 'dual-deadline-harness');
    fs.writeFileSync(sourcePath, harnessSource);
    const compiled = spawnSync(
        SWIFTC, ['-D', 'RMACDP_EXPERIMENTAL', '-parse-as-library', sourcePath, '-o', harness],
        { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `swiftc failed:\n${compiled.stderr}`);
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

// Runs one comma-separated scenario and returns the recorded failures and the
// final harness state.
function run(script) {
    const result = spawnSync(harness, [script], { encoding: 'utf8' });
    assert.equal(result.status, 0, `harness failed for "${script}":\n${result.stderr}`);
    const lines = result.stdout.trim().split('\n');
    const aborts = lines.filter((line) => line.startsWith('abort@')).map((line) => {
        const [time, diagnostic, ...message] = line.slice('abort@'.length).split('|');
        return { time: Number(time), diagnostic, message: message.join('|') };
    });
    const stateLine = lines.find((line) => line.startsWith('state:'));
    const state = Object.fromEntries(
        stateLine.slice('state:'.length).split(',').map((pair) => pair.split('=')));
    return { aborts, state };
}

function expectNoAbort(script) {
    const { aborts, state } = run(script);
    assert.deepEqual(aborts, [], `unexpected failure for "${script}"`);
    return state;
}

// ---------------------------------------------------------------------------
// Displays reported and first frame
// ---------------------------------------------------------------------------

test('zero or one display report never verifies the second display', () => {
    for (const script of [
        'dual,connect-frame,report:true:0,advance:20.5',
        'dual,connect-frame,report:true:1,advance:20.5',
        'dual,connect-frame,report:false:2,advance:20.5',
    ]) {
        const { aborts, state } = run(script);
        assert.equal(state.dualVerified, '0', script);
        assert.equal(aborts.length, 1, script);
        assert.equal(aborts[0].diagnostic, 'dual-display-timeout', script);
        assert.equal(aborts[0].time, 20.5, script);
        assert.match(aborts[0].message, /second display was not detected/, script);
    }
});

test('a connected session with no frame times out on the first-frame deadline', () => {
    const { aborts } = run('single,connect,advance:20.5');
    assert.deepEqual(aborts, [{
        time: 20.5,
        diagnostic: 'first-frame-timeout',
        message: 'The remote desktop connected but no picture arrived.',
    }]);
});

test('a zero-size frame cannot prove a picture', () => {
    const { aborts } = run('single,connect-zero,advance:20.5');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].diagnostic, 'first-frame-timeout');
    assert.equal(aborts[0].time, 20.5);
});

test('a real frame cancels the first-frame deadline', () => {
    const state = expectNoAbort('single,connect-frame,advance:60');
    assert.equal(state.frameSeen, '1');
});

test('the first-frame deadline is not satisfied by a dual report', () => {
    const { aborts } = run('dual,connect,report:true:2,advance:20.5');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].diagnostic, 'first-frame-timeout');
});

test('the dual deadline is not satisfied by a frame', () => {
    const { aborts } = run('dual,connect-frame,advance:20.5');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].diagnostic, 'dual-display-timeout');
});

test('both proofs missing fails on the first-frame deadline', () => {
    const { aborts } = run('dual,connect,advance:20.5');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].diagnostic, 'first-frame-timeout');
});

// ---------------------------------------------------------------------------
// Both positive proofs, in either order
// ---------------------------------------------------------------------------

test('frame then report verifies the dual display', () => {
    const state = expectNoAbort('dual,connect-frame,report:true:2,advance:60');
    assert.equal(state.dualVerified, '1');
    assert.equal(state.frameSeen, '1');
});

test('report then frame verifies the dual display', () => {
    const state = expectNoAbort('dual,connect,report:true:2,frame,advance:60');
    assert.equal(state.dualVerified, '1');
    assert.equal(state.frameSeen, '1');
});

test('a report that races the connected message is kept for it', () => {
    const state = expectNoAbort('dual,report:true:2,connect-frame,advance:60');
    assert.equal(state.dualVerified, '1');
});

// ---------------------------------------------------------------------------
// Late proof during the recheck window
// ---------------------------------------------------------------------------

test('a late valid report during the dual recheck still verifies', () => {
    const state = expectNoAbort('dual,connect-frame,advance:20,report:true:2,advance:1');
    assert.equal(state.dualVerified, '1');
});

test('a late frame during the dual recheck still verifies', () => {
    const state = expectNoAbort('dual,connect,report:true:2,advance:20,frame,advance:1');
    assert.equal(state.frameSeen, '1');
    assert.equal(state.dualVerified, '1');
});

// ---------------------------------------------------------------------------
// Stale epoch and generation
// ---------------------------------------------------------------------------

test('a dialog change makes the old deadline judge the new epoch', () => {
    // The 20s deadline armed at t=0 fires at t=20 with a stale epoch. It must
    // re-arm for the new epoch (t=40) instead of failing at t=20.5.
    const { aborts } = run('dual,connect-frame,advance:10,dialog-open,advance:30.5');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].time, 40.5);
    assert.equal(aborts[0].diagnostic, 'dual-display-timeout');
});

test('a report after the dialog change verifies the new epoch', () => {
    const state = expectNoAbort(
        'dual,connect-frame,advance:10,dialog-open,advance:10.5,report:true:2,advance:60');
    assert.equal(state.dualVerified, '1');
});

test('a superseded deadline cannot abort a re-verified session', () => {
    const state = expectNoAbort(
        'dual,connect-frame,report:true:2,report:true:1,report:true:2,advance:60');
    assert.equal(state.dualVerified, '1');
});

test('reconnect starts a new epoch so the old deadline cannot fail it', () => {
    const { aborts } = run('dual,connect-frame,advance:10,disconnect,connect-frame,advance:60');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].time, 30.5, 'the deadline from before the reconnect must be inert');
    assert.equal(aborts[0].diagnostic, 'dual-display-timeout');
});

test('a disconnect requires both proofs again', () => {
    const { aborts } = run(
        'dual,connect-frame,report:true:2,disconnect,connect-frame,advance:60');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].time, 20.5);
    assert.equal(aborts[0].diagnostic, 'dual-display-timeout');
});

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

test('teardown silences armed deadlines', () => {
    const { aborts, state } = run('dual,connect,advance:19,stop,advance:60');
    assert.deepEqual(aborts, []);
    assert.equal(state.stopped, '1');
});

test('teardown silences rechecks already queued', () => {
    // At t=20 both deadlines have fired and queued their 0.5s rechecks.
    const { aborts } = run('dual,connect,advance:20,stop,advance:1');
    assert.deepEqual(aborts, []);
});

// ---------------------------------------------------------------------------
// Verified then lost
// ---------------------------------------------------------------------------

test('losing a verified display arms a fresh deadline and fails', () => {
    const { aborts } = run('dual,connect-frame,report:true:2,report:true:1,advance:20.5');
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].diagnostic, 'dual-display-timeout');
    assert.match(aborts[0].message, /second display was not detected/);
});

test('regaining the lost display before the fresh deadline avoids failure', () => {
    const state = expectNoAbort(
        'dual,connect-frame,report:true:2,report:true:1,advance:10,report:true:2,advance:60');
    assert.equal(state.dualVerified, '1');
});
