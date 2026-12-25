import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scriptPath = new URL('../optimize-second-account.sh', import.meta.url).pathname;
const mainPath = new URL('../Sources/main.swift', import.meta.url).pathname;
const agentPath = new URL('../Sources/LogoutAgent/main.swift', import.meta.url).pathname;
const source = readFileSync(scriptPath, 'utf8');
const mainSource = readFileSync(mainPath, 'utf8');
const agentSource = readFileSync(agentPath, 'utf8');

function between(text, start, end) {
    const a = text.indexOf(start);
    const b = text.indexOf(end, a);
    assert.ok(a >= 0 && b > a, `missing slice ${start} .. ${end}`);
    return text.slice(a, b);
}

function runLib(snippet, args = []) {
    return execFileSync('/bin/bash', ['-c', `RMACDP_LITE_LIB_ONLY=1 source "$1"; shift; ${snippet}`, '--', scriptPath, ...args], {
        encoding: 'utf8',
    });
}

test('optimize-second-account.sh has valid bash syntax and refuses unsafe targets', () => {
    execFileSync('/bin/bash', ['-n', scriptPath]);

    const cases = [
        ['root', '0', 'owner', 'owner', false],
        ['daemon', '1', 'owner', 'owner', false],
        ['owner', '501', 'owner', 'other', false],
        ['owner', '501', 'other', 'owner', false],
        ['Owner', '501', 'owner', 'other', false],
        ['OWNER', '501', 'other', 'owner', false],
        ['bad name', '504', 'owner', 'owner', false],
        ['-flag', '504', 'owner', 'owner', false],
        ['macro', '500', 'owner', 'owner', false],
        ['macro', '504', 'owner', 'owner', true],
        ['macro.2_test-a', '505', 'owner', 'owner', true],
    ];
    for (const [target, uid, invoker, consoleUser, ok] of cases) {
        const res = runLib('if rmacdp_lite_validate_target "$1" "$2" "$3" "$4" 2>/dev/null; then echo ok; else echo refused; fi',
            [target, uid, invoker, consoleUser]).trim();
        assert.equal(res, ok ? 'ok' : 'refused', `case ${target}/${uid}/${invoker}/${consoleUser}`);
    }
});

test('allowlist never includes essential macOS, Screen Sharing, Accessibility, or RmacDP services', () => {
    const labels = runLib('printf "%s\\n" "${RMACDP_LITE_AGENTS[@]}"').trim().split('\n');
    assert.ok(labels.length >= 80, `expected >= 80 bloat labels, got ${labels.length}`);
    assert.equal(new Set(labels).size, labels.length, 'no duplicate LaunchAgent labels');

    const forbidden = [
        /screensharing/i,
        /loginwindow/i,
        /\.finder$/i,
        /\.dock$/i,
        /windowmanager/i,
        /systemuiserver/i,
        /controlcenter/i,
        /\.tccd$/i,
        /\.secd$/i,
        /\.trustd$/i,
        /cfprefsd/i,
        /distnoted/i,
        /universalaccess/i,
        /accessibility/i,
        /textinput/i,
        /coreaudio/i,
        /rmacdp/i,
        /nsurlsessiond/i,
        /pboard/i,
    ];
    for (const label of labels) {
        assert.match(label, /^com\.apple\.[A-Za-z0-9._-]+$/, `label must be com.apple.*: ${label}`);
        for (const rx of forbidden) {
            assert.doesNotMatch(label, rx, `essential service ${label} must never be disabled`);
        }
    }
});

