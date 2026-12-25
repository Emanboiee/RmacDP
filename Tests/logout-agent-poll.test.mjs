import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';

test('agent acknowledges once and rechecks the console before sending', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'logout-poll-'));
    const writer = src.slice(src.indexOf('// BEGIN logout-atomic-writer'), src.indexOf('// END logout-atomic-writer'));
    const agent = `${writer}\n` + src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace(/private var isOffConsole: Bool \{[^]*?\n    \}/, 'private var isOffConsole: Bool { checks.removeFirst() }')
        .replaceAll('NSAppleScript', 'FakeScript');
    assert.ok(agent.includes('FakeScript(source:'));
    assert.ok(!agent.includes('/Library/') && !agent.includes('NSAppleScript'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
var checks = [true, false, true, true]
var calls = 0
let ack = "acks/logout-ack-\(getuid())"
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) { precondition(source.contains("timeout of 25 seconds")) }
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? {
        let value = try! String(contentsOfFile: ack, encoding: .utf8)
        precondition(value == "valid:accepted\n")
        calls += 1
        error = ["error":"denied"]
        return nil
    }
}
${agent}
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)
let worker = RemoteLogoutAgent()
func poll(_ nonce: String, _ offset: Double) throws {
    try "\(nonce):\(Date().timeIntervalSince1970 + offset)".write(
        toFile: "logout-request-\(getuid())", atomically: true, encoding: .utf8)
    worker.poll()
}
try poll("old", -60)
try poll("future", 10)
try poll("switch", -1)
precondition(calls == 0 && checks.count == 2)
try poll("valid", -1)
worker.poll()
let result = try String(contentsOfFile: ack, encoding: .utf8)
precondition(calls == 1 && result == "valid:err:denied\n")
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 30000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

test('poll is non-reentrant, retries a failed accepted ack, and rechecks the request after preparation', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'logout-poll-reentry-'));
    const writer = src.slice(src.indexOf('// BEGIN logout-atomic-writer'), src.indexOf('// END logout-atomic-writer'));
    const agent = `${writer}\n` + src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace('currentStat.st_uid == 0', 'currentStat.st_uid == getuid()')
        .replace(/private var isOffConsole: Bool \{[^]*?\n    \}/, 'private var isOffConsole: Bool { true }')
        .replaceAll('NSAppleScript', 'FakeScript');
    assert.ok(agent.includes('handlingRequest'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
var scriptCalls = 0
var nestedPolls = 0
let uid = getuid()
let ack = "acks/logout-ack-\(uid)"
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) { precondition(source.contains("timeout of 25 seconds")) }
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? {
        scriptCalls += 1
        let value = try! String(contentsOfFile: ack, encoding: .utf8)
        precondition(value == "retry:accepted\n")
        error = ["error":"denied"]
        return nil
    }
}
${agent}
let request = "logout-request-\(uid)"
let worker = RemoteLogoutAgent()

// Missing ack directory makes the accepted write fail. The nonce must not be
// consumed, so a later poll can handle the same request after the write works.
try "retry:\(Date().timeIntervalSince1970 - 1)".write(
    toFile: request, atomically: true, encoding: .utf8)
worker.poll()
precondition(scriptCalls == 0, "failed accepted ack must not run script")
precondition(!FileManager.default.fileExists(atPath: ack), "ack cannot exist before directory")
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)

// A reentrant poll during preparation must return without running the script.
worker.onBeforeLogout = {
    if nestedPolls == 0 {
        nestedPolls += 1
        worker.poll()
    }
}
worker.poll()
precondition(nestedPolls == 1, "nested poll should be ignored")
precondition(scriptCalls == 1, "retry should run script once")
let deniedAck = try! String(contentsOfFile: ack, encoding: .utf8)
precondition(deniedAck == "retry:err:denied\n", "unexpected denied ack: \(deniedAck)")

// The handled nonce is remembered; repeating the same poll does nothing.
worker.poll()
precondition(scriptCalls == 1, "repeat poll must not rerun script")

