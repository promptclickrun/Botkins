// A quiet server keeps wake counts independent from other rooms. Run these
// real-time deadlines alongside the rest of the protocol in a separate process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { NODE_RELAY, useRelay, checkRelayLogs, newRoom, hostV3, phone, bytes, u32, request, sleep, output } from "./relay-fixture.mjs";

describe(NODE_RELAY ? "idle relay (node)" : "idle relay (wrangler dev)", { timeout: 300_000 }, () => {
  useRelay();

  it("leaves a host-only room asleep and immediately reports a long-silent host offline", { timeout: 70_000 }, async () => {
    const room = newRoom();
    await hostV3(room, randomBytes(32).toString("base64url"));
    // Allow the bounded opening probes to finish. Run first so other rooms cannot add wake logs.
    await sleep(30_000);
    const wakes = (output.match(/"event":"wake"/g) ?? []).length;
    await sleep(27_000); // Beyond the 40-second legacy silence limit plus 15 seconds of recovery.
    if (!NODE_RELAY) assert.equal((output.match(/"event":"wake"/g) ?? []).length, wakes);
    const client = await phone(room);
    client.send(request(1));
    assert.deepEqual(await client.next(), bytes(0x05));
    assert.deepEqual(await client.next(), bytes(0x03, u32(1)));
  });

  it("schedules no recurring liveness alarm for an idle host+phone room and still reaps a silent host on phone send", { timeout: 70_000 }, async () => {
    const room = newRoom();
    const group = randomBytes(32).toString("base64url");
    const h = await hostV3(room, group);
    const p = await phone(room);
    // Establish fast heartbeat via two nearby auto-response pings sampled during the opening probes.
    h.send("ping");
    assert.equal(await h.next(), "pong");
    await sleep(8_000);
    h.send("ping");
    assert.equal(await h.next(), "pong");
    await sleep(8_000); // Second opening probe at +14s records heartbeat="fast" and clears alarms.

    // Keep the room idle with only auto-response pings for >20s (past V3_FAST_SILENCE=15s).
    // Before the fix, scheduleAlarm() re-armed a liveness alarm every ~10-15s forever.
    const wakesBeforeIdle = (output.match(/"event":"wake"/g) ?? []).length;
    for (let i = 0; i < 4; i++) {
      await sleep(5_000);
      h.send("ping");
      assert.equal(await h.next(), "pong");
    }
    if (!NODE_RELAY) assert.equal((output.match(/"event":"wake"/g) ?? []).length, wakesBeforeIdle, "no recurring liveness alarm wakes while idle with phone connected");

    // Stop pinging past V3_FAST_SILENCE (15s). A phone request must still reap the silent host
    // and enter recovery, then deliver [0x05] when the recovery window expires.
    await sleep(16_000);
    p.send(request(88, "after-silent-host"));
    assert.deepEqual(await p.next(20_000), bytes(0x05));
    p.send(request(89, "after-recovery-expired"));
    assert.deepEqual(await p.next(), bytes(0x03, u32(89)));
    assert.equal((await h.closed()).code, 4001);
  });

  it("keeps idle room identifiers out of logs", () => checkRelayLogs());
});