test('dry-run apply and restore are symmetric and never touch live state', () => {
    // Use an offline mock id/console check via lib functions rather than real system accounts.
    const applyOut = runLib(`
        DRY_RUN=1
        for label in "\${RMACDP_LITE_AGENTS[@]}"; do
            rmacdp_lite_run launchctl disable "gui/504/$label"
        done
        rmacdp_lite_apply_defaults macro
    `);
    const restoreOut = runLib(`
        DRY_RUN=1
        for label in "\${RMACDP_LITE_AGENTS[@]}"; do
            rmacdp_lite_run launchctl enable "gui/504/$label"
        done
        rmacdp_lite_restore_defaults macro
    `);
    assert.match(applyOut, /\[dry-run\] launchctl disable gui\/504\/com\.apple\.chronod/);
    assert.match(applyOut, /\[dry-run\] sudo -u macro defaults write com\.apple\.universalaccess reduceTransparency -bool true/);
    assert.match(restoreOut, /\[dry-run\] launchctl enable gui\/504\/com\.apple\.chronod/);
    assert.match(restoreOut, /\[dry-run\] sudo -u macro defaults delete com\.apple\.universalaccess reduceTransparency/);
    assert.doesNotMatch(source, /csrutil|bootout|\/System\/Library\/LaunchAgents\//);

    const markerDryRun = runLib(`
        DRY_RUN=1
        rmacdp_lite_write_marker 504 95
        rmacdp_lite_remove_marker 504
    `);
    assert.match(markerDryRun, /\[dry-run\] write marker .*lite-desktop-504/);
    assert.match(markerDryRun, /\[dry-run\] rm -f .*lite-desktop-504/);
});

test('LiteDesktopSetup builds safe argv-only osascript commands and compiles cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-lite-setup-'));
    try {
        const bundle = join(dir, 'RmacDP.app');
        const bundledScript = join(bundle, 'Contents/Resources/LiteDesktop/optimize-second-account.sh');
        mkdirSync(join(bundle, 'Contents/Resources/LiteDesktop'), { recursive: true });
        writeFileSync(bundledScript, '#!/bin/bash\nexit 0\n');

        const harness = join(dir, 'check.swift');
        const bin = join(dir, 'check');
        writeFileSync(harness, `
import Foundation
import Darwin
${between(mainSource, 'struct LogoutGuard {', '    /// Runs the narrow helper')}
}
${between(mainSource, 'enum LogoutSetup {', '// END logout-setup')}
${between(mainSource, 'enum LiteDesktopSetup: Equatable {', '// END lite-desktop-setup')}

let url = URL(fileURLWithPath: ${JSON.stringify(bundle)})
for bad in ["", "me", "bad name", "-flag", "foo;bar"] {
    precondition(LiteDesktopSetup.arguments(bundle: url, target: bad, invoker: "me", enable: true) == nil)
}
precondition(LiteDesktopSetup.arguments(bundle: url.deletingLastPathComponent(), target: "other", invoker: "me", enable: true) == nil)
let applyArgs = LiteDesktopSetup.arguments(bundle: url, target: "other", invoker: "me", enable: true)!
precondition(applyArgs[0] == "-e")
precondition(applyArgs[2] == ${JSON.stringify(bundledScript)})
precondition(applyArgs[3] == "--apply")
precondition(applyArgs[4] == "other")
precondition(applyArgs[5] == "me")
precondition(applyArgs[6].contains("other"))
let restoreArgs = LiteDesktopSetup.arguments(bundle: url, target: "other", invoker: "me", enable: false)!
precondition(restoreArgs[3] == "--restore")
precondition(LiteDesktopSetup.markerPath(for: 504) == "/Library/Application Support/RmacDP/lite-desktop-504")
print(applyArgs[1])
`);
        execFileSync('/usr/bin/swiftc', [harness, '-o', bin]);
        const appleScript = execFileSync(bin, [], { encoding: 'utf8' });
        // Verify the AppleScript source parses cleanly with osacompile without running it.
        const scptOut = join(dir, 'check.scpt');
        execFileSync('/usr/bin/osacompile', ['-o', scptOut, '-e', appleScript]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('shell and Swift protected executable lists are identical', () => {
    const shellExes = runLib('printf "%s\\n" "${RMACDP_LITE_PROTECTED_EXES[@]}"').trim().split('\n');
    assert.ok(shellExes.length > 0, 'shell protected list must not be empty');
    assert.equal(new Set(shellExes).size, shellExes.length, 'no duplicate shell protected executables');

    const swiftBlock = between(agentSource, 'static let protectedExecutables: Set<String> = [', '\n    ]');
    const swiftExes = [...swiftBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(swiftExes.length > 0, 'Swift protected list must not be empty');
    assert.equal(new Set(swiftExes).size, swiftExes.length, 'no duplicate Swift protected executables');

    assert.deepEqual(
        new Set(swiftExes),
        new Set(shellExes),
        'RMACDP_LITE_PROTECTED_EXES and LiteDesktopReclaimer.protectedExecutables must match exactly',
    );
    for (const keepAlive of ['sharingd', 'AirPlayUIAgent', 'FolderActionsDispatcher', 'icdd', 'WallpaperAgent']) {
        assert.ok(shellExes.includes(keepAlive), `KeepAlive agent ${keepAlive} must stay protected`);
    }
});

test('protect-list reclaim and LiteDesktopReclaimer protect core/user apps and prevent respawn loops', () => {
    const plugins = runLib('printf "%s\\n" "${RMACDP_LITE_PLUGINS[@]}"').trim().split('\n');
    assert.ok(plugins.length >= 30, `expected >= 30 ignored plugins, got ${plugins.length}`);
    assert.equal(new Set(plugins).size, plugins.length, 'no duplicate plugin bundle IDs');

    const protectedPaths = [
        '/Applications/Roblox.app/Contents/MacOS/RobloxPlayer',
        '/Applications/Revolution Macro.app/Contents/MacOS/Revolution Macro',
        '/usr/local/libexec/rmacdp-logout-agent/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent',
        '/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder',
        '/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock',
        '/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent',
        '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent',
        '/System/Library/PrivateFrameworks/AccessibilitySharedSupport.framework/Versions/A/Resources/axassetsd',
        '/usr/libexec/sharingd',
    ];
    for (const p of protectedPaths) {
        const res = runLib('if rmacdp_lite_is_protected_proc "$1"; then echo protected; else echo target; fi', [p]).trim();
        assert.equal(res, 'protected', `must protect ${p}`);
    }
    const targetPaths = [
        '/System/Library/PrivateFrameworks/SiriTTSService.framework/sirittsd',
        '/System/Library/PrivateFrameworks/IntelligencePlatformCompute.framework/Versions/A/XPCServices/IntelligencePlatformComputeService.xpc/Contents/MacOS/IntelligencePlatformComputeService',
        '/System/Applications/Weather.app/Contents/PlugIns/WeatherWidget.appex/Contents/MacOS/WeatherWidget',
        '/usr/libexec/duetexpertd',
    ];
    for (const p of targetPaths) {
        const res = runLib('if rmacdp_lite_is_protected_proc "$1"; then echo protected; else echo target; fi', [p]).trim();
        assert.equal(res, 'target', `should reclaim ${p}`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-reclaimer-'));
    try {
        const harness = join(dir, 'reclaim.swift');
        const bin = join(dir, 'reclaim');
        writeFileSync(harness, `
import Foundation
import CoreGraphics
import Darwin
${between(agentSource, '// BEGIN lite-desktop-reclaimer', '// END lite-desktop-reclaimer')}

let sample = """
  50010 /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder
  50069 /System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent
  50113 /System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight
  50260 /Applications/Roblox.app/Contents/MacOS/RobloxPlayer
  50723 /System/Applications/Weather.app/Contents/PlugIns/WeatherWidget.appex/Contents/MacOS/WeatherWidget
  50800 /System/Library/PrivateFrameworks/IntelligencePlatformCompute.framework/Versions/A/XPCServices/IntelligencePlatformComputeService.xpc/Contents/MacOS/IntelligencePlatformComputeService
  50999 /usr/local/libexec/rmacdp-logout-agent/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent
"""
let parsed = LiteDesktopReclaimer.parseProcessList(sample)
precondition(parsed.count == 7)
precondition(LiteDesktopReclaimer.processMatches("504 /System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight", uid: 504, path: "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight"))
precondition(!LiteDesktopReclaimer.processMatches("501 /System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight", uid: 504, path: "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight"))
precondition(!LiteDesktopReclaimer.processMatches("504 /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder", uid: 504, path: "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight"))
precondition(!LiteDesktopReclaimer.processMatches("", uid: 504, path: "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight"))
// The live ps column and parseProcessList must name the same full path.
let selfLine = LiteDesktopReclaimer.currentProcessLine(pid: getpid()) ?? ""
let selfParts = selfLine.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
precondition(selfParts.count == 2)
precondition(uid_t(String(selfParts[0])) == getuid())
let selfPath = String(selfParts[1]).trimmingCharacters(in: .whitespaces)
precondition(!selfPath.isEmpty)
precondition(LiteDesktopReclaimer.processMatches(selfLine, uid: getuid(), path: selfPath))
let parsedSelf = LiteDesktopReclaimer.parseProcessList("\\(getpid()) \\(selfPath)")
precondition(parsedSelf.count == 1 && parsedSelf[0].path == selfPath)

// Batch ps parser: signed negative UIDs and malformed lines are rejected.
let psOutput = """
  40001     504 /System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight
  40002     504 /System/Library/PrivateFrameworks/SiriTTSService.framework/sirittsd
  40003       0 /usr/libexec/sharingd
  40004      -2 /System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight
  40005     501 /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder
  40006    -501 /usr/libexec/duetexpertd
  40007     abc /usr/libexec/duetexpertd
  40008     504
  garbage line
  1     504 /usr/libexec/duetexpertd
"""
let identities = LiteDesktopReclaimer.parseProcessIdentities(psOutput)
precondition(identities.count == 4)
precondition(identities[40001]?.uid == 504)
precondition(identities[40001]?.executable == "Spotlight")
precondition(identities[40001]?.path == "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight")
precondition(identities[40002]?.executable == "sirittsd")
precondition(identities[40003]?.uid == 0 && identities[40003]?.executable == "sharingd")
precondition(identities[40005]?.uid == 501 && identities[40005]?.executable == "Finder")
precondition(identities[40004] == nil && identities[40006] == nil && identities[40007] == nil && identities[40008] == nil && identities[1] == nil)
precondition(LiteDesktopReclaimer.parseProcessIdentities("").isEmpty)
// Live single-PID batch ps must agree with the parser and currentProcessLine.
let liveIdentities = LiteDesktopReclaimer.processIdentities(pids: [getpid(), getpid(), 1])
precondition(liveIdentities.count == 1)
precondition(liveIdentities[getpid()]?.uid == getuid())
precondition(liveIdentities[getpid()]?.executable == (selfPath as NSString).lastPathComponent)

// SIGKILL verification predicate: only the exact same uid + executable +
// unprotected identity may be force-killed after the 0.8s grace period.
let target = (pid: pid_t(40001), path: "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight", executable: "Spotlight")
let selfID = (uid: uid_t(504), path: target.path, executable: target.executable)
precondition(LiteDesktopReclaimer.shouldForceKill(target: target, identity: selfID, uid: 504))
// Recycled PID with a different executable (even unprotected) -> refused.
let otherExe = (uid: uid_t(504), path: "/System/Library/PrivateFrameworks/SiriTTSService.framework/sirittsd", executable: "sirittsd")
precondition(!LiteDesktopReclaimer.shouldForceKill(target: target, identity: otherExe, uid: 504))
// Same executable name from a different path -> refused.
let otherPath = (uid: uid_t(504), path: "/usr/local/bin/Spotlight", executable: "Spotlight")
precondition(!LiteDesktopReclaimer.shouldForceKill(target: target, identity: otherPath, uid: 504))
// Recycled PID with a different uid, including -2 -> refused.
let otherUID = (uid: uid_t(501), path: target.path, executable: target.executable)
precondition(!LiteDesktopReclaimer.shouldForceKill(target: target, identity: otherUID, uid: 504))
let parsedNegativeUID = LiteDesktopReclaimer.parseProcessIdentities("  40001     -2 \\(target.path)")
precondition(parsedNegativeUID.isEmpty)
// Protected executable -> refused, even at the same uid.
let protectedPath = "/usr/libexec/sharingd"
let protectedTarget = (pid: pid_t(40003), path: protectedPath, executable: "sharingd")
let protectedID = (uid: uid_t(504), path: protectedPath, executable: "sharingd")
precondition(!LiteDesktopReclaimer.shouldForceKill(target: protectedTarget, identity: protectedID, uid: 504))
// Missing (exited) PID -> refused.
precondition(!LiteDesktopReclaimer.shouldForceKill(target: target, identity: nil, uid: 504))

let reclaimer = LiteDesktopReclaimer(uid: 504, supportDirectory: ${JSON.stringify(dir)}, initialDelay: 0)
precondition(!LiteDesktopReclaimer.isEnabled(for: 504, supportDirectory: ${JSON.stringify(dir)}))

// First pass selects Spotlight, WeatherWidget, IntelligencePlatformComputeService;
// never Finder, ScreensharingAgent, Roblox, or self.
let first = reclaimer.selectTargets(from: parsed, selfPID: 50999)
precondition(first.map(\\.executable) == ["Spotlight", "WeatherWidget", "IntelligencePlatformComputeService"])

// Second pass: Spotlight respawned with a new PID -> circuit breaker blacklists it;
// chronod is new -> selected once.
let secondInput: [(pid: pid_t, path: String, executable: String)] = [
    (60001, "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight", "Spotlight"),
    (60002, "/System/Library/PrivateFrameworks/ChronoCore.framework/Support/chronod", "chronod"),
]
let second = reclaimer.selectTargets(from: secondInput, selfPID: 50999)
precondition(second.map(\\.executable) == ["chronod"])
precondition(reclaimer.skippedRespawners.contains("Spotlight"))

// Third pass: neither Spotlight nor chronod is signaled again.
let third = reclaimer.selectTargets(from: [
    (70001, "/System/Library/CoreServices/Spotlight.app/Contents/MacOS/Spotlight", "Spotlight"),
    (70002, "/System/Library/PrivateFrameworks/ChronoCore.framework/Support/chronod", "chronod"),
], selfPID: 50999)
precondition(third.isEmpty)
precondition(reclaimer.skippedRespawners.contains("chronod"))
print("OK")
`);
        execFileSync('/usr/bin/swiftc', [harness, '-o', bin]);
        assert.equal(execFileSync(bin, [], { encoding: 'utf8' }).trim(), 'OK');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
