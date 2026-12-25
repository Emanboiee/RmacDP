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
    assert.ok(installer.includes("helper_source_mode=$(stat -f '%Lp' \"$helper_source\" 2>/dev/null)"));
    // Only group/other write bits are rejected; owner 7xx modes must pass.
    assert.match(installer, /\[0-7\]\[0-7\]\[2367\]\|\[0-7\]\[2367\]\[0-7\]\)/);
    assert.doesNotMatch(installer, /\*\[2367\]\*\)/);
    assert.match(installer, /\/usr\/bin\/codesign --verify --deep --strict "\$rmacdp_bundle_root"/);
    // Bundled installer lives at *.app/Contents/Resources/LogoutSetup (3 levels
    // below .app, not 2). Resolving only ../.. pointed codesign at Contents/.
    assert.ok(installer.includes('*.app/Contents/Resources/LogoutSetup)'));
    assert.ok(installer.includes('rmacdp_bundle_root=${repo_dir%/Contents/Resources/LogoutSetup}'));
    assert.doesNotMatch(installer, /cd "\$repo_dir\/\.\.\/\.\."/);
});

test('S2: helper source mode check accepts 755/700/644 and refuses group/other write', () => {
    const shell = spawnSync('/bin/sh', ['-c', 'exit 0']);
    if (shell.status !== 0) return; // POSIX sh unavailable on this host
    const start = installer.indexOf('helper_source_mode=');
    const end = installer.indexOf('rmacdp_bundle_root=', start);
    assert.ok(start > 0 && end > start, 'mode check block not found in installer');
    const snippet = installer.slice(start, end);
    const script = `die() { printf '%s\\n' "$1" >&2; exit 1; }\n`
        + `helper_source=/tmp/rmacdp-logout\n`
        + `stat() { printf '%s\\n' "$TEST_MODE"; }\n`
        + `${snippet}\necho accepted\n`;
    const run = (mode) => spawnSync('/bin/sh', ['-c', script], {
        env: { ...process.env, TEST_MODE: mode }, encoding: 'utf8',
    });
    for (const mode of ['755', '700', '644', '750', '4755']) {
        const result = run(mode);
        assert.equal(result.status, 0, `mode ${mode} must be accepted: ${result.stderr}`);
        assert.match(result.stdout, /accepted/);
    }
    for (const mode of ['775', '757', '664', '602', '666', '777', '4777']) {
        const result = run(mode);
        assert.notEqual(result.status, 0, `mode ${mode} must be refused`);
        assert.match(result.stderr, /group\/world writable/);
    }
});

