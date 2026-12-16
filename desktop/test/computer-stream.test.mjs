import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { computerCommand, runComputerStream, incrementalComputerChannel } from "../desktop/computer-stream.mjs";

const click = (frame) => ({ action: "click", x: 0.2, y: 0.7, reason: "Open the requested document", frame });
const done = (frame) => ({ action: "done", frame, reason: "Document open" });
function simulator(opts = {}) {
  const stop = new AbortController(),
    ready = Promise.withResolvers(),
    received = Promise.withResolvers();
  const s = {
    stop,
    ready: ready.promise,
    received: received.promise,
    view: "first",
    captured: 0,
    frames: [],
    writes: [],
    results: [],
    closed: 0,
    text: [],
    display: {
      id: "main",
      async capture() {
        s.captured++;
        return { jpeg: Buffer.from(s.view), width: 100, height: 200 };
      },
      async send(events) {
        s.writes.push(events);
        s.view = "second";
      },
      close() {
        s.closed++;
      },
    },
    channel: {
      frame(frame) {
        s.frames.push(frame.id);
        s.frame?.(frame);
      },
      result(id, value) {
        s.results.push([id, value]);
        received.resolve();
      },
      steer(text) {
        s.text.push(text);
      },
      close() {
        s.closed++;
      },
    },
  };
  s.run = () =>
    runComputerStream({
      signal: stop.signal,
      goal: "Open the document",
      display: s.display,
      interval: 4,
      idleInterval: 12,
      timeout: 2000,
      approve: async () => true,
      judge: async () => true,
      check: () => {},
      subscribe(fn) {
        s.steer = fn;
        ready.resolve();
      },
      open: async (options) => {
        s.command = options.onCommand;
        s.error = options.onError;
        return s.channel;
      },
      ...opts,
    });
  return s;
}
test("duplex observations continue while waiting for commands and only publish changed frames", async () => {
  const s = simulator(),
    p = s.run();
  await s.ready;
  await delay(28);
  assert.ok(s.captured > 1);
  assert.deepEqual(s.frames, [1]);
  const changed = Promise.withResolvers();
  s.frame = () => changed.resolve();
  s.view = "third";
  await changed.promise;
  await s.command("old", click(1));
  assert.equal(s.results[0][1].status, "stale");
  assert.equal(s.writes.length, 0);
  await s.command("new", click(2));
  assert.equal(s.results[1][1].changed, true);
  await s.command("ok", done(3));
  const result = await p;
  assert.equal(result.status, "completed");
  assert.equal(result.actions, 1);
  assert.equal(s.closed, 2);
  const count = s.captured;
  await delay(22);
  assert.equal(s.captured, count);
});
test("first complete JSON command executes before inference finishes, stale continuation cannot click", async () => {
  let completed = false,
    started = 0;
  const written = Promise.withResolvers();
  const s = simulator({
    open: (opts) =>
      incrementalComputerChannel({
        ...opts,
        stream: async function* ({ prompt, images, signal }) {
          assert.equal(images.length, 1);
          const id = JSON.parse(prompt).frame;
          if (++started === 1) {
            const line = JSON.stringify(click(id));
            yield line.slice(0, 14);
            assert.equal(s.writes.length, 0);
            yield line.slice(14) + "\n";
            await written.promise;
            completed = true;
            assert.ok(signal.aborted);
            yield line + "\n";
          } else yield JSON.stringify(done(id)) + "\n";
        },
      }),
  });
  const send = s.display.send;
  s.display.send = async (events) => {
    assert.equal(completed, false);
    await send(events);
    written.resolve();
  };
  const r = await s.run();
  assert.equal(r.status, "completed");
  assert.equal(started, 2);
  assert.equal(s.writes.length, 1);
});
test("screen changes during permission review invalidate the original action", async () => {
  const s = simulator({
    approve: async () => {
      s.view = "unrelated window";
      return true;
    },
  });
  const p = s.run();
  await s.ready;
  await s.command("old", click(1));
  assert.equal(s.results[0][1].status, "stale");
  assert.equal(s.writes.length, 0);
  await s.command("stop", { ...done(2), action: "pause" });
  assert.equal((await p).status, "paused");
});
test("steering interrupts a pending permission, clears previous commands and reads the corrected screen", async () => {
  const entered = Promise.withResolvers(),
    updated = Promise.withResolvers();
  const s = simulator({
    approve: async (_, signal) => {
      entered.resolve();
      await delay(2000, null, { signal });
    },
  });
  const p = s.run();
  await s.ready;
  s.channel.steer = (text) => updated.resolve(text);
  const running = s.command(1, click(1));
  await entered.promise;
  s.steer("Use the other document");
  assert.match(await updated.promise, /other document/);
  await running;
  assert.equal(s.writes.length, 0);
  await s.command(2, done(s.frames.at(-1)));
  assert.equal((await p).status, "completed");
});
test("owner takeover aborts idle capture and stops new commands without replaying an input", async () => {
  const s = simulator();
  const p = s.run();
  await s.ready;
  s.stop.abort();
  await assert.rejects(p, { name: "AbortError" });
  await s.command("late", click(1));
  assert.equal(s.closed, 2);
  assert.equal(s.writes.length, 0);
});
test("duplicate delivery, a declined action or an uncertain send all stop without another click", async () => {
  for (const mode of ["duplicate", "denied", "uncertain"]) {
    const s = simulator({ approve: () => mode !== "denied" });
    const p = s.run();
    await s.ready;
    if (mode === "uncertain")
      s.display.send = async (events) => {
        s.writes.push(events);
        throw Error("unverified");
      };
    await s.command("one", click(1));
    if (mode === "duplicate") await s.command("one", click(2));
    assert.equal((await p).status, "paused");
    assert.equal(s.writes.length, mode === "denied" ? 0 : 1);
  }
});
test("channel failures and malformed commands have distinct safe pause summaries", async () => {
  for (const mode of ["channel", "command", "json"]) {
    const s = simulator(mode === "json" ? { open: (opts) => incrementalComputerChannel({
      ...opts,
      async *stream() {
        yield "private-payload";
      },
    }) } : {});
    const pending = s.run();
    await s.ready;
    if (mode === "channel") s.error(new Error("private-payload"));
    if (mode === "command") await s.command("a", { ...click(1), action: "private-payload" });
    const result = await pending;
    assert.equal(result.status, "paused");
    assert.match(result.summary, mode === "channel" ? /model connection/ : /invalid command/);
    assert.doesNotMatch(result.summary, /private-payload/);
    assert.equal(s.writes.length, 0);
  }
});

