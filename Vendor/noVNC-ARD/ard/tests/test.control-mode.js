/*
 * noVNC-ARD: control mode regression test.
 *
 * Guards the initial SetMode sent by _ardSendSessionSetup: mode 0 (observe)
 * is falsy and must not be replaced by 1 (control). The real function sources
 * are lifted out of ard-patch.js and run against a stub socket, so no browser
 * or network is involved.
 *
 * Run: node --test ard/tests/test.control-mode.js
 */

import { describe, it } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { msgTypeSetMode } from '../ard-constants.js';

const SRC = readFileSync(
    new URL('../ard-patch.js', import.meta.url), 'utf8');

// Slice a top-level `X = function (...) { ... };` assignment out of the file.
function extract(startMarker) {
    const start = SRC.indexOf(startMarker);
    if (start < 0) throw new Error('missing in ard-patch.js: ' + startMarker);
    const end = SRC.indexOf('\n};', start);
    if (end < 0) throw new Error('unterminated: ' + startMarker);
    return SRC.slice(start, end + 3);
}

const setupSrc = extract('RFB.prototype._ardSendSessionSetup = function');
const setModeSrc = extract('RFB.messages.ardSetMode = function');

function load() {
    const sent = [];
    const sock = {
        sQpush8(v) { sent.push(v & 0xFF); },
        sQpush16(v) { sent.push((v >> 8) & 0xFF, v & 0xFF); },
        sQpush32(v) {
            sent.push((v >> 24) & 0xFF, (v >> 16) & 0xFF,
                      (v >> 8) & 0xFF, v & 0xFF);
        },
        sQpushBytes(b) { for (const x of b) sent.push(x & 0xFF); },
        sQpushString() {},
        flush() {},
    };

    const noop = () => {};
    const context = {
        RFB: { prototype: {}, messages: {} },
        Log: { Info: noop, Debug: noop, Warn: noop, Error: noop },
        msgTypeSetMode,
        sent,
        sock,
    };
    vm.createContext(context);
    vm.runInContext(setModeSrc, context);
    vm.runInContext(setupSrc, context);

    return { ...context, sent, sock };
}

// Run one session setup with the given initial mode and return the SetMode
// payload found on the wire.
function initialSetMode(mode) {
    const ctx = load();
    const MSG_SET_MODE = msgTypeSetMode;

    const rfb = {
        _sock: ctx.sock,
        _ardControlMode: mode,
        _ardHpRequestVirtualDisplay: () => {},
        _ardAuthKey: null,
        _ardEncryptionMode: 2,
        _fbDepth: 24,
        _ardSelectedDisplay: null,
        _sendEncodings: () => {},
    };
    for (const name of ['ardViewerInfo', 'ardSetDisplay', 'ardAutoPasteboard',
                        'pixelFormat']) {
        ctx.RFB.messages[name] = () => {};
    }

    ctx.RFB.prototype._ardSendSessionSetup.call(rfb);

    const at = ctx.sent.indexOf(MSG_SET_MODE);
    strictEqual(true, at >= 0, 'SetMode is sent');
    // [type][pad][pad][mode] — four bytes per message.
    return ctx.sent.slice(at, at + 4);
}

describe('ARD initial control mode', () => {
    it('sends observe (0) unchanged', () => {
        deepStrictEqual(initialSetMode(0), [0x0a, 0, 0, 0]);
    });

    it('sends control (1) unchanged', () => {
        deepStrictEqual(initialSetMode(1), [0x0a, 0, 0, 1]);
    });

    it('sends exclusive (2) unchanged', () => {
        deepStrictEqual(initialSetMode(2), [0x0a, 0, 0, 2]);
    });

    it('defaults to control (1) when the mode is unset', () => {
        deepStrictEqual(initialSetMode(undefined), [0x0a, 0, 0, 1]);
    });

    it('does not use a truthiness default on the mode', () => {
        strictEqual(/_ardControlMode\s*\|\|/.test(SRC), false,
                    '_ardControlMode || N would turn observe into control');
    });
});
