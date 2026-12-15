import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_GRACE_MS, createBackgroundController } from "../src/state/backgroundRelay";
import { createFollowing, LINGER_MS } from "../src/state/following";
import { useApp } from "../src/state/store";
import { setup, settle } from "./smooth-link";

test("a working relay rests after repeated peer failures and retries on a network change", async t => {
  const attempts: number[] = [];
  const { client, start, advance } = await setup(t, true, { peer: {
    adapter: { async createPeerConnection() {
      attempts.push(Date.now());
      throw new Error("peer connection unavailable");
    } },
  } });
  await start();
  for (let second = 0; second < 600; second++) await advance(1000);
  assert.equal(client.state, "online");
  assert.ok(attempts.length >= 2 && attempts.length <= 3, "bounded retries on the same network, got " + attempts.length);
  const before = attempts.length;
  await client.call("models");
  client.wake("network");
  await advance(1000);
  assert.equal(attempts.length, before + 1, "a new network gets an immediate attempt");
  client.rest();
  await advance(3_600_000);
  assert.equal(attempts.length, before + 1);
});

for (const relay of [false, true]) {
  const route = relay ? "pushed relay updates" : "pushed direct updates";
  test("three bots on other chats produce ten " + route + " during ten seconds on Home", async (t) => {
    const { wire, start, advance, step, runs } = await setup(t, relay);
    await start();
    // Both routes follow on one channel now ("sync-stream-v1" on a direct address).
    const deliveries = () => wire.pushes + wire.syncs;
    const before = deliveries();
    let updates = 0;
    const stop = useApp.subscribe(() => updates++);
    t.after(stop);
    for (let n = 0; n < 100; n++) {
      step();
      await advance(100);
    }
    t.diagnostic(`${deliveries() - before} ${route}, ${updates} store updates for 100 batches of three steps`);
    assert.deepEqual([deliveries() - before, updates], [10, 10]);
    await advance(1000);
    for (const run of runs) assert.equal(useApp.getState().parts.runs?.find((row) => row.id === run.id)?.stepCount, 100);
  });

  test("a pending summary leaves the link listening for approvals, sends and the open chat's first text over " + route, async (t) => {
    const { backend, client, mine, start, advance, step } = await setup(t, relay);
    client.watch([mine.id]);
    await start();
    step();
    await advance(100);
    step();
    await advance(100);
    const request = { id: "permission", botId: mine.botId, chatId: mine.id, title: "Allow the task?", kind: "permission" };
    backend.state.requests.push(request);
    backend.changed();
    await advance(100);
    const live = () => useApp.getState().parts.live!;
    assert.equal(live().requests.at(-1)?.id, request.id, "the approval arrived on the next pump");
    await client.call("respond", request.id, { action: "approve" });
    await advance(100);
    assert.equal(live().requests.some((entry) => entry.id === request.id), false);

    step();
    await advance(100);
    await client.call("send", mine.id, "Hello", { clientMessageId: "sent" });
    await advance(100);
    assert.ok(useApp.getState().chats[mine.id]?.messages.some((m) => m.clientMessageId === "sent"));
    backend.state.streams[mine.id] = "First words";
    backend.changed();
    await advance(200);
    await advance(16); // Text-only changes still commit on a frame.
    assert.equal(useApp.getState().texts[mine.id]?.stream, "First words");
  });
}

test("changing the watch on a dead path preserves the wake's original four-second deadline", async (t) => {
  const { wire, states, client, start, advance, mine } = await setup(t);
  await start();
  client.rest();
  await settle();
  wire.dead = true;
  client.wake();
  await settle();
  assert.equal(wire.attempts, 1);
  await advance(3000);
  client.watch([mine.id]);
  await settle();
  assert.equal(wire.attempts, 2, "the watch replaced the quick sync");
  await advance(1000);
  assert.ok(states.includes("connecting"), "the four-second check gave up the dead session");
  wire.dead = false;
  client.wake("retry");
  await advance(4000); // The in-flight dead hello also owns a deadline.
  await advance(2000);
  assert.equal(client.state, "online");
});

test("foreground checks a path lost after a background push synced but before its hold ended", async (t) => {
  let syncs = 0;
  const { wire, client, start, advance } = await setup(t, false, { onSync: () => syncs++ });
  const background = createBackgroundController({ onSleep: () => client.rest(), onWake: () => client.wake() });
  t.after(() => background.dispose());
  await start();
  background.setAppState("background");
  await advance(BACKGROUND_GRACE_MS);
  assert.ok(background.sleeping);
  const beforePush = syncs;
  const release = background.hold("push");
  await settle();
  assert.ok(syncs > beforePush, "the push finished its own check");

  wire.dead = true;
  background.setAppState("inactive");
  background.setAppState("active");
  release();
  await settle();
  assert.equal(wire.attempts, 1, "the foreground checks the path again");
  await advance(4000);
  assert.equal(client.state, "connecting");
  await advance(4000);
  assert.equal(client.state, "offline");
});

