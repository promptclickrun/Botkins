// Runs the text functions of the JavaScript link on many replies and writes what they give.
// node tests/generate.mjs
import { writeFileSync } from "node:fs";
import { adaptiveReplyPaceMs, chunkDelta, reasoningDelta, textDelta } from "../../../../desktop/desktop/link/parts.mjs";

let seed = 7;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(random() * list.length)];

const WORDS = ["Hello", "there", "J. Smith", "e.g. this", "i.e.", "etc.", "Dr. Who", "St. Ives", "vs. them", "12.", "3.5", "naïve", "日本語。", "👍🏽", "“quoted.”", "(done!)", "*bold.*", "wait…", "Really?!", "a.b.c", "https://x.y/z.", "\u00a0", "\ufeff"];
const JOINS = [" ", " ", " ", " ", "\n", "\n\n", "\t", "", "  ", "\n- ", "\n1. ", "\n```\n", "```js\n", ". ", "? ", "! "];
const text = (words) => Array.from({ length: words }, () => pick(WORDS) + pick(JOINS)).join("");
const cuts = (whole, count) => Array.from({ length: count }, () => Math.floor(random() * (whole.length + 1))).filter((at) => !(at > 0 && /[\ud800-\udbff]/.test(whole[at - 1])));

const deltas = [];
const add = (body, cursor, loose) => {
  const delta = textDelta(body, cursor);
  const cut = delta ? chunkDelta(body, delta, cursor, loose) : { delta, held: false };
  const said = (value) => (value === undefined ? "nothing" : value);
  deltas.push({ text: body ?? null, cursor: cursor ?? null, loose, delta: said(delta), cut: said(cut.delta), held: cut.held });
};
for (let i = 0; i < 260; i++) {
  const stream = text(Math.floor(random() * 14));
  const thinking = text(Math.floor(random() * 24));
  const body = { id: "t1", stream, thinking };
  const [a = 0] = cuts(stream, 1);
  const [b = 0] = cuts(thinking, 1);
  add(body, pick([null, { id: "t1", stream: a, thinking: b }, { id: "t1", stream: stream.length, thinking: b }, { id: "t0", stream: a, thinking: b }]), random() < 0.3);
}
const long = "word ".repeat(300).trim();
for (const loose of [false, true]) {
  for (const thinking of [long, long.slice(0, 1200), long.slice(0, 1201), "x".repeat(1300), "👍".repeat(700), "Done.", "Done. ", "Done.\n", "1. ", "A. ", "a. ", "e.g. ", "```\nDone. More", "```\nx\n```\nDone. More"]) add({ id: "t", stream: "", thinking }, null, loose);
}
add(undefined, null, false);
add(undefined, { id: "t", stream: 1, thinking: 0 }, false);
add({ id: "t", stream: "", thinking: "" }, null, false);
add({ id: "t", stream: "abc", thinking: "" }, { id: "t", stream: 4, thinking: 0 }, false);

const paces = [];
for (const via of ["http", "relay"]) for (const pressure of [0, 0.01, 0.1, 0.25, 0.35, 0.5, 0.7, 0.99, 1, 2, -1]) paces.push([via, pressure, adaptiveReplyPaceMs({ via, pressure })]);

const thoughts = [];
const item = (id, words, more = {}) => ({ id, text: words, started: 1, ...more });
const now = { run: "r", items: [item("a", "One two"), item("b", "Three", { botId: "bo" })] };
for (const before of [
  undefined, null, now,
  { run: "q", items: now.items },
  { run: "r", items: [item("a", "One")] },
  { run: "r", items: [item("a", "One"), item("b", "Three", { botId: "bo" })] },
  { run: "r", items: [item("b", "Three", { botId: "bo" }), item("a", "One two")] },
  { run: "r", items: [item("a", "Another"), item("b", "Three", { botId: "bo" }), item("c", "gone")] },
  { run: "r", items: [item("a", "One two", { finished: 2 }), item("b", "Three")] },
  { run: "r", items: [] },
]) for (const current of [now, null, { run: "r", items: [] }]) {
  const delta = reasoningDelta(current, before);
  thoughts.push([current, before ?? null, delta === undefined ? "nothing" : delta]);
}
writeFileSync(new URL("golden/text.json", import.meta.url), JSON.stringify({ deltas, paces, thoughts }));
