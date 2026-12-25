// Offline tests for quick-setup.sh. Everything runs in a scratch directory with
// stub binaries on PATH: no real accounts, launchd services, or sudo.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(repository, 'quick-setup.sh');

let root;
let bin;
let log;
let work;

function writeExecutable(file, content, mode = 0o755) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.chmodSync(file, mode);
}

function resetLog() {
    fs.rmSync(log, { force: true });
}

function readLog() {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
}

function lines() {
    return readLog().split('\n').filter(Boolean);
}

function lib(snippet, args = [], extraEnv = {}) {
    const env = {
        ...process.env,
        RMACDP_QUICK_SETUP_LIB_ONLY: '1',
        RMACDP_QS_SCRIPT_DIR: work,
        RMACDP_QS_LOG: log,
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        ...extraEnv,
    };
    // Write a runner script with positional args forwarded via "$@" so "$1"
    // inside the snippet is always args[0] (macOS bash 3.2 safe).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-snippet-'));
    const runner = path.join(dir, 'run.sh');
    const snippetFile = path.join(dir, 'snippet.sh');
    fs.writeFileSync(snippetFile, `${snippet}\n`);
    fs.writeFileSync(runner, [
        '#!/bin/bash',
        `RMACDP_QS_SCRIPT_DIR=${JSON.stringify(work)}`,
        `source ${JSON.stringify(script)}`,
        `source ${JSON.stringify(snippetFile)} "$@"`,
        '',
    ].join('\n'));
    const result = spawnSync('/bin/bash', [runner, ...args], { encoding: 'utf8', env });
    fs.rmSync(dir, { recursive: true, force: true });
    return result;
}

function run(args = [], extraEnv = {}) {
    const env = {
        ...process.env,
        RMACDP_QS_SCRIPT_DIR: work,
        RMACDP_QS_LOG: log,
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        ...extraEnv,
    };
    return spawnSync('/bin/bash', [script, ...args], { encoding: 'utf8', env });
}

// Stub binaries live in `bin`; PATH order keeps real /usr/bin/stat from being
// shadowed, while commands that would touch the real system are intercepted.
function stub(name, body) {
    const scriptBody = body.startsWith('#!') ? body : `#!/bin/bash\n${body}`;
    writeExecutable(path.join(bin, name), scriptBody.endsWith('\n') ? scriptBody : `${scriptBody}\n`);
    assert.equal(spawnSync('/bin/bash', ['-n', path.join(bin, name)]).status, 0,
                 `invalid stub syntax: ${name}`);
}

before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-quick-setup-'));
    bin = path.join(root, 'bin');
    log = path.join(root, 'calls.log');
    work = path.join(root, 'Contents', 'Resources', 'QuickSetup');
    fs.mkdirSync(work, { recursive: true });

    stub('id', ['#!/bin/bash',
        'if [ "$1" = "-u" ] && [ $# -eq 2 ]; then',
        '    case "$2" in',
        '        invoker|owner) printf "%s\\n" "${RMACDP_QS_INVOKER_UID:-501}"; exit 0 ;;',
        '        target|guest)',
        '            if [ "${RMACDP_QS_TARGET_EXISTS:-1}" = "1" ]; then',
        '                printf "%s\\n" "${RMACDP_QS_TARGET_UID:-504}"; exit 0',
        '            fi',
        '            exit 1',
        '            ;;',
        '        root) printf "0\\n"; exit 0 ;;',
        '        *) exit 1 ;;',
        '    esac',
        'fi',
        'if [ "$1" = "-u" ] && [ $# -eq 1 ]; then',
        '    printf "%s\\n" "${RMACDP_QS_EUID:-0}"',
        '    exit 0',
        'fi',
        'exit 1',
    ].join('\n'));
    stub('sysadminctl', "printf 'sysadminctl %s\\n' \"$*\" >>\"$RMACDP_QS_LOG\"");
    stub('launchctl', [
        "printf 'launchctl %s\\n' \"$*\" >>\"$RMACDP_QS_LOG\"",
        'if [ "$1" = "print" ]; then',
        '    if [ "${RMACDP_QS_SHARING_RUNNING:-0}" = "1" ]; then',
        "        printf '\\tstate = running\\n'",
        '    else',
        "        printf '\\tstate = waiting\\n'",
        '    fi',
        'fi',
        'exit 0',
    ].join('\n'));
    stub('dseditgroup', [
        "if [ \"$2\" != \"create\" ]; then printf 'dseditgroup %s\\n' \"$*\" >>\"$RMACDP_QS_LOG\"; fi",
        'if [ "$2" = "check" ]; then',
        '    [ "${RMACDP_QS_GROUP_EXISTS:-1}" = "1" ] && exit 0 || exit 1',
        'elif [ "$2" = "checkmember" ]; then',
        '    [ "${RMACDP_QS_INVOKER_IN_GROUP:-0}" = "1" ] && exit 0 || exit 1',
        'fi',
        'exit 0',
    ].join('\n'));
});

