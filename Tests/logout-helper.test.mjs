import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const helperSource = fs.readFileSync(new URL('../Sources/rmacdp-logout', import.meta.url), 'utf8');
const installerSource = fs.readFileSync(new URL('../install-logout-helper.sh', import.meta.url), 'utf8');
const mainSource = fs.readFileSync(new URL('../Sources/main.swift', import.meta.url), 'utf8');

function markedBlock(source, name) {
    const begin = source.indexOf(`# BEGIN ${name}`);
    const end = source.indexOf(`# END ${name}`);
    assert.notEqual(begin, -1, `missing # BEGIN ${name}`);
    assert.notEqual(end, -1, `missing # END ${name}`);
    assert.ok(end > begin, `# END ${name} precedes # BEGIN ${name}`);
    return source.slice(begin, end);
}

const core = markedBlock(helperSource, 'logout-helper-core');
const ackReader = markedBlock(helperSource, 'logout-helper-ack-reader');
const installerCore = markedBlock(installerSource, 'logout-installer-core');
let temporaryDirectory;
let drivers;

function shellDriver(name, body, prefix = core) {
    const file = path.join(temporaryDirectory, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\n${prefix}\n${body}\n`);
    return file;
}

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-logout-helper-'));
    drivers = {
        decide: shellDriver('decide', 'rmacdp_logout_decide "$@"'),
        console: shellDriver('console', 'rmacdp_parse_console_uid'),
        wait: shellDriver('wait', 'rmacdp_logout_wait_state "$@"'),
        ack: shellDriver('ack', 'rmacdp_logout_read_ack "$@"'),
        message: shellDriver('message', 'rmacdp_logout_ack_message "$@"'),
        presence: shellDriver('presence', 'rmacdp_parse_agent_presence "$@"'),
        ackFile: shellDriver('ack-file', 'rmacdp_logout_read_ack_file "$@"', ackReader),
        lock: shellDriver('lock', `request_dir=$1
request_file="$request_dir/logout-request-$2"
ack_dir="$request_dir/acks"
ack_file="$ack_dir/logout-ack-$2"
target_name=test
target_uid=$2
now=$(date +%s)
nonce="$$-$now"
${markedBlock(helperSource, 'logout-helper-lock')}
cleanup
exit 0`, markedBlock(helperSource, 'logout-helper-lock')),
        budget: shellDriver('budget',
            'printf "%s %s %s\\n" "$rmacdp_logout_ack_wait" "$rmacdp_logout_missing_agent_wait" "$rmacdp_logout_request_lifetime"'),
        installer: shellDriver('installer', `case "$1" in
    name) if rmacdp_is_plain_short_name "$2"; then printf 'valid\\n'; else printf 'invalid\\n'; fi ;;
    rule) shift; rmacdp_sudoers_rule "$@" ;;
    *) exit 64 ;;
