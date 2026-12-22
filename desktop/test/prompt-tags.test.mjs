import assert from "node:assert/strict";
import test from "node:test";
import { parseSlashInput, slashMenu, slashArgumentHint, insertTag, catalogWithOptions } from "../src/shared/composerSlash.ts";
import { promptSegments, tagLabels, tagDeletion, deletedTag, draftWith, referenceLabels } from "../src/shared/promptTags.ts";

const choices = [
  { kind: "Skill", command: "alarm", name: "Alarm", aliases: ["ring"], options: [
    { name: "at", hint: "<time>", description: "Pick a time" },
    { name: "set", description: "Schedule", options: [{ name: "weekday", description: "Every weekday" }] },
  ] },
  { kind: "Command", command: "wake-up", name: "wake-up", hint: "[arguments]" },
  { kind: "Tool", command: "tool:search", name: "search" },
];

test("typing a complete parent or path opens its children without a trailing space", () => {
  const menu = text => slashMenu(parseSlashInput(text), choices);
  for (const text of ["try /alarm", "try /alarm ", "try /RING"]) {
    assert.equal(menu(text).mode, "subcommand");
    assert.equal(menu(text).query, "");
    assert.deepEqual(menu(text).path, []);
  }
  assert.deepEqual(menu("/alarm set"), { mode: "subcommand", parent: "alarm", path: ["set"], query: "", start: 0, end: 10 });
  assert.equal(menu("/alarm a").query, "a");
  assert.equal(menu("/wake-up").mode, "command");
  assert.equal(menu("/al").mode, "command");
});

test("an explicit list of choices in a hint works, but free text never becomes a suggestion", () => {
  const caps = catalogWithOptions([
    { name: "cost", kind: "Command", command: "cost", hint: "[turns|week|month]" },
    { name: "notify", kind: "Skill", command: "notify", hint: "<at|in> <message>" },
    ...choices,
  ]);
  assert.deepEqual(caps[0].options.map(o => o.name), ["turns", "week", "month"]);
  assert.deepEqual(tagLabels(promptSegments("/cost week", caps, [])), ["/cost week"]);
  assert.equal(slashMenu(parseSlashInput("/notify"), caps).mode, "subcommand");
  assert.equal(caps[1].options[0].hint, "<message>");
  assert.equal(caps[2].options, choices[0].options);
  assert.equal(caps[3].options, undefined);
});

test("typed and picked skills and scripts show usage until the person starts typing a value", () => {
  const caps = [...choices, { ...choices[1], name: "export", command: "export", source: "Script", hint: "<file name>" }];
  const hint = text => slashArgumentHint(parseSlashInput(text), caps);
  for (const space of ["", " "]) {
    assert.equal(hint("try /ring AT" + space), "<time>");
    assert.equal(hint("/export" + space), "<file name>");
  }
  for (const text of ["/alarm", "/alarm a", "/alarm at 9", "/export report", "try /export", "/wake-up"]) {
    assert.equal(hint(text), undefined);
  }
});

test("nested argument lists open under explicit options and keep the final free-text hint", () => {
  const caps = catalogWithOptions([{ ...choices[0], options: [{ name: "set", hint: "<today|tomorrow> [am|pm] <time>" }] }]);
  const menu = slashMenu(parseSlashInput("/alarm set today"), caps);
  assert.deepEqual(menu.path, ["set", "today"]);
  assert.deepEqual(caps[0].options[0].options[0].options.map(o => o.name), ["am", "pm"]);
  for (const text of ["/alarm set today pm", "/alarm set today pm "]) {
    assert.equal(slashArgumentHint(parseSlashInput(text), caps), "<time>");
  }
});

test("exact known tags round-trip with their original text, ignoring code, paths and email", () => {
  const text = "Ask @Big Bob to use /alarm set weekday on #Launch notes, then /tool:search. @Bigly a@Big /alarm/log `#Launch notes`";
  const labels = referenceLabels([], [], [{ name: "Big" }, { name: "Big Bob" }], { projects: [{ name: "Launch" }], wiki: [{ title: "Launch notes" }] });
  const parts = promptSegments(text, choices, labels);
  assert.deepEqual(tagLabels(parts), ["@Big Bob", "/alarm set weekday", "#Launch notes", "/tool:search"]);
  assert.equal(parts.map(p => p.text).join(""), text);
  assert.ok(parts.every(p => p.text === text.slice(p.start, p.end)));
  assert.deepEqual(tagLabels(promptSegments("/wake-up later", choices, [])), ["/wake-up"]);
});

test("Backspace at a picked separator or anywhere in one tag leaves adjacent words and tags alone", () => {
  const { text, caret } = insertTag("Ask @bi about #Launch", 4, 7, "@Big Bob");
  assert.equal(text, "Ask @Big Bob about #Launch");
  const parts = promptSegments(text, choices, ["@Big Bob", "#Launch"]);
  for (const at of [caret, caret - 1, 6, 5]) {
    const edit = tagDeletion(text, parts, at, at, "Backspace");
    assert.deepEqual(edit, { text: "Ask about #Launch", caret: 4 });
    assert.deepEqual(deletedTag(text, text.slice(0, at - 1) + text.slice(at), parts), edit);
  }
  assert.equal(tagDeletion(text, parts, 4, 4, "Backspace"), null);
  assert.equal(tagDeletion(text, parts, 4, 6, "Backspace"), null);
  assert.equal(deletedTag(text, text.replace("about", "abut"), parts), null);
  assert.equal(deletedTag(text, "Ask @B about #Launch", parts), null);
  for (const draft of ["/alarm set weekday ", "/wake-up", "/tool:search ", "#Launch "]) {
    assert.deepEqual(deletedTag(draft, draft.slice(0, -1), promptSegments(draft, choices, ["#Launch"])), { text: "", caret: 0 });
  }
});

test("Ask about this page starts a draft that keeps its page", () => {
  for (const label of ["Acme Corp", "Q4 plan (draft) & notes", "What's next?", "2026-12 / Roadmap", "Überblick"]) {
    const mention = { kind: "wiki", path: "projects/acme-corp.md", label };
    for (const typed of ["", "What changed here?"]) {
      const draft = draftWith(mention) + typed;
      assert.equal(draft, "#" + label + " " + typed, "the tag, then a space to go on typing");
      // Composer.tsx keeps exactly the mentions whose tag it finds in the draft.
      const tags = tagLabels(promptSegments(draft, choices, referenceLabels([], [mention], [])));
      assert.deepEqual([mention].filter((m) => tags.includes("#" + m.label)), [mention], label);
    }
  }
});
