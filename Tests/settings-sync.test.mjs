#!/usr/bin/env node
// Regression tests for settings that could disagree with the running viewer:
//   * Prefer 16-bit color is negotiated when a viewer loads, so its checkbox
//     must be locked while a viewer is open or connecting and unlocked again
//     when the last viewer stops.
//   * The Session/Color card hints must describe when each setting applies.
//   * noVNC's Natural scrolling checkbox must be initialized from and saved to
//     its settings store like the rest of the viewer settings panel.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'Sources/main.swift'), 'utf8');
const viewer = readFileSync(join(root, 'Sources/DesktopViewer.swift'), 'utf8');
const ui = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/app/ui.js'), 'utf8');

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing ${startMarker}`);
    const end = source.indexOf(endMarker, start);
    assert.notEqual(end, -1, `missing ${endMarker}`);
    return source.slice(start, end);
}

// 0 means the line is compiled in both builds; 1 means only inside one branch.
function preprocessorDepthAt(source, needle) {
    const lines = source.split(/\r?\n/);
    let depth = 0;
    for (const line of lines) {
        if (line.includes(needle)) return depth;
        if (/^\s*#if\b/.test(line)) depth++;
        else if (/^\s*#endif\b/.test(line)) depth--;
    }
    return -1;
}

test('preferThousands is locked while a viewer is open or connecting', () => {
    const update = between(main, 'private func updateConnectButton() {',
        'private func startRelay(');
    assert.match(update, /let busy = probe != nil \|\| openingViewer/);
    assert.match(update, /let pickersEnabled = !busy && desktopViewers\.isEmpty/);
    assert.match(update, /preferThousandsBox\.isEnabled = pickersEnabled/);
    assert.match(update, /Disconnect the viewer before changing the color mode\./);
});

test('the color-mode declaration and lock are outside the experimental #if', () => {
    assert.equal(preprocessorDepthAt(main, 'private lazy var preferThousandsBox = NSButton('), 0);
    assert.equal(preprocessorDepthAt(main, 'preferThousandsBox.isEnabled = pickersEnabled'), 0);
    assert.equal(preprocessorDepthAt(main, 'Disconnect the viewer before changing the color mode.'), 0);
});

test('stopping a viewer refreshes the controls it locked', () => {
    const stop = between(main, 'private func stopViewer(for userID: uid_t) {',
        '/// True when closing a viewer should also end');
    assert.match(stop, /updateConnectButton\(\)/);
});

test('settings hints match when each option takes effect', () => {
    assert.match(main,
        /Keep awake and logout apply immediately; minimize launcher applies to the next viewer\./);
    assert.doesNotMatch(main, /Changes save automatically and apply immediately\./);
    assert.match(main, /Applies on the next connection; disconnect the viewer to change it\./);
});

test('Natural scrolling is initialized and saved through noVNC settings', () => {
    const init = between(ui, 'initSettings() {', 'setupSettingLabels() {');
    assert.match(init, /UI\.initSetting\('natural_scrolling', true\);/);

    const handlers = between(ui, 'addSettingsHandlers() {', 'addFullscreenHandlers() {');
    assert.match(handlers, /UI\.addSettingChangeHandler\('natural_scrolling'\);/);
});

test('viewer settings persist across viewer windows and WebKit recreation', () => {
    assert.match(viewer, /configuration\.websiteDataStore = \.default\(\)/);
    assert.doesNotMatch(viewer, /configuration\.websiteDataStore = \.nonPersistent\(\)/);
    const defaults = viewer.match(/configuration\.websiteDataStore = \.default\(\)/g) ?? [];
    assert.equal(defaults.length, 2, 'both viewer configurations must persist settings');
});
