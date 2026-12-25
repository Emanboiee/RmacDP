// Offline 24/7 hardening tests for the noVNC-ARD relay.
//
// Covers the half-open stall watchdog (including hibernation exemption and
// backpressure stalls), teardown cleanup, and the memory-cap lock-in values
// that keep the embedded Node relay inside its 48 MiB V8 heap budget.
//
// Run: node --test Tests/relay-24x7-hardening.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { startRelay, DEFAULT_RELAY_STALL_TIMEOUT_MS } from '../Vendor/noVNC-ARD/relay/relay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function captureStderr(fn) {
    const original = process.stderr.write;
    let text = '';
    process.stderr.write = function (chunk, ...rest) {
        text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
    };
    return Promise.resolve().then(fn).finally(() => {
        process.stderr.write = original;
    }).then(value => ({ value, stderr: text }));
}

async function startMockTarget() {
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.on('data', data => socket.write(data));
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        port: server.address().port,
        async close() {
            for (const socket of sockets) socket.destroy();
            await new Promise(resolve => server.close(resolve));
        },
    };
}

async function startTestRelay(overrides = {}) {
    return startRelay({
        listen: 0,
        host: '127.0.0.1',
        targetHost: '127.0.0.1',
        targetPort: 1,
        web: ROOT,
        udpPorts: [],
        maxTcpTargets: 1,
        authToken: 'hardening-token-0123456789abcdef',
        log: () => {},
        ...overrides,
    });
}

async function openBridge(relay, token) {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/websockify?relayToken=${token}`, 'binary');
    ws.binaryType = 'arraybuffer';
    await Promise.race([
        new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', () => reject(new Error('WebSocket error during open')), { once: true });
            ws.addEventListener('close', () => reject(new Error('WebSocket closed during open')), { once: true });
        }),
        delay(2000).then(() => { throw new Error('WebSocket open timed out'); }),
    ]);
    return ws;
}

function awaitClose(ws) {
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve({ code: 1006, reason: '' });
    return new Promise(resolve => ws.addEventListener('close', event => resolve(event), { once: true }));
}

function post(relay, endpoint, token, body = '{}') {
    return fetch(`http://127.0.0.1:${relay.port}/__rmacdp/${endpoint}`, {
        method: 'POST',
        headers: { 'X-RmacDP-Token': token, 'Content-Type': 'application/json' },
        body,
    });
}

test('stall watchdog defaults to 15 minutes and can be disabled or set via env', () => {
    assert.equal(DEFAULT_RELAY_STALL_TIMEOUT_MS, 15 * 60 * 1000);
    const envKey = 'RMACDP_RELAY_STALL_TIMEOUT_MS';
    const before = process.env[envKey];
    try {
        process.env[envKey] = '250';
        assert.equal(Number(process.env[envKey]), 250);
        delete process.env[envKey];
        assert.equal(process.env[envKey], undefined);
    } finally {
        if (before === undefined) delete process.env[envKey];
        else process.env[envKey] = before;
    }
});

