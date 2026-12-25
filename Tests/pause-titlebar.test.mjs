// Offline wiring tests for the viewer's titlebar accessories and
// hibernate/resume lifecycle hooks not duplicated by larger-design-audit.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const ardHtmlSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
const ardPatchSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker} after ${startMarker}`);
    return source.slice(start, end);
}

test('Paste and Disconnect titlebar accessories use measured layout without manual Pause Video', () => {
    const install = between(viewerSource, 'private func installTitlebarAccessories() {',
                            '@objc private func disconnectFromTitlebar()');
    assert.match(install, /#selector\(pasteClipboardToRemote\)/);
    assert.match(install, /#selector\(disconnectFromTitlebar\)/);
    assert.match(install, /ViewerTitlebarLayout\.containerWidth\(buttonWidths:/);
    assert.match(install, /ViewerTitlebarLayout\.install\(button: pasteBtn, in: pasteContainer\)/);
    assert.match(install, /ViewerTitlebarLayout\.install\(button: disconnectBtn, in: disconnectContainer\)/);
    assert.doesNotMatch(viewerSource, /NSButton\(title:\s*"Pause Video"/);
});

test('Paste stays enabled while connected and not hibernated or view-only', () => {
    const update = between(viewerSource, 'private func updateTitlebarButtons() {',
                           'private func resetIdleHibernationAttempt');
    assert.match(update, /pasteClipboardButton\?\.isEnabled = !stopped && connectionUp && !webViewHibernated/);
    assert.match(update, /disconnectTitlebarButton\?\.isEnabled = !stopped/);

    const paste = between(viewerSource, '@objc func pasteClipboardToRemote() {',
                          '/// Invokes a private single-BOOL WebKit setter');
    assert.match(paste, /guard !stopped, connectionUp, !webViewHibernated, !viewOnlyLocked else \{ return \}/);
});

test('hibernate placeholder Resume button wakes manually and hibernation resets idle clock cleanly', () => {
    const placeholder = between(viewerSource, 'private func showHibernatePlaceholder() {',
                                '@objc private func wakeFromOverlay()');
    assert.match(placeholder, /NSButton\(title: "Resume Video",\s*target: self, action: #selector\(wakeFromOverlay\)\)/);

    const hibernate = between(viewerSource, 'private func hibernateWebViewIfPossible(generation: Int) {',
                              'private func enterWebViewHibernation()');
    assert.match(hibernate, /path: "\/__rmacdp\/hibernate"/);
    assert.match(hibernate, /self\.lastHumanActivity = Date\(\)\s*\n\s*self\.enterWebViewHibernation\(\)/);
    assert.doesNotMatch(hibernate, /self\.noteHumanActivity\(\)/,
                        'noteHumanActivity cancels in-flight hibernation and clears autoHibernated');
});

test('hibernated viewer settles logout immediately and keeps page/relay hooks wired', () => {
    const logout = between(viewerSource, 'func requestLogoutShortcut(completion: @escaping (Bool) -> Void) {',
                           'private func forwardLogoutShortcut()');
    assert.match(logout, /guard !webViewHibernated else \{\s*completion\(false\)\s*return\s*\}/);

    assert.match(ardHtmlSource, /window\.__rmacdpExportHibernateState\s*=/);
    assert.match(ardHtmlSource, /window\.__rmacdpForwardForeignInputBatch\s*=/);
    assert.match(ardPatchSource, /RFB\.prototype\.ardExportHibernateState = function/);
    assert.match(ardPatchSource, /RFB\.prototype\.ardForwardForeignInput = function/);
});
