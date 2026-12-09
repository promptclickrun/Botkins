import test from "node:test";
import assert from "node:assert/strict";
import {
  findSlashParent,
  insertSlashTag,
  isSideCommand,
  optionRows,
  parseSlashInput,
  resolveCommandOptions,
  segmentSlashTags,
  stripSlashRange,
} from "../src/slashCommand.ts";
import { filterSlashOptions, findTrigger } from "../src/composerAutocomplete.ts";

test("parseSlashInput detects slash triggers and nested subcommands anywhere in the prompt", () => {
  assert.deepEqual(parseSlashInput("/", 1), { mode: "command", query: "", start: 0, end: 1 });
  assert.deepEqual(parseSlashInput("/brain", 6), { mode: "command", query: "brain", start: 0, end: 6 });
  assert.deepEqual(parseSlashInput("/brain refactor auth", 6), { mode: "command", query: "brain", start: 0, end: 6 });
  assert.equal(parseSlashInput("/brainstorm", 5), null);
  assert.equal(parseSlashInput("plain text", 10), null);
  assert.equal(parseSlashInput("/usr/bin", 8), null);
  assert.equal(parseSlashInput("check https://example.com/foo", 29), null);

  // Mid-prompt slash triggers (after space, newline, bracket, or another inline skill)
  assert.deepEqual(parseSlashInput("Use /pdf", 8), { mode: "command", query: "pdf", start: 4, end: 8 });
  assert.deepEqual(parseSlashInput("Use /", 5), { mode: "command", query: "", start: 4, end: 5 });
  assert.deepEqual(parseSlashInput("line one\n/doc", 13), { mode: "command", query: "doc", start: 9, end: 13 });
  assert.deepEqual(parseSlashInput("(/pdf", 5), { mode: "command", query: "pdf", start: 1, end: 5 });
  assert.deepEqual(parseSlashInput("/pdf /", 6), { mode: "command", query: "", start: 5, end: 6 });
  assert.deepEqual(parseSlashInput("/pdf and /tool:web", 18), { mode: "command", query: "tool:web", start: 9, end: 18 });

  // Subcommands at start AND mid-prompt (up to 3 levels deep)
  assert.deepEqual(parseSlashInput("/ha-critical-alerts ", 20), {
    mode: "subcommand",
    parent: "ha-critical-alerts",
    path: [],
    query: "",
    start: 0,
    end: 20,
  });
  assert.deepEqual(parseSlashInput("please /alerts at to", 20), {
    mode: "subcommand",
    parent: "alerts",
    path: ["at"],
    query: "to",
    start: 7,
    end: 20,
  });
  assert.deepEqual(parseSlashInput("please /alerts at tomorrow mor", 30), {
    mode: "subcommand",
    parent: "alerts",
    path: ["at", "tomorrow"],
    query: "mor",
    start: 7,
    end: 30,
  });
  assert.equal(parseSlashInput("/alerts at tomorrow 9am extra", 29), null);
  assert.equal(parseSlashInput("/alerts  now", 12), null);
  // "@" and "#" after a skill space do not hijack subcommand mode
  assert.equal(parseSlashInput("/alerts @gl", 11), null);
  assert.equal(parseSlashInput("/alerts #proj", 13), null);
});

test("findTrigger detects @ and # anywhere in the prompt without swallowing later / triggers", () => {
  assert.deepEqual(findTrigger("@gl", 3), { sigil: "@", query: "gl", start: 0 });
  assert.deepEqual(findTrigger("ask @gl", 7), { sigil: "@", query: "gl", start: 4 });
  assert.deepEqual(findTrigger("see #bot", 8), { sigil: "#", query: "bot", start: 4 });
  assert.deepEqual(findTrigger("cc (@gl", 7), { sigil: "@", query: "gl", start: 4 });
  assert.deepEqual(findTrigger("(/impeccable audit) #proj", 25), { sigil: "#", query: "proj", start: 20 });
  assert.equal(findTrigger("check #123 and /", 16), null, "a later / does not stay captured by an earlier #");
  assert.equal(findTrigger("mail@example.com", 16), null);
  assert.equal(findTrigger("issue#4", 7), null);
  // Caret past draft length is clamped safely
  assert.deepEqual(findTrigger("hi @g", 99), { sigil: "@", query: "g", start: 3 });
});

