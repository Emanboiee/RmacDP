import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const main = readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');
const viewer = readFileSync(new URL('../Sources/DesktopViewer.swift', import.meta.url), 'utf8');
function between(source, start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
}

test('logout setup checks permissions separately from installation and isolates shell arguments', () => {
    const dir = mkdtempSync(join(tmpdir(), "User's Mac & files-"));
    try {
        const bundle = join(dir, 'Sample.app');
        const install = join(bundle, 'Contents/Resources/LogoutSetup/install-logout-helper.sh');
        const agent = join(bundle, 'Contents/Helpers/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent');
        for (const path of [install, agent]) {
            mkdirSync(join(path, '..'), {recursive:true});
            writeFileSync(path, '');
        }
        const harness = `
import Foundation
${between(main, 'struct LogoutGuard {', '    /// Runs the narrow helper')}
}
${between(main,'enum LogoutSetup {','// END logout-setup')}
func state(_ installed:Bool, _ files:Bool, _ permission:String?) -> LogoutSetup {
    LogoutSetup.classify(installed:installed, files:files, permission:permission)
}
precondition(state(false,true,"ready") == .install)
precondition(state(true,false,"ready") == .repair)
precondition(state(true,true,nil) == .permission)
precondition(state(true,true,"unknown") == .permission)
precondition(state(true,true,"denied") == .denied)
precondition(state(true,true,"ready") == .ready)
let accounts: [String:(uid_t, String)] = [
    "owner": (501, "/Users/owner"), "macro": (504, "/Users/macro"),
    "old": (505, "/Volumes/External/old"), "staff": (20, "/Users/staff"),
    "another": (506, "/Users/another"), "service": (507, "/var/empty")
]
let candidates = LogoutSetup.accountChoices(recent:["old","removed","owner","old"],
    homes:["macro","another","Shared","owner","staff","service","macro"], current:501) { accounts[$0] }
precondition(candidates == ["old","another","macro"])
precondition(LogoutSetup.accountChoices(recent:[], homes:["owner","Shared"], current:501) { accounts[$0] }.isEmpty)
let url = URL(fileURLWithPath: CommandLine.arguments[1])
for user in ["", "user;echo", "user name", "-n", "me"] {
    precondition(LogoutSetup.arguments(bundle:url, target:user, invoker:"me") == nil)
}
precondition(LogoutSetup.arguments(bundle:url.deletingLastPathComponent(), target:"other", invoker:"me") == nil)
let args = LogoutSetup.arguments(bundle:url, target:"other", invoker:"me")!
print(String(data:try JSONSerialization.data(withJSONObject:args),encoding:.utf8)!)
`;
        const args = JSON.parse(execFileSync('swift', ['-',bundle], {input:harness, encoding:'utf8'}));
        assert.deepEqual(args.slice(2), [install, 'other', join(agent,'../../..'), 'me']);
        assert.ok(!args[1].includes(dir));
        assert.equal(args[1].match(/quoted form/g)?.length,4);
        // Parse the script without executing it or showing an admin prompt.
        execFileSync('osacompile',['-o',join(dir,'syntax.scpt'),'-e',args[1]]);
    } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('proven logout readiness is per installation and a changed marker resets it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-proven-'));
    try {
        const setup = between(main, 'enum LogoutSetup {', '    static func inspect(')
            .replace('static let support = "/Library/Application Support/RmacDP"',
                     `static let support = ${JSON.stringify(dir)}`)
            // The marker is normally root-owned; the test process can only
            // create files as itself, so the fixture owns the marker.
            .replace('st.st_uid == 0', 'st.st_uid == getuid()');
        assert.ok(setup.includes(dir), 'support directory was not replaced');
        const upgrade = between(main,
            'if (permission == nil || permission == "unknown"), hasProvenLogout(uid: uid) {',
            'return classify(');
        const harness = `
import Foundation
final class UserDefaults {
    static let standard = UserDefaults()
    var values: [String: Any] = [:]
    func dictionary(forKey key: String) -> [String: Any]? { values[key] as? [String: Any] }
    func set(_ value: Any?, forKey key: String) { values[key] = value }
}
${between(main, 'struct LogoutGuard {', '    /// Runs the narrow helper')}
}
${setup}
}
func upgraded(_ initial: String?, proven: Bool) -> String? {
    var permission = initial
    let uid: uid_t = 501
    func hasProvenLogout(uid: uid_t) -> Bool { return proven }
    ${upgrade}
    return permission
}
let uid: uid_t = 501
let marker = LogoutSetup.support + "/installed-\\(uid)"
precondition(!LogoutSetup.hasProvenLogout(uid: uid))
LogoutSetup.recordProvenLogout(uid: uid)
precondition(UserDefaults.standard.values.isEmpty, "a missing marker must record nothing")

try! Data("one".utf8).write(to: URL(fileURLWithPath: marker))
let first = LogoutSetup.installationID(for: uid)
precondition(first != nil)
let os = ProcessInfo.processInfo.operatingSystemVersionString
LogoutSetup.recordProvenLogout(uid: uid)
precondition(LogoutSetup.hasProvenLogout(uid: uid))
let saved = UserDefaults.standard.dictionary(forKey: "provenLogoutInstallations") as? [String: String]
precondition(saved == ["501": "\\(first!)|\\(os)"], "proof is bound to the marker and OS version")

// A macOS update changes the OS version: the old proof must not survive.
UserDefaults.standard.set(["501": "\\(first!)|Version 0 (Build 0)"],
                          forKey: "provenLogoutInstallations")
precondition(!LogoutSetup.hasProvenLogout(uid: uid), "an OS change must reset the proof")

// A failed request or reset helper clears the proof instead of leaving it stuck.
LogoutSetup.recordProvenLogout(uid: uid)
precondition(LogoutSetup.hasProvenLogout(uid: uid))
LogoutSetup.clearProvenLogout(uid: uid)
precondition(!LogoutSetup.hasProvenLogout(uid: uid))
precondition((UserDefaults.standard.dictionary(forKey: "provenLogoutInstallations")
    as? [String: String])?["501"] == nil, "clearing removes only this account")

precondition(upgraded(nil, proven: true) == "ready")
precondition(upgraded("unknown", proven: true) == "ready")
precondition(upgraded("denied", proven: true) == "denied", "denied must never be overridden")
precondition(upgraded("ready", proven: true) == "ready")
precondition(upgraded(nil, proven: false) == nil)
precondition(upgraded("unknown", proven: false) == "unknown")
precondition(LogoutSetup.classify(installed: true, files: true,
    permission: upgraded("unknown", proven: false)) == .permission)
precondition(LogoutSetup.classify(installed: true, files: true,
    permission: upgraded("denied", proven: true)) == .denied)
precondition(LogoutSetup.classify(installed: true, files: true,
    permission: upgraded("unknown", proven: true)) == .ready)

// Replacing the marker changes inode and mtime: the old proof no longer applies.
try! FileManager.default.removeItem(atPath: marker)
try! Data("two".utf8).write(to: URL(fileURLWithPath: marker))
precondition(LogoutSetup.installationID(for: uid) != first)
precondition(!LogoutSetup.hasProvenLogout(uid: uid), "a changed marker must reset the proof")
print("ok")
`;
        const result = execFileSync('swift', ['-'], {input: harness, encoding: 'utf8'});
        assert.equal(result.trim(), 'ok');
    } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('F1/F2 are keyboard-only and the viewer keeps the other titlebar actions', () => {
    assert.doesNotMatch(viewer, /sendFunctionKey|functionKeys|labels: \["F1", "F2"\]/);
    assert.match(viewer, /#selector\(disconnectFromTitlebar/);
    assert.doesNotMatch(viewer, /toggleManualVideoPause/);
    assert.match(viewer, /#selector\(wakeFromOverlay/);
    assert.match(viewer, /#selector\(pasteClipboardToRemote/);
});

test('critical memory pressure tears down once per session and never requests logout', () => {
    const handler = between(main,'private func handleMemoryPressure(', '@objc private func reconnectViewer');
    const input = `
import Foundation
final class Harness {
    final class Viewer {
        func hibernateForMemoryPressure() -> Bool { false }
    }
    var desktopViewers = [uid_t: Viewer]()
    var preparingViewer: Int?
    var probe: Int?
    var activeConnections = 0
    var disconnects = 0
    final class Label { var stringValue = "" }
    let status = Label()
    func disconnectViewers(loggingOut:Bool) {
        precondition(!loggingOut)
        disconnects += 1
        desktopViewers.removeAll()
        preparingViewer = nil
        probe = nil
        activeConnections = 0
    }
    ${handler}
    func run() {
        for i in 1...100 {
            switch i % 4 {
            case 0: desktopViewers = [504: Viewer()]
            case 1: probe = 1
            case 2: preparingViewer = 1
            default: activeConnections = 1
            }
            handleMemoryPressure(.warning)
            precondition(disconnects == i-1)
            handleMemoryPressure([.warning,.critical])
            handleMemoryPressure(.critical)
            precondition(disconnects == i)
        }
    }
}
Harness().run()
`;
    execFileSync('swift',['-'],{input,encoding:'utf8'});
});

test('password vault uses Keychain master key, migrates legacy, and never downgrades', () => {
    const vault = between(main, '// BEGIN password-vault', '// END password-vault');
    const input = `
import Foundation
import CryptoKit
import IOKit
import Security
${vault}
let secret = ["macro": "s3cr3t-pass-!@#"]
let master = Data((0..<32).map { UInt8($0 + 1) })
let otherMaster = Data((0..<32).map { UInt8($0 + 33) })

// No V1 writes are possible: a missing or short master key refuses to seal.
precondition(PasswordVault.seal(secret, masterKey: nil) == nil)
precondition(PasswordVault.seal(secret, masterKey: Data([1,2,3])) == nil)
let sealed = PasswordVault.seal(secret, masterKey: master)!
let text = String(decoding: sealed, as: UTF8.self)
precondition(text.hasPrefix("RMACDP-ENC-V2\\n"))
precondition(!text.contains("s3cr3t-pass-!@#"), "plaintext leaked into ciphertext")
precondition(!text.contains("macro"), "account name leaked into ciphertext")

let opened = PasswordVault.open(sealed, masterKey: master)!
precondition(opened.passwords == secret && !opened.migrated)

// Wrong master key or no master key cannot decrypt a V2 envelope.
precondition(PasswordVault.open(sealed, masterKey: otherMaster) == nil)
precondition(PasswordVault.open(sealed, masterKey: nil) == nil)

// Tampering fails authentication tag.
var tampered = sealed
tampered[tampered.count - 1] ^= 0xff
precondition(PasswordVault.open(tampered, masterKey: master) == nil)

// Legacy plaintext JSON still opens and flags migration.
let legacy = try! JSONEncoder().encode(secret)
let migrated = PasswordVault.open(legacy, masterKey: master)!
precondition(migrated.passwords == secret && migrated.migrated)

// V1 ciphertext (from an older build) still opens and flags migration when
// the Keychain master key is available, but cannot be sealed again without it.
// Build an authentic V1 envelope the same way older RmacDP builds did.
let v1Salt = Data((0..<32).map { UInt8($0 + 7) })
let v1IKM = SymmetricKey(data: Data("MAC-UUID-A:501:rmacdp".utf8))
let v1Key = HKDF<SHA256>.deriveKey(inputKeyMaterial: v1IKM, salt: v1Salt,
                                   info: Data("local.rmacdp.password-store.v1".utf8), outputByteCount: 32)
let v1Box = try! AES.GCM.seal(try! JSONEncoder().encode(secret), using: v1Key)
let v1 = Data("RMACDP-ENC-V1\\n".utf8) + v1Salt + v1Box.combined!
let v1Opened = PasswordVault.open(v1, machineID: "MAC-UUID-A", uid: 501, masterKey: master)!
precondition(v1Opened.passwords == secret && v1Opened.migrated)
precondition(PasswordVault.open(v1, machineID: "MAC-UUID-B", uid: 501, masterKey: master) == nil)
`;
    execFileSync('swift', ['-'], { input, encoding: 'utf8' });
});
