// Offline wiring tests for the viewer's titlebar accessories and automatic
// low-RAM hibernation.
//
// The manual "Pause Video" titlebar button and its Pause/Resume UI were
// removed: WebKit hibernation now runs automatically from the idle/minimize
// policy, and the placeholder's Resume button wakes it manually. These tests
// are pure JavaScript source checks so they run offline on any platform.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerSource = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const ardHtmlSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
const ardPatchSource = fs.readFileSync(path.join(root, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');

function markedBlock(source, name) {
    const match = source.match(
        new RegExp(`// BEGIN ${name}\\s*\\n([\\s\\S]*?)\\n// END ${name}`));
    assert.ok(match, `${name} markers are missing`);
    return match[1];
}

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker} after ${startMarker}`);
    return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// Manual Pause Video UI is gone

test('manual Pause Video titlebar button and state are removed', () => {
    for (const token of [
        'PauseVideoTitlebar', 'pauseVideoButton', 'toggleManualVideoPause',
        'resetManualVideoPause', 'setVideoPaused(', 'manualVideoPaused',
        'applyPauseVideoButtonContent', 'updatePauseVideoButton',
        'installPauseVideoAccessory', 'rmacdp.pauseVideo',
    ]) {
        assert.ok(!viewerSource.includes(token),
                  `DesktopViewer.swift must not contain ${token}`);
    }
    assert.doesNotMatch(viewerSource, /NSButton\(title:\s*"Pause Video"/);
    assert.doesNotMatch(viewerSource, /NSButton\(title:\s*"Resume Video"[^)]*toggleManualVideoPause/);
});

// ---------------------------------------------------------------------------
// Remaining titlebar accessories (Paste, Disconnect)

test('Paste and Disconnect titlebar accessories use the measured layout helper', () => {
    const layout = markedBlock(viewerSource, 'viewer-titlebar-layout');
    assert.match(layout, /static func containerWidth\(buttonWidths: \[CGFloat\]\) -> CGFloat/);
    assert.match(layout, /static func install\(button: NSButton, in container: NSView\)/);
    assert.match(layout, /button\.translatesAutoresizingMaskIntoConstraints = false/);

    const install = between(viewerSource, 'private func installTitlebarAccessories() {',
                            '@objc private func disconnectFromTitlebar()');
    assert.match(install, /#selector\(pasteClipboardToRemote\)/);
    assert.match(install, /#selector\(disconnectFromTitlebar\)/);
    assert.match(install, /setAccessibilityIdentifier\("rmacdp\.pasteClipboard"\)/);
    assert.match(install, /setAccessibilityIdentifier\("rmacdp\.disconnectViewer"\)/);
    assert.match(install, /ViewerTitlebarLayout\.containerWidth\(buttonWidths:/);
    assert.match(install, /ViewerTitlebarLayout\.install\(button: pasteBtn, in: pasteContainer\)/);
    assert.match(install, /ViewerTitlebarLayout\.install\(button: disconnectBtn, in: disconnectContainer\)/);
    assert.match(install, /pasteAccessory\.layoutAttribute = \.trailing/);
    assert.match(install, /disconnectAccessory\.layoutAttribute = \.trailing/);
    assert.match(viewerSource, /installTitlebarAccessories\(\)/);
    assert.doesNotMatch(install, /NSButton\(title:\s*"Pause Video"/);
});

test('Paste stays enabled while connected and not hibernated', () => {
    const update = between(viewerSource, 'private func updateTitlebarButtons() {',
                           'private func resetIdleHibernationAttempt');
    assert.match(update, /pasteClipboardButton\?\.isEnabled = !stopped && connectionUp && !webViewHibernated/);
    assert.match(update, /disconnectTitlebarButton\?\.isEnabled = !stopped/);

    const paste = between(viewerSource, '@objc func pasteClipboardToRemote() {',
                          '/// Invokes a private single-BOOL WebKit setter');
    assert.match(paste, /guard !stopped, connectionUp, !webViewHibernated, !viewOnlyLocked else \{ return \}/);
});

test('viewer shortcuts stay enabled unless hibernated', () => {
    assert.match(viewerSource,
                 /NSApp\.isActive && window\.isKeyWindow && connectionUp && !webViewHibernated && !stopped/);
});

// ---------------------------------------------------------------------------
// Automatic low-RAM hibernation wiring

test('idle hibernation policy drives beginIdleHibernation', () => {
    const policy = markedBlock(viewerSource, 'idle-hibernation-policy');
    assert.match(policy, /shouldHibernateIdle/);
    assert.match(policy, /shouldWakeOnWindowFocus/);
    assert.match(policy, /shouldHoldLatencyActivity/);
    assert.doesNotMatch(policy, /manualVideoPaused/);
    assert.doesNotMatch(policy, /PauseVideoTitlebar/);

    const tick = between(viewerSource, '@objc private func idleHibernationTick() {',
                         'private func syncLocalClipboardToRemote');
    assert.match(tick, /IdleHibernationPolicy\.shouldHibernateIdle\(/);
    assert.match(tick, /beginIdleHibernation\(\)/);
    assert.doesNotMatch(tick, /setVideoPaused|manualVideoPaused/);
});

test('beginIdleHibernation pauses page video before exporting hibernate state', () => {
    const begin = between(viewerSource, 'private func beginIdleHibernation() {',
                          'private func hibernateWebViewIfPossible');
    assert.match(begin, /IdleHibernationPolicy\.shouldHibernateIdle\(/);
    assert.match(begin, /idleHibernationInFlight = true/);
    assert.match(begin, /autoHibernated = true/);
    assert.match(begin, /hibernationGeneration \+= 1/);
    assert.match(begin, /__rmacdpSetVideoPaused && window\.__rmacdpSetVideoPaused\(true\)/);
    assert.match(begin, /__rmacdpSetLocalViewOnly && window\.__rmacdpSetLocalViewOnly\(true\)/);
    assert.match(begin, /hibernateWebViewIfPossible\(generation: generation\)/);
    assert.match(begin, /resetIdleHibernationAttempt\(resumePageVideo: true\)/);
});

test('hibernate export posts relay state and wakes through the wake endpoint', () => {
    const hibernate = between(viewerSource, 'private func hibernateWebViewIfPossible(generation: Int) {',
                              'private func enterWebViewHibernation()');
    assert.match(hibernate, /__rmacdpExportHibernateState && window\.__rmacdpExportHibernateState\(\)/);
    assert.match(hibernate, /path: "\/__rmacdp\/hibernate"/);
    assert.match(hibernate, /self\.hibernationGeneration == generation/);
    assert.match(hibernate, /self\.enterWebViewHibernation\(\)/);
    assert.match(hibernate, /resetIdleHibernationAttempt\(resumePageVideo: true\)/);

    const wake = between(viewerSource, 'private func wakeFromHibernation() {',
                         'private func recreateWebViewAndReconnect');
    assert.match(wake, /path: "\/__rmacdp\/wake"/);
    assert.match(wake, /hibernationGeneration \+= 1/);
    assert.match(wake, /self\.hibernationGeneration == generation/);
    assert.match(wake, /recreateWebViewAndReconnect\(port: port, token: token\)/);
});

test('hibernate placeholder explains auto-pause and its Resume button wakes manually', () => {
    const placeholder = between(viewerSource, 'private func showHibernatePlaceholder() {',
                                '@objc private func wakeFromOverlay()');
    assert.match(placeholder, /Video is auto-paused to save memory while macro input keeps running\./);
    assert.match(placeholder, /NSButton\(title: "Resume Video",\s*target: self, action: #selector\(wakeFromOverlay\)\)/);
    assert.doesNotMatch(placeholder, /toggleManualVideoPause/);

    const overlay = between(viewerSource, '@objc private func wakeFromOverlay() {',
                            'private func wakeFromHibernation()');
    assert.match(overlay, /autoHibernated = false/);
    assert.match(overlay, /wakeFromHibernation\(\)/);
});

test('focus and un-minimize wake an auto-hibernated viewer', () => {
    const becomeKey = between(viewerSource, 'func windowDidBecomeKey(_ notification: Notification) {',
                              'func windowDidResignKey');
    assert.match(becomeKey, /IdleHibernationPolicy\.shouldWakeOnWindowFocus\(/);
    assert.match(becomeKey, /autoHibernated = false\s*wakeFromHibernation\(\)/);

    const deminiaturize = between(viewerSource, 'func windowDidDeminiaturize(_ notification: Notification) {',
                                  'private func installLocalActivityMonitor');
    assert.match(deminiaturize, /IdleHibernationPolicy\.shouldWakeOnWindowFocus\(/);
    assert.match(deminiaturize, /autoHibernated = false\s*wakeFromHibernation\(\)/);
});

test('hibernated viewer settles logout immediately for native fallback', () => {
    const logout = between(viewerSource, 'func requestLogoutShortcut(completion: @escaping (Bool) -> Void) {',
                           'private func forwardLogoutShortcut()');
    assert.match(logout, /guard !webViewHibernated else \{\s*completion\(false\)\s*return\s*\}/);
});

test('hibernation page hooks and input forwarding stay wired', () => {
    assert.match(ardHtmlSource, /window\.__rmacdpExportHibernateState\s*=/);
    assert.match(ardHtmlSource, /window\.__rmacdpForwardForeignInput\s*=/);
    assert.match(ardHtmlSource, /window\.__rmacdpForwardForeignInputBatch\s*=/);
    assert.match(ardPatchSource, /RFB\.prototype\.ardExportHibernateState = function/);
    assert.match(ardPatchSource, /RFB\.prototype\.ardForwardForeignInput = function/);

    const post = between(viewerSource, 'private func postHibernatedForeignInputBatch(',
                         'func requestLogoutShortcut(');
    assert.match(post, /path: "\/__rmacdp\/foreign-input"/);
    assert.match(post, /self\.webViewHibernated/);
});

// ---------------------------------------------------------------------------
// Existing safeguards remain

test('stable, input, login, and foreground safeguards are preserved', () => {
    assert.match(viewerSource, /latencyCritical/);
    assert.match(viewerSource, /disableBackgroundThrottling\(on: configuration\.preferences\)/);
    assert.match(viewerSource, /disableWindowOcclusionDetection\(on: webView\)/);
    assert.match(viewerSource, /func forwardForeignInput\(_ jsonPayload: String\)/);
    assert.match(viewerSource, /func forwardForeignInputBatch\(_ jsonArrayPayload: String\)/);
    assert.match(viewerSource, /func requestLogoutShortcut/);
    assert.match(viewerSource, /func windowShouldClose\(_ sender: NSWindow\) -> Bool/);
    assert.match(viewerSource, /guard !stopped, connectionUp else \{ return \}/);
});

test('idle hibernation completion resets the idle clock without cancelling in-flight hibernation', () => {
    const desktop = fs.readFileSync(path.join(root, 'Sources/DesktopViewer.swift'), 'utf8');
    const start = desktop.indexOf('private func hibernateWebViewIfPossible');
    const end = desktop.indexOf('private func enterWebViewHibernation', start);
    const block = desktop.slice(start, end);
    assert.match(block, /self\.lastHumanActivity = Date\(\)\s*\n\s*self\.enterWebViewHibernation\(\)/);
    assert.doesNotMatch(block, /self\.noteHumanActivity\(\)/, 'noteHumanActivity cancels in-flight hibernation and clears autoHibernated');
});
