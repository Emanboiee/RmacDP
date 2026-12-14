// One native zlib stream per encoding, for the lifetime of the connection.
// RFB rectangles end at sync-flush boundaries, not at the end of the stream.
export default class NativeInflate {
    constructor() {
        const stream = new DecompressionStream('deflate');
        this._reader = stream.readable.getReader();
        this._writer = stream.writable.getWriter();
    }

    async inflate(data, expected) {
        // Websock can compact/reuse its receive queue while the stream runs.
        const input = new Uint8Array(data);
        let timer;
        try {
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Native inflate stalled')), 10000);
            });
            // Drain concurrently. Waiting for write before reading can deadlock
            // when the transform applies backpressure.
            const [pixels] = await Promise.race([
                Promise.all([this._read(expected), this._writer.write(input)]),
                deadline,
            ]);
            return pixels;
        } catch (error) {
            this.dispose();
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    async _read(expected) {
        let output;
        let written = 0;
        while (written < expected) {
            const {value, done} = await this._reader.read();
            if (done) throw new Error('Incomplete native zlib rectangle');
            if (written + value.length > expected) throw new Error('Oversized native zlib rectangle');
            if (value.length === expected) return value;
            if (!output) output = new Uint8Array(expected);
            output.set(value, written);
            written += value.length;
        }
        return output;
    }

    dispose() {
        this._reader.cancel().catch(() => {});
        this._writer.abort().catch(() => {});
    }
}
