/*
 * noVNC: HTML5 VNC client
 * Copyright (C) 2020 The noVNC authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 */

import { inflateInit, inflate, inflateReset } from "../vendor/pako/lib/zlib/inflate.js";
import NativeInflate from "./native-inflate.js";
import ZStream from "../vendor/pako/lib/zlib/zstream.js";

const INITIAL_CHUNK_SIZE = 100 * 1024;
// Output buffer kept between calls. A full-screen rectangle can be tens of
// megabytes; keeping it for the life of the stream (four Tight streams hold
// an inflater each) would pin that much per stream for the whole session.
const RETAINED_CHUNK_MAX = 1024 * 1024;

export default class Inflate {
    constructor() {
        // Defer pako ZStream + 100 KiB buffer allocation until fallback inflate
        // is actually needed. Unused decoders and NativeInflate streams pay 0 B.
        this.strm = null;
        this.chunkSize = INITIAL_CHUNK_SIZE;
        this._retained = null;
    }

    _ensurePako() {
        if (this.strm !== null) return;
        this.strm = new ZStream();
        this._retained = new Uint8Array(this.chunkSize);
        this.strm.output = this._retained;
        inflateInit(this.strm);
    }

    setInput(data) {
        if (!data) {
            if (this.strm === null) return;
            //FIXME: flush remaining data.
            /* eslint-disable camelcase */
            this.strm.input = null;
            this.strm.avail_in = 0;
            this.strm.next_in = 0;
        } else {
            this._ensurePako();
            this.strm.input = data;
            this.strm.avail_in = this.strm.input.length;
            this.strm.next_in = 0;
            /* eslint-enable camelcase */
        }
    }

    inflate(expected) {
        this._ensurePako();
        // A rectangle larger than the retained cap gets a temporary output
        // buffer for this call only; smaller ones grow the retained buffer.
        let temporary = false;
        if (expected > RETAINED_CHUNK_MAX) {
            temporary = true;
            this.strm.output = new Uint8Array(expected);
        } else if (expected > this.chunkSize) {
            this.chunkSize = expected;
            this._retained = new Uint8Array(this.chunkSize);
            this.strm.output = this._retained;
        } else {
            this.strm.output = this._retained;
        }

        /* eslint-disable camelcase */
        this.strm.next_out = 0;
        this.strm.avail_out = expected;
        /* eslint-enable camelcase */

        try {
            let ret = inflate(this.strm, 0); // Flush argument not used.
            if (ret < 0) {
                throw new Error("zlib inflate failed");
            }

            if (this.strm.next_out != expected) {
                throw new Error("Incomplete zlib block");
            }

            return new Uint8Array(this.strm.output.buffer, 0, this.strm.next_out);
        } finally {
            if (temporary) {
                this.strm.output = this._retained;
            }
        }
    }

    // Choose once per stream. Replaying a later rectangle through a fresh
    // inflater would discard the dictionary accumulated by earlier updates.
    inflateRect(data, expected, preferNative, paint) {
        if (this._native === undefined) {
            this._native = null;
            if (preferNative && typeof DecompressionStream !== 'undefined') {
                try {
                    this._native = new NativeInflate();
                } catch {
                    // Older WebKit versions may lack the deflate format.
                }
            }
        }
        if (this._native) {
            return this._native.inflate(data, expected).then(pixels => () => paint(pixels));
        }
        this.setInput(data);
        try {
            return paint(this.inflate(expected));
        } finally {
            this.setInput(null);
        }
    }

    dispose() {
        this._native?.dispose();
        this._native = undefined;
        this._retained = null;
        this.strm = null;
        this.chunkSize = INITIAL_CHUNK_SIZE;
    }

    reset() {
        this._native?.dispose();
        this._native = undefined;
        if (this.strm !== null) {
            inflateReset(this.strm);
        }
    }
}
