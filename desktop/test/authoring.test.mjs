import { test } from "node:test";
import assert from "node:assert/strict";
import { decorate, visibleText, format } from "../src/shared/authoring.ts";

test("authoring ranges are in source order, never crossing a code block", () => {
  const text = "# Hi\n\n```\n**bold**\n```\n\n**done**";
  assert.equal(visibleText(text), "Hi\n\n\n**bold**\n\n\ndone");
  assert.deepEqual(
    decorate(text)
      .filter((s) => s.kind === "bold")
      .map((s) => s.start),
    [text.indexOf("done")],
  );
});

test("format a list and remove it", () => {
  const s = { text: "a\nb", start: 0, end: 3 };
  const next = format(s, "bullet");
  assert.equal(next.text, "- a\n- b");
  assert.equal(format(next, "bullet").text, s.text);
});

test("edits in the visible textarea splice the original source", async () => {
  const { project } = await import("../src/shared/authoring.ts");
  const md = " **hello** [site](https://example.org)\n- item";
  const view = project(md);
  assert.equal(view.text, " hello site\n• item");
  assert.equal(view.edit(" hello! site\n• item", 7).text, md.replace("** ", "**! "));
  assert.equal(view.edit(" heLlo site\n• item", 4).text, md.replace("hello", "heLlo"));
  assert.equal(view.edit(" hello \n• item", 7).text, " **hello** \n- item");
  assert.equal(view.edit("", 0).text, "");
  for (let i = 0; i <= view.text.length; i++) assert.equal(view.toView(view.toSource(i)), i);
});

test("deletion across style boundaries balances markers and retains literal neighbors", async () => {
  const { project } = await import("../src/shared/authoring.ts");
  const view = project("**hello** world");
  assert.equal(view.edit("ello world", 0).text, "**ello** world");
  assert.equal(view.edit("helrld", 3).text, "**hel**rld");
  assert.equal(project("abc **def**").edit("aef", 1).text, "a**ef**");
  assert.equal(project("**abc**").edit("abc!", 4).text, "**abc**!");
  assert.equal(project("a\r\n**b**").edit("a\nb!", 4).text, "a\r\n**b**!");
});

test("source, picker separator and long message preview are separate", async () => {
  const { messageBody, promptPreview } = await import("../src/shared/authoring.ts");
  assert.equal(messageBody("  /tmp/hello.md  ", []), "  /tmp/hello.md  ");
  assert.equal(messageBody("#Page ", ["#Page"]), "#Page");
  assert.equal(messageBody("#Page  ", ["#Page"]), "#Page  ");
  const long = "a".repeat(999) + "🫛" + "a".repeat(999);
  assert.equal(promptPreview(long), "a".repeat(999));
  assert.equal(messageBody(long, []), long);
});

test("replacing a mention with text ending like its filename keeps surrounding words", async () => {
  const { atomicEdit } = await import("../src/shared/authoring.ts");
  const text = "and #report.md ";
  assert.equal(atomicEdit({ text, start: 0, end: text.length }, "and ", ["#report.md"]), undefined);
});

test("typing at the inside of a closing marker stays formatted", async () => {
  const { project } = await import("../src/shared/authoring.ts");
  assert.equal(project("**a**").edit("ab", 2, 3).text, "**ab**");
  assert.equal(project("**a**").edit("ab", 2, 5).text, "**a**b");
});

// Types into the field as MarkdownField does: "B" and "I" are the buttons, "<" is Backspace.
async function typing(keys) {
  const { project, format, carryFormat, activeFormats } = await import("../src/shared/authoring.ts");
  let d = { text: "", start: 0, end: 0 }, carry;
  const seen = [];
  for (const key of keys) {
    const action = { B: "bold", I: "italic" }[key];
    if (action) {
      const on = carry && activeFormats(d, carry).includes(action);
      carry = undefined;
      if (!on) d = format(d, action);
    } else {
      const view = project(d.text), at = view.toView(d.start), cut = key === "<" ? 1 : 0;
      const edit = view.edit(view.text.slice(0, at - cut) + (cut ? "" : key) + view.text.slice(at), at + (cut ? -1 : 1), d.start);
      ({ next: d, carry } = carryFormat(d, edit, carry));
    }
    seen.push(project(d.text).text);
  }
  return { text: d.text, seen, on: activeFormats(d, carry) };
}

test("turning a format off keeps what was typed and stops there", async () => {
  assert.equal((await typing("BtestB")).text, "**test**");
  assert.deepEqual((await typing("BtestB")).on, []);
  assert.equal((await typing("BtestB next")).text, "**test** next");
  assert.equal((await typing("ItestI next")).text, "*test* next");
  assert.equal((await typing("BtestBBing")).text, "**testing**");
  assert.equal((await typing("BB")).text, "");
});

test("a space in formatted typing never shows the markers", async () => {
  const words = await typing("Btest word");
  assert.equal(words.text, "**test word**");
  assert.deepEqual(words.seen.slice(1), ["t", "te", "tes", "test", "test ", "test w", "test wo", "test wor", "test word"]);
  assert.deepEqual((await typing("Btest ")).on, ["bold"]);
  assert.equal((await typing("Btest ")).text, "**test** ");
  assert.equal((await typing("Btest Bword")).text, "**test** word");
  assert.equal((await typing("Btest  word")).text, "**test  word**");
  assert.equal((await typing("Btest <s")).text, "**tests**");
  assert.equal((await typing("Btest w<")).text, "**test** ");
  assert.equal((await typing("Btest w<x")).text, "**test x**");
});

test("bold and italic together", async () => {
  const { visibleText, format } = await import("../src/shared/authoring.ts");
  assert.equal(visibleText("a ***b*** c"), "a b c");
  assert.equal((await typing("BIa b")).text, "***a b***");
  assert.equal(format({ text: "***ab***", start: 3, end: 5 }, "bold").text, "*ab*");
  assert.equal(format({ text: "***ab***", start: 3, end: 5 }, "italic").text, "**ab**");
});

test("a command in the middle of a run, or on a selection, still removes the format", async () => {
  const { format } = await import("../src/shared/authoring.ts");
  assert.equal(format({ text: "**test**", start: 4, end: 4 }, "bold").text, "test");
  assert.equal(format({ text: "**test**", start: 2, end: 6 }, "bold").text, "test");
});