test('S5: relay cookie is short-lived and WebSocket URLs carry relayToken', () => {
    assert.match(relay, /const RELAY_COOKIE = '__Host-rmacdp_relay'/);
    assert.match(relay, /const RELAY_COOKIE_MAX_AGE = 3600/);
    assert.match(relay, /Max-Age=\$\{RELAY_COOKIE_MAX_AGE\}/);
    assert.match(relay, /name === RELAY_COOKIE \|\| name === RELAY_COOKIE_LEGACY/);
    const ui = readFileSync(join(root, 'Vendor/noVNC-ARD/noVNC/app/ui.js'), 'utf8');
    assert.match(ui, /new URLSearchParams\(window\.location\.search\)\.get\('relayToken'\)/);
    assert.match(ui, /url\.searchParams\.set\('relayToken', relayToken\)/);
    const html = readFileSync(join(root, 'Vendor/noVNC-ARD/ard.html'), 'utf8');
    assert.match(html, /_ardUrlParams\.get\('relayToken'\)/);
    assert.match(html, /probeUrl\.searchParams\.set\('probe', '1'\)/);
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
    assert.match(main, /if pending\.count > Self\.maxPendingForeignEventsPerUID \{\r?\n\s*\/\/ Dropping arbitrary oldest events/);
    assert.match(main, /pending\[i\]\.contains\("\\"kind\\":\\"mouse\\""\)/);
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

test('Swift: ForeignInputShield start retries after failure/stop and rejects late taps after timeout', { skip: !hasSwift }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-shield-start-'));
    try {
        function sliceFn(signature) {
            const startIdx = main.indexOf(signature);
            assert.ok(startIdx >= 0, `missing ${signature}`);
            let i = main.indexOf('{', startIdx);
            let depth = 0;
            for (; i < main.length; i++) {
                if (main[i] === '{') depth++;
                else if (main[i] === '}') { depth--; if (depth === 0) return main.slice(startIdx, i + 1); }
            }
            throw new Error('unbalanced braces');
        }
        const startFn = sliceFn('    @discardableResult\n    func start(promptForAccessibility: Bool) -> Bool {');
        const stopFn = sliceFn('    func stop() {');
        const swift = `
import Foundation
import CoreGraphics
import ApplicationServices

// Test stub for CGEvent.tapCreate so start()'s real worker logic runs without Accessibility.
enum TapMode { case fail, slow, normal }
var tapMode: TapMode = .fail

extension CGEvent {
    static func tapCreate(
        tap: CGEventTapLocation, place: CGEventTapPlacement, options: CGEventTapOptions,
        eventsOfInterest: CGEventMask, callback: @escaping CGEventTapCallBack, userInfo: UnsafeMutableRawPointer?
    ) -> CFMachPort? {
        switch tapMode {
        case .fail: return nil
        case .slow: Thread.sleep(forTimeInterval: 0.5)
        case .normal: break
        }
        // Create a real non-tap mach port so CFRunLoopSource/CFMachPortCreateRunLoopSource work.
        var port: mach_port_t = 0
        guard mach_port_allocate(mach_task_self_, MACH_PORT_RIGHT_RECEIVE, &port) == KERN_SUCCESS else { return nil }
        return CFMachPortCreateWithPort(kCFAllocatorDefault, port, nil, nil, nil)
    }
}

final class ForeignInputShield {
    private static let startTimeout: TimeInterval = 0.2
    let stateLock = NSLock()
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var tapRunLoop: CFRunLoop?
    private var tapThread: Thread?
    private let currentUID = getuid()
    var cancelled = false
    var tapStartGeneration = 0
    private var prompted = false
    var onStop: (() -> Void)?
    var isActive: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return tap != nil
    }
    private struct Translator { mutating func drainAllReleaseEvents() -> [uid_t: [String]] { [:] } }
    private var translator = Translator()
    private var pendingByUID: [uid_t: [String]] = [:]
    private var drainScheduled = false
    private func setFocusedViewerUID(_ uid: uid_t?) {}
    private func flushReleaseEvents(_ releases: [uid_t: [String]]) {}
    private func reenableTap() {}
    private func handleFocusedViewerShortcut(type: CGEventType, event: CGEvent) -> Bool { false }
    private func enqueueForeignEvent(type: CGEventType, event: CGEvent, uid: uid_t) {}
    static func shouldDrop(sourcePID: Int64, sourceUID: Int64, currentUID: uid_t) -> Bool { false }
    static func validSourceUID(_ sourceUID: Int64) -> uid_t? {
        guard sourceUID >= 0, sourceUID <= Int64(UInt32.max) else { return nil }
        return uid_t(sourceUID)
    }

${startFn}

${stopFn}
}

let shield = ForeignInputShield()

// 1. First start fails (no Accessibility yet) -> cancelled=true. Retry after failure MUST succeed.
tapMode = .fail
precondition(!shield.start(promptForAccessibility: false), "expected first start to fail")
precondition(shield.cancelled, "expected cancelled after failed start")
tapMode = .normal
precondition(shield.start(promptForAccessibility: false), "retry after failed start must succeed")
precondition(shield.isActive, "tap should be active after retry")
shield.stop()
precondition(!shield.isActive, "stop() must clear tap")

// 2. Timeout race: slow tap creation (0.5s) past the 0.2s timeout -> start returns false,
//    and when the slow tap arrives it must NOT install (isActive stays false after 0.7s).
tapMode = .slow
precondition(!shield.start(promptForAccessibility: false), "slow tap creation must time out")
Thread.sleep(forTimeInterval: 0.7)
precondition(!shield.isActive, "timed-out worker must never leave a live tap installed")

// 3. Next attempt after timeout succeeds (cancelled reset works after timeout too).
tapMode = .normal
precondition(shield.start(promptForAccessibility: false), "start after timeout must succeed")
precondition(shield.isActive)
print("SHIELD-START-OK")
`;
        const src = join(dir, 'shield.swift');
        const bin = join(dir, 'shield');
        writeFileSync(src, swift);
        const c = spawnSync('/usr/bin/swiftc', [src, '-o', bin], { encoding: 'utf8' });
        assert.equal(c.status, 0, c.stderr);
        const r = spawnSync(bin, [], { encoding: 'utf8', timeout: 10000 });
        assert.equal(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
        assert.equal(r.stdout.trim(), 'SHIELD-START-OK');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
