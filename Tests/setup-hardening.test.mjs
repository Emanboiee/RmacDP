#!/usr/bin/env node
// Offline tests for RmacDP launcher setup UX & permission hardening.
//
// Pure policy blocks (AppLocationGuard, UpgradeTCCGuard, ScreenSharingAccess,
// InputMonitoringGuard, QuickSetup) are extracted from Sources/main.swift and
// compiled into Swift harnesses. Source wiring assertions cover AppDelegate
// integration (Input Monitoring pill, live account refresh, relaunch pill,
// Connect tooltips, Quick Setup runner, DMG guard alert, upgrade TCC tracking).
// Nothing here launches RmacDP, touches a live session, or runs sudo.

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync, execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, statSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'Sources/main.swift'), 'utf8');

function markedBlock(name) {
    const begin = main.indexOf(`// BEGIN ${name}`);
    const end = main.indexOf(`// END ${name}`, begin + 1);
    assert.ok(begin >= 0 && end > begin, `missing markers for ${name}`);
    return main.slice(begin, end);
}

function sliceFunction(signature) {
    const start = main.indexOf(signature);
    assert.ok(start >= 0, `missing function: ${signature}`);
    let depth = 0;
    for (let i = main.indexOf('{', start); i < main.length; i++) {
        if (main[i] === '{') depth++;
        else if (main[i] === '}' && --depth === 0) return main.slice(start, i + 1);
    }
    throw new Error(`unbalanced braces in ${signature}`);
}

const hasSwift = spawnSync('/usr/bin/swiftc', ['--version'], {encoding: 'utf8'}).status === 0;

