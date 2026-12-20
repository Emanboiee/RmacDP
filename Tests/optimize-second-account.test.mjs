import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scriptPath = new URL('../optimize-second-account.sh', import.meta.url).pathname;
const mainPath = new URL('../Sources/main.swift', import.meta.url).pathname;
const source = readFileSync(scriptPath, 'utf8');
const mainSource = readFileSync(mainPath, 'utf8');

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
