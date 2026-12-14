import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

test('agent acknowledges once and rechecks the console before sending', () => {
    const src = readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8');
    const dir = mkdtempSync(join(tmpdir(), 'logout-poll-'));
    const agent = src.slice(src.indexOf('final class RemoteLogoutAgent'), src.indexOf('let agent = RemoteLogoutAgent()'))
        .replaceAll('/Library/Application Support/RmacDP/', './')
        .replace('st.st_uid == 0', 'st.st_uid == getuid()')
        .replace(/private var isOffConsole: Bool \{[^]*?\n    \}/, 'private var isOffConsole: Bool { checks.removeFirst() }')
        .replaceAll('NSAppleScript', 'FakeScript');
    assert.ok(agent.includes('FakeScript(source:'));
    assert.ok(!agent.includes('/Library/') && !agent.includes('NSAppleScript'));
    try {
        writeFileSync(join(dir, 'main.swift'), String.raw`
import Foundation
var checks = [true, false, true, true]
var calls = 0
let ack = "acks/logout-ack-\(getuid())"
enum AutomationReadiness: String { case ready, denied, unknown }
enum ReadinessReporter {
    static func current() -> AutomationReadiness { .ready }
    @discardableResult static func publish(_ readiness: AutomationReadiness) -> Bool { true }
}
struct FakeScript {
    static let errorMessage = "error"
    init?(source: String) { precondition(source.contains("timeout of 25 seconds")) }
    func executeAndReturnError(_ error: inout NSDictionary?) -> Int? {
        let value = try! String(contentsOfFile: ack, encoding: .utf8)
        precondition(value == "valid:accepted\n")
        calls += 1
        error = ["error":"denied"]
        return nil
    }
}
${agent}
try FileManager.default.createDirectory(atPath: "acks", withIntermediateDirectories: true)
let worker = RemoteLogoutAgent()
func poll(_ nonce: String, _ offset: Double) throws {
    try "\(nonce):\(Date().timeIntervalSince1970 + offset)".write(
        toFile: "logout-request-\(getuid())", atomically: true, encoding: .utf8)
    worker.poll()
}
try poll("old", -60)
try poll("future", 10)
try poll("switch", -1)
precondition(calls == 0 && checks.count == 2)
try poll("valid", -1)
worker.poll()
let result = try String(contentsOfFile: ack, encoding: .utf8)
precondition(calls == 1 && result == "valid:err:denied\n")
`);
        execFileSync('swift', ['main.swift'], {cwd: dir, timeout: 30000});
    } finally {
        rmSync(dir, {recursive: true, force: true});
    }
});