function runSwift(source, args = []) {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-setup-hardening-'));
    try {
        const file = join(dir, 'harness.swift');
        const bin = join(dir, 'harness');
        writeFileSync(file, source);
        const compiled = spawnSync('/usr/bin/swiftc', [file, '-o', bin], {encoding: 'utf8'});
        assert.equal(compiled.status, 0, compiled.stderr);
        const run = spawnSync(bin, args, {encoding: 'utf8'});
        assert.equal(run.status, 0, run.stderr || run.stdout);
        return run.stdout.trim();
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
}

test('AppLocationGuard classifies DMG volumes, AppTranslocation, and /Applications', {skip: !hasSwift}, () => {
    const block = markedBlock('app-location-guard');
    const out = runSwift(`
import Foundation
${block}
precondition(AppLocationGuard.classify(bundlePath: "/Applications/RmacDP.app") == .normal)
precondition(AppLocationGuard.classify(bundlePath: "/Users/kyson/Applications/RmacDP.app") == .normal)
precondition(AppLocationGuard.classify(bundlePath: "/Volumes/RmacDP/RmacDP.app") == .diskImage)
precondition(AppLocationGuard.classify(bundlePath: "/Volumes/RmacDP Installer 1/RmacDP.app") == .diskImage)
precondition(AppLocationGuard.classify(bundlePath: "/private/var/folders/2d/zm7_vzqs7h78wq6wc44_yjgw0000gn/T/AppTranslocation/1234-5678-ABCD-0001/d/RmacDP.app") == .translocated)
// A translocated DMG path containing both markers is still translocated.
precondition(AppLocationGuard.classify(bundlePath: "/Volumes/RmacDP/AppTranslocation/XYZ/RmacDP.app") == .translocated)
print("ok")
`);
    assert.equal(out, 'ok');
});

test('UpgradeTCCGuard warns only for a different previously trusted build that is now untrusted', {skip: !hasSwift}, () => {
    const block = markedBlock('upgrade-tcc-guard');
    const out = runSwift(`
import Foundation
${block}
// Fresh install (no lastTrustedBundleVersion yet): never warn.
precondition(!UpgradeTCCGuard.shouldWarn(currentVersion: "16", lastTrustedVersion: nil, isTrusted: false))
// Same version untrusted (user turned permission off manually): not an upgrade.
precondition(!UpgradeTCCGuard.shouldWarn(currentVersion: "16", lastTrustedVersion: "16", isTrusted: false))
// Trusted after upgrading: never warn (and record current version).
precondition(!UpgradeTCCGuard.shouldWarn(currentVersion: "17", lastTrustedVersion: "16", isTrusted: true))
// Upgraded from a previously trusted build, now untrusted: warn.
precondition(UpgradeTCCGuard.shouldWarn(currentVersion: "17", lastTrustedVersion: "16", isTrusted: false))
// Missing or empty versions never trigger a false alarm.
precondition(!UpgradeTCCGuard.shouldWarn(currentVersion: nil, lastTrustedVersion: "16", isTrusted: false))
precondition(!UpgradeTCCGuard.shouldWarn(currentVersion: "17", lastTrustedVersion: "", isTrusted: false))
precondition(UpgradeTCCGuard.tccResetAdvice.contains("remove (−)"))
precondition(UpgradeTCCGuard.tccResetAdvice.contains("Relaunch"))
print("ok")
`);
    assert.equal(out, 'ok');
});

test('ScreenSharingAccess.classify handles unrestricted groups, members, non-members, and unknown', {skip: !hasSwift}, () => {
    const block = markedBlock('screen-sharing-access');
    const out = runSwift(`
import Foundation
${block}
// "All users" mode: com.apple.access_screensharing group does not exist.
precondition(ScreenSharingAccess.classify(groupExitCode: 64, memberExitCode: 64,
    memberOutput: "dseditgroup: Group not found: com.apple.access_screensharing") == .allowed)
// Group exists and target is a member.
precondition(ScreenSharingAccess.classify(groupExitCode: 0, memberExitCode: 0,
    memberOutput: "yes rmacdp2 is a member of group com.apple.access_screensharing") == .allowed)
// Group exists and target is NOT a member (case-insensitive matching).
precondition(ScreenSharingAccess.classify(groupExitCode: 0, memberExitCode: 1,
    memberOutput: "no rmacdp2 is NOT a member of group com.apple.access_screensharing") == .notAllowed)
// Unknown: timeout/nil status or unexpected output.
precondition(ScreenSharingAccess.classify(groupExitCode: nil, memberExitCode: nil, memberOutput: nil) == .unknown)
precondition(ScreenSharingAccess.classify(groupExitCode: 1, memberExitCode: nil, memberOutput: "dseditgroup: permission denied") == .unknown)
precondition(ScreenSharingAccess.classify(groupExitCode: 0, memberExitCode: 0, memberOutput: "unexpected output") == .unknown)
print("ok")
`);
    assert.equal(out, 'ok');
});

test('InputMonitoringGuard warns without Input Monitoring or on a session-tap fallback', {skip: !hasSwift}, () => {
    const block = markedBlock('input-monitoring-guard');
    const out = runSwift(`
import Foundation
${block}
precondition(InputMonitoringGuard.needsWarning(listenEventAccess: true, usingHIDTap: true, shieldActive: true) == false)
precondition(InputMonitoringGuard.needsWarning(listenEventAccess: false, usingHIDTap: false, shieldActive: false) == true)
precondition(InputMonitoringGuard.needsWarning(listenEventAccess: false, usingHIDTap: true, shieldActive: true) == true)
precondition(InputMonitoringGuard.needsWarning(listenEventAccess: true, usingHIDTap: false, shieldActive: true) == true)
precondition(InputMonitoringGuard.settingsURL.contains("Privacy_ListenEvent"))
print("ok")
`);
    assert.equal(out, 'ok');

    assert.match(main, /CGPreflightListenEventAccess\(\)/);
    assert.match(main, /CGRequestListenEventAccess\(\)/);
    assert.match(main, /Privacy_ListenEvent/);
    assert.match(main, /inputMonitoringPill/);
    const shieldStart = sliceFunction('    @discardableResult\n    func start(promptForAccessibility: Bool) -> Bool {');
    assert.match(shieldStart, /\.cghidEventTap/);
    assert.match(shieldStart, /\.cgSessionEventTap/);
    assert.match(main, /var usingHIDTap: Bool/);
});

test('QuickSetup.arguments validates inputs, uses quoted argv only, and compiles with osacompile', {skip: !hasSwift}, () => {
    const quickSetup = markedBlock('quick-setup');
    const logoutGuard = main.slice(main.indexOf('struct LogoutGuard {'),
        main.indexOf('    /// Runs the narrow helper', main.indexOf('struct LogoutGuard {'))) + '}';

    const dir = mkdtempSync(join(tmpdir(), "User's RmacDP & Mac-"));
    try {
        const bundle = join(dir, "RmacDP & Test's.app");
        const script = join(bundle, 'Contents/Resources/QuickSetup/quick-setup.sh');
        const agent = join(bundle, 'Contents/Helpers/RmacDP Logout Agent.app');
        mkdirSync(dirname(script), {recursive: true});
        mkdirSync(agent, {recursive: true});
        writeFileSync(script, '#!/bin/bash\nexit 0\n');
        const passwordFile = join(dir, 'secret file with spaces & quote\'.pw');
        const secret = 's3cr3t-&-"\'-$HOME-`id`-password';
        writeFileSync(passwordFile, secret, {mode: 0o600});
        chmodSafe(passwordFile);

        const bundleJSON = JSON.stringify(bundle);
        const pwJSON = JSON.stringify(passwordFile);
        const agentJSON = JSON.stringify(agent);

        const out = runSwift(`
import Foundation
${logoutGuard}
${quickSetup}

let bundle = URL(fileURLWithPath: ${bundleJSON})
let passwordFile = ${pwJSON}
let agentApp = ${agentJSON}
let secret = ${JSON.stringify(secret)}

// Invalid targets / invokers / missing actions / missing script all return nil.
var opts = QuickSetup.Options(target: "root", invoker: "kyson", enableSharing: true)
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") == nil)
opts.target = "kyson"
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") == nil, "target == invoker rejected")
opts.target = "-rf"
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") == nil, "leading dash rejected")
opts.target = "bad; touch /tmp/pwned"
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") == nil, "shell metachars rejected")
opts.target = "validTarget"
opts.enableSharing = false
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") == nil, "missing actions rejected")
opts.enableSharing = true
opts.invoker = "bad invoker!"
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: opts.invoker) == nil, "bad invoker rejected")

// Missing script fails closed.
let emptyBundle = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
opts.invoker = "kyson"
precondition(QuickSetup.arguments(bundle: emptyBundle, options: opts, invoker: "kyson") == nil, "missing script rejected")

// Missing password file when creating a user fails closed.
opts.createUser = true
opts.fullName = "Second User"
opts.passwordFile = passwordFile + ".does-not-exist"
precondition(QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") == nil)

// Full valid options: every user value must appear only in argv, never in source.
opts.passwordFile = passwordFile
opts.enableSharing = true
opts.liteDesktop = true
opts.installLogout = true
opts.agentApp = agentApp
guard let argv = QuickSetup.arguments(bundle: bundle, options: opts, invoker: "kyson") else {
    fatalError("expected valid arguments")
}
precondition(argv[0] == "-e")
let scriptSource = argv[1]
precondition(scriptSource.contains("quoted form of"))
precondition(scriptSource.contains("administrator privileges"))
for forbidden in [passwordFile, bundle.path, agentApp, "validTarget", "Second User"] {
    precondition(!scriptSource.contains(forbidden), "user input leaked into AppleScript source: \\(forbidden)")
}
precondition(argv.contains("--target") && argv[argv.firstIndex(of: "--target")! + 1] == "validTarget")
precondition(argv.contains("--invoker") && argv[argv.firstIndex(of: "--invoker")! + 1] == "kyson")
precondition(argv.contains("--create-user"))
precondition(argv.contains("--full-name") && argv[argv.firstIndex(of: "--full-name")! + 1] == "Second User")
precondition(argv.contains("--password-file") && argv[argv.firstIndex(of: "--password-file")! + 1] == passwordFile)
precondition(argv.contains("--enable-sharing"))
precondition(argv.contains("--lite-desktop"))
precondition(argv.contains("--install-logout"))
precondition(argv.contains("--agent-app") && argv[argv.firstIndex(of: "--agent-app")! + 1] == agentApp)
precondition(!String(decoding: try! JSONSerialization.data(withJSONObject: argv), as: UTF8.self).isEmpty)

// 0600 password-file helper creates a private file in NSTemporaryDirectory.
guard let created = QuickSetup.writePasswordFile(secret) else {
    fatalError("expected writePasswordFile to succeed")
}
let attrs = try! FileManager.default.attributesOfItem(atPath: created)
precondition(attrs[.posixPermissions] as? Int == 0o600)
precondition((created as NSString).hasPrefix(NSTemporaryDirectory()))
precondition(try! String(contentsOfFile: created, encoding: .utf8) == secret)
unlink(created)
print("argv:" + argv.dropFirst(2).joined(separator: "::"))
print("---")
print(scriptSource)
`, []);
        const [argvLine, sourceScript] = out.split('\n---\n');
        assert.ok(argvLine.startsWith('argv:'));
        assert.ok(!argvLine.includes(secret), 'password itself must not be in argv');

        // Compile the actual AppleScript source with osacompile.
        const scpt = join(dir, 'quick-setup.scpt');
        const compiled = spawnSync('/usr/bin/osacompile', ['-o', scpt, '-e', sourceScript], {encoding: 'utf8'});
        assert.equal(compiled.status, 0, compiled.stderr);
        assert.ok(existsSync(scpt));

        // Read-only proof of file permissions (0600).
        assert.equal(statSync(passwordFile).mode & 0o777, 0o600);
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});

function chmodSafe(path) {
    execFileSync('/bin/chmod', ['0600', path]);
}

test('launcher wiring: live account refresh, Input Monitoring pill, relaunch pill, and Connect tooltip', () => {
    const active = main.slice(main.indexOf('func applicationDidBecomeActive('),
        main.indexOf('private func makeSetupPill('));
    assert.match(active, /updateRecentAccounts\(\)/);
    assert.match(active, /let currentAccount = account\.stringValue\s+updateRecentAccounts\(\)\s+account\.stringValue = currentAccount/);
    assert.match(active, /refreshSetupStatus\(\)/);

    assert.match(main, /func openUsersAndGroupsSettings\(\)|private func openUsersAndGroupsSettings\(\)/);
    assert.match(main, /com\.apple\.Users-Groups-Settings\.extension/);
    assert.match(main, /account\.numberOfItems == 0 && username\.isEmpty/);

    // Input Monitoring pill is part of the setup row and updates from preflight + HID tap state.
    assert.match(main, /setupRow = NSStackView\(views: \[screenSharingPill, accessibilityPill, inputMonitoringPill/);
    const im = sliceFunction('    private func updateInputMonitoringPill()');
    assert.match(im, /CGPreflightListenEventAccess\(\)/);
    assert.match(im, /inputShield\.usingHIDTap/);
    assert.match(im, /inputMonitoringPill\.isHidden = !needsAccess/);
    const imClick = sliceFunction('    @objc private func requestInputMonitoringPermission()');
    assert.match(imClick, /CGRequestListenEventAccess\(\)/);
    assert.match(imClick, /InputMonitoringGuard\.settingsURL/);

    // Relaunch pill hidden unless relaunch is actionable.
    const connectBtn = sliceFunction('    private func updateConnectButton()');
    assert.match(connectBtn, /relaunchPill\.isHidden = !relaunchNeeded/);
    assert.match(connectBtn, /AXIsProcessTrusted\(\) && !inputShield\.isActive/);
    assert.match(connectBtn, /upgradeTCCWarning/);
    assert.match(connectBtn, /connect\.toolTip = nil/);
    assert.match(connectBtn, /Grant Accessibility and activate the input shield first\./);
    assert.match(connectBtn, /Select or create a second macOS account first\./);
    assert.match(connectBtn, /Enable Screen Sharing first\./);

    // Screen Sharing user-access verification wiring and Orange "Allow <target>" pill.
    assert.match(main, /dseditgroup/);
    assert.match(main, /checkmember/);
    assert.ok(main.includes('"Allow \\(target)"'));
    assert.ok(main.includes('Screen Sharing is on, but \\(target) is not allowed to connect. Click Quick Setup or Sharing Settings to allow \\(target).'));

    // DMG / App Translocation alert after window display.
    const launch = sliceFunction('    func applicationDidFinishLaunching(_ notification: Notification)');
    assert.match(launch, /AppLocationGuard\.classify\(bundlePath: Bundle\.main\.bundlePath\) != \.normal/);
    assert.match(launch, /showAppLocationWarning\(\)/);
    const warn = sliceFunction('    private func showAppLocationWarning()');
    assert.match(warn, /Open Applications Folder/);
    assert.match(warn, /Continue Anyway/);
    assert.match(warn, /activateFileViewerSelecting/);

    // Ad-hoc upgrade TCC tracking + Quick Setup runner contract.
    assert.match(main, /UpgradeTCCGuard\.lastTrustedKey/);
    assert.match(main, /lastTrustedBundleVersion/);
    const runner = sliceFunction('    private func runQuickSetup(_ selection: QuickSetupSelection)');
    assert.match(runner, /QuickSetup\.writePasswordFile/);
    assert.match(runner, /defer \{/);
    assert.match(runner, /unlink\(passwordFile\)/);
    assert.match(runner, /updateRecentAccounts\(\)/);
    assert.match(runner, /savePassword\(selection\.password, for: selection\.target\)/);
    assert.match(runner, /DispatchQueue\.global\(qos: \.userInitiated\)/);
    assert.doesNotMatch(runner, /sudo/);
});

test('ConnectRequirements gates Connect on Screen Sharing, account access, and up-to-date Logout Ready', () => {
    const sharingAccess = markedBlock('screen-sharing-access');
    const logoutCore = main.slice(main.indexOf('struct LogoutGuard {'),
                                  main.indexOf('    /// Runs the narrow helper')) + '\n}\n';
    const logoutSetup = main.slice(main.indexOf('enum LogoutSetup {'),
                                   main.indexOf('    static func inspect(')) + '\n}\n';
    const connectReqs = markedBlock('connect-requirements');
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-connect-reqs-'));
    try {
        const installedHelper = join(dir, 'installed-helper');
        const bundledHelper = join(dir, 'bundled-helper');
        const installedAgent = join(dir, 'installed-agent');
        const bundledAgent = join(dir, 'bundled-agent');
        writeFileSync(installedHelper, 'v1');
        writeFileSync(bundledHelper, 'v1');
        writeFileSync(installedAgent, 'agent-v1');
        writeFileSync(bundledAgent, 'agent-v1');

        const swiftSource = `
import Foundation
${sharingAccess}
${logoutCore}
${logoutSetup}
${connectReqs}

func eval(
    relayReady: Bool = true,
    busy: Bool = false,
    shieldActive: Bool = true,
    differentAccount: Bool = true,
    sharingReady: Bool? = true,
    sharingAccess: ScreenSharingAccess = .allowed,
    logsOutOnClose: Bool = true,
    logoutState: LogoutSetup = .ready
) -> ConnectRequirements {
    ConnectRequirements.evaluate(
        relayReady: relayReady,
        busy: busy,
        shieldActive: shieldActive,
        differentAccount: differentAccount,
        accountName: "macro",
        sharingReady: sharingReady,
        sharingAccess: sharingAccess,
        logsOutOnClose: logsOutOnClose,
        logoutState: logoutState
    )
}

precondition(eval() == .ready)
precondition(eval(busy: true) == .busy)
precondition(eval(relayReady: false) == .relayStarting)
precondition(eval(shieldActive: false) == .shieldRequired)
precondition(eval(differentAccount: false) == .accountRequired)
precondition(eval(sharingReady: false) == .sharingRequired)
precondition(eval(sharingReady: nil) == .sharingRequired)
precondition(eval(sharingAccess: .notAllowed) == .sharingAccessRequired("macro"))
// Automatic logout ON requires .ready (blocks .install, .repair/outdated, .permission, .denied).
precondition(eval(logsOutOnClose: true, logoutState: .install) == .logoutRequired(.install))
precondition(eval(logsOutOnClose: true, logoutState: .repair) == .logoutRequired(.repair))
precondition(eval(logsOutOnClose: true, logoutState: .permission) == .logoutRequired(.permission))
precondition(eval(logsOutOnClose: true, logoutState: .denied) == .logoutRequired(.denied))
// Automatic logout OFF (24/7 mode) does not require logout setup.
precondition(eval(logsOutOnClose: false, logoutState: .install) == .ready)
precondition(eval(logsOutOnClose: false, logoutState: .repair) == .ready)

// Outdated installed helper or agent is flagged by installedFilesCurrent().
precondition(LogoutSetup.installedFilesCurrent(
    installedHelper: ${JSON.stringify(installedHelper)},
    bundledHelper: ${JSON.stringify(bundledHelper)},
    installedAgent: ${JSON.stringify(installedAgent)},
    bundledAgent: ${JSON.stringify(bundledAgent)}
))
try! Data("agent-v2".utf8).write(to: URL(fileURLWithPath: ${JSON.stringify(bundledAgent)}))
precondition(!LogoutSetup.installedFilesCurrent(
    installedHelper: ${JSON.stringify(installedHelper)},
    bundledHelper: ${JSON.stringify(bundledHelper)},
    installedAgent: ${JSON.stringify(installedAgent)},
    bundledAgent: ${JSON.stringify(bundledAgent)}
))
print("ok")
`;
        const out = runSwift(swiftSource);
        assert.equal(out.trim(), 'ok');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