after(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
});

function bundledSiblingPath(name) {
    const map = {
        'optimize-second-account.sh': path.join(work, '..', 'LiteDesktop', 'optimize-second-account.sh'),
        'install-logout-helper.sh': path.join(work, '..', 'LogoutSetup', 'install-logout-helper.sh'),
        'RmacDP Logout Agent.app': path.join(work, '..', '..', 'Helpers', 'RmacDP Logout Agent.app'),
    };
    return map[name];
}

function makeSibling(name, layout = 'repo') {
    const file = layout === 'bundled' ? bundledSiblingPath(name) : path.join(work, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (name.endsWith('.app')) {
        fs.mkdirSync(file, { recursive: true });
    } else {
        writeExecutable(file, `#!/bin/bash\nprintf '${name} %s\\n' "$*" >>"$RMACDP_QS_LOG"\n`);
    }
    return file;
}

function setupBundledSiblings() {
    makeSibling('optimize-second-account.sh', 'bundled');
    makeSibling('install-logout-helper.sh', 'bundled');
    makeSibling('RmacDP Logout Agent.app', 'bundled');
}

function setupRepoSiblings() {
    makeSibling('optimize-second-account.sh', 'repo');
    makeSibling('install-logout-helper.sh', 'repo');
    makeSibling('RmacDP Logout Agent.app', 'repo');
}

function clearSiblings() {
    for (const name of ['optimize-second-account.sh', 'install-logout-helper.sh', 'RmacDP Logout Agent.app']) {
        fs.rmSync(path.join(work, name), { recursive: true, force: true });
        fs.rmSync(bundledSiblingPath(name), { recursive: true, force: true });
    }
}

function makePasswordFile(contents = 's3cr3t-pass', mode = 0o600, owner = process.getuid()) {
    const file = path.join(root, `pw-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(file, contents);
    fs.chmodSync(file, mode);
    if (process.getuid() === 0) fs.chownSync(file, owner, owner);
    return file;
}

// ---------------------------------------------------------------------------
// Pure validation

test('quick-setup.sh has valid bash syntax and a lib-only guard', () => {
    const syntax = spawnSync('/bin/bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
    const loaded = lib('printf "loaded\\n"', [], { RMACDP_QS_PASSWORD_FILE: '/tmp/sentinel' });
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(loaded.stdout.trim(), 'loaded');
    assert.ok(!fs.existsSync('/tmp/sentinel'), 'lib-only sourcing must not delete an unrelated file');
});

test('validate_name enforces the plain short-name alphabet', () => {
    const check = (value) => lib(
        'if rmacdp_qs_validate_name "$1"; then printf ok; else printf no; fi',
        [value],
    ).stdout.trim();
    for (const valid of ['guest', 'A', 'a', 'Guest-1', 'mac.user_2', 'Z'.repeat(31)]) {
        assert.equal(check(valid), 'ok', `expected valid: ${valid}`);
    }
    for (const invalid of [
        '', '1guest', '-flag', 'bad name', 'foo;bar', 'foo/bar', 'foo$bar',
        'foo`bar`', 'foo"bar', "foo'bar", 'foo|bar', 'foo&bar', 'foo\nbar',
        'Z'.repeat(32), 'ünicode', 'root', 'guest:', 'guest\\x',
    ]) {
        assert.equal(check(invalid), 'no', `expected invalid: ${JSON.stringify(invalid)}`);
    }
});

test('validate_fullname rejects empty, oversized, and control-character names', () => {
    const check = (value) => lib(
        'if rmacdp_qs_validate_fullname "$1"; then printf ok; else printf no; fi',
        [value],
    ).stdout.trim();
    for (const valid of ['A', 'Guest User', ' Sécond  Ïccount ', 'X'.repeat(64), 'O\'Brien Jr.']) {
        assert.equal(check(valid), 'ok', `expected valid: ${JSON.stringify(valid)}`);
    }
    for (const invalid of ['', 'bad\nname', 'bad\tname', 'bad\rname', 'X'.repeat(65)]) {
        assert.equal(check(invalid), 'no', `expected invalid: ${JSON.stringify(invalid)}`);
    }
});

test('cli validation rejects unsafe target, invoker, fullname, and flag combinations', () => {
    const cases = [
        ['missing all', []],
        ['missing invoker', ['--target', 'guest', '--enable-sharing']],
        ['missing target', ['--invoker', 'owner', '--enable-sharing']],
        ['target with spaces', ['--target', 'bad user', '--invoker', 'owner', '--enable-sharing']],
        ['target shell metacharacters', ['--target', 'guest;rm', '--invoker', 'owner', '--enable-sharing']],
        ['target -flag', ['--target', '-guest', '--invoker', 'owner', '--enable-sharing']],
        ['target root', ['--target', 'root', '--invoker', 'owner', '--enable-sharing']],
        ['target ROOT', ['--target', 'ROOT', '--invoker', 'owner', '--enable-sharing']],
        ['target equals invoker', ['--target', 'owner', '--invoker', 'owner', '--enable-sharing']],
        ['invoker with spaces', ['--target', 'guest', '--invoker', 'bad owner', '--enable-sharing']],
        ['invoker -flag', ['--target', 'guest', '--invoker', '-owner', '--enable-sharing']],
        ['no actions', ['--target', 'guest', '--invoker', 'owner']],
        ['unknown flag', ['--target', 'guest', '--invoker', 'owner', '--enable-sharing', '--pwn']],
        ['password flag', ['--target', 'guest', '--invoker', 'owner', '--create-user', '--password', 'secret']],
        ['create-user without password-file', ['--target', 'guest', '--invoker', 'owner', '--create-user']],
        ['invalid full-name', ['--target', 'guest', '--invoker', 'owner', '--enable-sharing', '--full-name', 'a\nb']],
        ['duplicate target', ['--target', 'guest', '--target', 'other', '--invoker', 'owner', '--enable-sharing']],
    ];
    for (const [label, args, extraEnv] of cases) {
        const result = run(args, { RMACDP_QS_PASSWORD_FILE: '', ...(extraEnv || {}) });
        assert.notEqual(result.status, 0, `${label} must fail`);
        assert.match(result.stderr, /error:/, `${label} should report an error`);
    }
    assert.equal(readLog(), '', 'validation failures must not dispatch any commands');
});

test('plan_actions preserves create -> sharing -> lite -> logout order', () => {
    const result = lib(`
RMACDP_QS_CREATE_USER=1 RMACDP_QS_ENABLE_SHARING=1
RMACDP_QS_LITE_DESKTOP=1 RMACDP_QS_INSTALL_LOGOUT=1
rmacdp_qs_plan_actions
`);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'),
                     ['create-user', 'enable-sharing', 'lite-desktop', 'install-logout']);
});

// ---------------------------------------------------------------------------
// Password file security

test('read_password_file accepts a 0600 regular file owned by invoker and shreds it', () => {
    resetLog();
    const pw = makePasswordFile('s3cr3t-pass');
    const result = lib('captured=""; rmacdp_qs_read_password_file "$1" invoker captured || exit 1; printf "%s\\n" "$captured"',
                       [pw], { RMACDP_QS_PASSWORD_FILE: pw, RMACDP_QS_INVOKER_UID: '501' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 's3cr3t-pass');
    assert.ok(!fs.existsSync(pw), 'password file must be deleted immediately');
    assert.equal(readLog(), '', 'password must never be logged');
});

test('read_password_file accepts root ownership', () => {
    const pw = makePasswordFile('root-owned', 0o600, 0);
    const result = lib('rmacdp_qs_read_password_file "$1" invoker', [pw],
                       { RMACDP_QS_INVOKER_UID: '501' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!fs.existsSync(pw));
});

test('read_password_file rejects missing, symlink, group/world readable, wrong owner, and empty files', () => {
    const missing = path.join(root, 'missing-pw');
    const real = makePasswordFile('target-secret');
    const symlink = path.join(root, 'symlink-pw');
    fs.symlinkSync(real, symlink);
    const readable = makePasswordFile('readable', 0o644);
    const groupReadable = makePasswordFile('group', 0o640);
    const wrongOwner = makePasswordFile('wrong', 0o600);
    const empty = makePasswordFile('', 0o600);
    const invoker = { RMACDP_QS_INVOKER_UID: '501' };

    for (const [label, file, extraEnv] of [
        ['missing', missing, invoker],
        ['symlink', symlink, invoker],
        ['0644', readable, invoker],
        ['0640', groupReadable, invoker],
        ['wrong owner', wrongOwner, { RMACDP_QS_INVOKER_UID: '99999' }],
        ['empty', empty, invoker],
    ]) {
        const result = lib('captured=""; rmacdp_qs_read_password_file "$1" invoker captured || exit 1; printf "%s\\n" "$captured"',
                           [file], extraEnv);
        assert.notEqual(result.status, 0, `${label} must be rejected`);
        assert.equal(result.stdout.trim(), '', `${label} must not expose a password`);
        // Every rejected password file is shredded (including symlinks, whose
        // target must remain intact).
        assert.equal(fs.existsSync(file), false, `${label}: temp password file must be deleted`);
    }
    assert.ok(fs.existsSync(real), 'shredding a symlink must not delete its target');
    assert.equal(fs.readFileSync(real, 'utf8'), 'target-secret');
});

test('password file is deleted even when a later step fails', () => {
    resetLog();
    const pw = makePasswordFile('will-be-deleted');
    const result = run(['--target', 'guest', '--invoker', 'owner', '--create-user', '--password-file', pw],
                       { RMACDP_QS_TARGET_UID: '504' });
    assert.notEqual(result.status, 0, 'existing account must cause failure');
    assert.ok(!fs.existsSync(pw), 'password file must be cleaned up on failure');
    assert.equal(readLog(), '', 'no sysadminctl call when target already exists');
});

// ---------------------------------------------------------------------------
// Sibling resolution

test('resolve_sibling finds both bundled and repo-root layouts and rejects symlinks', () => {
    clearSiblings();
    const bundled = makeSibling('optimize-second-account.sh', 'bundled');
    let result = lib('rmacdp_qs_resolve_sibling "../LiteDesktop/optimize-second-account.sh" "optimize-second-account.sh"');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.realpathSync(result.stdout.trim()), fs.realpathSync(bundled));
    fs.rmSync(bundled);

    const rootCopy = makeSibling('optimize-second-account.sh', 'repo');
    result = lib('rmacdp_qs_resolve_sibling "../LiteDesktop/optimize-second-account.sh" "optimize-second-account.sh"');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), rootCopy);

    fs.chmodSync(rootCopy, 0o644);
    result = lib('rmacdp_qs_resolve_sibling "../LiteDesktop/optimize-second-account.sh" "optimize-second-account.sh"');
    assert.notEqual(result.status, 0, 'non-executable sibling must be rejected');
    fs.chmodSync(rootCopy, 0o755);

    fs.unlinkSync(rootCopy);
    fs.symlinkSync(script, rootCopy);
    result = lib('rmacdp_qs_resolve_sibling "../LiteDesktop/optimize-second-account.sh" "optimize-second-account.sh"');
    assert.notEqual(result.status, 0, 'symlink sibling must be rejected');
    fs.unlinkSync(rootCopy);
});

test('resolve_sibling handles directories (logout agent app)', () => {
    clearSiblings();
    const bundled = makeSibling('RmacDP Logout Agent.app', 'bundled');
    let result = lib('rmacdp_qs_resolve_sibling "../../Helpers/RmacDP Logout Agent.app" "RmacDP Logout Agent.app" dir');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.realpathSync(result.stdout.trim()), fs.realpathSync(bundled));
    fs.rmSync(bundled, { recursive: true });

    const rootCopy = makeSibling('RmacDP Logout Agent.app', 'repo');
    result = lib('rmacdp_qs_resolve_sibling "../../Helpers/RmacDP Logout Agent.app" "RmacDP Logout Agent.app" dir');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), rootCopy);
});

// ---------------------------------------------------------------------------
// Execution / dispatch

test('refuses to run as non-root', () => {
    resetLog();
    const result = run(['--target', 'guest', '--invoker', 'owner', '--enable-sharing'],
                       { RMACDP_QS_EUID: '501' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must run as root/);
    assert.equal(readLog(), '');
});

test('refuses --create-user when the account already exists', () => {
    resetLog();
    const pw = makePasswordFile('existing-user');
    const result = run(['--target', 'guest', '--invoker', 'owner', '--create-user', '--password-file', pw]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /already exists/);
    assert.ok(!fs.existsSync(pw));
    assert.equal(readLog(), '');
});

test('full bundled flow dispatches actions in strict order with sharing grants for target and invoker', () => {
    resetLog();
    clearSiblings();
    setupBundledSiblings();
    const pw = makePasswordFile('brand-new-pass');
    const result = run([
        '--target', 'guest', '--invoker', 'owner',
        '--full-name', 'Guest Account',
        '--create-user', '--password-file', pw,
        '--enable-sharing', '--lite-desktop', '--install-logout',
    ], { RMACDP_QS_TARGET_EXISTS: '0', RMACDP_QS_GROUP_EXISTS: '0',
         RMACDP_QS_SHARING_RUNNING: '0' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!fs.existsSync(pw), 'temp password file must be gone after success');
    assert.doesNotMatch(result.stdout + result.stderr, /brand-new-pass/, 'password must never appear in output');

    const calls = lines();
    assert.deepEqual(calls, [
        'sysadminctl -addUser guest -fullName Guest Account -password brand-new-pass',
        'launchctl enable system/com.apple.screensharing',
        'launchctl print system/com.apple.screensharing',
        'launchctl load -w /System/Library/LaunchDaemons/com.apple.screensharing.plist',
        'launchctl kickstart -k system/com.apple.screensharing',
        'dseditgroup -o check com.apple.access_screensharing',
        'dseditgroup -o edit -a guest -t user com.apple.access_screensharing',
        'dseditgroup -o checkmember -m owner com.apple.access_screensharing',
        'dseditgroup -o edit -a owner -t user com.apple.access_screensharing',
        'optimize-second-account.sh --apply guest --invoker owner',
        `install-logout-helper.sh --agent guest ${work}/../../Helpers/RmacDP Logout Agent.app --invoker owner`,
    ]);
});

test('repo-root layout resolves lite, logout, and agent siblings', () => {
    resetLog();
    clearSiblings();
    setupRepoSiblings();
    const result = run([
        '--target', 'guest', '--invoker', 'owner',
        '--enable-sharing', '--lite-desktop', '--install-logout',
    ], { RMACDP_QS_GROUP_EXISTS: '1', RMACDP_QS_SHARING_RUNNING: '1',
         RMACDP_QS_INVOKER_IN_GROUP: '1' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lines(), [
        'launchctl enable system/com.apple.screensharing',
        'launchctl print system/com.apple.screensharing',
        'dseditgroup -o check com.apple.access_screensharing',
        'dseditgroup -o edit -a guest -t user com.apple.access_screensharing',
        'dseditgroup -o checkmember -m owner com.apple.access_screensharing',
        'optimize-second-account.sh --apply guest --invoker owner',
        `install-logout-helper.sh --agent guest ${path.join(work, 'RmacDP Logout Agent.app')} --invoker owner`,
    ]);
});

test('--agent-app overrides the default agent bundle and rejects symlinks', () => {
    resetLog();
    clearSiblings();
    setupRepoSiblings();
    const custom = path.join(root, 'Custom Agent.app');
    fs.mkdirSync(custom);

    let result = run(['--target', 'guest', '--invoker', 'owner', '--install-logout', '--agent-app', custom]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lines(), [
        `install-logout-helper.sh --agent guest ${custom} --invoker owner`,
    ]);

    resetLog();
    const link = path.join(root, 'Link Agent.app');
    fs.symlinkSync(custom, link);
    result = run(['--target', 'guest', '--invoker', 'owner', '--install-logout', '--agent-app', link]);
    assert.notEqual(result.status, 0, 'symlinked --agent-app must be rejected');
    assert.equal(readLog(), '');
});

test('sharing grant never locks out the invoker who is not yet a group member', () => {
    resetLog();
    const result = run(['--target', 'guest', '--invoker', 'owner', '--enable-sharing'],
                       { RMACDP_QS_GROUP_EXISTS: '1', RMACDP_QS_SHARING_RUNNING: '1',
                         RMACDP_QS_INVOKER_IN_GROUP: '0' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(readLog(), /dseditgroup -o edit -a owner -t user com\.apple\.access_screensharing/);
});

test('a failing command stops the remaining actions', () => {
    resetLog();
    clearSiblings();
    setupRepoSiblings();
    stub('sysadminctl', 'exit 17\n');
    const pw = makePasswordFile('fail-pass');
    const result = run([
        '--target', 'guest', '--invoker', 'owner',
        '--create-user', '--password-file', pw,
        '--enable-sharing', '--lite-desktop',
    ], { RMACDP_QS_TARGET_EXISTS: '0' });
    assert.notEqual(result.status, 0);
    assert.ok(!fs.existsSync(pw));
    assert.equal(readLog(), '', 'no later action may run after sysadminctl fails');
});
