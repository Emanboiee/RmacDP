import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Run the viewer's real relay handshake, dispatch timers and final guard.
// A stub process writes a port but never opens a socket. Stop at the load
// boundary so no window is shown and no account can be contacted.
test('a slow display check outlives the relay timer without bypassing refusal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'viewer-handshake-'));
    try {
        const src = readFileSync(new URL('../Sources/DesktopViewer.swift',import.meta.url),'utf8');
        const show = 'window.makeKeyAndOrderFront(nil)\n        webView.load(URLRequest(url: url))';
        assert.ok(src.includes(show));
        writeFileSync(join(dir,'DesktopViewer.swift'),src.replace(show,'// Do not present or navigate in this test.'));
        writeFileSync(join(dir,'viewer-relay.mjs'),"console.log('23456'); process.stdin.resume();");
        writeFileSync(join(dir,'main.swift'),`
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let viewer = DesktopViewer(username: "fixture")
viewer.relayStartupTimeout = 0.6
viewer.experimentalResolutions = ["1366x768@1"]
var checked = false
viewer.fixedResolutionProblem = {
    try? await Task.sleep(nanoseconds: 850_000_000)
    checked = true
    return CommandLine.arguments.last == "allow" ? nil : "Test refused"
}
var result = "pending"
try viewer.start(relayPort: 15900) { outcome in
    switch outcome {
    case .success: result = "allowed"
    case .failure(let error): result = error.localizedDescription
    }
}
let until = Date().addingTimeInterval(5)
while result == "pending" && Date() < until {
    RunLoop.main.run(until: Date().addingTimeInterval(0.01))
}
viewer.stop()
print(checked ? result : "premature: " + result)
`);
        execFileSync('swiftc',['DesktopViewer.swift','main.swift','-o','check'],{cwd:dir});
        for (const [mode, expected] of [['allow','allowed'],['deny','Test refused']]) {
            assert.equal(execFileSync(join(dir,'check'),[mode],{cwd:dir,encoding:'utf8',timeout:10000}).trim(), expected);
        }
    } finally { rmSync(dir,{recursive:true,force:true}); }
});