esac`, installerCore),
    };
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function runShell(driverPath, arguments_ = [], input) {
    const result = spawnSync('/bin/sh', [driverPath, ...arguments_],
                             { encoding: 'utf8', input });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replace(/\n$/, '');
}

function decide(targetUID = '504', targetName = 'test', invokerUID = '501',
                consoleUID = '501', domainUID = '504', domainType = 'login',
                domainSession = 'Aqua') {
    return runShell(drivers.decide, [targetUID, targetName, invokerUID,
                                     consoleUID, domainUID, domainType,
                                     domainSession]).trim();
}

// ---------------------------------------------------------------------------
// Pure decision matrix

test('a verified off-console Aqua session is requested', () => {
    assert.equal(decide(), 'request');
});

test('the account running RmacDP is never logged out', () => {
    assert.match(decide('501', 'owner', '501'), /^refuse: .*running RmacDP/);
});

test('the account on the physical display is never logged out', () => {
    assert.match(decide('504', 'test', '501', '504'), /^refuse: .*physical display/);
});

test('root is never logged out', () => {
    assert.match(decide('0', 'root', '501', '501', '0'), /^refuse: never log out root/);
});

test('a non-numeric or oversized target uid is refused', () => {
    assert.match(decide('abc'), /^refuse: target uid is not numeric/);
    assert.match(decide('99999999999'), /^refuse: target uid is out of range/);
});

test('an unsafe account name is refused', () => {
    assert.match(decide('504', '-oops'), /^refuse: target account name/);
    assert.match(decide('504', '../../etc'), /^refuse: target account name/);
});

test('unknown invoking or console uid is refused', () => {
    assert.match(decide('504', 'test', ''), /^refuse: invoking uid is unknown/);
    assert.match(decide('504', 'test', '501', ''), /^refuse: console owner is unknown/);
});

test('a GUI domain that belongs to another account is refused', () => {
    assert.match(decide('504', 'test', '501', '501', '501'),
                 /^refuse: GUI domain belongs to a different account/);
});

test('an unverified or non-Aqua domain is refused', () => {
    assert.match(decide('504', 'test', '501', '501', '504', 'system', 'Aqua'),
                 /^refuse: target is not a verified Aqua login session/);
    assert.match(decide('504', 'test', '501', '501', '504', 'login', 'Background'),
                 /^refuse: target is not a verified Aqua login session/);
});

test('a missing GUI domain uid is refused', () => {
    assert.match(decide('504', 'test', '501', '501', ''),
                 /^refuse: GUI domain identity is unknown/);
});

test('scutil parser extracts the sole on-console UID even when top-level UID is the virtual session', () => {
    const sample = `<dictionary> {
  GID : 20
  Name : test
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionOnConsoleKey : FALSE
      kCGSSessionUserIDKey : 504
      kCGSSessionUserNameKey : test
    }
    1 : <dictionary> {
      kCGSSessionOnConsoleKey : TRUE
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : owner
    }
  }
  UID : 504
}
`;
    assert.equal(runShell(drivers.console, [], sample).trim(), '501');

    const ambiguous = sample.replace('kCGSSessionOnConsoleKey : FALSE', 'kCGSSessionOnConsoleKey : TRUE');
    assert.equal(runShell(drivers.console, [], ambiguous).trim(), '');
});

// ---------------------------------------------------------------------------
// Wait policy and acknowledgements

test('the wait outlasts a delayed Automation denial but stays inside the request lifetime', () => {
    const [ackWait, missingAgentWait, lifetime] =
        runShell(drivers.budget).split(' ').map(Number);
    assert.ok(ackWait > 24, `ack wait ${ackWait}s must exceed the ~24s Automation denial`);
    assert.ok(ackWait < lifetime,
              `ack wait ${ackWait}s must stay inside the ${lifetime}s request lifetime`);
    assert.ok(missingAgentWait > 0 && missingAgentWait < ackWait,
              `missing-agent wait ${missingAgentWait}s must be shorter than ${ackWait}s`);

    const agentLifetime = fs.readFileSync(new URL('../Sources/LogoutAgent/main.swift', import.meta.url), 'utf8').match(/guard age <= (\d+)/);
    assert.ok(agentLifetime, 'cannot find the logout agent request lifetime in main.swift');
    assert.equal(lifetime, Number(agentLifetime[1]),
                 'the helper request lifetime must track the in-session agent');
});

test('the wait keeps patience for a denial that arrives late', () => {
    assert.equal(runShell(drivers.wait, ['0', 'yes', 'none']), 'wait');
    assert.equal(runShell(drivers.wait, ['24', 'yes', 'none']), 'wait');
    assert.equal(runShell(drivers.wait, ['27', 'yes', 'none']), 'wait');
    assert.equal(runShell(drivers.wait, ['28', 'yes', 'none']), 'timed-out');
});

test('a missing agent is reported before the full wait', () => {
    assert.equal(runShell(drivers.wait, ['0', 'no', 'none']), 'wait');
    assert.equal(runShell(drivers.wait, ['7', 'no', 'none']), 'wait');
    assert.equal(runShell(drivers.wait, ['8', 'no', 'none']), 'missing-agent');
});

test('an accepted acknowledgement keeps waiting as if the agent is present', () => {
    assert.equal(runShell(drivers.wait, ['0', 'no', 'accepted']), 'wait');
    assert.equal(runShell(drivers.wait, ['8', 'no', 'accepted']), 'wait');
    assert.equal(runShell(drivers.wait, ['27', 'no', 'accepted']), 'wait');
    assert.equal(runShell(drivers.wait, ['28', 'no', 'accepted']), 'timed-out');
});

test('an acknowledgement wins over the clock', () => {
    assert.equal(runShell(drivers.wait, ['99', 'no', 'ok']), 'ack-ok');
    assert.equal(runShell(drivers.wait, ['99', 'no', 'err:denied']), 'ack-error');
});

test('only the current request nonce is accepted', () => {
    assert.equal(runShell(drivers.ack, ['12-34', '12-34:ok']), 'ok');
    assert.equal(runShell(drivers.ack, ['12-34', '12-34:err:denied']), 'err:denied');
    assert.equal(runShell(drivers.ack, ['12-34', '12-34:accepted']), 'accepted');
    assert.equal(runShell(drivers.ack, ['12-34', '11-33:ok']), 'ignore');
    assert.equal(runShell(drivers.ack, ['12-34', '11-33:accepted']), 'ignore');
    assert.equal(runShell(drivers.ack, ['12-34', '12-34:ok:extra']), 'ignore');
    assert.equal(runShell(drivers.ack, ['12-34', '12-34:accepted:extra']), 'ignore');
    assert.equal(runShell(drivers.ack, ['12-34', '']), 'ignore');
});

test('an Automation denial explains where to approve it', () => {
    const message = runShell(drivers.message,
                             ['test', 'Not authorized to send Apple events to System Events.']);
    assert.match(message, /Automation/);
    assert.match(message, /System Settings/);
    assert.match(message, /test/);
    assert.match(message, /Not authorized/);
});

test('the delayed Automation denial that used to be missed is reported', () => {
    // The real stale ack left by the 24 second Automation denial.
    const nonce = '97366-1797102947';
    const ack = runShell(drivers.ack, [nonce,
        `${nonce}:err:Not authorized to send Apple events to System Events.`]);
    assert.equal(ack, 'err:Not authorized to send Apple events to System Events.');
    assert.match(runShell(drivers.message, ['test', ack.slice('err:'.length)]),
                 /Automation/);
});

test('a canceled logout is explained without forcing it', () => {
    const message = runShell(drivers.message, ['test', 'User canceled.']);
    assert.match(message, /canceled/);
});

test('an unrelated agent error is passed through', () => {
    assert.equal(runShell(drivers.message, ['test', 'Something else failed.']),
                 'Something else failed.');
});

test('agent presence needs both the target uid and --logout-agent', () => {
    const table = [
        '    0 /sbin/launchd',
        '  501 /Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
        '  504 /Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental --logout-agent',
    ].join('\n');
    assert.equal(runShell(drivers.presence, ['504'], table), 'yes');
    assert.equal(runShell(drivers.presence, ['501'], table), 'no');
    assert.equal(runShell(drivers.presence, ['0'], table), 'no');
    assert.equal(runShell(drivers.presence, ['504'], ''), 'no');
});

// ---------------------------------------------------------------------------
// Source rules

test('the helper signals the in-session logout agent instead of tearing the domain down', () => {
    assert.match(helperSource, /logout-request-\$target_uid/);
    assert.match(helperSource, /logout-ack-\$target_uid/);
    assert.match(helperSource, /rmacdp_parse_console_uid/);
    assert.doesNotMatch(helperSource, /bootout/);
    assert.doesNotMatch(helperSource, /killall|pkill|kill -/);
    assert.doesNotMatch(helperSource, /utmpx|wtmpx|lastlog/);
    assert.doesNotMatch(helperSource, /\bwho\b/);
    assert.doesNotMatch(helperSource, /osascript/);
});

test('the pure decision core runs no commands', () => {
    assert.doesNotMatch(core.replace(ackReader, ''), /\$\(/);
    assert.doesNotMatch(core, /launchctl|osascript|stat -f|id -u/);
});

test('the helper keeps the request fresh and cleans it up on every exit path', () => {
    assert.match(helperSource, /trap cleanup EXIT/);
    assert.match(helperSource, /trap 'exit 78' HUP INT TERM/);
    assert.match(helperSource, /rmacdp_logout_wait_state/);
    const requestWrites = helperSource.match(/>\s*"\$tmp_req"/g) ?? [];
    assert.equal(requestWrites.length, 1,
                 'the request timestamp must be written exactly once');
    assert.equal((helperSource.match(/mv -f "\$tmp_req" "\$request_file"/g) ?? []).length, 1,
                 'the request must be published exactly once');
    assert.doesNotMatch(helperSource, /touch\s+"\$request_file"/);
});

test('the helper reads acknowledgements defensively and never pre-deletes them', () => {
    assert.match(helperSource, /rmacdp_logout_read_ack_file "\$ack_file" "\$target_uid"/);
    assert.match(ackReader, /O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK/);
    assert.match(ackReader, /sysread\(\$fh, \$buf, 1024\)/);
    assert.doesNotMatch(helperSource, /head -c 1024 "\$ack_file"/);
    const beforeRequest = helperSource.slice(0, helperSource.indexOf('tmp_req='));
    assert.doesNotMatch(beforeRequest, /rm -f "\$ack_file"/);
});

test('the helper refuses a symlinked or non-root request directory', () => {
    assert.match(helperSource, /\[ -L "\$request_dir" \]/);
    assert.match(helperSource, /must be owned by root/);
});

test('the helper stores requests under root-owned Application Support, not Shared', () => {
    assert.match(helperSource, /request_dir='\/Library\/Application Support\/RmacDP'/);
    assert.match(helperSource, /ack_dir="\$request_dir\/acks"/);
    assert.doesNotMatch(helperSource, /request_dir=\/Users\/Shared/);
});

test('the helper reads an acknowledgement only when the target account owns it', () => {
    assert.match(ackReader, /\$st\[4\] == \$expected_uid/);
    assert.match(helperSource, /rmacdp_logout_read_ack_file "\$ack_file" "\$target_uid"/);
});

test('the app and the installer agree on the helper path', () => {
    assert.match(mainSource,
                 /static let helperPath = "\/usr\/local\/libexec\/rmacdp-logout"/);
    assert.match(installerSource, /helper_path=\/usr\/local\/libexec\/rmacdp-logout/);
});

test('the installer is narrow and validates sudoers before installing', () => {
    assert.match(installerSource, /helper_path=\/usr\/local\/libexec\/rmacdp-logout/);
    assert.match(installerSource, /sudoers_path=\/etc\/sudoers\.d\/rmacdp-logout/);
    assert.match(installerSource, /visudo -cf/);
    assert.match(installerSource, /install -o root -g wheel -m 0440/);
    assert.doesNotMatch(installerSource, /NOPASSWD:\s*ALL/);
    assert.doesNotMatch(installerSource, /launchctl\s+(?!print\b)/);
    assert.doesNotMatch(installerSource, /rm .*\/etc\/sudoers\.d\/rmacdp\b/);
});

test('the installer rejects an unsafe SUDO_USER before writing sudoers', () => {
    assert.equal(runShell(drivers.installer, ['name', 'owner']), 'valid');
    assert.equal(runShell(drivers.installer, ['name', 'test.user']), 'valid');
    assert.equal(runShell(drivers.installer, ['name', '-oops']), 'invalid');
    assert.equal(runShell(drivers.installer, ['name', 'two words']), 'invalid');
    assert.equal(runShell(drivers.installer, ['name', 'line\nbreak']), 'invalid');
    assert.match(installerSource, /id -u "\$sudo_user"/);
    assert.match(installerSource, /sh -n "\$helper_source"/);
});

test('the installer rule names only the helper and has no wildcard', () => {
    assert.equal(
        runShell(drivers.installer, ['rule', 'owner', '/usr/local/libexec/rmacdp-logout']),
        'owner ALL = (root) NOPASSWD: /usr/local/libexec/rmacdp-logout');
});

// ---------------------------------------------------------------------------
// Safe acknowledgement reads and per-UID request locking

function runAckFile(arguments_) {
    const result = spawnSync('/bin/sh', [drivers.ackFile, ...arguments_],
                             { encoding: 'utf8', timeout: 5000 });
    assert.ok(result.status !== null && result.status !== 0,
              `ack reader must fail on ${arguments_[0]}: status=${result.status}`);
    return result;
}

test('rmacdp_logout_read_ack_file reads an owner-matched regular file, truncated and sanitized', () => {
    const uid = String(process.getuid());
    const file = path.join(temporaryDirectory, 'valid-ack');
    const payload = `${'123-456:ok '.repeat(120)}\n\x00\x07\x7ftail`;
    fs.writeFileSync(file, payload);
    const result = spawnSync('/bin/sh', [drivers.ackFile, file, uid], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.length, 1024,
                 'reads at most 1024 bytes');
    assert.doesNotMatch(result.stdout, /[\x00-\x1f\x7f]/,
                        'control characters and newlines are stripped');
    assert.ok(result.stdout.startsWith('123-456:ok 123-456:ok'));
    assert.equal(runShell(drivers.ack, ['123-456', result.stdout]), 'ignore',
                 'truncated text is not mistaken for a complete nonce ack');

    const exact = path.join(temporaryDirectory, 'exact-ack');
    fs.writeFileSync(exact, '12-34:accepted\n\x00\x07\x7f');
    assert.equal(runShell(drivers.ackFile, [exact, uid]), '12-34:accepted');
    assert.equal(runShell(drivers.ack, ['12-34', runShell(drivers.ackFile, [exact, uid])]), 'accepted');
});

test('rmacdp_logout_read_ack_file rejects symlinks, wrong owners, and directories', () => {
    const uid = String(process.getuid());
    const target = path.join(temporaryDirectory, 'ack-target');
    fs.writeFileSync(target, '12-34:ok\n');
    const symlink = path.join(temporaryDirectory, 'ack-link');
    fs.symlinkSync(target, symlink);
    assert.equal(runAckFile([symlink, uid]).stdout, '');
    assert.equal(runAckFile([target, String(Number(uid) + 1)]).stdout, '');
    assert.equal(runAckFile([temporaryDirectory, uid]).stdout, '');
    assert.equal(runAckFile([path.join(temporaryDirectory, 'missing'), uid]).stdout, '');
});

test('rmacdp_logout_read_ack_file never blocks on a FIFO', () => {
    const fifo = path.join(temporaryDirectory, 'ack-fifo');
    spawnSync('/usr/bin/mkfifo', [fifo]);
    assert.ok(fs.existsSync(fifo), 'mkfifo must create the FIFO');
    const started = Date.now();
    const result = runAckFile([fifo, String(process.getuid())]);
    const elapsed = Date.now() - started;
    assert.equal(result.stdout, '');
    assert.ok(elapsed < 2000, `FIFO read must return immediately, took ${elapsed}ms`);
});

test('the helper uses a per-UID mkdir lock and guards request cleanup with the nonce', () => {
    assert.match(helperSource, /rmacdp_logout_lock_dir="\$request_dir\/\.lock-\$target_uid"/);
    assert.match(helperSource, /mkdir "\$rmacdp_logout_lock_dir"/);
    assert.match(helperSource, /printf '%s\\n' "\$\$" > "\$rmacdp_logout_lock_dir\/pid"/);
    assert.match(helperSource, /Another rmacdp-logout request is already active/);
    assert.match(markedBlock(helperSource, 'logout-helper-lock'), /unavailable "Another rmacdp-logout request is already active/);
    assert.match(helperSource, /unavailable\(\) \{\n    printf '%s\\n' "\$1" >&2\n    exit 78\n\}/);
    const cleanupBody = helperSource.slice(helperSource.indexOf('cleanup() {'),
                                           helperSource.indexOf('trap cleanup EXIT'));
    assert.match(cleanupBody, /"\$nonce:"\*\) rm -f "\$request_file"/,
                 'cleanup only removes a request still carrying this nonce');
    assert.match(cleanupBody, /if \[ "\$rmacdp_logout_lock_acquired" = yes \]/);
});

test('cleanup leaves another invocation\'s request alone and releases only its own lock', () => {
    const requestDir = path.join(temporaryDirectory, 'lock-requests');
    fs.mkdirSync(path.join(requestDir, 'acks'), { recursive: true });
    const otherRequest = path.join(requestDir, 'logout-request-504');
    fs.writeFileSync(otherRequest, 'other-nonce:1797102947\n');
    assert.equal(runShell(drivers.lock, [requestDir, '504']), '');
    assert.equal(fs.readFileSync(otherRequest, 'utf8'), 'other-nonce:1797102947\n');
    assert.equal(fs.existsSync(path.join(requestDir, '.lock-504')), false);

    const ownRequest = path.join(requestDir, 'logout-request-505');
    assert.equal(runShell(drivers.lock, [requestDir, '505']), '');
    assert.equal(fs.existsSync(ownRequest), false);
    assert.equal(fs.existsSync(path.join(requestDir, '.lock-505')), false);
});
