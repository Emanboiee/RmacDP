// Offline tests for the Experimental logout agent installer.
//
// The `logout-installer-core` block is extracted from
// install-logout-helper.sh and driven through tiny /bin/sh harnesses. The
// LaunchAgent plist is validated with plutil. Source checks cover the stable
// agent copy, the per-user LaunchAgent location, and the refusal to force a
// start into a running GUI.
//
// Nothing is installed, no privileges are requested, no account is read, and
// no launchd job is loaded or started.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const installerSource = fs.readFileSync(
    new URL('../install-logout-helper.sh', import.meta.url), 'utf8');

function markedBlock(source, name) {
    const begin = source.indexOf(`# BEGIN ${name}`);
    const end = source.indexOf(`# END ${name}`);
    assert.notEqual(begin, -1, `missing # BEGIN ${name}`);
    assert.notEqual(end, -1, `missing # END ${name}`);
    assert.ok(end > begin, `# END ${name} precedes # BEGIN ${name}`);
    return source.slice(begin, end);
}

const core = markedBlock(installerSource, 'logout-installer-core');
let temporaryDirectory;
let drivers;

function shellDriver(name, body) {
    const file = path.join(temporaryDirectory, `${name}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\n${core}\n${body}\n`);
    return file;
}

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-logout-agent-installer-'));
    drivers = {
        mode: shellDriver('mode', 'rmacdp_install_mode "$@"'),
        target: shellDriver('target',
            'if rmacdp_agent_target_allowed "$@"; then printf "allowed\\n"; else printf "refused\\n"; fi'),
        launcherPath: shellDriver('launcher-path', 'rmacdp_launch_agent_path "$1"'),
        plist: shellDriver('plist', 'rmacdp_launch_agent_plist "$1"'),
        fileName: shellDriver('file-name',
            'if rmacdp_is_plain_file_name "$1"; then printf "valid\\n"; else printf "invalid\\n"; fi'),
        legacy: shellDriver('legacy',
            'if rmacdp_is_legacy_agent_plist "$@"; then printf "legacy\\n"; else printf "current\\n"; fi'),
        invoker: shellDriver('invoker',
            'if value=$(rmacdp_invoker "$@"); then printf "%s\\n" "$value"; else printf "invalid\\n"; fi'),
    };
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function runShell(driverPath, arguments_ = []) {
    const result = spawnSync('/bin/sh', [driverPath, ...arguments_], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replace(/\n$/, '');
}

// ---------------------------------------------------------------------------
// Argument parsing and target rules

test('the installer has an explicit agent mode', () => {
    assert.equal(runShell(drivers.mode), 'helper');
    assert.equal(runShell(drivers.mode, ['--agent', 'test', '/Applications/RmacDP Experimental.app']),
                 'agent');
    assert.equal(runShell(drivers.mode,
        ['--agent', 'test', '/Applications/RmacDP Logout Agent.app', '--invoker', 'kyson']), 'agent');
    assert.equal(runShell(drivers.mode, ['--agent']), 'usage');
    assert.equal(runShell(drivers.mode, ['--wrong', 'test', '/x']), 'usage');
    assert.equal(runShell(drivers.mode, ['a', 'b']), 'usage');
    assert.equal(runShell(drivers.mode,
        ['--agent', 'test', '/x', '--invoker']), 'usage');
    assert.equal(runShell(drivers.mode,
        ['--agent', 'test', '/x', '--wrong', 'kyson']), 'usage');
});

test('the invoker comes from sudo, or from --invoker only without sudo', () => {
    assert.equal(runShell(drivers.invoker, ['kyson', '']), 'kyson');
    assert.equal(runShell(drivers.invoker, ['kyson', 'kyson']), 'kyson');
    assert.equal(runShell(drivers.invoker, ['kyson', 'test']), 'invalid');
    assert.equal(runShell(drivers.invoker, ['', 'test']), 'test');
    assert.equal(runShell(drivers.invoker, ['', '']), 'invalid');
});

test('only the exact obsolete viewer logout job is treated as legacy', () => {
    const label = 'local.rmacdp.logout-agent';
    assert.equal(runShell(drivers.legacy,
        [label, '/Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
         '--logout-agent']), 'legacy');
    assert.equal(runShell(drivers.legacy,
        [label, '/Applications/RmacDP.app/Contents/MacOS/RmacDP', '--logout-agent']), 'legacy');
    assert.equal(runShell(drivers.legacy,
        [label, '/usr/local/libexec/rmacdp-logout-agent/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent',
         '--logout-agent']), 'current');
    assert.equal(runShell(drivers.legacy,
        [label, '/Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
         '--resolution-agent']), 'current');
    assert.equal(runShell(drivers.legacy,
        ['local.other', '/Applications/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental',
         '--logout-agent']), 'current');
});

test('the agent target cannot be root or the installing account', () => {
    assert.equal(runShell(drivers.target, ['test', 'kyson']), 'allowed');
    assert.equal(runShell(drivers.target, ['root', 'kyson']), 'refused');
    assert.equal(runShell(drivers.target, ['kyson', 'kyson']), 'refused');
    assert.equal(runShell(drivers.target, ['', 'kyson']), 'refused');
});

test('a bundle executable name may contain spaces but not a path', () => {
    assert.equal(runShell(drivers.fileName, ['RmacDP Experimental']), 'valid');
    assert.equal(runShell(drivers.fileName, ['RmacDP']), 'valid');
    assert.equal(runShell(drivers.fileName, ['../RmacDP']), 'invalid');
    assert.equal(runShell(drivers.fileName, ['-oops']), 'invalid');
    assert.equal(runShell(drivers.fileName, ['']), 'invalid');
});

// ---------------------------------------------------------------------------
// LaunchAgent shape

test('the LaunchAgent lives in the target account launch agents directory', () => {
    assert.equal(runShell(drivers.launcherPath, ['/Users/test']),
                 '/Users/test/Library/LaunchAgents/local.rmacdp.logout-agent.plist');
});

test('the LaunchAgent runs the stable agent copy in Aqua without forcing a start', () => {
    const agentPath = '/usr/local/libexec/rmacdp-logout-agent/rmacdp-logout-agent';
    const plist = runShell(drivers.plist, [agentPath]);
    const plistPath = path.join(temporaryDirectory, 'launch-agent.plist');
    fs.writeFileSync(plistPath, `${plist}\n`);

    const lint = spawnSync('/usr/bin/plutil', ['-lint', plistPath], { encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stderr);

    assert.match(plist, /<string>local\.rmacdp\.logout-agent<\/string>/);
    assert.ok(plist.includes(`<string>${agentPath}</string>`));
    assert.match(plist, /<string>--logout-agent<\/string>/);
    assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<false\/>/);
    assert.doesNotMatch(plist, /RmacDP Experimental\.app/,
                        'the agent must not run from the viewer bundle');
});

// ---------------------------------------------------------------------------
// Source rules

test('the installer stores root-owned requests outside the user-owned Shared directory', () => {
    assert.ok(installerSource.includes("request_dir='/Library/Application Support/RmacDP'"));
    assert.ok(installerSource.includes('ack_dir="$request_dir/acks"'));
    assert.doesNotMatch(installerSource.replace(/^    old_viewer=.*$/m, ''), /\/Users\/Shared/);
    assert.deepEqual(installerSource.match(/.*\bchown\b.*/g)?.map(x => x.trim()), [
        '/usr/sbin/chown -Rh root:wheel "$staged"',
        '/usr/sbin/chown root:wheel "$legacy_backup"',
        '/usr/sbin/chown root:wheel "$temporary_marker"',
    ]);
});

test('the installer copies the agent once to a stable root-owned location', () => {
    assert.ok(installerSource.includes('rmacdp_agent_dir=/usr/local/libexec/rmacdp-logout-agent'));
    assert.ok(installerSource.includes('cmp -s "$app_executable" "$rmacdp_agent_path"'));
    assert.ok(installerSource.includes('ditto --noacl "$app_path" "$staged"'));
    assert.ok(installerSource.includes('codesign --verify --deep --strict "$staged"'));
    assert.ok(installerSource.includes('Print :NSAppleEventsUsageDescription'));
    assert.ok(installerSource.includes('mv "$staged" "$rmacdp_agent_bundle"'));
});

test('the installer writes a target-owned LaunchAgent and never forces it to start', () => {
    assert.ok(installerSource.includes('launch_agents_dir=$library_dir/LaunchAgents'));
    assert.ok(installerSource.includes(
        '/usr/bin/sudo -u "$target_name" /usr/bin/install -m 0644 "$temporary_plist" "$plist_path"'));
    assert.doesNotMatch(installerSource, /install -o "\$target_name"/);
    assert.match(installerSource, /plutil -lint/);
    assert.doesNotMatch(installerSource, /launchctl/);
    assert.doesNotMatch(installerSource, /\/Library\/LaunchDaemons/);
    assert.ok(installerSource.includes('It was not started in the current session.'));
});

test('the installer verifies the dedicated agent bundle before copying anything', () => {
    assert.match(installerSource, /local\.rmacdp\.logout-agent/);
    assert.match(installerSource, /CFBundleExecutable/);
    assert.ok(installerSource.includes('Contents/MacOS/RmacDP Logout Agent'));
    assert.ok(!installerSource.replace(/^    old_label=.*$/m, '').includes('local.rmacdp.experimental'));
    assert.match(installerSource, /codesign --verify --deep --strict/);
    assert.match(installerSource, /target_home=\$\(\/usr\/bin\/dscl/);
    assert.match(installerSource, /target_home.*owned by \$target_name|is not owned by \$target_name/);
});

test('the installer writes a root-owned installed marker after a successful agent install', () => {
    assert.match(installerSource, /installed_marker="\$request_dir\/installed-\$target_uid"/);
    assert.match(installerSource, /temporary_marker=\$\(mktemp "\$request_dir\/\.installed-marker\.XXXXXX"\)/);
    assert.match(installerSource, /chown root:wheel "\$temporary_marker"/);
    assert.match(installerSource, /mv -f "\$temporary_marker" "\$installed_marker"/);
});

test('the installer preserves an exact legacy agent plist before replacing it', () => {
    assert.match(installerSource, /rmacdp_is_legacy_agent_plist/);
    assert.match(installerSource, /backup_dir="\$request_dir\/backups"/);
    assert.match(installerSource, /cp -p "\$plist_path" "\$legacy_backup"/);
    assert.match(installerSource, /Preserved the legacy logout LaunchAgent/);
});

test('the installer keeps ordinary sudo authoritative over --invoker', () => {
    assert.match(installerSource, /rmacdp_invoker "\$env_sudo_user" "\$invoker_arg"/);
    assert.match(installerSource, /does not match SUDO_USER/);
    assert.match(installerSource, /SUDO_UID/);
    assert.match(installerSource, /\[ "\$sudo_user" != 'root' \]/);
});


test('only the exact duplicate Shared login job is moved, as its owner', () => {
    const block = installerSource.slice(installerSource.indexOf('    old_label='), installerSource.indexOf('    installed_marker='));
    assert.ok(block.includes('local.rmacdp.experimental.logout-agent'));
    assert.ok(block.includes('/Users/Shared/RmacDP/RmacDP Experimental.app/Contents/MacOS/RmacDP Experimental'));
    for (const field of ['Label', 'ProgramArguments:0', 'ProgramArguments:1', 'ProgramArguments:2', 'Program']) {
        assert.ok(block.includes('old_field ' + field));
    }
    assert.ok(block.includes('/usr/bin/sudo -u "$target_name" /bin/mv "$old_job"'));
    assert.ok(!block.includes('rm -'));
});
