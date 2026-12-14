import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const source = fs.readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');

function markedBlock(text, name) {
    const begin = text.indexOf(`// BEGIN ${name}`);
    const end = text.indexOf(`// END ${name}`);
    assert.notEqual(begin, -1, `missing // BEGIN ${name}`);
    assert.notEqual(end, -1, `missing // END ${name}`);
    assert.ok(end > begin, `// END ${name} precedes // BEGIN ${name}`);
    return text.slice(begin, end);
}

function swiftFunction(text, signature) {
    const start = text.indexOf(signature);
    assert.notEqual(start, -1, `missing ${signature}`);
    let depth = 0;
    let seenBrace = false;
    for (let index = start; index < text.length; index += 1) {
        if (text[index] === '{') {
            depth += 1;
            seenBrace = true;
        } else if (text[index] === '}') {
            depth -= 1;
            if (seenBrace && depth === 0) {
                return text.slice(start, index + 1);
            }
        }
    }
    assert.fail(`unterminated ${signature}`);
}

const fixedBlock = markedBlock(source, 'fixed-resolution-guard');
const guardBlock = markedBlock(source, 'logout-guard-core');
const coordinatorBlock = markedBlock(source, 'logout-coordinator-core');

const harnessSource = String.raw`
import Foundation

${fixedBlock}

${guardBlock}

${coordinatorBlock}

func entries(_ scenario: String) -> [ConsoleSessionEntry]? {
    switch scenario {
    case "currentOnly":
        return [ConsoleSessionEntry(userName: "kyson", userID: 501, onConsole: true)]
    case "targetOffConsole":
        return [ConsoleSessionEntry(userName: "kyson", userID: 501, onConsole: true),
                ConsoleSessionEntry(userName: "test", userID: 504, onConsole: false)]
    case "targetOnConsole":
        return [ConsoleSessionEntry(userName: "test", userID: 504, onConsole: true),
                ConsoleSessionEntry(userName: "kyson", userID: 501, onConsole: false)]
    case "otherOnConsole":
        return [ConsoleSessionEntry(userName: "other", userID: 502, onConsole: true),
                ConsoleSessionEntry(userName: "test", userID: 504, onConsole: false)]
    case "malformed":
        return [ConsoleSessionEntry(userName: "kyson", userID: 501, onConsole: nil)]
    default:
        return nil
    }
}

func evidence(_ scenario: String) -> LogoutEvidence {
    let currentWindow = "501 100 /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow\n"
    let targetWindow = "504 200 /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow\n"
    let base = LogoutEvidence(
        targetUserID: 504, targetUserName: "test",
        currentUserID: 501, currentUserName: "kyson",
        consoleEntries: entries("currentOnly"),
        launchctlStatus: 113, launchctlOutput: "Could not find domain for gui/504",
        whoStatus: 0, whoOutput: "kyson console",
        consoleDeviceOwnerUID: 501,
        processTableOutput: currentWindow)
    switch scenario {
    case "signedInOffConsole", "crossUser":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("targetOffConsole"),
            launchctlStatus: scenario == "crossUser" ? 1 : 0,
            launchctlOutput: scenario == "crossUser" ? "Operation not permitted" : "gui/504 domain",
            whoStatus: 0, whoOutput: "kyson console",
            consoleDeviceOwnerUID: 501,
            processTableOutput: currentWindow + targetWindow)
    case "signedInNoConsoleEntry":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("currentOnly"),
            launchctlStatus: 0, launchctlOutput: "gui/504 domain",
            whoStatus: 0, whoOutput: "kyson console",
            consoleDeviceOwnerUID: 501,
            processTableOutput: currentWindow + targetWindow)
    case "signedOut":
        return base
    case "domainStillExists":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("currentOnly"),
            launchctlStatus: 0, launchctlOutput: "gui/504 domain",
            whoStatus: 0, whoOutput: "kyson console",
            consoleDeviceOwnerUID: 501,
            processTableOutput: currentWindow)
    case "unknownDomain":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("currentOnly"),
            launchctlStatus: 1, launchctlOutput: "Operation not permitted",
            whoStatus: 0, whoOutput: "kyson console",
            consoleDeviceOwnerUID: 501,
            processTableOutput: currentWindow)
    case "targetOnConsole":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("targetOnConsole"),
            launchctlStatus: 0, launchctlOutput: "gui/504 domain",
            whoStatus: 0, whoOutput: "test console",
            consoleDeviceOwnerUID: 504,
            processTableOutput: currentWindow + targetWindow)
    case "otherOnConsole":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("otherOnConsole"),
            launchctlStatus: 0, launchctlOutput: "gui/504 domain",
            whoStatus: 0, whoOutput: "other console",
            consoleDeviceOwnerUID: 502,
            processTableOutput: currentWindow + targetWindow)
    case "missingSources":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("currentOnly"),
            launchctlStatus: nil, launchctlOutput: nil,
            whoStatus: nil, whoOutput: nil,
            consoleDeviceOwnerUID: 501,
            processTableOutput: nil)
    case "replacedSession":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("targetOffConsole"),
            launchctlStatus: 0, launchctlOutput: "gui/504 domain",
            whoStatus: 0, whoOutput: "kyson console",
            consoleDeviceOwnerUID: 501,
            processTableOutput: currentWindow + "504 999 /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow\n")
    case "noTargetPID":
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("targetOffConsole"),
            launchctlStatus: 0, launchctlOutput: "gui/504 domain",
            whoStatus: 0, whoOutput: "kyson console",
            consoleDeviceOwnerUID: 501,
            processTableOutput: currentWindow)
    case "staleTargetConsole", "staleTargetConsoleNoLog":
        let log = """
            2026-12-13 16:05:10.000000-0800 localhost loginwindow[88935]: buildSessionDictionary: final sessionDictionary {
                UserID = 504;
                UserName = test;
                SessionAgentPID = 88935;
            }
            2026-12-13 16:10:36.000000-0800 localhost loginwindow[88935]: ************* logout state: LogoutComplete
            """
        return LogoutEvidence(
            targetUserID: 504, targetUserName: "test",
            currentUserID: 501, currentUserName: "kyson",
            consoleEntries: entries("targetOffConsole"),
            launchctlStatus: 125,
            launchctlOutput: "Could not print domain: 125: Domain does not support specified action",
            whoStatus: 0, whoOutput: "kyson console\ntest console",
            consoleDeviceOwnerUID: 504,
            processTableOutput: currentWindow,
            currentSessionOnConsole: true, currentSessionUserName: "kyson",
            loginwindowLogOutput: scenario == "staleTargetConsole" ? log : nil)
    default:
        fatalError("unknown evidence scenario")
    }
}

func trackerLabel(_ outcome: LogoutTrackerOutcome) -> String {
    switch outcome {
    case .pending: return "pending"
    case .confirmed: return "confirmed"
    case .unconfirmed: return "unconfirmed"
    }
}

func nativeLabel(_ outcome: LogoutNativeOutcome) -> String {
    switch outcome {
    case .requested: return "requested"
    case .refused: return "refused"
    case .canceled: return "canceled"
    case .automationDenied: return "automationDenied"
    case .timedOut: return "timedOut"
    case .failed: return "failed"
    }
}

let args = Array(CommandLine.arguments.dropFirst())
switch args[0] {
case "start":
    switch LogoutCoordinator.startDecision(optIn: args[1] == "1", evidence: evidence(args[2])) {
    case .optOut: print("optOut")
    case .alreadySignedOut: print("alreadySignedOut")
    case .refuse(let message): print("refuse:" + message)
    case .request(let fingerprint):
        print("request:" + String(fingerprint.loginwindowPID ?? -1)
            + ":" + String(fingerprint.hasPositiveTargetSession))
    }
case "completion":
    switch LogoutCoordinator.completion(evidence: evidence(args[1])) {
    case .confirmed: print("confirmed")
    case .stillSignedIn(let message): print("stillSignedIn:" + message)
    case .unknown(let message): print("unknown:" + message)
    }
case "fallback":
    let expected = LogoutSessionFingerprint(evidence: evidence(args[1]))
    let current = LogoutSessionFingerprint(evidence: evidence(args[2]))
    print(LogoutCoordinator.fallbackMatches(expected, current))
case "native":
    print(nativeLabel(LogoutCoordinator.nativeOutcome(
        status: Int32(args[1])!, detail: args[2])))
case "tracker":
    var tracker = args[1] == "default"
        ? LogoutCompletionTracker()
        : LogoutCompletionTracker(limit: Int(args[1])!)
    for state in args.dropFirst(2) {
        let outcome: LogoutTrackerOutcome
        switch state {
        case "confirmed": outcome = tracker.observe(.confirmed)
        case "signedIn": outcome = tracker.observe(.stillSignedIn("still"))
        default: outcome = tracker.observe(.unknown("unknown"))
        }
        print(trackerLabel(outcome))
    }
case "registry":
    var registry = LogoutAttemptRegistry()
    print(registry.begin(504), registry.begin(504), registry.begin(505))
    registry.end(504)
    print(registry.begin(504))
case "reconnect":
    switch LogoutCoordinator.reconnectDecision(evidence: evidence(args[1]),
                                               inFlight: args[2] == "1") {
    case .notNeeded: print("notNeeded")
    case .alreadyInFlight: print("alreadyInFlight")
    case .refuse(let message): print("refuse:" + message)
    case .offer(let fingerprint):
        print("offer:" + String(fingerprint.loginwindowPID ?? -1)
            + ":" + String(fingerprint.hasLiveTargetSession))
    }
case "reconnectOutcome":
    let expected = LogoutSessionFingerprint(evidence: evidence(args[1]))
    let current = LogoutSessionFingerprint(evidence: evidence(args[2]))
    let completion: LogoutCompletionState
    switch args[3] {
    case "confirmed": completion = .confirmed
    case "stillSignedIn": completion = .stillSignedIn("still")
    default: completion = .unknown("unknown")
    }
    switch LogoutCoordinator.reconnectOutcome(
        expected: expected, current: current, completion: completion,
        sameTarget: args[4] == "1", sameConfiguration: args[5] == "1") {
    case .reconnect: print("reconnect")
    case .wait: print("wait")
    case .cancel(let reason): print("cancel:" + reason)
    }
case "offers":
    var registry = LogoutReconnectOfferRegistry()
    let first = LogoutSessionFingerprint(evidence: evidence("signedInOffConsole"))
    let sameSession = LogoutSessionFingerprint(evidence: evidence("signedInNoConsoleEntry"))
    let second = LogoutSessionFingerprint(evidence: evidence("replacedSession"))
    print(registry.shouldOffer(first), registry.shouldOffer(first))
    registry.markOffered(first)
    print(registry.shouldOffer(first), registry.shouldOffer(sameSession),
          registry.shouldOffer(second))
    registry.clear()
    print(registry.shouldOffer(first))
default:
    exit(64)
}
`;

