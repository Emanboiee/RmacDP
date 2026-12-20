/*
 * RmacDP WebKit-hibernating RFB input forwarder.
 *
 * When the user pauses video, the relay takes over the already-authenticated
 * TCP socket to Apple's Screen Sharing server so WKWebView (180-500 MB) can
 * be torn down completely while ForeignInputShield macro events continue
 * reaching the remote macOS session over the same RFB connection.
 */

import { AES128ECB, AES128CBC } from '../ard/crypto/aes128.js';
import { SHA1 } from '../ard/crypto/sha1.js';
import { ardKeysym } from '../ard/keysyms.js';
import {
    msgTypeEncryptedEvent,
    msgTypeSetMode,
    msgTypeGestureEvent,
} from '../ard/ard-constants.js';

const SCROLL_PIXELS_PER_LINE = 45;

function hexToBytes(hex, expectedLen) {
    if (typeof hex !== 'string' || hex.length !== expectedLen * 2 || !/^[0-9a-fA-F]+$/.test(hex)) {
        return null;
    }
    const out = new Uint8Array(expectedLen);
    for (let i = 0; i < expectedLen; i++) {
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

export class RfbHibernateSession {
    constructor(tcpSocket, state) {
        if (!tcpSocket || tcpSocket.destroyed) {
            throw new Error('Cannot hibernate without an open target TCP socket');
        }
        const fbWidth = Number(state?.fbWidth);
        const fbHeight = Number(state?.fbHeight);
        if (!Number.isInteger(fbWidth) || fbWidth <= 0 || !Number.isInteger(fbHeight) || fbHeight <= 0) {
            throw new Error('Invalid hibernate framebuffer size');
        }
        this.tcp = tcpSocket;
        this.fbWidth = fbWidth;
        this.fbHeight = fbHeight;
        this.serverControlMode = Number.isInteger(state?.serverControlMode) ? state.serverControlMode : 0;
        this.encryptionEnabled = !!state?.encryptionEnabled;
        this.heldKeys = new Set();
        this.lastPointer = null;
        this.closed = false;

        if (this.encryptionEnabled) {
            const sessionKey = hexToBytes(state.sessionKeyHex, 16);
            const sendIV = hexToBytes(state.sendIVHex, 16);
            const sendSeq = Number(state.sendSeq);
            if (!sessionKey || !sendIV || !Number.isInteger(sendSeq) || sendSeq < 0) {
                throw new Error('Invalid AES-CBC tunnel state for hibernation');
            }
            this.cbc = new AES128CBC(sessionKey);
            this.sendIV = sendIV;
            this.sendSeq = sendSeq >>> 0;
            this.ecb = null;
        } else {
            this.cbc = null;
            this.sendIV = null;
            this.sendSeq = 0;
            const authKey = state?.authKeyHex ? hexToBytes(state.authKeyHex, 16) : null;
            this.ecb = authKey ? new AES128ECB(authKey) : null;
        }
    }

    isOpen() {
        return !this.closed && this.tcp && !this.tcp.destroyed && this.tcp.writable;
    }

    _sendRaw(vncBytes) {
        if (!this.isOpen() || vncBytes.length === 0) return false;
        if (!this.encryptionEnabled) {
            this.tcp.write(Buffer.from(vncBytes.buffer, vncBytes.byteOffset, vncBytes.byteLength));
            return true;
        }
        const L = vncBytes.length;
        const totalSize = Math.ceil((2 + L + 20) / 16) * 16;
        const cleartext = new Uint8Array(totalSize);
        const dv = new DataView(cleartext.buffer);
        dv.setUint16(0, L, false);
        cleartext.set(vncBytes, 2);

        const hashInput = new Uint8Array(4 + totalSize - 20);
        const hidv = new DataView(hashInput.buffer);
        hidv.setUint32(0, this.sendSeq, false);
        hashInput.set(cleartext.subarray(0, totalSize - 20), 4);
        const hash = SHA1(hashInput);
        cleartext.set(hash, totalSize - 20);

        const result = this.cbc.encrypt(cleartext, this.sendIV);
        this.sendIV = new Uint8Array(result.iv);
        this.sendSeq = (this.sendSeq + 1) >>> 0;

        const wire = new Uint8Array(2 + totalSize);
        const wdv = new DataView(wire.buffer);
        wdv.setUint16(0, totalSize, false);
        wire.set(result.data, 2);
        this.tcp.write(Buffer.from(wire.buffer, wire.byteOffset, wire.byteLength));
        return true;
    }

    _ensureControlMode() {
        if (this.serverControlMode === 0) {
            const msg = new Uint8Array([msgTypeSetMode, 0, 0, 1]);
            this._sendRaw(msg);
            this.serverControlMode = 1;
        }
    }

    _sendPointer(x, y, mask) {
        const msg = new Uint8Array(6);
        const dv = new DataView(msg.buffer);
        msg[0] = 5; // RFB pointerEvent
        msg[1] = mask & 0x7f;
        dv.setUint16(2, x, false);
        dv.setUint16(4, y, false);
        this._sendRaw(msg);
    }

    _sendKey(keysym, down) {
        if (this.ecb && !this.encryptionEnabled) {
            const payload = new Uint8Array(16);
            const dv = new DataView(payload.buffer);
            payload[0] = 0xFF;
            payload[1] = down ? 1 : 0;
            dv.setUint32(2, keysym >>> 0, false);
            dv.setUint32(6, (performance.now() * 1000) >>> 0, false);
            const encrypted = this.ecb.encrypt(payload);
            const msg = new Uint8Array(2 + encrypted.length);
            msg[0] = msgTypeEncryptedEvent;
            msg[1] = 0;
            msg.set(encrypted, 2);
            this._sendRaw(msg);
            return;
        }
        const msg = new Uint8Array(8);
        const dv = new DataView(msg.buffer);
        msg[0] = 4; // RFB keyEvent
        msg[1] = down ? 1 : 0;
        dv.setUint16(2, 0, false);
        dv.setUint32(4, keysym >>> 0, false);
        this._sendRaw(msg);
    }

    _sendScroll(x, y, dX, dY) {
        let lineX = 0;
        let lineY = 0;
        if (dX !== 0) {
            lineX = dX > 0 ? Math.max(1, Math.round(dX / SCROLL_PIXELS_PER_LINE))
                           : Math.min(-1, Math.round(dX / SCROLL_PIXELS_PER_LINE));
        }
        if (dY !== 0) {
            lineY = dY > 0 ? Math.max(1, Math.round(dY / SCROLL_PIXELS_PER_LINE))
                           : Math.min(-1, Math.round(dY / SCROLL_PIXELS_PER_LINE));
        }
        const scrollX = dX / SCROLL_PIXELS_PER_LINE;
        const scrollY = dY / SCROLL_PIXELS_PER_LINE;
        const fixedX = Math.round(scrollX * 65536) | 0;
        const fixedY = Math.round(scrollY * 65536) | 0;
        const pointX = Math.round(dX) | 0;
        const pointY = Math.round(dY) | 0;

        // CompactScroll (36 bytes) + ScrollWheel (58 bytes) = 94 bytes
        const msg = new Uint8Array(36 + 58);
        const dv = new DataView(msg.buffer);
        // Header 1: CompactScroll
        msg[0] = msgTypeGestureEvent;
        msg[1] = 0;
        dv.setUint16(2, 32, false);
        dv.setUint16(4, 2, false);
        dv.setUint16(6, 8, false);
        dv.setFloat32(8, scrollX, false);
        dv.setFloat32(12, scrollY, false);
        dv.setFloat32(16, 0, false);
        dv.setUint32(20, 1, false);
        dv.setUint32(24, 0, false);
        dv.setUint32(28, 0, false);
        dv.setUint16(32, x, false);
        dv.setUint16(34, y, false);

        // Header 2: ScrollWheel
        const o = 36;
        msg[o] = msgTypeGestureEvent;
        msg[o + 1] = 0;
        dv.setUint16(o + 2, 54, false);
        dv.setUint16(o + 4, 1, false);
        dv.setUint16(o + 6, 11, false);
        dv.setInt16(o + 8, lineX, false);
        dv.setInt16(o + 10, lineY, false);
        dv.setInt16(o + 12, 0, false);
        dv.setInt32(o + 14, fixedX, false);
        dv.setInt32(o + 18, fixedY, false);
        dv.setInt32(o + 22, 0, false);
        dv.setInt32(o + 26, pointX, false);
        dv.setInt32(o + 30, pointY, false);
        dv.setInt32(o + 34, 0, false);
        dv.setUint32(o + 38, 0, false);
        dv.setUint32(o + 42, 0, false);
        dv.setUint32(o + 46, 0, false);
        dv.setUint16(o + 50, 0, false);
        dv.setUint16(o + 52, 0, false);
        dv.setUint16(o + 54, x, false);
        dv.setUint16(o + 56, y, false);

        this._sendRaw(msg);
    }

    forwardEvent(ev) {
        if (!this.isOpen() || !ev || typeof ev !== 'object') return false;
        if (ev.kind === 'mouse') {
            if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) return false;
            this._ensureControlMode();
            const x = Math.max(0, Math.min(this.fbWidth - 1, Math.round(ev.x)));
            const y = Math.max(0, Math.min(this.fbHeight - 1, Math.round(ev.y)));
            const mask = (ev.mask | 0) & 0x7f;
            this.lastPointer = { x, y, mask };
            this._sendPointer(x, y, mask);
            return true;
        }
        if (ev.kind === 'key') {
            if (!Number.isFinite(ev.keysym) || ev.keysym <= 0) return false;
            if (typeof ev.down !== 'boolean') return false;
            this._ensureControlMode();
            const keysym = ardKeysym(ev.keysym | 0);
            if (ev.down) this.heldKeys.add(keysym);
            else this.heldKeys.delete(keysym);
            this._sendKey(keysym, ev.down);
            return true;
        }
        if (ev.kind === 'scroll') {
            if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) return false;
            if (!Number.isFinite(ev.dx) || !Number.isFinite(ev.dy)) return false;
            this._ensureControlMode();
            const x = Math.max(0, Math.min(this.fbWidth - 1, Math.round(ev.x)));
            const y = Math.max(0, Math.min(this.fbHeight - 1, Math.round(ev.y)));
            this._sendScroll(x, y, ev.dx, ev.dy);
            return true;
        }
        return false;
    }

    forwardBatch(events) {
        if (!Array.isArray(events) || !this.isOpen()) return 0;
        let forwarded = 0;
        for (const ev of events) {
            if (this.forwardEvent(ev)) forwarded += 1;
        }
        return forwarded;
    }

    releaseAll() {
        if (!this.isOpen()) {
            this.heldKeys.clear();
            this.lastPointer = null;
            return;
        }
        for (const keysym of this.heldKeys) {
            this._sendKey(keysym, false);
        }
        this.heldKeys.clear();
        if (this.lastPointer && this.lastPointer.mask) {
            this._sendPointer(this.lastPointer.x, this.lastPointer.y, 0);
            this.lastPointer.mask = 0;
        }
    }

    close() {
        if (this.closed) return;
        this.releaseAll();
        this.closed = true;
        if (this.tcp && !this.tcp.destroyed) {
            this.tcp.destroy();
        }
    }
}
