/*
 * noVNC-ARD: Synchronous SHA-1 implementation
 */

// Reusable message schedule and final-block scratch avoid copying up to 64 KiB
// per encrypted RFB record.
const W = new Uint32Array(80);
const TAIL = new Uint8Array(128);

export function SHA1(data) {
    const msgLen = data.length;
    const bitLen = msgLen * 8;
    const hiLen = Math.floor(bitLen / 0x100000000);
    const loLen = bitLen >>> 0;

    let h0 = 0x67452301;
    let h1 = 0xEFCDAB89;
    let h2 = 0x98BADCFE;
    let h3 = 0x10325476;
    let h4 = 0xC3D2E1F0;

    const compress = (src, offset) => {
        for (let i = 0; i < 16; i++) {
            const p = offset + i * 4;
            W[i] = ((src[p] << 24) | (src[p + 1] << 16) | (src[p + 2] << 8) | src[p + 3]) >>> 0;
        }
        for (let i = 16; i < 80; i++) {
            const t = W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16];
            W[i] = (t << 1) | (t >>> 31);
        }

        let a = h0, b = h1, c = h2, d = h3, e = h4;
        for (let i = 0; i < 80; i++) {
            let f, k;
            if (i < 20) {
                f = (b & c) | (~b & d);
                k = 0x5A827999;
            } else if (i < 40) {
                f = b ^ c ^ d;
                k = 0x6ED9EBA1;
            } else if (i < 60) {
                f = (b & c) | (b & d) | (c & d);
                k = 0x8F1BBCDC;
            } else {
                f = b ^ c ^ d;
                k = 0xCA62C1D6;
            }

            const temp = (((a << 5) | (a >>> 27)) + f + e + k + W[i]) >>> 0;
            e = d;
            d = c;
            c = ((b << 30) | (b >>> 2)) >>> 0;
            b = a;
            a = temp;
        }

        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
    };

    const fullEnd = msgLen - (msgLen & 63);
    for (let offset = 0; offset < fullEnd; offset += 64) {
        compress(data, offset);
    }

    const rem = msgLen - fullEnd;
    const finalLen = rem < 56 ? 64 : 128;
    TAIL.fill(0, 0, finalLen);
    for (let i = 0; i < rem; i++) {
        TAIL[i] = data[fullEnd + i];
    }
    TAIL[rem] = 0x80;
    TAIL[finalLen - 8] = (hiLen >>> 24) & 0xff;
    TAIL[finalLen - 7] = (hiLen >>> 16) & 0xff;
    TAIL[finalLen - 6] = (hiLen >>> 8) & 0xff;
    TAIL[finalLen - 5] = hiLen & 0xff;
    TAIL[finalLen - 4] = (loLen >>> 24) & 0xff;
    TAIL[finalLen - 3] = (loLen >>> 16) & 0xff;
    TAIL[finalLen - 2] = (loLen >>> 8) & 0xff;
    TAIL[finalLen - 1] = loLen & 0xff;

    compress(TAIL, 0);
    if (finalLen === 128) compress(TAIL, 64);

    const result = new Uint8Array(20);
    const rv = new DataView(result.buffer);
    rv.setUint32(0, h0, false);
    rv.setUint32(4, h1, false);
    rv.setUint32(8, h2, false);
    rv.setUint32(12, h3, false);
    rv.setUint32(16, h4, false);
    return result;
}
