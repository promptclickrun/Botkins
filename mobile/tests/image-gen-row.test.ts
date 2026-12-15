// A picture a bot made, as a row of the open chat's list (imageRow.ts, turn.ts): it sits where it
// was made, live and after (folded or not, in a group chat too), keeps one key from working to done
// or failed, is the same object while nothing it shows changed (so a turn's next step never draws
// it again), and has a row type of its own. The item's own rules are desktop/test/image-gen-view.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { feedItemType, holdsCard } from "../src/features/chat/feedModel";
import { imageGenView } from "../src/features/chat/imageGen";
import { imageItem, jobOf } from "../src/features/chat/imageRow";
import { chatTimeline, type Item, reuseItems, type TimelineInput } from "../src/features/chat/turn";
import type { ImageGen, Message, Run, Step } from "../src/link/types";

const T0 = 1_700_000_000_000;
const at = (seconds: number) => T0 + seconds * 1000;
const job = (more: Partial<ImageGen> = {}): ImageGen => ({ id: "g1", at: at(4), prompt: "A red fox", status: "working", width: 3, height: 2, count: 1, ...more });
const step = (id: string, seconds: number): Step => ({ id, name: "read", label: "Reading", status: "Done", started: at(seconds), finished: at(seconds + 1) });
const run = (more: Partial<Run> = {}): Run => ({ id: "r1", chatId: "c1", title: "Draw", time: at(0), status: "Working", steps: [step("s1", 2), step("s2", 6)], ...more });
const ask: Message = { role: "user", text: "Draw a fox", runId: "r1", time: at(0) };
const reply: Message = { role: "assistant", text: "Here it is.", runId: "r1", time: at(9) };
const SHOW = { work: "full" } as const;
const FOLD = { work: "lines" } as const;
const input = (more: Partial<TimelineInput>): TimelineInput => ({ messages: [], from: 0, runs: {}, timeline: true, group: false, prefs: SHOW, ...more });
const kinds = (items: Item[]) => items.map((item) => (item.kind === "image" ? "image:" + item.status : item.kind === "message" ? item.message.role : item.kind));

test("a row of its own type, flat values only, and it holds no card", () => {
  const row = imageItem(run(), job({ progress: "In queue · 2 ahead", percent: 0.2 }));
  assert.equal(row.key, "img:g1");
  assert.equal(feedItemType(row), "image");
  assert.equal(holdsCard(row), false);
  assert.ok(Object.values(row).every((value) => value === null || typeof value !== "object"), "nothing nested while working");
  assert.deepEqual(jobOf(row), job({ progress: "In queue · 2 ahead", percent: 0.2 }));
  const failed = imageItem(run({ status: "Completed", ending: undefined }), job({ status: "failed", failure: { kind: "refused", detail: "Blocked" } }));
  assert.equal(imageGenView(jobOf(failed), { runWorking: failed.runWorking, runEnding: failed.runEnding, reducedMotion: false }).title, "Refused for its content");
});

test("while the turn runs it sits where it was made, above the text being written", () => {
  const shown = chatTimeline(input({ messages: [ask], running: run({ images: [job()] }), live: { stream: "" } }));
  // Its steps are not rows (the rail's live segment says what the turn is doing), and nothing is written yet.
  assert.deepEqual(kinds(shown), ["user", "image:working"]);
  const writing = chatTimeline(input({ messages: [ask], running: run({ images: [job()] }), live: { stream: "Here it is." } }));
  assert.deepEqual(kinds(writing), ["user", "image:working", "live"]);
});

test("once the turn ended it stays in the chat, open or folded, and a cut-off one reads as interrupted", () => {
  const done = run({ status: "Completed", finished: at(10), images: [job({ status: "done", images: [{ path: "/a/fox.png" }] })] });
  const open = chatTimeline(input({ messages: [ask, reply], runs: { r1: done } }));
  assert.ok(kinds(open).includes("image:done"));
  assert.ok(kinds(open).indexOf("image:done") < kinds(open).indexOf("assistant"), "before the reply, where it was made");
  const folded = chatTimeline(input({ messages: [ask, reply], runs: { r1: done }, prefs: FOLD }));
  assert.deepEqual(kinds(folded).filter((kind) => kind !== "activity"), ["user", "image:done", "assistant", "fold"].filter((kind) => kinds(folded).includes(kind)));
  assert.ok(kinds(folded).includes("image:done"), "a folded turn keeps its picture in the chat");
  const cut = run({ status: "Interrupted", ending: "interrupted", finished: at(10), images: [job()] });
  const row = chatTimeline(input({ messages: [ask], runs: { r1: cut } })).find((item) => item.kind === "image");
  assert.ok(row && row.kind === "image");
  assert.equal(imageGenView(jobOf(row), { runWorking: row.runWorking, runEnding: row.runEnding, reducedMotion: false }).title, "Interrupted");
  const group = chatTimeline(input({ messages: [ask, reply], runs: { r1: done }, group: true, prefs: FOLD }));
  assert.ok(kinds(group).includes("image:done"), "a group chat keeps it too");
});

test("one key from working to done, the same object while nothing it shows changed, a new one when it did", () => {
  const first = reuseItems(undefined, chatTimeline(input({ messages: [ask], running: run({ images: [job({ progress: "In queue" })] }), live: { stream: "" } })));
  // The turn takes another step: the picture's row is kept as it was.
  const next = run({ images: [job({ progress: "In queue" })], steps: [step("s1", 2), step("s2", 6), step("s3", 8)] });
  const second = reuseItems(first.byKey, chatTimeline(input({ messages: [ask], running: next, live: { stream: "" } })));
  const a = first.items.find((item) => item.kind === "image");
  const b = second.items.find((item) => item.kind === "image");
  assert.ok(a && b);
  assert.equal(a, b, "not drawn again for another step");
  const done = run({ images: [job({ status: "done", images: [{ path: "/a/fox.png", width: 1536, height: 1024 }] })] });
  const third = reuseItems(second.byKey, chatTimeline(input({ messages: [ask], running: done, live: { stream: "" } })));
  const c = third.items.find((item) => item.kind === "image");
  assert.ok(c && c.kind === "image");
  assert.notEqual(c, b, "drawn again when the picture arrives");
  assert.equal(c.key, b!.key, "the same row: the list doesn't remount it");
  const again = reuseItems(third.byKey, chatTimeline(input({ messages: [ask], running: run({ images: [job({ status: "done", images: [{ path: "/a/fox.png", width: 1536, height: 1024 }] })] }), live: { stream: "" } })));
  assert.equal(again.items.find((item) => item.kind === "image"), c, "a list of pictures with the same values is the same row");
});
