// A single scheduled pass. Leave alert details and the cursor on disk.
import { parentPort, workerData } from "node:worker_threads";
import { createSentinel } from "./sentinel.mjs";

const { dataDir, dir, files, at, limits } = workerData;
const sentinel = createSentinel({ dataDir, dir, logs: files ? () => files : undefined, now: () => at, limits });
const { skipped, alerts } = sentinel.scan();
parentPort.postMessage({ skipped, alerts: alerts.length, at });