let temporaryDirectory;
let harness;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-logout-coordinator-'));
    const sourcePath = path.join(temporaryDirectory, 'LogoutCoordinatorHarness.swift');
    harness = path.join(temporaryDirectory, 'LogoutCoordinatorHarness');
    fs.writeFileSync(sourcePath, harnessSource);
    const compiled = spawnSync('/usr/bin/swiftc', [sourcePath, '-o', harness], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, `swiftc failed:\n${compiled.stderr}`);
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function run(...arguments_) {
    const result = spawnSync(harness, arguments_, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

// ---------------------------------------------------------------------------
// Sending rules

test('an opt-in, verified off-console session is requested', () => {
    assert.equal(run('start', '1', 'signedInOffConsole'), 'request:200:true');
    assert.equal(run('start', '1', 'signedInNoConsoleEntry'), 'request:200:true');
});

test('opt-out never requests a logout', () => {
    assert.equal(run('start', '0', 'signedInOffConsole'), 'optOut');
});

test('an already signed-out account is not sent a logout', () => {
    assert.equal(run('start', '1', 'signedOut'), 'alreadySignedOut');
});

test('the console account is never requested', () => {
    assert.match(run('start', '1', 'targetOnConsole'), /^refuse:.*physical display/);
});

test('unknown, ambiguous, or unreadable evidence refuses instead of guessing', () => {
    assert.match(run('start', '1', 'otherOnConsole'), /^refuse:/);
    assert.match(run('start', '1', 'unknownDomain'), /^refuse:/);
    assert.match(run('start', '1', 'missingSources'), /^refuse:/);
});

// ---------------------------------------------------------------------------
// Completion rules

test('a live GUI domain still counts as signed in even with no loginwindow row', () => {
    assert.match(run('completion', 'domainStillExists'), /^stillSignedIn:/);
});

test('completion is confirmed only when the independent sources prove logout', () => {
    assert.equal(run('completion', 'signedOut'), 'confirmed');
});

test('a stale target-owned console needs loginwindow’s logout record to confirm', () => {
    assert.equal(run('completion', 'staleTargetConsole'), 'confirmed');
    assert.equal(run('completion', 'staleTargetConsoleNoLog'),
                 'stillSignedIn:test is still signed in.');
});

test('an unreadable session is reported as uncertain, not as logout', () => {
    assert.match(run('completion', 'unknownDomain'), /^unknown:.*allowed/);
    assert.match(run('completion', 'missingSources'), /^unknown:.*couldn’t read/);
});

test('completion watching is bounded', () => {
    assert.deepEqual(run('tracker', '2', 'unknown', 'unknown').split('\n'),
                     ['pending', 'unconfirmed']);
    assert.deepEqual(run('tracker', '5', 'unknown', 'confirmed', 'unknown').split('\n'),
                     ['pending', 'confirmed', 'pending']);
});

test('the default watch survives the 60s macOS countdown: pending at 67s, then success', () => {
    const states = [...Array(67).fill('signedIn'), 'confirmed'];
    const outcomes = run('tracker', 'default', ...states).split('\n');
    assert.equal(outcomes.length, states.length);
    assert.ok(outcomes.slice(0, 67).every(outcome => outcome === 'pending'),
              'a logout macOS is still counting down must not be given up on');
    assert.equal(outcomes[67], 'confirmed');
});

test('the default watch is bounded: a logout that never completes times out', () => {
    const declared = source.match(/static let defaultLimit = (\d+)/);
    assert.ok(declared, 'LogoutCompletionTracker.defaultLimit must be declared');
    const limit = Number(declared[1]);
    assert.ok(limit >= 100, `the watch (${limit}s) must allow 100s or more`);
    const outcomes = run('tracker', 'default', ...Array(limit).fill('signedIn')).split('\n');
    assert.equal(outcomes.length, limit);
    assert.ok(outcomes.slice(0, -1).every(outcome => outcome === 'pending'));
    assert.equal(outcomes.at(-1), 'unconfirmed');
});

// ---------------------------------------------------------------------------
// Fallback and native outcome rules

test('the native fallback only targets the exact session captured before the shortcut', () => {
    assert.equal(run('fallback', 'signedInOffConsole', 'signedInOffConsole'), 'true');
    assert.equal(run('fallback', 'crossUser', 'crossUser'), 'true');
    assert.equal(run('fallback', 'crossUser', 'signedInOffConsole'), 'false');
    assert.equal(run('fallback', 'signedInOffConsole', 'replacedSession'), 'false');
    assert.equal(run('fallback', 'signedInOffConsole', 'signedOut'), 'false');
    assert.equal(run('fallback', 'signedInOffConsole', 'noTargetPID'), 'false');
    assert.equal(run('fallback', 'noTargetPID', 'noTargetPID'), 'false');
});

test('native outcomes distinguish refusal, cancel, Automation denial, and timeout', () => {
    assert.equal(run('native', '0', ''), 'requested');
    assert.equal(run('native', '77', 'the logout was refused'), 'refused');
    assert.equal(run('native', '1', 'execution error: User canceled. (-128)'), 'canceled');
    assert.equal(run('native', '1', 'Not authorized to send Apple events to System Events. (-1743)'),
                 'automationDenied');
    assert.equal(run('native', '78', 'Timed out waiting for test’s logout agent.'), 'timedOut');
    assert.equal(run('native', '1', 'something else'), 'failed');
});

// ---------------------------------------------------------------------------
// Dedupe

test('one logout per account: a second request is refused until the first ends', () => {
    assert.deepEqual(run('registry').split('\n'),
                     ['true false true', 'true']);
});

// ---------------------------------------------------------------------------
// Log Out & Reconnect

test('a live off-console account offers Log Out & Reconnect', () => {
    assert.equal(run('reconnect', 'signedInOffConsole', '0'), 'offer:200:true');
    assert.equal(run('reconnect', 'signedInNoConsoleEntry', '0'), 'offer:200:true');
});

test('a signed-out or stale-proven-logged-out account needs no logout offer', () => {
    assert.equal(run('reconnect', 'signedOut', '0'), 'notNeeded');
    assert.equal(run('reconnect', 'staleTargetConsole', '0'), 'notNeeded');
});

test('the console account, another console owner, or contradictory evidence never offers', () => {
    assert.match(run('reconnect', 'targetOnConsole', '0'), /^refuse:.*physical display/);
    assert.match(run('reconnect', 'otherOnConsole', '0'), /^refuse:/);
    assert.match(run('reconnect', 'missingSources', '0'), /^refuse:/);
    // Stale console/who records without a live GUI domain or loginwindow
    // process are not proof of a live session.
    assert.match(run('reconnect', 'staleTargetConsoleNoLog', '0'), /^refuse:.*live session/);
});

test('an in-flight logout is never offered twice', () => {
    assert.equal(run('reconnect', 'signedInOffConsole', '1'), 'alreadyInFlight');
});

test('reconnect happens only after a confirmed logout of the same session and settings', () => {
    assert.equal(run('reconnectOutcome', 'signedInOffConsole', 'signedOut',
                     'confirmed', '1', '1'), 'reconnect');
    // Stale post-logout records are tolerated once the live sources agree.
    assert.equal(run('reconnectOutcome', 'signedInOffConsole', 'staleTargetConsole',
                     'confirmed', '1', '1'), 'reconnect');
});

test('a new login, another target, or another configuration cancels the reconnect', () => {
    assert.match(run('reconnectOutcome', 'signedInOffConsole', 'signedInOffConsole',
                     'confirmed', '1', '1'), /^cancel:.*signed in again/);
    assert.match(run('reconnectOutcome', 'signedInOffConsole', 'replacedSession',
                     'confirmed', '1', '1'), /^cancel:.*signed in again/);
    assert.match(run('reconnectOutcome', 'signedInOffConsole', 'signedOut',
                     'confirmed', '0', '1'), /^cancel:/);
    assert.match(run('reconnectOutcome', 'signedInOffConsole', 'signedOut',
                     'confirmed', '1', '0'), /^cancel:/);
});

test('an unconfirmed logout waits and never reconnects', () => {
    assert.equal(run('reconnectOutcome', 'signedInOffConsole', 'signedOut',
                     'stillSignedIn', '1', '1'), 'wait');
    assert.equal(run('reconnectOutcome', 'signedInOffConsole', 'signedOut',
                     'unknown', '1', '1'), 'wait');
});

test('a declined offer is remembered per session and never repeated', () => {
    // The same session with changed stale who/console readings stays suppressed;
    // a new loginwindow PID is a new session and may be offered again.
    assert.deepEqual(run('offers').split('\n'),
                     ['true true', 'false false true', 'true']);
});

// ---------------------------------------------------------------------------
// Wiring: explicit confirmation, single reconnect, no force logout

test('only the initial fixed-resolution refusal offers Log Out & Reconnect', () => {
    const open = swiftFunction(source, 'private func openViewer(username: String)');
    assert.match(open, /offerLogoutAndReconnect\(username: username, userID: userID,\s*configuration: requestedDisplays\)/);
    const probe = swiftFunction(source, 'private func finishProbe(');
    assert.doesNotMatch(probe, /offerLogoutAndReconnect/);

    const offer = swiftFunction(source, 'private func offerLogoutAndReconnect(');
    assert.match(offer, /NSAlert\(\)/);
    assert.match(offer, /beginSheetModal/);
    assert.match(offer, /open apps and unsaved work/);
    assert.match(offer, /Log Out & Reconnect/);
    assert.match(offer, /logoutReconnectOffers\.shouldOffer/);
});

test('the logout before a reconnect keeps every session guard and never forces it', () => {
    const start = swiftFunction(source, 'private func startLogoutAndReconnect(');
    assert.match(start, /fallbackMatches/);
    assert.match(start, /startDecision\(optIn: true/);
    assert.match(start, /requestNativeLogout/);
    assert.doesNotMatch(start, /bootout|killall|pkill/);
});

test('the automatic reconnect is single, verified, and never repeats the offer', () => {
    const reconnect = swiftFunction(source, 'private func continueLogoutReconnect(');
    assert.match(reconnect, /reconnectOutcome/);
    assert.match(reconnect, /openViewer\(username: plan\.username\)/);
    assert.match(reconnect, /suppressLogoutReconnectOffer = true/);
    assert.match(reconnect, /suppressLogoutReconnectOffer = false/);
    assert.doesNotMatch(reconnect, /bootout|killall|pkill/);

    const finish = swiftFunction(source, 'private func finishLogoutAttempt(');
    assert.match(finish, /confirmed: Bool = false/);
    assert.match(finish, /if confirmed, !isTerminating, let reconnect/);

    const verify = swiftFunction(source, 'private func verifyLogoutCompletion(');
    assert.match(verify, /confirmed: true/);
    assert.match(verify, /expectedPID == nil && currentPID != nil/);
});