test("a noisy wake cannot postpone recovery or interrupt the offline backoff", async (t) => {
  const { wire, client, start, advance } = await setup(t);
  await start();
  client.rest();
  await settle();
  wire.dead = true;
  client.wake();
  await settle();
  for (let i = 0; i < 3; i++) {
    await advance(1000);
    client.wake("network");
    await settle();
  }
  assert.equal(wire.attempts, 1, "one check for the existing path");
  await advance(1000);
  assert.equal(client.state, "connecting", "the original four seconds elapsed");
  await advance(4000);
  assert.equal(client.state, "offline", "the new hello also timed out");
  const attempts = wire.attempts;
  await advance(749);
  assert.equal(wire.attempts, attempts, "at least 75% of the one-second backoff");
  wire.dead = false;
  await advance(501);
  assert.equal(client.state, "online", "recovered by 125% of the backoff");
});

test("repeated session refusals back off instead of opening sessions in a loop", async (t) => {
  const { client, link, start, advance } = await setup(t);
  await start();
  const serve = link.serve.bind(link);
  let denied = 0;
  link.serve = async (request) => {
    if (request.route === "rpc" && denied < 10) {
      denied++;
      return { status: 401, body: Buffer.alloc(0) };
    }
    return serve(request);
  };
  client.wake();
  await settle();
  assert.equal(client.state, "offline");
  assert.ok(denied <= 4, "only one immediate renewal per attempt");
  link.serve = serve;
  await advance(1250);
  assert.equal(client.state, "online");
});

test("an abandoned poll's late 401 cannot drop a healthy resumed session", async (t) => {
  const { client, link, start, mine } = await setup(t);
  await start();
  const stale = Promise.withResolvers<void>();
  const serve = link.serve.bind(link);
  let held = false;
  link.serve = async (request) => {
    if (!held && request.route === "rpc") {
      held = true;
      await stale.promise;
      return { status: 401, body: Buffer.alloc(0) };
    }
    return serve(request);
  };
  client.watch([mine.id]);
  await settle();
  assert.ok(held);
  client.wake();
  await settle();
  stale.resolve();
  await settle();
  assert.equal(client.route, "direct");
  await client.call("models");
  assert.equal(link.sessions.size, 1);
});

test("five quick returns to a chat use the original page, and a later return fetches a fresh one", async (t) => {
  const { backend, wire, additions, client, start, advance, mine } = await setup(t);
  const follow = createFollowing({ send: (ids, kept) => client.watch(ids, kept), away: () => false });
  let stop = follow.watch(mine.id);
  await start();
  backend.state.streams[mine.id] = "visible";
  backend.changed();
  await advance(200);
  for (let n = 0; n < 5; n++) {
    stop();
    await settle();
    const before = additions.length;
    backend.state.streams[mine.id] += " away";
    backend.changed();
    await advance(200);
    assert.equal(additions.length, before, "the hidden chat sent no reply text");
    stop = follow.watch(mine.id);
    await advance(100);
  }
  assert.equal(wire.pages, 1, "the page was sent only on the first visit");
  stop();
  await advance(LINGER_MS);
  await advance(25_000); // The watch without the chat was acknowledged.
  follow.watch(mine.id);
  await settle();
  assert.equal(wire.pages, 2);
});

test("a detail sheet can follow another chat's steps while only the visible conversation receives words", async (t) => {
  const { backend, mine, runs, client, start, advance } = await setup(t, false, { textStreaming: () => "chunks" });
  const sheet = runs[0].chatId;
  client.watch([mine.id, sheet], undefined, [mine.id]);
  backend.state.streams[mine.id] = "Visible words ";
  backend.state.streams[sheet] = "Hidden words ";
  backend.changed();
  await start();
  await advance(700);
  assert.equal(useApp.getState().texts[mine.id]?.stream, "Visible words ");
  assert.equal(useApp.getState().texts[sheet]?.stream, undefined);
  assert.ok(useApp.getState().running[sheet], "the detail sheet still has its run");
});

