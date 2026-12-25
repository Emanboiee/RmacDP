import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'rmacdp-sign-in-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    mkdirSync(join(dir, 'noVNC-ARD/relay'), {recursive:true});
    copyFileSync(new URL('../Sources/viewer-relay.mjs', import.meta.url), join(dir, 'viewer-relay.mjs'));
    copyFileSync(new URL('../Vendor/noVNC-ARD/relay/relay.mjs', import.meta.url), join(dir, 'noVNC-ARD/relay/relay.mjs'));
    // A static page with no upstream connections.
    writeFileSync(join(dir, 'noVNC-ARD/ard.html'), `<html><body>Fixture<script>
        window.addEventListener('load', () => setTimeout(() => {
            const channel = window.webkit.messageHandlers.framebuffer;
            channel.postMessage({connected:true, frame:false});
            channel.postMessage({connected:true, frame:true, width:1366, height:768});
        }, 50));
    </script></body></html>`);
    return dir;
}

test('preloading never publishes a port after cancellation or malformed approval', async t => {
    const dir = fixture(t);
    for (const signal of [null, Buffer.from([2])]) {
        const child = spawn(process.execPath, ['viewer-relay.mjs','15900','--prepare'], {cwd:dir});
        const exit = once(child, 'exit');
        let output = '';
        child.stdout.on('data', data => output += data);
        await delay(180);
        child.stdin.end(signal);
        assert.equal((await exit)[0], 0);
        assert.equal(output, '');
    }
});

test('real hidden viewer overlaps startup and still requires final approval', t => {
    const dir = fixture(t);
    const source = readFileSync(new URL('../Sources/DesktopViewer.swift',import.meta.url),'utf8');
    assert.ok(source.includes('window.makeKeyAndOrderFront(nil)'));
    writeFileSync(join(dir,'DesktopViewer.swift'), source.replace('window.makeKeyAndOrderFront(nil)', '// hidden fixture'));
    writeFileSync(join(dir,'main.swift'), `
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let mode = CommandLine.arguments[1]
let timing = SignInTiming()
func pump(_ seconds: Double) {
    RunLoop.main.run(until: Date().addingTimeInterval(seconds))
}
if mode == "serial" { pump(0.035) }
let viewer: DesktopViewer
if mode == "serial" {
    viewer = DesktopViewer(username: "fixture")
    viewer.timing = timing
} else {
    viewer = try DesktopViewer.prepare(username:"fixture", relayPort:15900, timing:timing)
    pump(0.035)
    precondition(!timing.summary.contains("relayReady"))
}
viewer.experimentalResolutions = ["1366x768@1"]
if mode == "cancel" { viewer.stop(); exit(0) }
viewer.fixedResolutionProblem = { mode == "deny" ? "denied" : nil }
var result = ""
try viewer.start(relayPort:15900) { outcome in
    switch outcome {
    case .success: result = "ok"
    case .failure(let error): result = error.localizedDescription
    }
}
let limit = Date().addingTimeInterval(6)
while Date() < limit && (result.isEmpty || (result == "ok" && !timing.summary.contains("picture="))) {
    pump(0.005)
}
viewer.stop()
print(result, timing.summary)
`);
    const swiftFlags = process.env.RMACDP_BENCH_STARTUP === '1' ? ['-O'] : [];
    execFileSync('swiftc',[...swiftFlags,'DesktopViewer.swift','main.swift','-o','check'],{cwd:dir});
    if (process.env.RMACDP_BENCH_STARTUP === '1') {
        for (let i = 0; i < 5; ++i) {
            for (const mode of i % 2 ? ['prepare','serial'] : ['serial','prepare']) {
                const run = spawnSync('/usr/bin/time', ['-l',join(dir,'check'),mode], {cwd:dir,encoding:'utf8',timeout:12000});
                assert.equal(run.status, 0, run.stderr);
                console.log(mode, run.stdout.trim(), 'peakRSS', run.stderr.match(/(\d+)\s+maximum resident set size/)?.[1]);
            }
        }
    }
    for (const mode of ['cancel','deny','serial','prepare']) {
        const text = execFileSync(join(dir,'check'),[mode],{cwd:dir,encoding:'utf8',timeout:12000}).trim();
        if (mode === 'cancel') assert.equal(text,'');
        else if (mode === 'deny') {
            assert.match(text,/^denied .*relayReady=/);
            assert.doesNotMatch(text,/pageLoad=/);
        } else {
            assert.match(text,/^ok .*relayReady=.*pageLoad=.*pageReady=.*connected=.*picture=/);
            if (mode === 'prepare') assert.match(text,/webKitReady=/);
        }
    }
});
