// Offline tests for the logout agent's Automation readiness report.
//
// The readiness reporter is extracted from Sources/LogoutAgent/main.swift and
// compiled against a temporary acknowledgement directory. No Automation
// permission is requested and no System Events process is touched: only the
// file publication is exercised.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const agentSource = fs.readFileSync(
    new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');

test('only a direct completed login with an unseen installation offers a permission check', () => {
    const policy = agentSource.slice(agentSource.indexOf('enum SetupInvitation'),
        agentSource.indexOf('// Double-clicking'));
    const input = `import Foundation
enum AutomationReadiness { case ready, denied, unknown }
${policy}
for current in [nil, "", "v1", "v2"] as [String?] {
    for active in [false,true] {
        for done in [false,true] {
            for state in [AutomationReadiness.ready, .unknown, .denied] {
                let result = SetupInvitation.shouldOffer(installation:current, seen:"v1",
                    onConsole:active, loginDone:done, readiness:state)
                precondition(result == (current == "v2" && active && done && state != .ready))
                let retry = SetupInvitation.showRetry(currentInstall:current == "v1", onConsole:active,
                    loginDone:done, readiness:state)
                precondition(retry == (current == "v1" && active && done && state != .ready))
            }
        }
    }
}
precondition(SetupInvitation.shouldOffer(installation:"v1", seen:nil,
    onConsole:true, loginDone:true, readiness:.unknown))
`;
    execFileSync('swift', ['-'], {input});
    const invitation = agentSource.slice(agentSource.indexOf('func offerSetup(readiness:'),
        agentSource.indexOf('func applicationShouldHandleReopen'));
    assert.match(invitation, /kCGSessionOnConsoleKey/);
    assert.match(invitation, /kCGSessionLoginDoneKey/);
    assert.match(invitation, /UserDefaults.standard.set\(installation, forKey: invitationKey\)\s+if response == .alertFirstButtonReturn \{ checkPermission\(\) \}/);
    assert.doesNotMatch(invitation, /NSAppleScript|executeAndReturnError/);
});

function readinessReporter() {
    const begin = agentSource.indexOf('enum AutomationReadiness');
    const end = agentSource.indexOf('// MARK: - Consent');
    assert.notEqual(begin, -1, 'missing AutomationReadiness');
    assert.notEqual(end, -1, 'missing the consent marker');
    assert.ok(end > begin);
    return agentSource.slice(begin, end);
}

test('the readiness check never prompts and never runs AppleScript', () => {
    const block = agentSource.slice(agentSource.indexOf('static func current()'),
                                    agentSource.indexOf('/// Writes exactly'));
    assert.match(block, /AEDeterminePermissionToAutomateTarget\(/);
    assert.match(block, /,\s*false\)/);
    assert.doesNotMatch(block, /NSAppleScript/);
    assert.match(agentSource, /case ready\b/);
    assert.match(agentSource, /case denied\b/);
    assert.match(agentSource, /case unknown\b/);
});

test('the agent can only open Automation settings after an explicit choice, never the viewer', () => {
    assert.doesNotMatch(agentSource, /RmacDP Experimental/);
    assert.equal(agentSource.match(/NSWorkspace\.shared\.open\(/g)?.length, 1);
    assert.equal(agentSource.match(/\.open\(/g)?.length, 1);
    assert.match(agentSource, /if alert\.runModal\(\) == \.alertFirstButtonReturn, readiness == \.denied,\s+let url = URL\(string: "x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_Automation"\) \{\s+NSWorkspace\.shared\.open\(url\)/);
    assert.match(agentSource, /item\.button\?\.action = #selector\(checkPermission\)/);
    assert.match(agentSource, /NSStatusBar\.system\.removeStatusItem/);
});

test('readiness is published atomically with exact contents and user ownership', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-readiness-'));
    const acks = path.join(directory, 'acks');
    fs.mkdirSync(acks);
    try {
        const source = readinessReporter()
            .replace('static let directory = "/Library/Application Support/RmacDP/acks"',
                     `static let directory = ${JSON.stringify(acks)}`);
        assert.ok(source.includes(acks), 'directory was not replaced');
        const harness = `import Foundation
import Darwin
${source}
let destination = ReadinessReporter.path()
precondition(ReadinessReporter.publish(.ready))
precondition(try! String(contentsOfFile: destination, encoding: .utf8) == "ready")
let attributes = try! FileManager.default.attributesOfItem(atPath: destination)
precondition((attributes[.posixPermissions] as! NSNumber).intValue == 0o644)
precondition((attributes[.ownerAccountID] as! NSNumber).intValue == getuid())
precondition(ReadinessReporter.publish(.denied))
precondition(try! String(contentsOfFile: destination, encoding: .utf8) == "denied")
let entries = try! FileManager.default.contentsOfDirectory(atPath: ${JSON.stringify(acks)})
precondition(entries == ["readiness-\\(getuid())"], "unexpected entries: \\(entries)")
print("ok")
`;
        fs.writeFileSync(path.join(directory, 'main.swift'), harness);
        const result = execFileSync('swift', ['main.swift'],
                                   { cwd: directory, encoding: 'utf8', timeout: 30000 });
        assert.equal(result.trim(), 'ok');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