// A request replaced during onBeforeLogout must not run logout, even if its
// contents and timestamp were valid when accepted.
let reopened = RemoteLogoutAgent()
try "changed:\(Date().timeIntervalSince1970 - 1)".write(
    toFile: request, atomically: true, encoding: .utf8)
reopened.onBeforeLogout = {
    try! "replacement:\(Date().timeIntervalSince1970 - 1)".write(
        toFile: request, atomically: true, encoding: .utf8)
}
reopened.poll()
precondition(scriptCalls == 1, "a replaced request must not reach the logout script")
let changedAck = try! String(contentsOfFile: ack, encoding: .utf8)
precondition(changedAck == "changed:err:Session or request changed during logout preparation.\n",
    "unexpected changed ack: \(changedAck)")
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 30000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

test('writeAck publishes atomically with O_EXCL/O_NOFOLLOW + fsync + rename and never follows a symlink', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const writer = src.slice(src.indexOf('// BEGIN logout-atomic-writer'), src.indexOf('// END logout-atomic-writer'));
    assert.match(writer, /O_WRONLY \| O_CREAT \| O_EXCL \| O_NOFOLLOW, permissions/);
    assert.match(writer, /fsync\(descriptor\) == 0/);
    assert.match(writer, /rename\(temporary, destination\) == 0/);
    assert.match(writer, /unlink\(temporary\)/);
    assert.doesNotMatch(writer, /try .*\.write\(toFile:/);
    assert.ok(src.includes('let temporary = "\\(ackPath).\\(getpid())-\\(UInt32.random(in: 0...UInt32.max)).tmp"'),
              'writeAck must use an exclusive temp path');
    assert.match(src, /private func writeAck\(_ text: String\) -> Bool \{[^]*?return publishAtomicFile\(Array\(\(text \+ "\\n"\)\.utf8\), to: ackPath, temporary: temporary\)/);

    const dir = mkdtempSync(join(tmpdir(), 'logout-ack-atomic-'));
    const agent = `${writer}\n` + src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace(/private var isOffConsole: Bool \{[^]*?\n    \}/, 'private var isOffConsole: Bool { true }')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace('private func writeAck(_ text: String) -> Bool', 'func writeAck(_ text: String) -> Bool')
        .replaceAll('NSAppleScript', 'FakeScript');
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
import Darwin
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) { preconditionFailure("script must not run") }
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? { nil }
}
${agent}
let worker = RemoteLogoutAgent()
let ackPath = "acks/logout-ack-\(getuid())"
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)
let uid = getuid()
func writeAck(_ text: String) -> Bool { worker.writeAck(text) }
precondition(writeAck("first:accepted"), "normal publish must succeed")
precondition(try! String(contentsOfFile: ackPath, encoding: .utf8) == "first:accepted\n", "first ack content")
let attrs = try! FileManager.default.attributesOfItem(atPath: ackPath)
precondition((attrs[.posixPermissions] as! NSNumber).intValue == 0o644, "permissions must be 0644")
precondition((attrs[.ownerAccountID] as! NSNumber).intValue == uid, "owner must be the agent uid")
precondition((attrs[.type] as? FileAttributeType) == .typeRegular, "ack must be a regular file")

// A planted symlink at the ack path is never followed: rename replaces the
// link itself, leaving the victim file untouched.
precondition(unlink(ackPath) == 0)
precondition(symlink("victim", ackPath) == 0, "plant symlink")
precondition(writeAck("second:accepted"), "publish must replace the symlink")
var ackStat = stat()
precondition(lstat(ackPath, &ackStat) == 0 && Int32(ackStat.st_mode & S_IFMT) == S_IFREG,
    "ack must be a regular file")
precondition(try! String(contentsOfFile: ackPath, encoding: .utf8) == "second:accepted\n", "second ack content")
precondition(!FileManager.default.fileExists(atPath: "victim"), "symlink target must not be written")

// A planted symlink at the temp path must fail with O_EXCL | O_NOFOLLOW.
let tempLink = "\(ackPath).\(getpid())-1.tmp"
precondition(symlink("victim", tempLink) == 0, "plant temp symlink")
precondition(!publishAtomicFile(Array("evil".utf8), to: ackPath, temporary: tempLink),
    "a symlinked temp path must be refused")
