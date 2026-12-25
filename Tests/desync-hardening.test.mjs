#!/usr/bin/env node
// Regression tests for state that must stay in sync with the launcher and
// for identity checks that must not depend on account-name spelling:
//   * the input shield stop path refreshes the badge, Connect button, setup
//     guide, and openViewer refuses to connect while the shield is inactive;
//   * saved passwords use one case-insensitive key per account;
//   * the resumed viewer keeps the color mode it was launched with and
//     auto-syncs the clipboard when a focused viewer becomes ready;
//   * the Lite Desktop reclaimer re-checks uid and executable path before the
//     delayed SIGKILL fallback;
//   * the msgport transport only accepts a port from its embedding parent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'Sources/main.swift'), 'utf8');
const viewer = readFileSync(join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const agent = readFileSync(join(root, 'Sources/LogoutAgent/main.swift'), 'utf8');
const msgport = readFileSync(join(root, 'Vendor/noVNC-ARD/ard/msgport-transport.js'), 'utf8');

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker}`);
    return source.slice(start, end);
}

test('an inactive input shield refreshes the launcher and blocks connecting', () => {
    const shield = between(main, 'final class ForeignInputShield {', 'final class Relay {');
    assert.match(shield, /var onStop: \(\(\) -> Void\)\?/);
    assert.match(shield, /let hadActiveTap = activeTap != nil\s+let stopHandler = onStop/);
    assert.match(shield, /if hadActiveTap, let stopHandler \{\s*DispatchQueue\.main\.async \{ stopHandler\(\) \}/);
    assert.doesNotMatch(shield, /let stopped = onStop/);

    const wiring = between(main, 'inputShield.onPasteShortcut =', 'viewerKeyMonitor =');
    assert.match(wiring, /inputShield\.onStop = \{ \[weak self\] in self\?\.handleInputShieldStopped\(\) \}/);

    const handler = between(main, 'private func handleInputShieldStopped() {', 'private func makeExperimentalHeroHeader');
    assert.match(handler, /updateShieldBadge\(\)/);
    assert.match(handler, /updateConnectButton\(\)/);
    assert.match(handler, /refreshSetupStatus\(\)/);
    assert.match(handler, /guard desktopViewers\.isEmpty, logoutAttempts\.isEmpty, probe == nil,\s*!openingViewer, installingLogoutFor == nil else \{ return \}/);

    const open = between(main, 'private func openViewer(username: String) {', 'guard let user = getpwnam(username)');
    assert.match(open, /guard inputShield\.isActive else \{/);
});

test('saved passwords use one case-insensitive key per account', () => {
    const vault = between(main, '// BEGIN password-vault', '// END password-vault');
    assert.match(vault, /static func accountKey\(_ name: String\) -> String \{\s*name\.trimmingCharacters\(in: \.whitespacesAndNewlines\)\.lowercased\(\)\s*\}/);
    assert.ok(vault.indexOf('static func accountKey') > vault.indexOf('static func open('),
        'accountKey belongs inside PasswordVault after open');
    assert.ok(vault.indexOf('static func accountKey') < vault.indexOf('enum PasswordKeychain'),
        'accountKey must not replace or move PasswordKeychain');
    assert.match(vault, /enum PasswordKeychain \{[\s\S]*private static func baseQuery\(\)/);

    const load = between(main, 'private func loadSavedPassword(for accountName: String) {',
        'private func savePassword(');
    assert.match(load, /PasswordVault\.accountKey\(accountName\)/);
    assert.match(load, /saved\.first \{ \$0\.key\.lowercased\(\) == key \}/);

    const save = between(main, 'private func savePassword(_ password: String, for accountName: String) {',
        'private func deletePassword(');
    assert.match(save, /PasswordVault\.accountKey\(accountName\)/);
    assert.match(save, /case \.keyUnavailable:\s*\/\/ Never overwrite/);
    assert.match(save, /for existing in Array\(dict\.keys\) where existing\.lowercased\(\) == key/);
    assert.match(save, /dict\[key\] = password/);

    const remove = between(main, 'private func deletePassword(for accountName: String) {',
        '@objc private func launcherTabChanged()');
    assert.match(remove, /PasswordVault\.accountKey\(accountName\)/);
    assert.match(remove, /for existing in Array\(dict\.keys\) where existing\.lowercased\(\) == key/);
});

test('viewer resume keeps the launch color mode and syncs the clipboard on connect', () => {
    const recreate = between(viewer, 'private func recreateWebViewAndReconnect(port: UInt16, token: String) {',
        'private func postHibernatedForeignInputBatch');
    assert.match(recreate, /request: experimentalRequest,\s+preferThousands: preferThousands/);
    assert.doesNotMatch(recreate, /request: nil/);

    const connection = between(viewer, 'private var connectionUp = false {', 'private var frameSeen = false {');
    assert.doesNotMatch(connection, /syncLocalClipboardToRemote/,
        'clipboard sync must not touch the connectionUp didSet PR #6/#7 rewrite');
    const message = between(viewer, 'func userContentController(_ userContentController: WKUserContentController,',
        'func activate()');
    assert.doesNotMatch(message, /syncLocalClipboardToRemote/,
        'clipboard sync must stay out of the dual-deadline harness method');
    const deminiaturize = between(viewer, 'func windowDidDeminiaturize(',
        'private func installLocalActivityMonitor()');
    assert.match(deminiaturize, /if autoSyncClipboard \{\s*syncLocalClipboardToRemote\(\)/);
});

test('Lite Desktop reclaimer verifies PID identity before SIGKILL', () => {
    const reclaimer = between(agent, '// BEGIN lite-desktop-reclaimer', '// END lite-desktop-reclaimer');
    assert.match(reclaimer, /static func parseProcessIdentities\(_ output: String\)/);
    assert.match(reclaimer, /static func processIdentities\(pids: \[pid_t\]\)/);
    assert.match(reclaimer, /static func shouldForceKill\(/);
    assert.match(reclaimer, / identities\[target\.pid\],\s*Self\.shouldForceKill\(target: target, identity: identity, uid: self\.uid\) else \{ continue \}\s*_ = Darwin\.kill\(target\.pid, SIGKILL\)/);
    assert.doesNotMatch(reclaimer, /Darwin\.kill\(target\.pid, 0\)/);
});

test('msgport transport only accepts a port from the embedding parent', () => {
    assert.match(msgport, /if \(window\.parent === window \|\| ev\.source !== window\.parent\) return;/);
});
