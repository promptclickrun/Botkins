// The phone's real Following up queue adapter (src/features/today/followingOutbox.ts) over a
// synthetic keychain that can be locked. Review of 7d783923, finding 1. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { promoteToGoal } from "../../desktop/src/shared/following";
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

for (const action of ["stop", "linkGoal"] as const) {
  test(`Discard during the first ${action} keychain write prevents dispatch and cold replay`, { timeout: 4000 }, async () => {
    keychain.values.clear();
    keychain.locked = false;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent: ImprovementCommand[] = [];
    const goals: string[] = [];
    const adapter = phoneModule("../src/features/today/followingOutbox", {
      ...imports,
      "@/state/keep": {
        ...imports["@/state/keep"],
        keep: async (key: string, value: string) => {
          if (JSON.parse(value).entries.length) {
            writing.resolve();
            await release.promise;
          }
          await imports["@/state/keep"].keep(key, value);
        },
      },
      "@/state/link": { api: { improvementMutate: async (cmd: ImprovementCommand) => {
        sent.push(cmd);
        return { version: 1, hostId: cmd.hostId, idempotencyKey: cmd.idempotencyKey, status: "applied", targetId: "m", revision: 2 };
      } } },
    });
    const { outbox, call } = adapter;
    const sending = action === "stop" ? outbox.send("h1", call, stop("k", "m")) : promoteToGoal(
      { version: 1, hostId: "h1", following: [] }, { matterId: "m", revision: 1 }, outbox,
      { key: "k", call, createGoal: async () => { goals.push("goal-1"); return { id: "goal-1" }; } },
    );
    await writing.promise;
    assert.equal(outbox.pending("h1")[0].cmd.type, action);
    const discarded = outbox.discard("k", "h1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(outbox.pending("h1").length, 0);
    assert.deepEqual(sent, []);
    release.resolve();
    const [result] = await Promise.all([sending, discarded]);
    const cold = launch();
    await cold.ready();
    assert.equal(cold.pending("h1").length, 0);
    assert.equal(cold.promotionUnknown("h1", "m"), false);
    assert.deepEqual(await cold.flush("h1", call), []);
    assert.deepEqual(sent, []);
    if (action === "stop") {
      assert.equal(result?.status, "discarded");
    } else {
      assert.deepEqual(goals, ["goal-1"]);
      assert.equal(result.state, "discarded");
      assert.equal(result.goalId, "goal-1");
      assert.match(result.message, /goal.*kept.*link.*discarded/i);
    }
  });
}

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

/** Resolves or fails within `ms`, so a deadlock is a failure, not a hang. */
const within = <T,>(p: Promise<T>, ms = 2000): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timed out: deadlock")), ms))]);

test("1 (round 2): two locked reads then unlock: the next changes save and reach the host, no deadlock", async () => {
  keychain.values.clear();
  keychain.locked = false;
  let failReads = 2, reads = 0, saves = 0;
  const local = {
    ...imports,
    "@/state/keep": {
      readKept: async (key: string) => {
        reads++;
        if (failReads-- > 0) throw new Error("locked");
        return keychain.values.get(key) ?? null;
      },
      keep: async (key: string, value: string) => {
        saves++;
        keychain.values.set(key, value);
      },
    },
  };
  const box = phoneModule("../src/features/today/followingOutbox", local).outbox;
  await within(box.ready());
  const sent: string[] = [];
  const host = async (cmd: ImprovementCommand) => {
    sent.push(cmd.idempotencyKey);
    return { version: 1, hostId: "h1", idempotencyKey: cmd.idempotencyKey, status: "applied", targetId: "m", revision: 2 } as const;
  };
  assert.equal((await within(box.send("h1", host, stop("a", "m-a"))))?.status, "applied");
  assert.equal((await within(box.send("h1", host, stop("b", "m-b"))))?.status, "applied");
  assert.deepEqual(sent, ["a", "b"]);
  assert.equal(reads, 3);
  assert.ok(saves >= 2);
  assert.equal(box.storage, "ok");
  assert.deepEqual(JSON.parse(keychain.values.get("botkins.following.outbox.v1")!).entries, []);
});

test("2b: a Discard made while locked, or whose save failed, is kept as a discard and never resurrected", async () => {
  keychain.values.clear();
  keychain.locked = false;
  const first = launch();
  await first.send("h1", offline, stop("a", "m-a"));
  await first.send("h2", offline, { ...stop("a", "m-a"), hostId: "h2" } as ImprovementCommand);

  keychain.locked = true;
  const box = launch();
  await box.ready();
  await box.send("h1", offline, stop("a", "m-a"));
  await box.discard("a", "h1");
  keychain.locked = false;
  await within(box.restore());
  assert.equal(box.pending("h1").length, 0);
  assert.deepEqual(box.pending("h2").map((e) => e.cmd.idempotencyKey), ["a"], "another host's change with the same ID stays");
  const cold = launch();
  const sent: string[] = [];
  await cold.flush("h1", async (cmd) => { sent.push(cmd.hostId + ":" + cmd.idempotencyKey); throw new Error("offline"); });
  assert.deepEqual(sent, []);
  assert.equal(cold.pending("h2").length, 1);
});
