// Offline tests for signing-identity.sh.
//
// A fake `security` binary stands in for the keychain, so no real identity is
// read, created, or selected. Config files live under a scratch HOME.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const identities = [
    'Developer ID Application: Example Corp (TEAM1)',
    'Apple Development: Other Person (TEAM2)',
];

let temporaryDirectory;
let scriptPath;
let binDirectory;
let homeDirectory;

before(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-signing-identity-'));
    scriptPath = path.join(temporaryDirectory, 'signing-identity.sh');
    fs.copyFileSync(new URL('../signing-identity.sh', import.meta.url), scriptPath);
    binDirectory = path.join(temporaryDirectory, 'bin');
    homeDirectory = path.join(temporaryDirectory, 'home');
    fs.mkdirSync(binDirectory, { recursive: true });
    fs.mkdirSync(homeDirectory, { recursive: true });

    const security = path.join(binDirectory, 'security');
    fs.writeFileSync(security, `#!/bin/sh
if [ "$1" = find-identity ]; then
    cat <<'LIST'
  1) 1111111111111111111111111111111111111111 "${identities[0]}"
  2) 2222222222222222222222222222222222222222 "${identities[1]}"
     2 valid identities found
LIST
    exit 0
fi
exit 1
`);
    fs.chmodSync(security, 0o755);
});

after(() => {
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

function run(arguments_, extraEnvironment = {}) {
    const environment = {
        ...process.env,
        HOME: homeDirectory,
        PATH: `${binDirectory}:${process.env.PATH}`,
    };
    delete environment.RMACDP_SIGN_IDENTITY;
    delete environment.RMACDP_SIGNING_CONFIG;
    delete environment.XDG_CONFIG_HOME;
    Object.assign(environment, extraEnvironment);
    const result = spawnSync('/bin/bash', [scriptPath, ...arguments_], {
        encoding: 'utf8',
        env: environment,
    });
    return {
        status: result.status,
        stdout: result.stdout.replace(/\n$/, ''),
        stderr: result.stderr,
    };
}

function configPath() {
    return path.join(homeDirectory, '.config', 'rmacdp', 'signing-identity');
}

test('nothing configured means ad-hoc, even when identities exist', () => {
    const result = run(['show']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '-');
});

test('an explicit identity is used', () => {
    const result = run(['show'], { RMACDP_SIGN_IDENTITY: identities[1] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, identities[1]);
});

test('an unknown explicit identity fails instead of falling back', () => {
    const result = run(['show'], { RMACDP_SIGN_IDENTITY: 'No Such Identity' });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /not a valid code-signing identity/);
});

test('an empty explicit identity is treated as unset', () => {
    const result = run(['show'], { RMACDP_SIGN_IDENTITY: '' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '-');
});

test('saving requires a valid identity and writes nothing otherwise', () => {
    const result = run(['save', 'No Such Identity']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not a valid code-signing identity/);
    assert.equal(fs.existsSync(configPath()), false);
});

test('a saved identity persists per user with private permissions', () => {
    const saved = run(['save', identities[0]]);
    assert.equal(saved.status, 0, saved.stderr);

    const config = configPath();
    assert.equal(fs.readFileSync(config, 'utf8'), `${identities[0]}\n`);
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(config)).mode & 0o777, 0o700);

    const shown = run(['show']);
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.stdout, identities[0]);
});

test('an explicit identity overrides the saved one', () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), `${identities[0]}\n`);
    const result = run(['show'], { RMACDP_SIGN_IDENTITY: identities[1] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, identities[1]);
});

test('whitespace around the saved identity is ignored', () => {
    fs.writeFileSync(configPath(), `  ${identities[0]}  \n`);
    const result = run(['show']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, identities[0]);
});

test('an empty saved identity fails instead of falling back', () => {
    fs.writeFileSync(configPath(), '\n');
    const result = run(['show']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /saved signing identity is empty/);
});

test('a saved identity that disappeared fails instead of falling back', () => {
    fs.writeFileSync(configPath(), 'Retired Certificate\n');
    const result = run(['show']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no longer valid/);
});

test('clearing restores ad-hoc', () => {
    fs.writeFileSync(configPath(), `${identities[0]}\n`);
    const cleared = run(['clear']);
    assert.equal(cleared.status, 0, cleared.stderr);
    assert.equal(fs.existsSync(configPath()), false);
    const shown = run(['show']);
    assert.equal(shown.stdout, '-');
});

test('RMACDP_SIGNING_CONFIG moves the saved identity', () => {
    const alternate = path.join(temporaryDirectory, 'alternate', 'identity');
    const saved = run(['save', identities[1]], { RMACDP_SIGNING_CONFIG: alternate });
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(fs.readFileSync(alternate, 'utf8'), `${identities[1]}\n`);
    assert.equal(fs.existsSync(configPath()), false);
    const shown = run(['show'], { RMACDP_SIGNING_CONFIG: alternate });
    assert.equal(shown.stdout, identities[1]);
});