test("insertSlashTag inserts inline tags with a trailing space so nested subcommands open immediately", () => {
  assert.deepEqual(insertSlashTag("/ha", 0, 3, "ha-critical-alerts"), { text: "/ha-critical-alerts ", caret: 20 });
  assert.deepEqual(insertSlashTag("Run /ha now", 4, 7, "ha-critical-alerts"), {
    text: "Run /ha-critical-alerts now",
    caret: 24,
  });
  assert.deepEqual(insertSlashTag("Run /ha-critical-alerts a", 4, 25, "ha-critical-alerts at"), {
    text: "Run /ha-critical-alerts at ",
    caret: 27,
  });
  assert.deepEqual(insertSlashTag("Use /web", 4, 8, "tool:web_search"), {
    text: "Use /tool:web_search ",
    caret: 21,
  });
  assert.deepEqual(stripSlashRange("/model foo", 0, 6), { text: "foo", caret: 0 });
});

test("resolveCommandOptions and optionRows walk nested subcommands up to 3 levels", () => {
  const options = [
    { name: "now", description: "Send immediately", hint: "<message>" },
    {
      name: "at",
      description: "Schedule at a time",
      hint: "<time> <message>",
      options: [{ name: "tomorrow", description: "Tomorrow", options: [{ name: "morning", description: "9 AM" }] }],
    },
  ];
  const parent = { name: "alerts", command: "alerts", kind: "Skill", source: "Botkins", description: "Alerts", options };
  assert.deepEqual(resolveCommandOptions(options, []).map((o) => o.name), ["now", "at"]);
  assert.deepEqual(resolveCommandOptions(options, ["AT"]).map((o) => o.name), ["tomorrow"]);
  assert.deepEqual(resolveCommandOptions(options, ["at", "tomorrow"]).map((o) => o.name), ["morning"]);
  assert.deepEqual(resolveCommandOptions(options, ["unknown"]), []);
  assert.equal(findSlashParent([parent], "alerts", false)?.command, "alerts");

  const rows = optionRows(parent, { name: "alerts at", command: "alerts at" }, resolveCommandOptions(options, ["at"]));
  assert.equal(rows[0].command, "alerts at tomorrow");
});

test("filterSlashOptions restricts mid-prompt / suggestions to Skills and Tools", () => {
  const choices = [
    { name: "model", command: "model", kind: "Command", source: "Botkins", description: "Choose model", duringTurn: false },
    { name: "compact", command: "compact", kind: "Command", source: "Botkins", description: "Compact", duringTurn: false },
    { name: "pdf", command: "pdf", kind: "Skill", source: "Botkins", description: "Read PDFs", duringTurn: false },
    { name: "web_search", command: "tool:web_search", kind: "Tool", source: "Botkins", description: "Search web", duringTurn: false },
  ];
  assert.deepEqual(
    filterSlashOptions(choices, "", false, false, true).map((c) => c.command),
    ["model", "compact", "pdf", "tool:web_search"],
  );
  assert.deepEqual(
    filterSlashOptions(choices, "", false, false, false).map((c) => c.command),
    ["pdf", "tool:web_search"],
  );
});

test("segmentSlashTags highlights multiple inline skills, nested subcommands, tools, and leading commands", () => {
  const caps = [
    {
      name: "alerts",
      command: "alerts",
      kind: "Skill",
      source: "Botkins",
      description: "Alerts",
      options: [
        { name: "at", description: "Later", options: [{ name: "tomorrow", description: "Tomorrow" }] },
        { name: "now", description: "Now" },
      ],
    },
    { name: "pdf", command: "pdf", kind: "Skill", source: "Botkins", description: "PDF" },
    { name: "web_search", command: "tool:web_search", kind: "Tool", source: "Botkins", description: "Search" },
    { name: "btw", command: "btw", kind: "Command", source: "Botkins", description: "Side question" },
  ];

  const multi = "First /alerts at tomorrow, then /pdf and /tool:web_search for /usr/bin";
  const segs = segmentSlashTags(multi, caps);
  assert.equal(segs.map((s) => s.text).join(""), multi, "segments reproduce original text verbatim");
  assert.deepEqual(
    segs.filter((s) => s.kind !== "text").map((s) => [s.kind, s.text]),
    [
      ["skill", "/alerts at tomorrow"],
      ["skill", "/pdf"],
      ["tool", "/tool:web_search"],
    ],
  );

  // Chat-control commands highlight at start only, never mid-prompt
  assert.deepEqual(
    segmentSlashTags("/btw what port?", caps)
      .filter((s) => s.kind !== "text")
      .map((s) => [s.kind, s.text]),
    [["command", "/btw"]],
  );
  assert.deepEqual(
    segmentSlashTags("say /btw later", caps).filter((s) => s.kind !== "text"),
    [],
  );

  assert.equal(isSideCommand("/btw what port?"), true);
  assert.equal(isSideCommand("/ask what port?"), true);
  assert.equal(isSideCommand("/btw"), false);
});
