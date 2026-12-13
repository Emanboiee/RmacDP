// Offline transition tests for the experimental dual-display failure guard.
//
// The pure guard lives in Sources/main.swift inside #if RMACDP_EXPERIMENTAL,
// marked with BEGIN/END dual-guard-core. This test extracts that block,
// compiles it with a generated Swift harness, and runs the result. No app is
// launched, no display API is touched, and no system setting is changed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN_SWIFT = path.join(HERE, '..', 'Sources', 'main.swift');
const SWIFTC = '/usr/bin/swiftc';
const BEGIN = '// BEGIN dual-guard-core';
const END = '// END dual-guard-core';
const STATE_BEGIN = '// BEGIN display-guard-core';
const STATE_END = '// END display-guard-core';

function mainSource() {
    return readFileSync(MAIN_SWIFT, 'utf8');
}

function markedBlock(begin, end) {
    const source = mainSource();
    const start = source.indexOf(begin);
    const stop = source.indexOf(end);
    assert.ok(start >= 0, 'missing ' + begin + ' in Sources/main.swift');
    assert.ok(stop > start, 'unterminated ' + begin + ' in Sources/main.swift');
    assert.equal(source.indexOf(begin, start + 1), -1,
        'more than one ' + begin + ' block in Sources/main.swift');
    return source.slice(start, stop + end.length);
}

function coreSource() {
    return markedBlock(BEGIN, END);
}

// BuiltInDisplayState is the shared reading type from the base guard core.
function stateSource() {
    return markedBlock(STATE_BEGIN, STATE_END);
}

test('dual guard core is experimental-only', () => {
    const source = mainSource();
    const start = source.indexOf(BEGIN);
    assert.ok(start >= 0, 'missing dual-guard core in Sources/main.swift');
    assert.ok(source.lastIndexOf('#if RMACDP_EXPERIMENTAL', start)
        > source.lastIndexOf('#endif', start),
    'dual guard core must stay inside #if RMACDP_EXPERIMENTAL');
    assert.match(coreSource(), /struct DualDisplayFailureGuard/);
});

