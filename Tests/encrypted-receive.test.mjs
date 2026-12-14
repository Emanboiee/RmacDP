import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createCipheriv,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

// Use independent crypto for the fixture, and the actual viewer socket methods.
const root = process.env.RMACDP_BENCH_ROOT
    ? pathToFileURL(resolve(process.env.RMACDP_BENCH_ROOT) + '/')
    : new URL('../Vendor/noVNC-ARD/', import.meta.url);
const {AES128CBC} = await import(new URL('ard/crypto/aes128.js', root));
const {SHA1} = await import(new URL('ard/crypto/sha1.js', root));
const src = readFileSync(new URL('ard/ard-patch.js', root),'utf8');
class Websock {}
const Log = { Info(){}, Debug(){}, getLogging:()=> 'warn', Error(m){throw Error(m);} };
for (const name of ['enableEncryption','_encryptedRecv']) {
    const start = src.indexOf('Websock.prototype.' + name + ' = function');
    assert.ok(start >= 0);
    Function('Websock','Log',src.slice(start,src.indexOf('\n};',start)+3))(Websock,Log);
}
const key = Buffer.alloc(16, 9), iv = Buffer.alloc(16, 42);
function fixture(size, count) {
    const payload = Buffer.alloc(size);
    const cipher = createCipheriv('aes-128-cbc',key,iv).setAutoPadding(false);
    const wire = [], expected = [];
    for(let seq=0;seq<count;seq++) {
        payload.fill(seq & 255);
        expected.push(Buffer.from(payload));
        const plain = Buffer.alloc(Math.ceil((size+22)/16)*16);
        plain.writeUInt16BE(size);
        payload.copy(plain,2);
        const n = Buffer.alloc(4);
        n.writeUInt32BE(seq);
        createHash('sha1').update(n).update(plain.subarray(0,-20)).digest().copy(plain,plain.length-20);
        const len = Buffer.alloc(2);
        len.writeUInt16BE(plain.length);
        wire.push(len,cipher.update(plain));
    }
    return {wire:new Uint8Array(Buffer.concat(wire)),expected:Buffer.concat(expected)};
}
function socket(size) {
    const sock = new Websock();
    Object.assign(sock,{readyState:'open',_rQ:new Uint8Array(size),_rQi:0,_rQlen:0,
        _rQbufferSize:size,_eventHandlers:{message(){}}});
    sock.enableEncryption(new AES128CBC(key),SHA1,iv);
    return sock;
}
test('CBC preserves offset inputs, chaining and bytes against Node crypto',()=>{
    const {wire} = fixture(1013,2);
    const original = wire.slice();
    const cbc = new AES128CBC(key);
    const packet = wire.subarray(2,2+((wire[0]<<8)|wire[1]));
    const result = cbc.decrypt(packet,iv);
    assert.deepEqual(result.iv,packet.slice(-16));
    assert.deepEqual(cbc.encrypt(result.data,iv).data,packet);
    assert.deepEqual(wire,original);
    assert.equal(cbc.decrypt(packet.subarray(1),iv),null);
});
test('fragmented and batched encrypted records preserve sequence, digest and payload',()=>{
    const {wire,expected} = fixture(129,9);
    for(const step of [1,2,7,161,162,163,wire.length]) {
        const sock=socket(expected.length);
        for(let i=0;i<wire.length;i+=step) {
            const chunk=wire.slice(i,i+step);
            sock._encryptedRecv(chunk);
            chunk.fill(0);
        }
        assert.equal(sock._encRecvSeq,9);
        assert.equal(sock._rQlen,expected.length);
        assert.deepEqual(Buffer.from(sock._rQ),expected);
    }
});
if (process.env.RMACDP_BENCH) {
    for(const [size,count,step] of [[64,512,65536],[4096,256,65536],[60000,16,65536],[60000,4,128]]) {
        const {wire,expected}=fixture(size,count);
        const sock=socket(expected.length);
        const times=[];
        for(let i=0;i<15;i++) {
            sock.enableEncryption(new AES128CBC(key),SHA1,iv);
            sock._rQlen=0;
            const start=performance.now();
            for(let p=0;p<wire.length;p+=step) sock._encryptedRecv(wire.subarray(p,p+step));
            times.push(performance.now()-start);
            assert.deepEqual(Buffer.from(sock._rQ),expected);
        }
        console.log({size,count,step,medianMs:times.slice(4).sort((a,b)=>a-b)[5].toFixed(2)});
    }
}
