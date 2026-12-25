// Waits for the workspace lock as other work does, on a thread of its own so that nothing the load
// does delays it. It asks for the lock over the host's local socket, as the `botkins` command does: a
// rename of a chat that isn't there takes the lock to change the state, finds nothing and lets go.
// How long the answer took is how long other work waited. Beside it, how long the host's threads
// waited for a processor is noted: a busy computer is not the host's fault.
import { readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { Peer } from "../shell/shell.mjs";

/** Between an answer and the next question. */
const EVERY_MS = 20;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Probes the host of `root`. `stop()` answers `[start, ms]` of every probe; `starved` has
 * `[when, ms]` of the longest wait of one of its threads for a processor. */
export function probe(root) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { probe: root } });
  const samples = [];
  const starved = [];
  let failed;
  worker.on("message", (said) => (said.failed ? (failed = said.failed) : (samples.push(...said.samples), starved.push(...said.starved))));
  const ended = new Promise((done) => worker.once("exit", done));
  return {
    samples,
    starved,
    failed: () => failed,
    async stop() {
      worker.postMessage("stop");
      await ended;
      return samples;
    },
  };
}

/** The threads of the processes of the host of `root`, as folders of /proc. */
function threadsOf(root) {
  const out = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const line = readFileSync("/proc/" + pid + "/cmdline", "utf8");
      if (!line.includes("\0--root\0" + root + "\0")) continue;
      for (const thread of readdirSync("/proc/" + pid + "/task")) out.push("/proc/" + pid + "/task/" + thread + "/schedstat");
    } catch {}
  }
  return out;
}

async function run(root) {
  let stopping = false;
  parentPort.once("message", () => (stopping = true));
  const socket = connect(join(root, "run/hub.sock"));
  await new Promise((done, fail) => (socket.once("connect", done), socket.once("error", fail)));
  const peer = new Peer(socket);
  await peer.request("hello", { role: "cli", pid: process.pid, version: "0.0.1", boot: readFileSync(join(root, "run/boot"), "utf8").trim() });
  let samples = [];
  let starved = [];
  let sent = Date.now();
  let threads = [];
  let listed = 0;
  const waited = new Map();
  const watch = setInterval(() => {
    if (Date.now() - listed > 2000) [threads, listed] = [threadsOf(root), Date.now()];
    let most = 0;
    for (const file of threads) {
      try {
        // The second number: the time this thread was ready to run and waited, in nanoseconds.
        const now = Number(readFileSync(file, "utf8").split(" ")[1]) / 1e6;
        most = Math.max(most, now - (waited.get(file) ?? now));
        waited.set(file, now);
      } catch {}
    }
    if (most >= 10) starved.push([Date.now(), Math.round(most)]);
  }, 100);
  while (!stopping && !peer.closed) {
    const [start, from] = [Date.now(), performance.now()];
    await peer.request("ctl.call", { method: "renameChat", args: ["rehearsal-probe", "."] }).catch((error) => {
      // "Unknown chat" is the answer that was wanted. A closed connection is not an answer.
      if (error.code === "DISCONNECTED") stopping = true;
    });
    samples.push([start, Math.round((performance.now() - from) * 10) / 10]);
    if (Date.now() - sent > 500) {
      parentPort.postMessage({ samples, starved });
      samples = [];
      starved = [];
      sent = Date.now();
    }
    await sleep(EVERY_MS);
  }
  clearInterval(watch);
  parentPort.postMessage({ samples, starved });
  socket.destroy();
}

if (!isMainThread && workerData?.probe)
  run(workerData.probe)
    .catch((error) => parentPort.postMessage({ failed: error.message }))
    .finally(() => parentPort.close());
