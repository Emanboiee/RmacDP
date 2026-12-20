import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelay } from '../Vendor/noVNC-ARD/relay/relay.mjs';
import { RfbHibernateSession } from '../Vendor/noVNC-ARD/relay/rfb-hibernate.mjs';
import { AES128CBC } from '../Vendor/noVNC-ARD/ard/crypto/aes128.js';
import { SHA1 } from '../Vendor/noVNC-ARD/ard/crypto/sha1.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMockSocket() {
    const writes = [];
    return {
        writes,
        destroyed: false,
        writable: true,
        write(buf) { writes.push(Buffer.from(buf)); return true; },
        destroy() { this.destroyed = true; this.writable = false; },
    };
}

test('RfbHibernateSession encrypts AES-128-CBC + SHA-1 tunnel records identically to ard-patch.js', () => {
    const keyHex = '00112233445566778899aabbccddeeff';
    const ivHex = 'ffeeddccbbaa99887766554433221100';
    const sock = makeMockSocket();
    const session = new RfbHibernateSession(sock, {
        fbWidth: 1366,
        fbHeight: 768,
        serverControlMode: 0,
        encryptionEnabled: true,
        sessionKeyHex: keyHex,
        sendIVHex: ivHex,
        sendSeq: 7,
    });

    const n = session.forwardBatch([
        { kind: 'mouse', x: 5000, y: -10, mask: 1 },
        { kind: 'key', keysym: 0xFFC0, down: true },
    ]);
    assert.equal(n, 2);
    // Expected 3 records: ardSetMode(1), pointerEvent(1365, 0, 1), keyEvent(0xFFC0, 1)
    assert.equal(sock.writes.length, 3);

    // Decrypt all 3 records with the same key/IV and verify SHA-1 + sequence numbers 7, 8, 9.
    const cbc = new AES128CBC(Buffer.from(keyHex, 'hex'));
    let iv = new Uint8Array(Buffer.from(ivHex, 'hex'));
    const decoded = [];
    for (let i = 0; i < sock.writes.length; i++) {
        const wire = sock.writes[i];
        const totalSize = wire.readUInt16BE(0);
        assert.equal(wire.length, 2 + totalSize);
        const ct = new Uint8Array(wire.subarray(2));
        const res = cbc.decrypt(ct, iv);
        iv = new Uint8Array(res.iv);
        const plain = res.data;
        const msgLen = (plain[0] << 8) | plain[1];
        // Verify SHA-1(u32be(seq) || plain[0..totalSize-20])
        const hashInput = new Uint8Array(4 + totalSize - 20);
        new DataView(hashInput.buffer).setUint32(0, 7 + i, false);
        hashInput.set(plain.subarray(0, totalSize - 20), 4);
        const expectedHash = SHA1(hashInput);
        assert.deepEqual(Buffer.from(plain.subarray(totalSize - 20)), Buffer.from(expectedHash));
        decoded.push(Buffer.from(plain.subarray(2, 2 + msgLen)));
    }

    assert.deepEqual(decoded[0], Buffer.from([0x0a, 0, 0, 1])); // ardSetMode(1)
    assert.deepEqual(decoded[1], Buffer.from([5, 1, 0x05, 0x55, 0x00, 0x00])); // clamped 1365, 0
    assert.deepEqual(decoded[2], Buffer.from([4, 1, 0, 0, 0x00, 0x00, 0xff, 0xc0])); // F3 down

    // close() releases held F3 and mouse button 1 before destroying socket.
    session.close();
    assert.equal(sock.writes.length, 5);
    assert.equal(sock.destroyed, true);
});

test('relay holds TCP socket across WebSocket close while hibernated and forwards input until wake', async () => {
    const received = [];
    let tcpClosed = false;
    const server = net.createServer((socket) => {
        socket.on('data', (chunk) => received.push(Buffer.from(chunk)));
        socket.on('close', () => { tcpClosed = true; });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const targetPort = server.address().port;

    const token = 'hibernate-token-0123456789abcdef';
    const relay = await startRelay({
        listen: 0,
        host: '127.0.0.1',
        targetHost: '127.0.0.1',
        targetPort,
        web: ROOT,
        udpPorts: [],
        maxTcpTargets: 1,
        authToken: token,
        log: () => {},
    });

    try {
        // Open an authenticated WebSocket to establish the TCP bridge.
        const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/websockify?relayToken=${token}`, 'binary');
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', reject, { once: true });
        });

        // Unauthenticated control POST is rejected.
        const unauth = await fetch(`http://127.0.0.1:${relay.port}/__rmacdp/hibernate`, {
            method: 'POST',
            body: JSON.stringify({ fbWidth: 1366, fbHeight: 768 }),
        });
        assert.equal(unauth.status, 403);

        // Hibernate takes ownership of the live TCP socket.
        const hib = await fetch(`http://127.0.0.1:${relay.port}/__rmacdp/hibernate`, {
            method: 'POST',
            headers: { 'X-RmacDP-Token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fbWidth: 1366, fbHeight: 768, serverControlMode: 1, encryptionEnabled: false }),
        });
        assert.equal(hib.status, 200);

        // Close WebSocket (simulating WKWebView teardown); TCP target stays open!
        const wsClosed = new Promise((resolve) => ws.addEventListener('close', resolve, { once: true }));
        ws.close();
        await wsClosed;
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(tcpClosed, false, 'TCP socket must stay open after WKWebView closes');

        // Forward a key press directly through the relay without any WebSocket/WKWebView.
        const fwd = await fetch(`http://127.0.0.1:${relay.port}/__rmacdp/foreign-input`, {
            method: 'POST',
            headers: { 'X-RmacDP-Token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify([{ kind: 'key', keysym: 0xFFBE, down: true }]),
        });
        assert.equal(fwd.status, 200);
        assert.deepEqual(await fwd.json(), { forwarded: 1 });
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(Buffer.concat(received), Buffer.from([4, 1, 0, 0, 0x00, 0x00, 0xff, 0xbe]));

        // Wake releases held F1 and closes the TCP socket cleanly.
        const wake = await fetch(`http://127.0.0.1:${relay.port}/__rmacdp/wake`, {
            method: 'POST',
            headers: { 'X-RmacDP-Token': token },
            body: '{}',
        });
        assert.equal(wake.status, 200);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(tcpClosed, true, 'wake closes held TCP socket so WKWebView can reconnect');
        // Verify F1 key-up release was sent before closing.
        const all = Buffer.concat(received);
        assert.deepEqual(all.subarray(8, 16), Buffer.from([4, 0, 0, 0, 0x00, 0x00, 0xff, 0xbe]));

        // Subsequent foreign-input returns 410 Gone.
        const gone = await fetch(`http://127.0.0.1:${relay.port}/__rmacdp/foreign-input`, {
            method: 'POST',
            headers: { 'X-RmacDP-Token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify([{ kind: 'key', keysym: 0xFFBE, down: true }]),
        });
        assert.equal(gone.status, 410);
    } finally {
        await relay.close();
        await new Promise((resolve) => server.close(resolve));
    }
});