test("a pause on the first upload survives the startup abort and closes both resources", async () => {
  const s = simulator();
  s.frame = () => s.error(new Error("private-payload"));
  const result = await s.run();
  assert.equal(result.status, "paused");
  assert.match(result.summary, /model connection/);
  assert.equal(s.closed, 2);
  assert.deepEqual(s.text, []);
});

test("a connection failure during input keeps the uncertain dispatch warning", async () => {
  const s = simulator();
  s.display.send = async (events) => {
    s.writes.push(events);
    await Promise.resolve();
    s.error(new Error("private-payload"));
  };
  const pending = s.run();
  await s.ready;
  await s.command("a", click(1));
  const result = await pending;
  assert.equal(result.summary, "Input may have reached the screen. Check the current state before continuing.");
  assert.equal(s.writes.length, 1);
});

test("the same observation cannot authorize two commands even when the screen looks unchanged", async () => {
  const s = simulator();
  s.display.send = async (events) => s.writes.push(events);
  const p = s.run();
  await s.ready;
  await Promise.all([s.command(1, click(1)), s.command(2, click(1))]);
  assert.equal(s.writes.length, 1);
  assert.equal(s.results[1][1].status, "stale");
  await s.command(3, done(2));
  assert.equal((await p).status, "paused");
});
test("an unchanged screen cannot silently repeat a dispatch with a fresh frame number", async () => {
  const s = simulator();
  s.display.send = async (events) => s.writes.push(events);
  const p = s.run();
  await s.ready;
  await s.command("a", click(1));
  await s.command("b", click(2));
  assert.equal((await p).status, "paused");
  assert.equal(s.writes.length, 1);
});
test("a changed screen preempts incomplete output, without forwarding a stale continuation", async () => {
  const interrupted = Promise.withResolvers();
  let calls = 0;
  const s = simulator({
    open: (opts) =>
      incrementalComputerChannel({
        ...opts,
        stream: async function* ({ prompt, signal }) {
          const id = JSON.parse(prompt).frame;
          if (++calls === 1) {
            yield '{"frame":1,';
            s.view = "changed";
            signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
            await interrupted.promise;
            yield JSON.stringify(click(1)) + "\n";
          } else yield JSON.stringify(done(id)) + "\n";
        },
      }),
  });
  const outcome = await s.run();
  assert.equal(outcome.status, "completed");
  assert.equal(calls, 2);
  assert.equal(s.writes.length, 0);
});
test("a negative decision withdraws a pending owner prompt without waiting for its answer", async () => {
  const asked = Promise.withResolvers(),
    dismissed = Promise.withResolvers();
  const s = simulator({
    judge: async () => {
      await asked.promise;
      return false;
    },
    approve: (_, gate) => {
      gate.addEventListener("abort", () => dismissed.resolve(false), { once: true });
      asked.resolve();
      return dismissed.promise;
    },
  });
  const p = s.run();
  await s.ready;
  await s.command(1, click(1));
  await dismissed.promise;
  assert.equal((await p).status, "paused");
  assert.equal(s.writes.length, 0);
});
test("strict command decoder rejects arbitrary targets, invalid points, multi-event input and unknown actions", () => {
  for (const args of [
    { action: "shell" },
    { host: "elsewhere" },
    { x: -1 },
    { y: NaN },
    { frame: 1.4 },
    { frame: 0 },
    { action: "__proto__" },
  ])
    assert.throws(() => computerCommand({ ...click(1), ...args }));
  assert.throws(() => computerCommand({ ...done(1), action: "text", text: "a\nb" }));
  assert.deepEqual(computerCommand(click(1)).event, { type: "click", x: 0.2, y: 0.7 });
});
