import assert from "node:assert/strict";
import test from "node:test";
import { BAND_MIN, contrast, faceColors, faceStatus, FACE_BANDS, homePose, mix, modelFamily, modelMaker, nameSize, rosterPlan, wordEms, ASLEEP_AFTER_MS } from "../src/shared/face.ts";

const ids = ["gordie", "glory", "alfie", "proof", "chirp", "warren"];
const order = (plan) => plan.groups.flatMap((g) => g.ids);

test("the six kit heads keep their signed band pairs", () => {
  const mallow = faceColors({ head: "mallow", palette: "original" }, "#ff6f9f");
  assert.equal(mallow.fill, FACE_BANDS.mallow.fill);
  assert.equal(mallow.ink, FACE_BANDS.mallow.ink);
  for (const [head, pair] of Object.entries(FACE_BANDS)) assert.ok(contrast(pair.fill, pair.ink) >= 4.5, head);
});

test("every other look gets a readable band from its own color", () => {
  for (const shell of ["#ff0000", "#00ff00", "#0000ff", "#777777", "#ffff00", "#101010", "#f0f0f0", "#8a2be2"]) {
    const c = faceColors({ head: "sprig", palette: "dusk" }, shell);
    assert.ok(contrast(c.fill, c.ink) >= 4.5, shell + " " + c.fill + "/" + c.ink);
    assert.match(c.wash, /^#[0-9a-f]{6}$/);
  }
  // Gray stays gray, ink included.
  const gray = faceColors({ head: "sprig", palette: "slate" }, "#808080");
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(gray.ink.slice(i, i + 2), 16));
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 2, gray.ink);
});

test("your own bubble reads at 4.5:1 or better in light and dark", () => {
  const looks = [...Object.keys(FACE_BANDS).map((head) => [{ head, palette: "original" }, "#888888"]),
    ...["#ff0000", "#00ff00", "#0000ff", "#777777", "#ffff00", "#101010", "#f0f0f0", "#8a2be2"].map((shell) => [{ head: "sprig", palette: "dusk" }, shell])];
  for (const [look, shell] of looks) {
    const c = faceColors(look, shell);
    // The two pairs in face.css, "Your own bubbles".
    assert.ok(contrast(c.soft, c.ink) >= 4.5, "light " + look.head + " " + shell);
    assert.ok(contrast(mix(c.washDark, c.fill, 0.3), "#ffffff") >= 4.5, "dark " + look.head + " " + shell);
  }
});

test("status words: a decision outranks work, work outranks an answer", () => {
  const now = Date.now();
  assert.deepEqual(faceStatus("waiting", 3, now, now), { label: "Needs you", tone: "needs" });
  assert.deepEqual(faceStatus("talking", 2, now, now), { label: "Writing", tone: "busy" });
  assert.deepEqual(faceStatus("idle", 1, now, now), { label: "Has an answer", tone: "answer" });
  assert.deepEqual(faceStatus("idle", 4, now, now), { label: "4 new answers", tone: "answer" });
  assert.deepEqual(faceStatus("idle", 0, now - 60_000, now), { label: "Free", tone: "free" });
  assert.deepEqual(faceStatus("idle", 0, now - ASLEEP_AFTER_MS, now), { label: "Asleep", tone: "asleep" });
  assert.equal(homePose("idle", faceStatus("idle", 0, now - ASLEEP_AFTER_MS, now)), "sleeping");
  // A new bot, never talked to, is awake for its first hello.
  assert.deepEqual(faceStatus("idle", 0, undefined, now), { label: "Free", tone: "free" });
  assert.equal(homePose("thinking", faceStatus("thinking", 0, undefined, now)), "thinking");
});

test("the roster keeps the person's order in every window shape", () => {
  for (const [w, h] of [[1440, 900], [1190, 830], [760, 560], [640, 760], [393, 852], [852, 393], [2560, 1080]]) {
    for (let n = 1; n <= ids.length; n++) {
      const plan = rosterPlan(ids.slice(0, n), w, h);
      assert.deepEqual(order(plan), ids.slice(0, n), `${w}x${h} n=${n}`);
    }
  }
});

test("roster arrangements follow the window", () => {
  assert.equal(rosterPlan(ids, 1440, 900).kind, "wide");
  assert.deepEqual(rosterPlan(ids, 1440, 900).groups[0].ids, ["gordie"], "the primary gets the hero column");
  assert.equal(rosterPlan(ids, 640, 760).kind, "portrait");
  assert.equal(rosterPlan(ids, 393, 852).kind, "stack");
  assert.equal(rosterPlan(ids, 852, 393).kind, "field");
  assert.equal(rosterPlan(["a"], 1000, 700).kind, "solo");
  const many = Array.from({ length: 14 }, (_, i) => "b" + i);
  assert.equal(rosterPlan(many, 1440, 900).scrolls, true);
  // A phone-width stack never squeezes a band under the minimum: it scrolls instead.
  const tall = rosterPlan(many, 393, 600);
  assert.equal(tall.scrolls, true);
  assert.ok(BAND_MIN >= 80);
});

test("names scale with the band and the hero is larger", () => {
  assert.ok(nameSize(500, true) > nameSize(500, false));
  assert.ok(nameSize(120, false) >= 18);
  assert.ok(nameSize(2000, true) <= 120);
});

test("a name is sized to its longest word, not its whole length", () => {
  assert.equal(wordEms("Proof"), 3);
  assert.equal(wordEms("Chirp the Writer"), wordEms("Writer"));
  assert.ok(wordEms("Donaudampfschifffahrt") > 12);
  assert.equal(wordEms("研究助手の小さな仲間"), 4, "Chinese and Japanese wrap anywhere");
  assert.equal(wordEms(""), 1);
});

test("the header mark names the model's maker, never the plan paying for it", () => {
  assert.equal(modelFamily("claude-opus-5-5", "copilot"), "claude");
  assert.equal(modelFamily("gpt-5.2-codex", "copilot"), "codex");
  assert.equal(modelFamily("grok-4", undefined), "grok");
  assert.equal(modelFamily("router", "botkins-router"), "botkins");
  // No mark of their own here: a generic one with the maker's name, not GitHub's.
  for (const [id, maker] of [["gemini-3-pro", "Google"], ["deepseek-v4", "DeepSeek"], ["deepseek-r1-distill-llama-70b", "DeepSeek"], ["qwen3-coder", "Alibaba"], ["kimi-k3", "Moonshot AI"]]) {
    assert.equal(modelFamily(id, "copilot"), undefined, id);
    assert.equal(modelMaker(id, "copilot")?.name, maker);
  }
  assert.equal(modelMaker("mystery", "gemini"), undefined);
  assert.equal(modelMaker(undefined, undefined), undefined);
});

test("profile todos follow the chat's rule: the latest list, else an unfinished one", async () => {
  const { profileTodos } = await import("../src/shared/face.ts");
  const { sessionTodos } = await import("../desktop/link/session-todos.ts");
  const open = [{ status: "done" }, { status: "in_progress" }];
  const finished = [{ status: "done" }, { status: "cancelled" }];
  for (const [current, previous] of [[undefined, open], [undefined, finished], [[], open], [open, finished], [undefined, undefined]])
    assert.deepEqual(profileTodos(current, previous), sessionTodos(current, previous) ?? []);
});