for (const [route, relay, stream, gap] of [["direct follow", false, true, 125], ["direct poll", false, false, 125], ["relay", true, true, 200]] as const) {
  test(`${route}: reply tails arrive on the next tick without waiting for a space or another token`, async (t) => {
    const { backend, mine, client, start, advance, step, additions, wire } = await setup(t, relay, { textStreaming: () => "chunks" }, { stream });
    client.watch([mine.id]);
    const shown = () => useApp.getState().texts[mine.id]?.stream;
    const initial = "Here is the last word.";
    backend.state.streams[mine.id] = initial;
    backend.changed();
    await start();
    assert.equal(shown(), initial);
    const suffix = "\nhttps://example.org/" + "x".repeat(180);
    backend.state.streams[mine.id] += suffix + "\ud83d";
    step();
    await advance(100);
    await advance(gap - 101);
    assert.equal(additions.length, 1, "other work did not bypass the route budget");
    await advance(1);
    await advance(16);
    assert.equal(shown(), initial + suffix);
    backend.state.streams[mine.id] += "\ude00";
    backend.changed();
    await advance(gap);
    await advance(16);
    assert.equal(shown(), initial + suffix + "😀");
    assert.deepEqual(additions.map(({ add }) => add), [initial, suffix, "😀"]);
    const sent = wire.pushes + wire.syncs;
    await advance(7000);
    assert.equal(wire.pushes + wire.syncs, sent, "a quiet reply needs no periodic catch-up");
  });
}


test("a page that changed while kept sends the new messages on return", async (t) => {
  const { backend, client, mine, start, advance, wire } = await setup(t);
  const follow = createFollowing({ send: (ids, kept) => client.watch(ids, kept), away: () => false });
  const close = follow.watch(mine.id);
  await start();
  close();
  await settle();
  mine.messages.push({ role: "assistant", text: "Finished while hidden" });
  backend.changed();
  await advance(100);
  assert.equal(wire.pages, 1);
  follow.watch(mine.id);
  await advance(100);
  assert.equal(wire.pages, 2);
  assert.equal(useApp.getState().chats[mine.id]?.messages.at(-1)?.text, "Finished while hidden");
});

for (const [route, relay, stream] of [["direct follow", false, true], ["direct poll", false, false], ["relay", true, true]] as const) {
  test(`${route}: Activity coalesces growth of one thought without holding a request or its final text`, async t => {
    const { backend, runs, client, start, advance } = await setup(t, relay, { textStreaming: () => "whole" }, { stream });
    const run = runs[0];
    const id = run.chatId;
    const thought = { id: "t", text: "Checking ", started: Date.now(), finished: undefined as number | undefined };
    Object.assign(run, { reasoning: [thought] });
    backend.state.thinking[id] = thought.text;
    backend.changed();
    client.watch([id], undefined, []);
    client.watchReasoning([id]);
    await start();
    const received = () => useApp.getState().running[id]?.reasoning?.[0];
    assert.equal(received()?.text, "Checking ");
    let updates = 0;
    t.after(useApp.subscribe((state, prev) => {
      if (state.running[id]?.reasoning !== prev.running[id]?.reasoning) updates++;
    }));
    for (let i = 0; i < 45; i++) {
      thought.text += "word ";
      backend.state.thinking[id] = thought.text;
      backend.changed();
      await advance(100);
    }
    assert.ok(updates >= 2 && updates <= 3, `expected live thought batches, got ${updates}`);
    backend.state.requests.push({ id: "ask", botId: "helper", chatId: id, title: "Continue?", kind: "permission" });
    backend.changed();
    await advance(100);
    assert.equal(useApp.getState().parts.live?.requests.at(-1)?.id, "ask");
    assert.equal(received()?.text, thought.text);
    thought.text += "done";
    thought.finished = Date.now();
    backend.changed();
    await advance(300);
    assert.equal(received()?.text, thought.text);
    assert.equal(received()?.finished, thought.finished);
  });
}

for (const relay of [false, true]) {
  test(`${relay ? "relay" : "direct"}: returning from Activity streams the first reply during a pending thought`, async t => {
    let readingReply = false;
    const { backend, runs, client, start, advance } = await setup(t, relay, {
      textStreaming: () => readingReply ? "chunks" : "whole",
    });
    const id = runs[0].chatId;
    const thought = { id: "t", text: "Checking", started: Date.now() };
    Object.assign(runs[0], { reasoning: [thought] });
    backend.state.thinking[id] = thought.text;
    backend.changed();
    client.watch([id], undefined, []);
    client.watchReasoning([id]);
    await start();
    thought.text += " the latest";
    backend.state.thinking[id] = thought.text;
    backend.changed();
    await advance(100);
    readingReply = true;
    client.watch([id]);
    client.textStreamingChanged();
    await settle();
    backend.state.streams[id] = "First";
    backend.changed();
    await advance(100);
    await advance(16);
    assert.equal(useApp.getState().texts[id]?.stream, "First");
  });
}
