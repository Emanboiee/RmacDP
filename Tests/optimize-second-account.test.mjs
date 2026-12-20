import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const scriptPath = new URL('../optimize-second-account.sh', import.meta.url).pathname;
const source = readFileSync(scriptPath, 'utf8');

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
});