var linkBuf = [CChar](repeating: 0, count: 64)
let linkLength = readlink(tempLink, &linkBuf, linkBuf.count)
precondition(linkLength == 6 && String(cString: linkBuf) == "victim",
    "existing symlink must not be clobbered: len=\(linkLength)")
print("ok")
`);
        const result = execFileSync('swift', ['main.swift'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
        assert.equal(result.trim(), 'ok');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('terminateUserAppsBeforeLogout escalates to verified SIGKILL within budget', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const start = src.indexOf('func terminateUserAppsBeforeLogout() {');
    const end = src.indexOf('// BEGIN lite-desktop-reclaimer');
    assert.ok(start !== -1 && end > start);
    const body = src.slice(start, end);
    assert.match(body, /Date\(\)\.addingTimeInterval\(1\.5\)/);
    assert.match(body, /Date\(\)\.addingTimeInterval\(0\.5\)/);
    assert.match(body, /Date\(\)\.addingTimeInterval\(0\.25\)/);
    assert.match(body, /LiteDesktopReclaimer\.processIdentities\(pids: remaining\.map\(\\\.processIdentifier\)\)/);
    assert.match(body, /identity\.uid == getuid\(\)/);
    assert.match(body, /app\.executableURL\?\.path == identity\.path/);
    assert.match(body, /!protectedLogoutExecutables\.contains\(identity\.executable\)/);
    assert.match(body, /Darwin\.kill\(pid, SIGKILL\)/);
    assert.match(body, /!protectedBundles\.contains\(bundleID\)/);
    assert.equal((body.match(/addingTimeInterval/g) ?? []).length, 6,
                 'termination budget is 1.5s + 0.5s + 0.25s with 0.1s/0.05s run-loop polls');

    const dir = mkdtempSync(join(tmpdir(), 'logout-terminate-'));
    try {
        // Harness uses a real SIGTERM-ignoring subprocess to prove SIGKILL
        // escalation, fake NSWorkspace apps for protected targets, and stubbed
        // ps output to exercise the real batch identity parser and checks.
        const script = join(dir, 'stubborn.py');
        writeFileSync(script, [
            'import signal, sys, time',
            'signal.signal(signal.SIGTERM, signal.SIG_IGN)',
            'time.sleep(30)',
        ].join('\n'));
        const child = spawnSync('/usr/bin/python3', ['-c',
            'import subprocess,sys; p=subprocess.Popen([sys.executable,sys.argv[1]]); print(p.pid)',
            script], { encoding: 'utf8' });
        assert.equal(child.status, 0, child.stderr);
        const stubbornPID = Number(child.stdout.trim());
        try {
            const reclaimer = src.slice(src.indexOf('// BEGIN lite-desktop-reclaimer'),
                                        src.indexOf('// END lite-desktop-reclaimer'));
            // Use the real processIdentities(ps) parser with a stubbed ps
            // output so the identity + protection gate is exercised on real
            // code paths without touching any live process other than the
            // disposable stubborn child below.
            const stubbedReclaimer = reclaimer
                .replace('ps.executableURL = URL(fileURLWithPath: "/bin/ps")',
                         'ps.executableURL = URL(fileURLWithPath: "/bin/echo")')
                .replace('ps.arguments = ["-p", unique.map(String.init).joined(separator: ","), "-o", "pid=,uid=,comm="]',
                         'ps.arguments = [IdentityFixture.line]');
            writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
import Darwin
enum NSApplicationActivationPolicy: Int { case regular = 0, accessory = 1 }
final class FakeApp {
    let processIdentifier: pid_t
    let bundleIdentifier: String?
    let executableURL: URL?
    let activationPolicy: NSApplicationActivationPolicy
    var isTerminated = false
    init(pid: pid_t, bundleIdentifier: String?, executablePath: String? = nil,
         activationPolicy: NSApplicationActivationPolicy = .regular) {
        self.processIdentifier = pid
        self.bundleIdentifier = bundleIdentifier
        self.executableURL = executablePath.map { URL(fileURLWithPath: $0) }
        self.activationPolicy = activationPolicy
    }
    func terminate() -> Bool { reportedBundleIDs.append(bundleIdentifier); return false }
    func forceTerminate() -> Bool { return false }
}
var apps: [FakeApp] = []
var reportedBundleIDs: [String?] = []
enum IdentityFixture { static var line = "" }
final class NSWorkspace {
    static let shared = NSWorkspace()
    var runningApplications: [FakeApp] { apps }
}
func CGSessionCopyCurrentDictionary() -> CFDictionary? { nil }
${stubbedReclaimer}
${body}
let stubborn = FakeApp(pid: pid_t(${stubbornPID}), bundleIdentifier: "com.apple.Terminal",
                       executablePath: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal")
let userAccessory = FakeApp(pid: pid_t(999996), bundleIdentifier: "com.roblox.RobloxMenuBar",
                            executablePath: "/Applications/Roblox.app/Contents/MacOS/RobloxMenuBar.app/Contents/MacOS/RobloxMenuBar",
                            activationPolicy: .accessory)
let systemAccessory = FakeApp(pid: pid_t(999995), bundleIdentifier: "com.apple.ScreensharingAgent",
                              executablePath: "/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent",
                              activationPolicy: .accessory)
let rmacdpAccessory = FakeApp(pid: pid_t(999994), bundleIdentifier: "local.rmacdp.logout-agent",
                              executablePath: "/Users/owner/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent",
                              activationPolicy: .accessory)
let protectedApp = FakeApp(pid: pid_t(999999), bundleIdentifier: "com.apple.finder")
apps = [stubborn, userAccessory, systemAccessory, rmacdpAccessory, protectedApp]
let uid = getuid()
IdentityFixture.line = "\\(stubborn.processIdentifier) \\(uid) /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"
let started = Date()
terminateUserAppsBeforeLogout()
let elapsed = Date().timeIntervalSince(started)
precondition(elapsed < 3.0, "termination budget exceeded: \\(elapsed)s")
precondition(reportedBundleIDs == ["com.apple.Terminal", "com.roblox.RobloxMenuBar"],
    "regular apps and third-party /Applications accessory apps must be terminated, never system or RmacDP agents: \\(reportedBundleIDs)")
// Give the kernel a brief moment to reap the SIGKILLed child before probing.
var reaped = false
for _ in 0..<20 {
    if kill(stubborn.processIdentifier, 0) != 0 { reaped = true; break }
    usleep(25_000)
}
precondition(reaped, "stubborn app (including Terminal) must be SIGKILLed")
precondition(kill(protectedApp.processIdentifier, 0) != 0, "protected PID is fake and never signaled")

// A core session executable, mismatched executable path, or wrong uid must NOT be SIGKILLed.
let myPID = getpid()
apps = [FakeApp(pid: pid_t(999998), bundleIdentifier: "com.example.other",
                executablePath: "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder")]
IdentityFixture.line = "999998 \\(uid) /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder"
terminateUserAppsBeforeLogout()

// Mismatched executable path (PID recycled to another binary): must not signal even if PID is live.
apps = [FakeApp(pid: myPID, bundleIdentifier: "com.example.recycled",
                executablePath: "/Applications/Roblox.app/Contents/MacOS/RobloxPlayer")]
IdentityFixture.line = "\\(myPID) \\(uid) /usr/bin/other-app"
terminateUserAppsBeforeLogout()

// Wrong uid: a PID recycled to another account is refused.
apps = [FakeApp(pid: pid_t(999997), bundleIdentifier: "com.example.other")]
IdentityFixture.line = "999997 \\(uid + 1) /Applications/Roblox.app/Contents/MacOS/RobloxPlayer"
terminateUserAppsBeforeLogout()
print("ok")
`);
            const result = execFileSync('/usr/bin/swiftc', [join(dir, 'main.swift'), '-o', join(dir, 'harness')], { encoding: 'utf8' });
            assert.equal(result.trim(), '');
            const output = execFileSync(join(dir, 'harness'), [], { encoding: 'utf8', timeout: 20000 });
            assert.equal(output.trim(), 'ok');
        } finally {
            try { process.kill(stubbornPID, 'SIGKILL'); } catch {}
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

