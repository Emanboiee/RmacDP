#!/usr/bin/env node
// Regression tests for the medium-priority security/performance fixes.
// Pure JS behavior runs offline; Swift behavior probes run when swiftc exists.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'Sources/main.swift'), 'utf8');
const installer = readFileSync(join(root, 'install-logout-helper.sh'), 'utf8').replace(/\r\n/g, '\n');
const display = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/core/display.js'), 'utf8');
const relay = readFileSync(join(root, 'Vendor/noVNC-ARD/relay/relay.mjs'), 'utf8');
const hasSwift = spawnSync('/usr/bin/swiftc', ['--version'], { encoding: 'utf8' }).status === 0;

globalThis.window = { console };
Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'rmacdp-medium-test' },
    configurable: true,
});
globalThis.ImageData = class ImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
};

function makeCanvas() {
    const ctx = {
        fillStyle: '',
        imageSmoothingEnabled: true,
        fillRect() {},
        drawImage() {},
        getImageData() { throw new Error('getImageData must not be used on resize'); },
        putImageData() {},
    };
    return { width: 0, height: 0, style: {}, getContext: () => ctx, toDataURL: () => '' };
}
globalThis.document = { createElement: () => makeCanvas() };

const { default: Display } = await import(
    join(root, 'Vendor/noVNC-ARD/noVNC/core/display.js').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));

test('S2: installer validates helper source ownership and bundle signature', () => {
    assert.ok(installer.includes("helper_source_owner=$(stat -f '%u' \"$helper_source\" 2>/dev/null)"));
    assert.ok(installer.includes('[ "$helper_source_owner" != 0 ] && [ "$helper_source_owner" != "$resolved_sudo_uid" ]'));
    assert.match(installer, /\*\[2367\]\*\) die "The helper source is group\/world writable/);
    assert.match(installer, /\/usr\/bin\/codesign --verify --deep --strict "\$rmacdp_bundle_root"/);
});

test('S5: relay cookie is short-lived and uses __Host- on secure origins', () => {
    assert.match(relay, /const RELAY_COOKIE = '__Host-rmacdp_relay'/);
    assert.match(relay, /const RELAY_COOKIE_MAX_AGE = 3600/);
    assert.match(relay, /Max-Age=\$\{RELAY_COOKIE_MAX_AGE\}/);
    assert.match(relay, /name === RELAY_COOKIE \|\| name === RELAY_COOKIE_LEGACY/);
});

test('P4/P5: shield start is bounded and Screen Sharing probe runs off main', () => {
    assert.match(main, /private static let startTimeout: TimeInterval = 0\.5/);
    assert.match(main, /ready\.wait\(timeout: \.now\(\) \+ Self\.startTimeout\)/);
    assert.doesNotMatch(main, /ready\.wait\(\)/);
    assert.match(main, /let probeQueue = DispatchQueue\(label: "rmacdp\.sharing-probe"/);
    assert.match(main, /connection\.start\(queue: probeQueue\)/);
    assert.doesNotMatch(main, /connection\.start\(queue: \.main\)/);
});

test('R5: foreign event JSON is formatted directly and pending batches are bounded', () => {
    assert.match(main, /private static let maxPendingForeignEventsPerUID = 2048/);
    assert.match(main, /pending\.removeFirst\(pending\.count - Self\.maxPendingForeignEventsPerUID\)/);
    const json = main.slice(main.indexOf('func jsonString() -> String? {'),
        main.indexOf('struct ForeignInputTranslator'));
    assert.doesNotMatch(json, /JSONSerialization/);
    assert.ok(json.includes('"{\\"kind\\":\\"mouse\\"'));
    assert.ok(json.includes('"{\\"down\\":\\(') && json.includes('? "true" : "false"'));
});

test('R4: display resize preserves contents without CPU readback', () => {
    const target = makeCanvas();
    const view = new Display(target);
    view.resize(640, 480);
    view.fillRect(10, 10, 20, 20, [1, 2, 3]);
    view.resize(800, 600);
    assert.equal(view._fbWidth, 800);
    assert.equal(view._fbHeight, 600);
    assert.match(display, /preserved\.getContext\('2d'\)\.drawImage\(canvas, 0, 0\)/);
    assert.doesNotMatch(display.slice(display.indexOf('resize(width, height)'), display.indexOf('getImageData()')),
        /this\._drawCtx\.getImageData/);
});

test('R4: queued blits are bounded while an image decode stalls the queue', () => {
    const target = makeCanvas();
    const view = new Display(target);
    view.resize(100, 100);
    view._maxRenderQBlitBytes = 64;

    // Hold the queue behind an unloaded image action.
    view._renderQPush({ type: 'img', img: { complete: false, addEventListener() {} },
        x: 0, y: 0, width: 1, height: 1 });
    const pixels = new Uint8Array(64);
    for (let i = 0; i < 6; i++) {
        view.blitImage(0, 0, 2, 2, pixels, 0, false);
    }
    assert.ok(view._renderQBlitBytes <= 64,
        `queued blit bytes ${view._renderQBlitBytes} exceeded the 64-byte cap`);
    assert.ok(view._renderQ.some(a => a.type === 'img'), 'image barrier kept for ordering');

    // Blit at the head of the queue drains normally and decrements the counter.
    view._renderQ = [{ type: 'blit', data: new Uint8Array(16), x: 0, y: 0, width: 1, height: 1 }];
    view._renderQBlitBytes = 16;
    view._scanRenderQ();
    assert.equal(view._renderQBlitBytes, 0);
});

test('Swift: ForeignInputEvent.jsonString emits exact sorted-key JSON', { skip: !hasSwift }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-json-'));
    try {
        const start = main.indexOf('enum ForeignInputEvent: Equatable {');
        const end = main.indexOf('struct ForeignInputTranslator {', start);
        const swift = `
import Foundation
${main.slice(start, end)}
let cases: [ForeignInputEvent] = [
    .mouse(x: 100, y: 200, mask: 3),
    .key(keysym: 65505, down: true),
    .key(keysym: 119, down: false),
    .scroll(x: 500, y: 301, dx: -10, dy: 45),
]
for ev in cases { print(ev.jsonString() ?? "nil") }
`;
        writeFileSync(join(dir, 'json.swift'), swift);
        const compiled = spawnSync('/usr/bin/swiftc', [join(dir, 'json.swift'), '-o', join(dir, 'json')], { encoding: 'utf8' });
        assert.equal(compiled.status, 0, compiled.stderr);
        const run = spawnSync(join(dir, 'json'), [], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(run.stdout.trim().split('\n'), [
            '{"kind":"mouse","mask":3,"x":100,"y":200}',
            '{"down":true,"keysym":65505,"kind":"key"}',
            '{"down":false,"keysym":119,"kind":"key"}',
            '{"dx":-10,"dy":45,"kind":"scroll","x":500,"y":301}',
        ]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