test('dual guard transitions', (t) => {
    if (!existsSync(SWIFTC)) {
        t.skip('swiftc is not installed');
        return;
    }
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rmacdp-dual-guard-'));
    try {
        writeFileSync(path.join(dir, 'Core.swift'), stateSource() + '\n' + coreSource());
        writeFileSync(path.join(dir, 'Harness.swift'), HARNESS);
        const binary = path.join(dir, 'dual-guard-tests');
        execFileSync(SWIFTC,
            ['-parse-as-library', 'Core.swift', 'Harness.swift', '-o', binary],
            { cwd: dir, stdio: 'pipe' });
        let output;
        try {
            output = execFileSync(binary, { encoding: 'utf8' });
        } catch (error) {
            assert.fail(String(error.stdout ?? error.message));
        }
        assert.match(output, /dual-guard transitions: \d+ checks passed/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

const HARNESS = `import Darwin

private var passed = 0
private var failures: [String] = []

private func check(_ condition: Bool, _ label: String) {
    if condition {
        passed += 1
    } else {
        failures.append(label)
    }
}

private func failed(_ guardState: inout DualDisplayFailureGuard) -> DualDisplayGuardAction {
    guardState.observe(.enumerationFailed, isOffConsole: false, hasDualViewer: true)
}

@main
struct DualGuardTransitions {
    static func main() {
        // A transient failure streak below the limit never disconnects.
        var transient = DualDisplayFailureGuard()
        check(transient.observe(.active, isOffConsole: false, hasDualViewer: true) == .none,
              "active reading should not disconnect")
        for index in 1..<8 {
            check(failed(&transient) == .none,
                  "failure " + String(index) + " of 8 is transient")
        }
        check(transient.consecutiveFailures == 7, "seven failures should be counted")

        // A good read clears the streak instead of carrying it forward.
        check(transient.observe(.active, isOffConsole: false, hasDualViewer: true) == .none,
              "a good read is not a disconnect")
        check(transient.consecutiveFailures == 0, "a good read should reset the streak")
        for _ in 0..<7 { _ = failed(&transient) }
        check(failed(&transient) == .disconnect,
              "the eighth consecutive failure after active should disconnect")
        check(failed(&transient) == .none,
              "handling should be bounded to one disconnect per streak")

        // A failure before the panel was ever active only warns, once.
        var unavailable = DualDisplayFailureGuard()
        check(failed(&unavailable) == .warnUnavailable,
              "failure at start should warn that protection is unavailable")
        check(failed(&unavailable) == .none, "the start warning should be emitted once")
        for _ in 0..<20 {
            check(failed(&unavailable) == .none,
                  "failure at start must never disconnect")
        }

        // Off-console resets the streak and the armed state.
        var offConsole = DualDisplayFailureGuard()
        _ = offConsole.observe(.active, isOffConsole: false, hasDualViewer: true)
        for _ in 0..<7 { _ = failed(&offConsole) }
        check(offConsole.observe(.enumerationFailed, isOffConsole: true,
                                 hasDualViewer: true) == .none,
              "off-console failure must not disconnect")
        check(offConsole.consecutiveFailures == 0, "off-console should reset the streak")
        check(!offConsole.hasSeenActive, "off-console should disarm the guard")
        check(failed(&offConsole) == .warnUnavailable,
              "back on console, a failure before active warns instead of disconnecting")

        // Losing the last dual viewer resets the guard.
        var single = DualDisplayFailureGuard()
        _ = single.observe(.active, isOffConsole: false, hasDualViewer: true)
        for _ in 0..<7 { _ = failed(&single) }
        check(single.observe(.enumerationFailed, isOffConsole: false,
                             hasDualViewer: false) == .none,
              "a single-display session must not disconnect")
        check(single.consecutiveFailures == 0,
              "losing the dual viewer should reset the streak")
        check(!single.hasSeenActive, "losing the dual viewer should disarm the guard")

        // Explicit reset (disconnect) clears every observation.
        var reset = DualDisplayFailureGuard()
        _ = reset.observe(.active, isOffConsole: false, hasDualViewer: true)
        for _ in 0..<7 { _ = failed(&reset) }
        reset.reset()
        check(!reset.hasSeenActive, "reset should disarm the guard")
        check(reset.consecutiveFailures == 0, "reset should clear the streak")
        check(!reset.warnedUnavailable, "reset should clear the warning latch")

        // A successful inactive/absent reading also clears the streak.
        var readable = DualDisplayFailureGuard()
        _ = readable.observe(.active, isOffConsole: false, hasDualViewer: true)
        for _ in 0..<7 { _ = failed(&readable) }
        check(readable.observe(.inactive, isOffConsole: false, hasDualViewer: true) == .none,
              "an inactive reading is not a failure")
        check(readable.consecutiveFailures == 0,
              "a successful inactive reading should reset the failure streak")
        _ = readable.observe(.active, isOffConsole: false, hasDualViewer: true)
        for _ in 0..<7 { _ = failed(&readable) }
        check(readable.observe(.absent, isOffConsole: false, hasDualViewer: true) == .none,
              "an absent reading is not a failure")
        check(readable.consecutiveFailures == 0,
              "a successful absent reading should reset the failure streak")

        // The warning latch clears after the panel is readable again.
        var recovered = DualDisplayFailureGuard()
        check(failed(&recovered) == .warnUnavailable, "first failure warns")
        _ = recovered.observe(.active, isOffConsole: false, hasDualViewer: true)
        check(!recovered.warnedUnavailable, "a good read clears the warning latch")
        check(failed(&recovered) == .none,
              "after active, failures count instead of warning again")
        check(recovered.consecutiveFailures == 1, "the failure after active is counted")

        // Interleaved transient errors never accumulate into a disconnect.
        var interleaved = DualDisplayFailureGuard()
        _ = interleaved.observe(.active, isOffConsole: false, hasDualViewer: true)
        for _ in 0..<4 {
            for _ in 0..<7 { _ = failed(&interleaved) }
            check(interleaved.observe(.active, isOffConsole: false,
                                      hasDualViewer: true) == .none,
                  "a good read between error bursts must not disconnect")
        }
        check(interleaved.consecutiveFailures == 0,
              "interleaved good reads keep the streak clear")

        // Custom limit.
        var deep = DualDisplayFailureGuard(failureLimit: 3)
        _ = deep.observe(.active, isOffConsole: false, hasDualViewer: true)
        check(failed(&deep) == .none, "threshold 3: first failure is transient")
        check(failed(&deep) == .none, "threshold 3: second failure is transient")
        check(failed(&deep) == .disconnect, "threshold 3: third failure should disconnect")

        if failures.isEmpty {
            print("dual-guard transitions: " + String(passed) + " checks passed")
        } else {
            for failure in failures {
                print("FAIL: " + failure)
            }
            print("dual-guard transitions: " + String(failures.count) + " failed, "
                  + String(passed) + " passed")
            exit(1)
        }
    }
}
`;
