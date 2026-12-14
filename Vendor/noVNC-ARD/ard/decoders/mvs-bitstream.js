/*
 * noVNC-ARD: ARD MVS bitstream reader (MSB-first).
 */

export default class MvsBitstream {
    constructor(data, offset, length) {
        this._data = data;
        this._offset = offset;
        this._length = length;
        this._bytePos = 0;
        this._bitPos = 0;  // 0=MSB, 7=LSB
    }

    readBit() {
        if (this._bytePos >= this._length) {
            throw new Error("MvsBitstream: read past end");
        }
        const bit = (this._data[this._offset + this._bytePos] >> (7 - this._bitPos)) & 1;
        this._bitPos++;
        if (this._bitPos > 7) {
            this._bitPos = 0;
            this._bytePos++;
        }
        return bit;
    }

    // Read n bits without a per-bit call. Consumes exactly the same bits as
    // n calls to readBit and throws at the same point when the stream ends.
    readBits(n) {
        let value = 0;
        while (n > 0) {
            if (this._bytePos >= this._length) {
                throw new Error("MvsBitstream: read past end");
            }
            const available = 8 - this._bitPos;
            const take = n < available ? n : available;
            const byte = this._data[this._offset + this._bytePos];
            value = (value << take) | ((byte >> (available - take)) & ((1 << take) - 1));
            n -= take;
            this._bitPos += take;
            if (this._bitPos === 8) {
                this._bitPos = 0;
                this._bytePos++;
            }
        }
        return value;
    }

    // In partial updates each unchanged tile is 00. Consume only complete
    // pairs, even when a variable-length tile left us between bytes.
    skipZeroPairs(limit) {
        const start = this._bytePos * 8 + this._bitPos;
        const end = Math.min(start + limit * 2, this._length * 8);
        let bit = start;
        while (bit < end) {
            const byte = this._data[this._offset + (bit >>> 3)];
            const remaining = 8 - (bit & 7);
            if (byte & ((1 << remaining) - 1)) break;
            bit += remaining;
        }
        const pairs = Math.floor((Math.min(bit, end) - start) / 2);
        const next = start + pairs * 2;
        this._bytePos = next >>> 3;
        this._bitPos = next & 7;
        return pairs;
    }

    readByte() {
        return this.readBits(8);
    }
}
