import { parentPort, workerData } from 'node:worker_threads';
import { RelaySocket } from '../../desktop/link/relay-socket.mjs';
import { LinkHost } from '../../desktop/link/server.mjs';
import { BATCH_SIZE, Telemetry } from '../../desktop/telemetry.mjs';

const { port, dir, lock } = workerData;
const link = new LinkHost({
  dir, port: 0, relay: false, peer: { fromEnv: false, allowDefaultStun: false },
  backend: { info: () => ({ app: 'Botkins', version: 'test' }), subscribe() {}, snapshot: () => ({ bots: [], chats: [], runs: [] }),
    call: async method => method === 'models' ? ['test-model'] : null },
});
await link.setEnabled(true);
const socket = new RelaySocket(`ws://127.0.0.1:${port}/`, ['test'], link.transport);
const opened = Promise.withResolvers();
socket.onopen = () => {
  socket.heartbeat(50, 1500, () => {});
  socket.send(Buffer.from([0, 31, 255]));
};
socket.onmessage = ({ data }) => {
  if (Buffer.from(data).equals(Buffer.from([0, 31, 255]))) opened.resolve();
};
const peer = link.peer;
const telemetry = new Telemetry({ dataDir: dir, source: 'host', env: { BOTKINS_TELEMETRY_URL: `http://127.0.0.1:${port}/` } });
telemetry.watch();
telemetry.record('app.opened');
telemetry.setEnabled(false);
telemetry.setEnabled(true);
parentPort.once('message', async offer => {
  parentPort.ref();
  const { answer } = await peer.offer({ id: 'test', deviceId: 'phone' }, offer);
  await opened.promise;
  parentPort.postMessage({ answer, port: link.port, code: link.startPairing().code });
  parentPort.once('message', () => {
    for (let i = 1; i < BATCH_SIZE; i++) telemetry.record('host.started');
    Atomics.store(lock, 0, 1);
    parentPort.postMessage({
      port: link.port, serverId: link.store.data.serverId, pid: link.transport?.pid,
      relay: socket.worker?.pid, peer: peer.worker?.pid,
    });
    Atomics.wait(lock, 0, 1, 6000);
    Atomics.store(lock, 0, 0);
    parentPort.once('message', async () => {
      socket.close();
      await link.stop();
      parentPort.postMessage('closed');
    });
  });
});
