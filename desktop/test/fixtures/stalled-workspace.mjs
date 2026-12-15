import { parentPort, workerData } from 'node:worker_threads';
import { RelaySocket } from '../../desktop/link/relay-socket.mjs';
import { WorkerPeerHost } from '../../desktop/link/peer-worker.mjs';
import { BATCH_SIZE, Telemetry } from '../../desktop/telemetry.mjs';

const { port, dir, lock } = workerData;
const socket = new RelaySocket(`ws://127.0.0.1:${port}/`, ['test']);
const opened = Promise.withResolvers();
socket.onopen = () => { socket.heartbeat(50, 1500, () => {}); opened.resolve(); };
const peer = new WorkerPeerHost({ fromEnv: false, iceServers: [] });
const telemetry = new Telemetry({ dataDir: dir, source: 'host', env: { BOTKINS_TELEMETRY_URL: `http://127.0.0.1:${port}/` } });
telemetry.watch();
telemetry.record('app.opened');
telemetry.setEnabled(false);
telemetry.setEnabled(true);
parentPort.once('message', async offer => {
  parentPort.ref();
  const { answer } = await peer.offer({ id: 'test', deviceId: 'phone' }, offer);
  await opened.promise;
  parentPort.postMessage(answer);
  parentPort.once('message', () => {
    for (let i = 1; i < BATCH_SIZE; i++) telemetry.record('host.started');
    Atomics.store(lock, 0, 1);
    parentPort.postMessage('blocked');
    Atomics.wait(lock, 0, 1, 6000);
    Atomics.store(lock, 0, 0);
  });
});
