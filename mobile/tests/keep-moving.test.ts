// Chat shows automatic continuations and waiting questions. Open plan steps stay in Todos.
// The words are the desktop app's (desktop/src/keep.ts says the same; its test checks them too).
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { keptLine } from "../src/features/chat/keep";
import { DETACHED_LINE } from "../src/features/chat/request/logic";
import { chatTimeline, type Item, type TimelineInput } from "../src/features/chat/turn";
import type { AgentRequest, Message, Run } from "../src/link/types";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const run = (more: Partial<Run> = {}): Run => ({ id: "r1", chatId: "c1", title: "Do the thing", time: at(0), status: "Completed", finished: at(30), ...more });
const SHOW = { work: "full" } as const;
const input = (more: Partial<TimelineInput>): TimelineInput => ({ messages: [], from: 0, runs: {}, timeline: true, group: false, prefs: SHOW, ...more });
const shape = (items: Item[]) =>
  items.map((item) => (item.kind === "message" ? (item.message.interim ? "interim" : item.message.role) + ":" + item.message.text : item.kind === "kept" ? "kept:" + item.line : item.kind));

const ask: Message = { role: "user", text: "Do the thing", runId: "r1", time: at(0) };
const first: Message = { role: "assistant", text: "I read the notes.", runId: "r1", time: at(5) };
const last: Message = { role: "assistant", text: "All sent.", runId: "r1", time: at(25) };

test("the words for automatic continuations and waiting questions", () => {
  assert.equal(keptLine(run({ continued: { count: 2, limit: 8, reason: "plan", open: 3 } })), "↻ Kept going: 3 plan steps were open");
  assert.equal(keptLine(run({ continued: { count: 1, limit: 8, reason: "plan", open: 1 } })), "↻ Kept going: 1 plan step was open");
  assert.equal(keptLine(run({ continued: { count: 1, limit: 8, reason: "next-step", open: 0 } })), "↻ Kept going: the next step was not done yet");
  assert.equal(keptLine(run({ continued: { count: 1, limit: 8, reason: "plan" } })), "↻ Kept going", "an older count is not guessed");
  assert.equal(keptLine(run()), undefined);
  assert.equal(DETACHED_LINE, "Waiting for your answer. Your reply starts a new turn.");
});

test("a run that was kept going draws its earlier reply where it came, then the line, then the last reply", () => {
  const kept = run({ continued: { count: 1, limit: 8, reason: "plan", open: 2 }, plan: { open: 0, total: 3 } });
  const shown = chatTimeline(input({ messages: [ask, first, last], runs: { r1: kept } }));
  assert.deepEqual(shape(shown), ["user:Do the thing", "assistant:I read the notes.", "kept:↻ Kept going: 2 plan steps were open", "assistant:All sent."]);
  const end = shown.filter((item) => item.kind === "message").at(-1);
  assert.ok(end?.kind === "message" && end.end && !(shown[1] as Extract<Item, { kind: "message" }>).end, "only the last reply ends the run (its cards go under it)");
  // Without the field, as from an older computer, both replies come at the end as before.
  assert.deepEqual(shape(chatTimeline(input({ messages: [ask, first, last], runs: { r1: run() } }))), ["user:Do the thing", "assistant:I read the notes.", "assistant:All sent."]);
});

test("while a kept-going run works, its earlier reply is already shown and the line is above the live text", () => {
  const working = run({ status: "Working", finished: undefined, continued: { count: 1, limit: 8, reason: "plan", open: 2 } });
  const shown = chatTimeline(input({ messages: [ask, first], running: working, live: { stream: "Drafting the summary" } }));
  // The turn's step and clock are the rail's live segment: no status row under the live text.
  assert.deepEqual(shape(shown), ["user:Do the thing", "assistant:I read the notes.", "kept:↻ Kept going: 2 plan steps were open", "live"]);
});

test("open steps add no row to the current turn or its history, but a real stop still offers retry", () => {
  const stopped = run({ plan: { open: 2, total: 3 }, stoppedOpen: true });
  const waiting = { ...first, text: "A subagent is checking the notes." };
  const shown = chatTimeline(input({ messages: [ask, waiting], runs: { r1: stopped } }));
  assert.deepEqual(shape(shown), ["user:Do the thing", "assistant:A subagent is checking the notes."]);
  const later: Message = { role: "user", text: "Any news?", runId: "r2", time: at(60) };
  const after = chatTimeline(input({ messages: [ask, waiting, later], runs: { r1: stopped } }));
  assert.deepEqual(shape(after), [...shape(shown), "user:Any news?"]);
  const hand = run({ status: "Stopped", ending: "stopped", detail: "", plan: { open: 1, total: 2 }, stoppedOpen: true });
  const interrupted = chatTimeline(input({ messages: [ask], runs: { r1: hand } }));
  assert.deepEqual(shape(interrupted), ["user:Do the thing", "ended"]);
  assert.ok(interrupted[1].kind === "ended" && interrupted[1].retry);
  const folded = chatTimeline(input({ messages: [ask, first, last], runs: { r1: { ...stopped, continued: { count: 8, limit: 8, reason: "plan", open: 2 } } }, prefs: { work: "lines" } }));
  assert.deepEqual(shape(folded), ["user:Do the thing", "assistant:I read the notes.", "kept:↻ Kept going: 2 plan steps were open", "assistant:All sent."]);
});

test("the demo computer reports continuations, open steps and a waiting question", async () => {
  const backend = new MockBackend({ speed: 0.05 });
  const chat = backend.state.chats[0];
  const wait = async (ready: () => boolean, what: string) => {
    for (const end = Date.now() + 8000; !ready(); ) {
      if (Date.now() > end) throw new Error("Timed out waiting for " + what);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const idle = () => !backend.turns.has(chat.id);
  const send = async (text: string) => {
    backend.handlers.send.call(backend, chat.id, text);
    await wait(idle, "the turn to end");
    return backend.state.runs.find((r) => r.chatId === chat.id)!;
  };
  const kept = await send("keep going on the summary");
  assert.deepEqual(kept.continued, { count: 2, limit: 8, reason: "plan", open: 2 });
  assert.deepEqual(kept.plan, { open: 0, total: 3 });
  const stopped = await send("stopped with open steps");
  assert.equal(stopped.stoppedOpen, true);
  assert.deepEqual(stopped.plan, { open: 2, total: 3 });
  const before = backend.state.runs.length;
  await send("a waiting question");
  const [asked] = backend.state.requests as AgentRequest[];
  assert.equal(asked.detached, true);
  assert.equal(asked.kind, "question");
  backend.handlers.respond.call(backend, asked.id, { action: "answer", value: "Staging" });
  await wait(() => backend.state.runs.length === before + 2, "the answer's turn");
  await wait(idle, "the answer's turn to end");
  const answer = chat.messages.findLast((m: Message) => m.role === "user");
  assert.deepEqual([answer.text, answer.quote], ["Staging", "Which environment should I use?"]);
  assert.equal(backend.state.requests.length, 0);
});
