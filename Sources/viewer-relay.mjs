import { startRelay } from './noVNC-ARD/relay/relay.mjs';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid RmacDP relay port');
}

const relay = await startRelay({
    listen: 0,
    host: '127.0.0.1',
    targetHost: '127.0.0.1',
    targetPort: port,
    web: fileURLToPath(new URL('./noVNC-ARD/', import.meta.url)),
    udpPorts: [],
    maxTcpTargets: 1,
    log: () => {},
});

process.stdout.write(relay.port + '\n');

// EOF and SIGTERM both stop the relay once. close() is idempotent and bounded,
// so a stuck socket cannot keep this process alive for ever.
let stopping = false;
function stop() {
    if (stopping) return;
    stopping = true;
    void relay.close().then(() => process.exit(0));
}
process.stdin.resume();
process.stdin.once('end', stop);
process.once('SIGTERM', () => { process.stdin.destroy(); stop(); });