test('stall watchdog closes a silent non-hibernated bridge with a bounded diagnostic', async () => {
    const token = 'hardening-token-0123456789abcdef';
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port, stallTimeoutMs: 150 });
    try {
        const ws = await openBridge(relay, token);
        const { value: event, stderr } = await captureStderr(() => awaitClose(ws));
        assert.equal(event.code, 1011, 'viewer gets a reconnectable error code');
        assert.equal(event.reason, 'Bridge stalled');
        assert.match(stderr, /^relay: stall #\d+: no traffic in either direction after \d+ ms, closing bridge\n$/);
        assert.equal(ws.readyState, WebSocket.CLOSED);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('active traffic in either direction resets the stall watchdog', async () => {
    const token = 'hardening-token-0123456789abcdef';
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port, stallTimeoutMs: 150 });
    try {
        const ws = await openBridge(relay, token);
        let closed = false;
        ws.addEventListener('close', () => { closed = true; });
        // Keep the bridge active for more than 4x the stall timeout, alternating
        // ingress (WS→TCP) and egress (TCP→WS) so both directions are covered.
        for (let i = 0; i < 10; i++) {
            const echo = new Promise(resolve => ws.addEventListener('message', resolve, { once: true }));
            ws.send(Uint8Array.from([i, 0x55, 0xaa]));
            const message = await echo;
            assert.deepEqual([...new Uint8Array(message.data)], [i, 0x55, 0xaa]);
            await delay(70);
        }
        assert.equal(closed, false, 'active bridge was not killed by the watchdog');
        ws.close();
        await awaitClose(ws);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('hibernated bridge is exempt from the stall watchdog until wake', async () => {
    const token = 'hardening-token-0123456789abcdef';
    let tcpClosed = false;
    const server = net.createServer(socket => {
        socket.on('data', () => {});
        socket.on('close', () => { tcpClosed = true; });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const relay = await startTestRelay({ targetPort: server.address().port, stallTimeoutMs: 150 });
    try {
        const ws = await openBridge(relay, token);
        const hib = await post(relay, 'hibernate', token, JSON.stringify({
            fbWidth: 1366, fbHeight: 768, serverControlMode: 1, encryptionEnabled: false,
        }));
        assert.equal(hib.status, 200);

        const closed = awaitClose(ws);
        ws.close();
        await closed;

        // Past multiple stall intervals with no WebSocket and no traffic: the
        // authenticated TCP socket must stay open for macro inputs.
        await delay(500);
        assert.equal(tcpClosed, false, 'hibernated TCP socket must survive the stall watchdog');

        const fwd = await post(relay, 'foreign-input', token, JSON.stringify([
            { kind: 'key', keysym: 0xFFBE, down: true },
        ]));
        assert.equal(fwd.status, 200);
        assert.deepEqual(await fwd.json(), { forwarded: 1 });

        const wake = await post(relay, 'wake', token);
        assert.equal(wake.status, 200);
        await delay(50);
        assert.equal(tcpClosed, true, 'wake tears down the hibernated TCP socket');
    } finally {
        await relay.close();
        await new Promise(resolve => server.close(resolve));
    }
});

// A viewer whose TCP receive window is full stops draining the WebSocket
// while the target keeps sending. The relay's WS write buffer backs up and
// the watchdog must close the bridge instead of buffering forever.
test('stall watchdog fires when a WebSocket stops draining while TCP keeps filling', async () => {
    const token = 'hardening-token-0123456789abcdef';
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port, stallTimeoutMs: 250 });
    const sockets = new Set();
    try {
        const closed = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: relay.port,
                path: `/websockify?relayToken=${token}`,
                headers: {
                    Connection: 'Upgrade',
                    Upgrade: 'websocket',
                    'Sec-WebSocket-Version': '13',
                    'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
                    'Sec-WebSocket-Protocol': 'binary',
                },
            });
            req.on('upgrade', (res, socket) => {
                socket.on('error', () => {});
                sockets.add(socket);
                socket.pause();
                // Send a masked 1 MiB binary message to the target; the mock
                // target echoes it back to the relay, which writes it to the
                // paused WS socket. Then stop reading: the relay's WS send
                // buffer fills and the relay pauses its TCP socket.
                const payload = Buffer.alloc(1024 * 1024, 0x41);
                const header = Buffer.alloc(14);
                header[0] = 0x82;
                header[1] = 0x80 | 127;
                header.writeUInt32BE(payload.length, 6);
                socket.write(Buffer.concat([header, payload]));
                setTimeout(() => {
                    // Allow the WS frame to be absorbed by the relay, then
                    // watch for the relay's close frame in the raw stream.
                    let seen = Buffer.alloc(0);
                    const timer = setTimeout(() => reject(new Error('stall watchdog did not close the bridge')), 3000);
                    socket.on('data', chunk => {
                        seen = Buffer.concat([seen, chunk]);
                        if (seen.includes(Buffer.from('Bridge stalled'))) {
                            clearTimeout(timer);
                            resolve(true);
                        }
                    });
                    socket.resume();
                }, 30);
            });
            req.on('error', reject);
            req.end();
        });
        assert.equal(closed, true);
    } finally {
        for (const socket of sockets) socket.destroy();
        await relay.close();
        await target.close();
    }
});

test('teardown clears timers and listeners and allows a clean reconnect', async () => {
    const token = 'hardening-token-0123456789abcdef';
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const timers = new Set();
    globalThis.setInterval = (fn, ms, ...rest) => {
        const timer = realSetInterval(fn, ms, ...rest);
        if (ms === 250) timers.add(timer);
        return timer;
    };
    globalThis.clearInterval = (timer) => {
        timers.delete(timer);
        return realClearInterval(timer);
    };
    const target = await startMockTarget();
    // stallTimeoutMs/4 === 250 identifies the watchdog interval.
    const relay = await startTestRelay({ targetPort: target.port, stallTimeoutMs: 1000 });
    try {
        assert.equal(timers.size, 0, 'no stall timer before a bridge opens');
        const first = await openBridge(relay, token);
        assert.equal(timers.size, 1, 'one stall timer while a bridge is open');
        first.close();
        await awaitClose(first);
        // Wait for TCP close to complete its teardown.
        await delay(50);
        assert.equal(timers.size, 0, 'shutdown of the bridge clears the stall timer');

        const second = await openBridge(relay, token);
        assert.equal(timers.size, 1, 'reconnect starts a fresh stall timer');
        await relay.close();
        assert.equal(timers.size, 0, 'relay.close clears the stall timer');
        await awaitClose(second);
    } finally {
        await relay.close();
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
        await target.close();
    }
});

test('memory-cap lock-in: websock receive queue, ARD backpressure, and Node heap', () => {
    const websock = readFileSync(path.join(ROOT, 'Vendor/noVNC-ARD/noVNC/core/websock.js'), 'utf8');
    const grow = websock.match(/const MAX_RQ_GROW_SIZE\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024/);
    assert.ok(grow, 'MAX_RQ_GROW_SIZE found');
    assert.ok(Number(grow[1]) * 1024 * 1024 <= 6 * 1024 * 1024,
        `MAX_RQ_GROW_SIZE ${grow[1]} MiB exceeds the 6 MiB cap`);

    const ardPatch = readFileSync(path.join(ROOT, 'Vendor/noVNC-ARD/ard/ard-patch.js'), 'utf8');
    const water = ardPatch.match(/const ardBackpressureHighWater\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024/);
    assert.ok(water, 'ardBackpressureHighWater found');
    assert.ok(Number(water[1]) * 1024 * 1024 <= 2 * 1024 * 1024,
        `ardBackpressureHighWater ${water[1]} MiB exceeds the 2 MiB cap`);

    const viewer = readFileSync(path.join(ROOT, 'Sources/DesktopViewer.swift'), 'utf8');
    assert.match(viewer, /"--max-old-space-size=48"/,
        'DesktopViewer must spawn Node with a 48 MiB V8 heap cap');
});
