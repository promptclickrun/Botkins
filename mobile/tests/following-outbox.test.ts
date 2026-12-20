// The phone's real Following up queue adapter (src/features/today/followingOutbox.ts) over a
// synthetic keychain that can be locked. Review of 7d783923, finding 1. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import type { ImprovementCommand } from "../../desktop/src/shared/improvement";
import { phoneModule } from "./render-phone";

const keychain = { locked: false, values: new Map<string, string>() };
const imports = {
  "@/state/keep": {
    readKept: async (key: string) => {
      if (keychain.locked) throw new Error("The keychain can't be read before the first unlock.");
      return keychain.values.get(key) ?? null;
    },
    keep: async (key: string, value: string) => {
      if (keychain.locked) throw new Error("The keychain can't be written before the first unlock.");
      keychain.values.set(key, value);
    },
  },
  "@/state/link": { api: {} },
  "@/state/hooks": { usePart: () => undefined },
  "@/state/store": { showToast: () => {}, useApp: () => false },
};
/** A fresh app launch: the module and its queue are made again. */
const launch = () => phoneModule("../src/features/today/followingOutbox", imports).outbox;
const stop = (key: string, matterId: string): ImprovementCommand =>
  ({ version: 1, hostId: "h1", idempotencyKey: key, expectedRevision: 1, type: "stop", matterId }) as ImprovementCommand;
const offline = async (): Promise<never> => { throw new Error("offline"); };

test("1: a launch before first unlock never loses a queued Stop or overwrites the kept queue", async () => {
  const first = launch();
  await first.ready();
  await first.send("h1", offline, stop("a", "m-a"));

  keychain.locked = true;
  const early = launch();
  await early.ready();
  assert.equal(early.storage, "unavailable");
  assert.equal(early.pending("h1").length, 0, "unknown, not empty");

  keychain.locked = false;
  await early.send("h1", offline, stop("b", "m-b"));
  assert.equal(early.storage, "ok");
  assert.deepEqual(early.pending("h1").map((e) => e.cmd.idempotencyKey).sort(), ["a", "b"]);

  const next = launch();
  await next.ready();
  assert.deepEqual(next.pending("h1").map((e) => e.cmd.idempotencyKey).sort(), ["a", "b"]);
});

test("1: a change made while the keychain is locked waits in memory, then merges by host and request ID", async () => {
  keychain.values.clear();
  keychain.locked = false;
  const first = launch();
  await first.send("h1", offline, stop("a", "m-a"));
  keychain.locked = true;
  const box = launch();
  await box.send("h1", offline, stop("c", "m-c"));
  await box.send("h1", offline, stop("a", "m-a")); // The same request again is one entry.
  assert.equal(box.storage, "unavailable");
  keychain.locked = false;
  await box.flush("h1", offline);
  assert.deepEqual(box.pending("h1").map((e) => e.cmd.idempotencyKey).sort(), ["a", "c"]);
  const next = launch();
  await next.ready();
  assert.deepEqual(next.pending("h1").map((e) => e.cmd.idempotencyKey).sort(), ["a", "c"]);
  // Discarding one change keeps the others.
  await next.discard("a");
  const last = launch();
  await last.ready();
  assert.deepEqual(last.pending("h1").map((e) => e.cmd.idempotencyKey), ["c"]);
});

test("1: damaged bytes are kept beside the queue, never thrown away", async () => {
  keychain.values.clear();
  keychain.locked = false;
  keychain.values.set("botkins.following.outbox.v1", "{damaged");
  const box = launch();
  await box.ready();
  assert.equal(box.storage, "damaged");
  await box.send("h1", offline, stop("d", "m-d"));
  const saved = JSON.parse(keychain.values.get("botkins.following.outbox.v1")!);
  assert.deepEqual(saved.damaged, ["{damaged"]);
  assert.deepEqual(saved.entries.map((e: { cmd: { idempotencyKey: string } }) => e.cmd.idempotencyKey), ["d"]);
});
