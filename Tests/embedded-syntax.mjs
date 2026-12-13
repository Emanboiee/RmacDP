#!/usr/bin/env node
// Syntax-checks the JavaScript embedded in HTML <script> blocks.
//
// The viewer's ARD bootstrap is a production module written inline in
// Vendor/noVNC-ARD/ard.html, so `node --check` over .js files alone never sees
// it. Each inline block is written to a temp file and parsed by `node --check`:
//
//   * type="module"       -> .mjs (import/export and top-level await allowed)
//   * no type / JS types  -> .cjs (classic script rules)
//
// Blocks carrying only a `src` attribute, and non-JavaScript types such as
// application/json, importmap or text/template, are skipped.
//
// Offline only: no network, no build, no browser. Exits 1 if any block fails to
// parse (or if a given file contains no inline JavaScript at all, which would
// otherwise let a broken extractor pass silently).
//
// Usage: node Tests/embedded-syntax.mjs <file.html> [...]

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Script types that hold JavaScript. An absent type means classic JavaScript.
const jsTypes = new Set([
    '',
    'module',
    'text/javascript',
    'application/javascript',
    'text/ecmascript',
    'application/ecmascript',
]);

function attribute(attrs, name) {
    const match = attrs.match(
        new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
    if (!match) return null;
    return match[2] ?? match[3] ?? match[4] ?? '';
}

// Returns every inline JavaScript block with the 1-based HTML line where its
// body starts, so a failure points at the real file instead of a temp copy.
function inlineScripts(html) {
    const scripts = [];
    const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    let match;
    while ((match = pattern.exec(html)) !== null) {
        const [whole, attrs, body] = match;
        const type = (attribute(attrs, 'type') ?? '').trim().toLowerCase();
        if (!jsTypes.has(type)) continue;
        // External script tags have no body to parse.
        if (attribute(attrs, 'src') !== null && body.trim() === '') continue;

        const bodyStart = match.index + whole.indexOf('>') + 1;
        const line = html.slice(0, bodyStart).split('\n').length;
        scripts.push({body, line, isModule: type === 'module'});
    }
    return scripts;
}

const files = process.argv.slice(2);
if (files.length === 0) {
    console.error('usage: node Tests/embedded-syntax.mjs <file.html> [...]');
    process.exit(2);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rmacdp-inline-'));
process.on('exit', () => fs.rmSync(tempDir, {recursive: true, force: true}));

let checked = 0;
let failures = 0;

for (const file of files) {
    let html;
    try {
        html = fs.readFileSync(file, 'utf8');
    } catch (err) {
        console.error(`cannot read ${file}: ${err.message}`);
        failures++;
        continue;
    }

    const scripts = inlineScripts(html);
    if (scripts.length === 0) {
        console.error(`no inline JavaScript found in ${file}`);
        failures++;
        continue;
    }

    scripts.forEach((script, index) => {
        const kind = script.isModule ? 'module' : 'classic';
        const copy = path.join(tempDir,
            `${path.basename(file)}.${index}.${script.isModule ? 'mjs' : 'cjs'}`);
        fs.writeFileSync(copy, script.body);
        checked++;

        try {
            // --no-warnings drops the "failed to load the ES module" hint that
            // node adds around a classic-script parse error.
            execFileSync(process.execPath, ['--check', '--no-warnings', copy],
                {stdio: ['ignore', 'ignore', 'pipe']});
        } catch (err) {
            failures++;
            const detail = String(err.stderr ?? err.message).trim();
            console.error(
                `syntax error: ${file}:${script.line} (${kind} script)\n${detail}`);
        }
    });
}

if (failures > 0) {
    console.error(`FAIL: ${failures} inline script problem(s)`);
    process.exit(1);
}

console.log(`OK: ${checked} inline script(s) parsed in ${files.length} HTML file(s)`);
