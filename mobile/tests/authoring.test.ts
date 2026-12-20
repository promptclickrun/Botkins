import { test } from "node:test";
import assert from "node:assert/strict";
import { decorate, format, atomicEdit, History, visibleText } from "../../desktop/src/shared/authoring";

test("typed delimiters take effect only when closed, in UTF-16 coordinates", () => {
  for (const [pair, kind] of [
    ["**", "bold"],
    ["*", "italic"],
    ["_", "italic"],
    ["~~", "strike"],
    ["`", "code"],
  ]) {
    const source = "📱 " + pair + "hello" + pair;
    for (let i = 1; i < source.length; i++) assert.equal(visibleText(source.slice(0, i)), source.slice(0, i));
    assert.equal(visibleText(source), "📱 hello");
    const span = decorate(source).find((s) => s.kind === kind)!;
    assert.equal(source.slice(span.start, span.end), "hello");
    assert.equal(visibleText(source + "!"), "📱 hello!");
  }
});

test("pasted blocks, nesting, links, code, and partial fences", () => {
  const md = "# Plan\n- **very _good_**\n> [read](https://example.org)\n1. ~~old~~\n```js\n**literal**\n```";
  assert.equal(visibleText(md), "Plan\n• very good\n┃ read\n1. old\n\n**literal**\n");
  assert.equal(visibleText("```\n**literal**"), "```\n**literal**");
  assert.equal(visibleText("**see `*here*`**"), "see *here*");
});

test("everyday punctuation, paths, escapes, math and incomplete syntax stay literal", () => {
  for (const s of [
    "  x * y * z  ",
    "2*3*4",
    "a_b_c",
    "\\**literal**",
    "$x_i *x* y_i$",
    "a/**/b",
    "/tmp/_dir_/a.md",
    "`**a**`".slice(0, -1),
    "![img](url)",
    "~~ a ~~",
    "  \n\t\n",
  ]) {
    assert.equal(visibleText(s), s);
  }
});

test("selection commands toggle without consuming whitespace or changing nearby source", () => {
  const start = { text: "  📱 \nnext ", start: 2, end: 4 };
  const next = format(start, "bold");
  assert.deepEqual(next, { text: "  **📱** \nnext ", start: 4, end: 6 });
  assert.deepEqual(format(next, "bold"), start);
  assert.equal(format({ ...start, start: 0, end: 11 }, "quote").text, ">   📱 \n> next ");
  assert.equal(format({ text: "`hello`", start: 1, end: 6 }, "bold").text, "`hello`");
});

test("picked mentions delete as a unit and history branches", () => {
  const before = { text: "Hi #Long name!", start: 13, end: 13 };
  const after = atomicEdit(before, "Hi #Long nam!", ["#Long name"]);
  assert.deepEqual(after, { text: "Hi !", start: 3, end: 3 });
  const h = new History();
  h.record(before);
  assert.deepEqual(h.undo(after), before);
  assert.deepEqual(h.redo(before), after);
  h.undo(after);
  h.record(before);
  assert.equal(h.redo(after), undefined);
});

test("backspacing beside a hidden closing marker deletes a visible character", async () => {
  const { repairDeletion } = await import("../../desktop/src/shared/authoring");
  assert.deepEqual(repairDeletion("**hello**", "**hello*", 9), { text: "**hell**", start: 8, end: 8 });
  assert.deepEqual(repairDeletion("**🌿**", "**🌿*", 6), { text: "", start: 0, end: 0 });
  assert.equal(repairDeletion("plain", "plai", 5), undefined);
  assert.equal(repairDeletion("[text](https://example.org)", "[text](https://example.org", 27)?.text, "[tex](https://example.org)");
});

test("formatting commands use safe fences and keep selected whitespace outside inline markers", () => {
  assert.equal(format({ text: " hi ", start: 0, end: 4 }, "bold").text, " **hi** ");
  const code = "use `cat`";
  assert.equal(format({ text: code, start: 0, end: code.length }, "code").text, "`` use `cat` ``");
  const block = "a\n```\nb";
  assert.equal(format({ text: block, start: 0, end: block.length }, "fence").text, "````\n" + block + "\n````");
});

test("formatting a partial picker selection leaves the record intact", () => {
  const d = { text: "ask #hot_topic now", start: 7, end: 9 };
  assert.equal(format(d, "bold", ["#hot_topic"]).text, "ask **#hot_topic** now");
});
