// Offline regression tests for the noVNC-ARD relay.
//
// Everything runs on 127.0.0.1 with ephemeral ports and a mock target: no
// network beyond loopback, no app launch, no build, no system changes.
//
// Run: node --test Tests/relay.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startRelay, MAX_TCP_MESSAGE } from '../Vendor/noVNC-ARD/relay/relay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function deadline(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

async function waitFor(check, ms = 2000) {
    const until = Date.now() + ms;
    while (!check()) {
        if (Date.now() > until) throw new Error('condition not reached in time');
        await delay(10);
    }
}

// A stand-in for the Mac: accepts TCP connections and echoes what it gets.
async function startMockTarget(onData) {
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.on('data', data => {
            if (onData) onData(data);
            socket.write(data);
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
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
        log: () => {},
        ...overrides,
    });
}

function wsUrl(relay, pathname) {
    return `ws://127.0.0.1:${relay.port}${pathname}`;
}

// The HTTP status an upgrade attempt gets: 101 when accepted, otherwise the
// refusal status. Lets a test tell 404 (no endpoint) from 503 (at capacity).
function upgradeStatus(port, pathname, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: pathname,
            headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
                ...extraHeaders,
            },
        });
        req.on('upgrade', (res, socket) => {
            socket.destroy();
            resolve(res.statusCode);
        });
        req.on('response', res => {
            res.resume();
            resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
    });
}

function openWebSocket(url, protocols) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, protocols);
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => resolve(ws);
        ws.onerror = () => reject(new Error(`WebSocket error for ${url}`));
        ws.onclose = event => reject(new Error(`WebSocket closed ${event.code} ${event.reason}`));
    });
}

function closeWebSocket(ws) {
    if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise(resolve => {
        ws.onclose = resolve;
        ws.close();
    });
}

function nextMessage(ws) {
    return new Promise(resolve => {
        ws.onmessage = event => resolve(new Uint8Array(event.data));
    });
}

test('embedded relay refuses media upgrades, probe included', async () => {
    const relay = await startTestRelay();
    try {
        const mediaProtocol = { 'Sec-WebSocket-Protocol': 'ard-media' };
        assert.equal(await upgradeStatus(relay.port, '/media?probe', mediaProtocol), 404);
        assert.equal(await upgradeStatus(relay.port, '/media', mediaProtocol), 404);
        // No subprotocol either: the endpoint simply does not exist here.
        assert.equal(await upgradeStatus(relay.port, '/media'), 404);
    } finally {
        await relay.close();
    }
});

test('standalone relay still answers the media probe', async () => {
    const relay = await startTestRelay({ udpPorts: [0] });
    try {
        const ws = await openWebSocket(wsUrl(relay, '/media?probe'), 'ard-media');
        assert.equal(ws.protocol, 'ard-media');
        const outcome = await new Promise(resolve => {
            ws.onclose = event => resolve(event);
        });
        assert.equal(outcome.code, 1000);
        assert.equal(outcome.reason, 'free');
    } finally {
        await relay.close();
    }
});

test('embedded relay allows one TCP bridge and frees it for a reconnect', async () => {
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port, maxTcpTargets: 1 });
    try {
        const first = await openWebSocket(wsUrl(relay, '/websockify'), 'binary');
        const echoed = nextMessage(first);
        first.send(new TextEncoder().encode('hello'));
        assert.deepEqual([...await echoed], [...new TextEncoder().encode('hello')]);

        assert.equal(await upgradeStatus(relay.port, '/websockify', {
            'Sec-WebSocket-Protocol': 'binary',
        }), 503, 'a second concurrent target is refused');

        await closeWebSocket(first);

        // Manual reconnect: the slot comes back as soon as the old target is gone.
        let reconnected = null;
        for (let attempt = 0; attempt < 100 && !reconnected; attempt++) {
            try {
                reconnected = await openWebSocket(wsUrl(relay, '/websockify'), 'binary');
            } catch {
                await delay(20);
            }
        }
        assert.ok(reconnected, 'a reconnect after the old target closed is accepted');
        await closeWebSocket(reconnected);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('standalone relay keeps its default of more than one TCP bridge', async () => {
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port });
    try {
        const a = await openWebSocket(wsUrl(relay, '/websockify'), 'binary');
        const b = await openWebSocket(wsUrl(relay, '/websockify'), 'binary');
        await closeWebSocket(a);
        await closeWebSocket(b);
    } finally {
        await relay.close();
        await target.close();
    }
});

test('shutdown is idempotent and bounded', async () => {
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port });
    try {
        const ws = await openWebSocket(wsUrl(relay, '/websockify'), 'binary');
        const started = Date.now();
        const first = relay.close();
        const second = relay.close();
        assert.equal(first, second, 'close() returns the same shutdown');
        await deadline(first, 3000, 'shutdown did not finish in time');
        assert.ok(Date.now() - started < 3000);
        await relay.close();                   // after completion is fine too
        await deadline(new Promise(resolve => {
            ws.onclose = resolve;
        }), 1000, 'client was not closed');
    } finally {
        await relay.close();
        await target.close();
    }
});

test('media replacement keeps exactly one counters timer', async () => {
    const sentinel = 123456;               // only this interval is counted
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const timers = new Set();
    let live = 0;
    globalThis.setInterval = (fn, ms, ...rest) => {
        const timer = realSetInterval(fn, ms, ...rest);
        if (ms === sentinel) {
            live++;
            timers.add(timer);
        }
        return timer;
    };
    globalThis.clearInterval = (timer) => {
        if (timers.delete(timer)) live--;
        return realClearInterval(timer);
    };

    const relay = await startTestRelay({ udpPorts: [0], countersMs: sentinel });
    try {
        const a = await openWebSocket(wsUrl(relay, '/media'), 'ard-media');
        assert.equal(live, 1, 'one timer once media is attached');

        const b = await openWebSocket(wsUrl(relay, '/media'), 'ard-media');
        assert.equal(live, 1, 'replacing the media client does not leave the old timer');

        await closeWebSocket(b);
        await waitFor(() => live === 0);
        await closeWebSocket(a);
    } finally {
        await relay.close();
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
    }
});

test('relay authToken gates HTTP and WebSocket upgrades with an HttpOnly cookie', async () => {
    const token = 'test-relay-token-0123456789abcdef';
    const target = await startMockTarget();
    const relay = await startTestRelay({ targetPort: target.port, authToken: token });
    try {
        const unauthHttp = await fetch(`http://127.0.0.1:${relay.port}/Vendor/noVNC-ARD/ard.html`);
        assert.equal(unauthHttp.status, 403, 'unauthenticated HTTP is refused');

        const badHttp = await fetch(`http://127.0.0.1:${relay.port}/Vendor/noVNC-ARD/ard.html?relayToken=wrong`);
        assert.equal(badHttp.status, 403, 'wrong relayToken is refused');

        const authHttp = await fetch(`http://127.0.0.1:${relay.port}/Vendor/noVNC-ARD/ard.html?relayToken=${token}`);
        assert.equal(authHttp.status, 200, 'valid relayToken serves the page');
        const setCookie = authHttp.headers.get('set-cookie') || '';
        assert.match(setCookie, new RegExp(`rmacdp_relay=${token}`));
        assert.match(setCookie, /HttpOnly/i);
        assert.match(setCookie, /SameSite=Strict/i);
        assert.match(setCookie, /Max-Age=3600/i);

        assert.equal(await upgradeStatus(relay.port, '/websockify', {
            'Sec-WebSocket-Protocol': 'binary',
        }), 403, 'unauthenticated WebSocket upgrade is refused');

        assert.equal(await upgradeStatus(relay.port, '/websockify', {
            'Sec-WebSocket-Protocol': 'binary',
            'Cookie': `rmacdp_relay=${token}`,
        }), 101, 'WebSocket upgrade with valid cookie succeeds');
    } finally {
        await relay.close();
        await target.close();
    }
});

test('client frame cap bounds relay heap without dropping normal RFB messages', async () => {
    assert.ok(MAX_TCP_MESSAGE <= 2 * 1024 * 1024,
        `frame cap ${MAX_TCP_MESSAGE} exceeds the tightened relay heap budget`);
    const token = 'test-relay-frame-cap-0123456789abcdef';
    const received = [];
    const target = await startMockTarget(chunk => received.push(chunk));
    const relay = await startTestRelay({ targetPort: target.port, authToken: token });
    try {
        const ws = await openWebSocket(
            `ws://127.0.0.1:${relay.port}/websockify?relayToken=${token}`, 'binary');
        try {
            // 100 fragmented input events must reach the target intact.
            const payload = crypto.randomBytes(600);
            for (let i = 0; i < 100; i++) ws.send(payload);
            const until = Date.now() + 2000;
            const bytes = () => received.reduce((n, c) => n + c.length, 0);
            while (bytes() < 100 * payload.length && Date.now() < until) await delay(10);
            assert.equal(bytes(), 100 * payload.length, 'fragmented client messages arrived whole');
        } finally {
            ws.close();
        }
    } finally {
        await relay.close();
        await target.close();
    }
});
