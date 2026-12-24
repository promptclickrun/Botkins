// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are. A function a module keeps to itself is
// reached through a copy of the module in a temporary folder with one `export` line added; its imports point to the real files.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const scratch = mkdtempSync(join(tmpdir(), "bk-computer-golden-"));
const load = (file) => import(join(host, file));

async function expose(file, names) {
  const dir = dirname(join(host, file));
  const source = readFileSync(join(host, file), "utf8").replace(/(from\s+)(["'])(\.{1,2}\/[^"']+)\2/g, (_, from, quote, path) => `${from}${quote}${pathToFileURL(resolve(dir, path)).href}${quote}`);
  const copy = join(scratch, file.replace(/\//g, "_"));
  writeFileSync(copy, `${source}\nexport { ${names.join(", ")} };\n`);
  return import(pathToFileURL(copy).href);
}

const use = await expose("computer-use.mjs", ["parseTreeMarkdown", "collectNodes", "parseMcpResult", "redactSecureFields", "stripImageFields", "summarizeAction", "validateActArgs", "buildDriverActArgs", "isSecureNode", "driverWindowId", "normalizeRole"]);
const standard = { ...(await load("computer-standard.mjs")), ...(await expose("computer-standard.mjs", ["conform", "modelSchema", "clean", "parseResult"])) };
const inference = await expose("computer-inference.mjs", ["requestBody", "answerPart"]);
const sequence = await load("computer-sequence.mjs");
const stream = await load("computer-stream.mjs");
const bundle = await load("cua-driver-bundle.mjs");
const base = await load("computer-use.mjs");
const failure = await load("computer-failure.mjs");

const cases = [];
const plain = (value) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "number" && !Number.isFinite(v) ? String(v) : v)));
const record = (fn, call, ...args) => {
  const copy = plain(args);
  let out;
  try {
    const value = call(...plain(args));
    out = value === undefined ? {} : { ok: plain(value) };
  } catch (error) {
    out = { error: String(error?.message ?? error) };
  }
  cases.push({ fn, args: copy, ...out });
};
const each = (fn, call, lists) => lists.forEach((args) => record(fn, call, ...args));

// Apps.
const apps = [
  { name: "Notes", pid: 1, bundle_id: "com.apple.Notes", windows: [{ id: 1, title: "A" }], running: true },
  { name: "Safari", pid: 2, bundle_id: "com.apple.Safari", windows: [], running: true },
  { name: "Xcode", pid: 3, bundle_id: "com.apple.dt.Xcode", running: false },
  { name: "Ünïcode Édit", pid: 4, bundle_id: "x.y", on_screen: true },
  { name: "Mail", pid: 5, windows: [{ id: 9, on_screen: false }] },
  { name: "Mail 2", pid: 6, windows: [{ id: 9, is_on_screen: true }] },
  { name: "Calc", pid: 7, window_count: 2 },
  { name: "Term", pid: 8, visible_windows: 0 },
];
const argsList = [undefined, {}, { query: "no" }, { query: "  NOTES " }, { query: "é" }, { limit: 1 }, { limit: 0 }, { limit: 9999 }, { limit: "3" }, { limit: 2.7 }, { include_hidden: true }, { running_only: true }, { query: 5 }, { query: "x".repeat(300) }, { limit: -1 }, null, [], "q", { query: "" }, { limit: null }];
each("normalizeAppsArgs", base.normalizeAppsArgs, argsList.map((a) => [a]));
each("filterComputerApps", base.filterComputerApps, [[{ apps }, undefined], ...argsList.map((a) => [{ apps }, a]), [{ apps: [] }, {}], [{}, {}], [[...apps], {}], [{ apps: "x" }, {}], [null, {}], [{ apps, count: 8 }, { limit: 2 }]]);
const texts = ["hello", "  hi  ", "a\u0000b", "a\tb\nc", "x".repeat(300), "\u{1F600}".repeat(150), "é", "", null, undefined, 5, "\u202ebad", "line\u2028sep", "a  b", "\u00a0nbsp\u00a0"];
each("formatVisibleText", base.formatVisibleText, texts.flatMap((t) => [[t], [t, 5], [t, 0], [t, 1000]]));

// Tree.
const trees = [
  "",
  "- [1] AXButton \"OK\"\n- [2] AXTextField \"Name\" value=\"Bob\" focused\n- [3] AXCheckBox \"Agree\" checked\n",
  "## Window\n  - [0] AXWindow \"Main\"\n    - [1] AXSecureTextField \"Password\" value=\"hunter2\"\n    - [2] AXButton \"Go\" disabled\n",
  "- [1] AXTextField \"Search\" value=\"a\\\"b\"\n- [2] AXStaticText \"line\\nbreak\"\n- [x] nonsense\n- [3] \n",
  "- [10] AXMenuItem \"Copy\" selected\n- [11] AXRadioButton \"One\" selected checked=false\n- [12] AXPopUpButton \"Menu\" enabled=false\r\n- [13] AXLink \"Docs\"\r\n",
  "- [1] AXSecureTextField \"Pin\" value=\"1234\"\r\n- [2] AXTextField \"Open\" value=\"visible\"\r\n",
  "no list here\njust text",
  "- [1] button \"Plain role\"\n- [2] Window\n- [3] AXGroup \"G\" value=\"\"\n",
];
each("parseTreeMarkdown", use.parseTreeMarkdown, trees.flatMap((t) => [[t, "snap1"], [t, undefined]]).concat([[null, "s"], [5, "s"], [{}, "s"]]));
const nodeTrees = [
  { elements: [{ element_index: 1, role: "AXButton", title: "Go" }, { element_index: 2, role: "AXTextField", value: "x", focused: true, secure: true }] },
  { tree: { children: [{ role: "AXWindow", children: [{ role: "AXButton", title: "A", element_token: "t1" }] }] } },
  { children: [{ element_token: "t1", role: "AXButton" }, { element_token: "t1", role: "AXButton" }, { element_token: "t2", role: "button", subrole: "AXSecureTextField" }] },
  [{ element_token: "a", role: "AXCheckBox", checked: true }, null, 5, { token: "b", role: "AXRadioButton", selected: false, enabled: false }],
  { tokens: "no" },
  null,
  "text",
];
each("collectNodes", use.collectNodes, nodeTrees.map((t) => [t]));
each("isSecureNode", use.isSecureNode, [[{ role: "AXSecureTextField" }], [{ subrole: "AXSecureTextField" }], [{ secure: true }], [{ role: "AXTextField" }], [{ role: "securetextfield" }], [{}], [{ is_secure: true }], [{ role: "AXTextField", title: "Password" }]]);
each("driverWindowId", use.driverWindowId, [[1], ["2"], [0], [-1], [1.5], ["x"], [undefined], [null], [{}], ["  7 "]]);
each("normalizeRole", use.normalizeRole, [["AXButton"], ["button"], [""], [undefined], ["AXSecureTextField"], ["  AXLink "], [5]]);

// MCP results.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString("base64");
each("parseMcpResult", use.parseMcpResult, [
  [undefined], [null], ["str"], [5], [[]], [{}],
  [{ content: [{ type: "text", text: "{\"a\":1}" }] }],
  [{ content: [{ type: "text", text: " plain words " }] }],
  [{ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }],
  [{ structuredContent: { a: 1 }, content: [{ type: "text", text: "ignored" }] }],
  [{ content: [{ type: "image", data: jpeg, mimeType: "image/png" }, { type: "text", text: "{}" }] }],
  [{ content: [{ type: "image", data: jpeg }] }],
  [{ content: [{ type: "image", data: "" }, null, 5] }],
  [{ structuredContent: { screenshot_base64: jpeg, width: 4, height: 3 } }],
  [{ structuredContent: { screenshot: { data: jpeg, mimeType: "image/png", width: 2, height: 1 } } }],
  [{ structuredContent: { screenshot: jpeg, screenshot_mime_type: "image/webp", width: 8, height: 9 } }],
  [{ isError: true, content: [{ type: "text", text: "boom" }] }],
  [{ isError: true, structuredContent: { error: "bad", code: 1 } }],
  [{ isError: true, structuredContent: { message: "msg" } }],
  [{ isError: true }],
  [{ isError: true, content: [{ type: "text", text: "{\"text\":\"inner\"}" }] }],
  [{ content: "no" }],
]);
each("redactSecureFields", use.redactSecureFields, [
  ["- [1] AXSecureTextField \"Pw\" value=\"abc\"\n- [2] AXTextField \"Ok\" value=\"def\"\n"],
  [{ tree_markdown: "- [1] AXSecureTextField \"Pw\" value=\"abc\"\n- [2] AXButton \"Ok\"\n", other: 1 }],
  [{ elements: [{ role: "AXSecureTextField", value: "x" }, { role: "AXButton", title: "go", value: "y" }] }],
  [{ nested: { tree_markdown: "- [1] AXSecureTextField \"Pw\" value=\"abc\"\r\n- [2] AXTextField \"Ok\" value=\"def\"\r\n" } }],
  [{ snapshot_id: "s0000002a", tree_markdown: [
    '- [0] AXWindow "Calculator" [id=main actions=[raise]]', '    - [2] AXScrollArea [id=StandardInputView;value:53,000 actions=[scrollleftbypage] custom_actions=["Copy"]]', '      - AXStaticText = "53,000" (Edit field)',
    '    - [3] AXButton (Delete) [id=Delete help="Delete the last digit (long press to delete all)" actions=[press]]', '    - [7] AXButton (7) [id=Seven actions=[press]]', '    - [8] AXButton (Password) [actions=[press]]',
    '    - [25] AXButton (Mode) [id=Mode: basic; unitConversion: false help="Change mode" actions=[press]]', '  - [26] AXButton [actions=[press]]', '  - [27] AXButton [enabled=false actions=[press]]', '- [30] AXTextField (Focused work) [focused=true]',
    '- [31] AXTextField (focused)', '- [32] entry (value="x", focused)', '- [33] entry (value="x", focused=false)', '- [34] AXGroup (Tools)', '- [35] AXCheckBox (Wrap (soft)) [checked=true]', '- [36] entry "Name" (value="a) [b", focused)', '- [37] AXButton ( ) [id= actions=[press]]',
  ].join("\n") }],
  [{ a: [1, 2, { b: "AXSecureTextField value=\"1\"" }] }],
  [null], [5], ["plain"],
]);
each("stripImageFields", use.stripImageFields, [[{ a: 1, screenshot_base64: "x", screenshot: { data: "y" }, nested: { screenshot_base64: "z", ok: 1 } }], [{ screenshot: "s" }], [[{ screenshot_base64: "q", k: 1 }]], [null], ["x"], [{ image: "keep" }]]);

// Actions.
const acts = [
  { action: "click", element_token: "t" }, { action: "click", x: 10, y: 20, pid: 5, window_id: 7 }, { action: "double_click", element_token: "t" }, { action: "right_click", x: 1.5, y: 2.5 },
  { action: "type_text", text: "hello", element_token: "t" }, { action: "type_text", text: "" }, { action: "type_text", text: "x".repeat(5000) }, { action: "press_key", key: "enter" }, { action: "press_key", key: "" },
  { action: "hotkey", keys: ["cmd", "c"] }, { action: "hotkey", keys: "cmd+c" }, { action: "hotkey", keys: [] }, { action: "hotkey", keys: ["a", 5] },
  { action: "scroll", delta_y: -3, element_token: "t" }, { action: "scroll", delta_x: 2, delta_y: 0 }, { action: "scroll", direction: "down", amount: 3 }, { action: "scroll" },
  { action: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }, { action: "drag", from_x: 1, from_y: 2, to_x: 3, to_y: 4 }, { action: "drag" },
  { action: "set_value", element_token: "t", value: "v" }, { action: "set_value", element_token: "t" }, { action: "set_value", value: "v" },
  { action: "fly" }, { action: "" }, {}, null, "click", [], { action: "click" }, { action: "click", x: "a", y: 1 }, { action: "click", x: 1e9, y: -1 },
  { action: "click", element_token: "t", delivery: "foreground" }, { action: "click", element_token: "t", delivery: "sideways" }, { action: "type_text", text: "a", delivery: "background" },
  { action: "click", element_token: "t", pid: "x" }, { action: "click", element_token: "t".repeat(400) }, { action: "click", element_token: "t", modifiers: ["cmd"] }, { action: "click", element_token: "t", count: 3 },
  { action: "type_text", text: 5 }, { action: "press_key", key: "cmd+q" }, { action: "press_key", key: "f5" }, { action: "hotkey", keys: ["cmd", "shift", "4"] },
];
each("validateActArgs", use.validateActArgs, acts.map((a) => [a]));
const valid = acts.filter((a) => {
  try { use.validateActArgs(a); return true; } catch { return false; }
});
// Only an action that passed the checks is ever summarized.
each("summarizeAction", use.summarizeAction, valid.map((a) => [a]));
each("buildDriverActArgs", (args, opts) => use.buildDriverActArgs(use.validateActArgs(args), opts), valid.flatMap((a) => [[a, {}], [a, { effectiveToken: "42:7" }], [a, { effectiveToken: "42:7", wid: 3 }], [a, { wid: "5" }]]));

// Sequence.
const steps = [
  { action: "click", element_token: "t" }, { action: "type_text", element_token: "t", text: "hi" }, { action: "set_value", element_token: "t", text: "v" }, { action: "press_key", key: "enter" },
  { action: "hotkey", keys: ["cmd", "c"] }, { action: "scroll", element_token: "t", delta_y: 3 }, { action: "click", element_token: "t", expect: { check: "changed" } },
  { action: "click", element_token: "t", expect: { check: "focused", element_token: "u" } }, { action: "click", element_token: "t", expect: { check: "value_matches", text: "x" } },
  { action: "click", element_token: "t", expect: { check: "nope" } }, { action: "click", element_token: "t", expect: "changed" }, { action: "click", element_token: "t", extra: 1 },
  { action: "drag", element_token: "t" }, { action: "click" }, { action: "click", element_token: "" }, { action: "type_text", element_token: "t" }, { action: "type_text", element_token: "t", text: "x".repeat(5000) },
  { action: "hotkey", keys: [] }, { action: "hotkey", keys: ["a", "b", "c", "d", "e"] }, { action: "press_key", key: 5 }, { action: "scroll", element_token: "t" }, { action: "scroll", element_token: "t", delta_x: "a" },
  { action: "click", element_token: "t", pid: 4, window_id: 5 }, null, 5, [], {}, { action: "click", element_token: "t", expect: { check: "enabled", element_token: 5 } },
  { action: "type_text", text: "t", element_token: "t", expect: { check: "value_matches" } },
];
each("validateStep", sequence.validateStep, [...steps.filter((s) => s && typeof s === "object" && !Array.isArray(s)).map((s) => [{ pid: 4, window_id: "w1", ...s }]), ...[{}, { pid: 0 }, { pid: "4", window_id: "w" }, { pid: 4, window_id: "" }, { pid: 4, window_id: " " }, { pid: 4, window_id: "x".repeat(129) }, { pid: 1.5, window_id: "w" }].map((o) => [{ ...o, action: "click", element_token: "t" }])]);
each("sequenceParameters", sequence.sequenceParameters, [[false], [true], [undefined]]);
const n = (token, over = {}) => ({ token, secure: false, focused: false, ...over });
const target = n("t", { role: "AXTextField", value: "old" });
const nodeSets = [
  [[n("t", { role: "AXTextField", value: "old" })], [n("t", { role: "AXTextField", value: "new", focused: true })]],
  [[n("a"), n("b", { checked: false })], [n("a"), n("b", { checked: true })]],
  [[n("a", { enabled: true })], [n("a", { enabled: false })]],
  [[n("a")], [n("a"), n("c", { role: "AXWindow" })]],
  [[n("a"), n("d")], [n("a")]],
  [[n("s", { secure: true, value: "1" })], [n("s", { secure: true, value: "2" })]],
  [[], []],
  [Array.from({ length: 40 }, (_, i) => n("e" + i, { value: "a" })), Array.from({ length: 40 }, (_, i) => n("e" + i, { value: "b" }))],
  [[n("t", { value: "ab" })], [n("t", { value: "abXY" })]],
  [[n("t", { value: "aa" })], [n("t", { value: "aaaa" })]],
];
const expects = [undefined, "changed", "focused", "checked", "enabled", "value_matches"];
const verifySteps = [{ action: "click", element_token: "t" }, { action: "type_text", element_token: "t", text: "XY" }, { action: "set_value", element_token: "t", text: "new" } ];
for (const [before, after] of nodeSets) {
  for (const step of before.length > 10 ? verifySteps.slice(0, 1) : verifySteps) {
    for (const expect of before.length > 10 ? ["changed"] : expects) {
      const withExpect = { ...step, expect: expect ?? (step.action === "type_text" || step.action === "set_value" ? "value_matches" : "changed") };
      if (withExpect.expect === "value_matches" && withExpect.text === undefined) withExpect.text = "XY";
      for (const current of [undefined, after[0]]) {
        let out;
        const args = plain([withExpect, { nodes: before }, { nodes: after }, before[0] ?? target, current]);
        try { out = { ok: plain(sequence.verifyOutcome(withExpect, { nodes: before }, { nodes: after }, before[0] ?? target, current)) }; } catch (error) { out = { error: String(error.message) }; }
        cases.push({ fn: "verifyOutcome", args, ...out });
      }
    }
  }
}

// Standard loop.
const tools = [["computer_apps", { type: "object", properties: {}, additionalProperties: false }], ["computer_observe", { type: "object", properties: { pid: { type: "integer" } }, required: ["pid"] }], ["computer_act", { type: "object", properties: { action: { type: "string" } } }]];
const j = (o) => JSON.stringify(o);
const commands = [
  j({ tool: "computer_apps", args: {}, reason: "list" }), j({ tool: "computer_apps", reason: "list" }), j({ tool: "computer_observe", args: { pid: 1 }, reason: "look" }), j({ tool: "computer_observe", args: { pid: "1" }, reason: "look" }), j({ tool: "computer_observe", args: {}, reason: "look" }),
  j({ tool: "done", reason: "ok" }), j({ tool: "pause", reason: "help" }), j({ tool: "done", args: {}, reason: "ok" }), j({ tool: "done", args: { summary: "ok" }, reason: "r" }),
  "```json\n" + j({ tool: "computer_apps", reason: "r" }) + "\n```", "```\n" + j({ tool: "computer_apps", reason: "r" }) + "```", "```JSON\r\n" + j({ tool: "computer_apps", reason: "r" }) + "\r\n```", "```json" + j({ tool: "computer_apps", reason: "r" }) + "```",
  j({ tool: "computer_apps", reason: "r" }) + " trailing", "not json", "", undefined, null, "[]", "5", "{}", "null",
  j({ tool: "unknown", args: {}, reason: "r" }), j({ tool: "computer_apps", args: [], reason: "r" }), j({ tool: "computer_apps", args: {}, reason: "x".repeat(601) }), j({ tool: "computer_apps", args: {}, reason: "x".repeat(600) }), j({ tool: 5, reason: "r" }),
  j({ tool: "computer_apps", args: {}, reason: "r", extra: 1 }), j({ tool: "computer_apps", args: {}, reason: "tab\tctl" }), j({ tool: "computer_apps", args: {}, reason: "   " }), j({ tool: "computer_apps", args: {} }), j({ tool: "computer_apps", args: {}, reason: 5 }),
  j({ tool: "computer_apps", args: {}, reason: "  padded  " }), "\ufeff" + j({ tool: "computer_apps", reason: "r" }), "  " + j({ tool: "computer_apps", reason: "r" }) + "  ", j({ tool: "computer_act", args: { action: "click" }, reason: "r" }), j({ tool: "computer_act", args: { action: 5 }, reason: "r" }),
  '{"tool":"computer_apps","tool":"computer_observe","args":{"pid":2},"reason":"r"}', j({ tool: "constructor", reason: "r" }), j({ tool: "__proto__", reason: "r" }),
];
for (const text of commands) {
  let out;
  try { out = { ok: plain(standard.parseStandardCommand(text, new Map(tools.map(([name, parameters]) => [name, { parameters }])))) }; } catch (error) { out = { error: String(error.message) }; }
  cases.push({ fn: "parseStandardCommand", args: [text ?? null, tools], ...out });
}
const schemas = [
  { type: "object", properties: { a: { type: "string", maxLength: 3 } }, required: ["a"], additionalProperties: false },
  { type: "object", properties: { n: { type: "integer", minimum: 1, maximum: 5 }, s: { type: "string", enum: ["x", "y"] } } },
  { type: "array", items: { type: "number" }, minItems: 1, maxItems: 2 },
  { type: "string", minLength: 2, pattern: "^a" }, { anyOf: [{ type: "string" }, { type: "number" }] }, { type: "boolean" }, { type: "null" }, { type: ["string", "null"] },
  { type: "object", properties: { a: { type: "object", properties: { b: { type: "array", items: { type: "string" } } } } } }, {}, { type: "number", minimum: 0 }, { enum: [1, "a", null] },
];
const values = [{ a: "xyz" }, { a: "xyzw" }, {}, { a: 1 }, { n: 3, s: "x" }, { n: 0 }, { n: 2.5 }, { s: "z" }, [1], [], [1, 2, 3], ["a"], "ab", "b", "abc", 5, -1, true, null, undefined, { a: { b: ["x"] } }, { a: { b: [1] } }, { a: "x", extra: 1 }];
each("conform", standard.conform, schemas.flatMap((s) => values.map((v) => [s, v])));
const params = [{ type: "object", properties: { pid: { type: "integer" } }, required: ["pid"] }, { type: "object", properties: {} }, { type: "object", properties: { a: { type: "array", items: { type: "string" } } }, additionalProperties: false }];
each("modelSchema", standard.modelSchema, params.flatMap((p) => [[p, false], [p, true]]));
each("clean", standard.clean, ["a", "a\u0000b", "  pad  ", "x".repeat(400), "\u{1F600}".repeat(200), null, undefined, 7, "tab\tnl\nx\u007fy"].flatMap((t) => [[t], [t, 5], [t, 1000]]));
each("parseResult", standard.parseResult, [[{ a: 1 }], [{ screenshot_base64: "x" }], [null], ["s"], [[]], [{ data: { a: 1 } }], [{ text: "t" }], [5]]);

// Live commands.
const c = (o) => ({ frame: 1, reason: "r", ...o });
const cmds = [
  c({ action: "click", x: 0.5, y: 0.25 }), c({ action: "doubleClick", x: 1, y: 0 }), c({ action: "rightClick", x: 0, y: 1 }), c({ action: "move", x: 0.1, y: 0.2 }),
  c({ action: "text", text: "hello" }), c({ action: "text", text: "" }), c({ action: "text", text: "x".repeat(1001) }), c({ action: "text", text: "x".repeat(1000) }), c({ action: "text", text: "a\nb" }), c({ action: "text", text: "\u{1F600}" }),
  c({ action: "key", key: "enter" }), c({ action: "key", key: "enter", modifiers: ["cmd"] }), c({ action: "key", key: "a", modifiers: ["cmd", "shift"] }), c({ action: "key", key: "x".repeat(17) }), c({ action: "key", key: "" }), c({ action: "key", key: "f13" }), c({ action: "key", key: "enter", modifiers: "cmd" }), c({ action: "key", key: "enter", modifiers: ["hyper"] }),
  c({ action: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 5 }), c({ action: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -1000 }), c({ action: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 1001 }), c({ action: "scroll", x: 0.5, y: 0.5, dx: 0.5, dy: 1 }), c({ action: "scroll", x: 0.5, y: 0.5, dx: 0 }),
  c({ action: "done" }), c({ action: "pause" }), c({ action: "done", x: 1 }), c({ action: "done", reason: "" }), c({ action: "pause", reason: "  " }),
  c({ frame: 0, action: "click", x: 0.1, y: 0.1 }), c({ frame: -1, action: "click", x: 0.1, y: 0.1 }), c({ frame: 1.5, action: "click", x: 0.1, y: 0.1 }), c({ frame: "1", action: "click", x: 0.1, y: 0.1 }), c({ frame: 9007199254740991, action: "click", x: 0.1, y: 0.1 }), c({ frame: 9007199254740992, action: "click", x: 0.1, y: 0.1 }),
  { action: "click", x: 0.1, y: 0.1, reason: "r" }, c({ action: "click" }), c({ action: "click", x: "a", y: 0.2 }), c({ action: "click", x: 1.5, y: 0.2 }), c({ action: "click", x: -0.1, y: 0.2 }), c({ action: "click", x: 0.1, y: 0.2, extra: 1 }),
  c({ action: "nope" }), c({ action: "toString", x: 0, y: 0 }), c({ action: "click", x: 0.1, y: 0.2, reason: "r".repeat(601) }), c({ action: "click", x: 0.1, y: 0.2, reason: "a\u0001b" }), c({ action: "click", x: 0.1, y: 0.2, reason: 5 }),
  null, "click", 5, [], {}, c({ action: "type", text: "x" }),
];
each("computerCommand", stream.computerCommand, cmds.map((c) => [c]));

// Requests and answers of the model.
const entries = [{}, { maxOutput: 4000, adaptiveThinking: true }];
const choices = [{ provider: "openai", model: "gpt" }, { provider: "anthropic", model: "claude", reasoningEffort: "high" }, { provider: "openrouter", model: "x/y", reasoningEffort: "low" }, { provider: "local", model: "m", reasoningEffort: "" }];
const pics = [[], [{ data: "AAAA", mimeType: "image/jpeg" }], [{ data: "AAAA", mimeType: "image/png" }, { data: "BBBB", mimeType: "image/jpeg" }]];
for (const api of ["responses", "messages", "completions"]) {
  for (const choice of choices) for (const entry of entries) for (const system of ["sys", undefined]) for (const images of [pics[0], pics[2]]) {
    cases.push({ fn: "requestBody", args: plain([{ choice, api, entry }, system ?? null, "prompt", images]), ok: plain(inference.requestBody({ choice, api, entry }, system, "prompt", images)) });
  }
}
const events = [
  { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } }, { type: "content_block_delta", delta: { type: "input_json_delta" } }, { type: "message_stop" }, { type: "message_delta", delta: { stop_reason: "end_turn" } },
  { type: "message_delta", delta: { stop_reason: "max_tokens" } }, { type: "message_delta", delta: { stop_reason: "stop_sequence" } }, { type: "error" }, { error: { message: "x" } }, {},
  { type: "response.output_text.delta", delta: "t" }, { type: "response.completed" }, { type: "response.failed" }, { type: "response.incomplete" }, { type: "response.created", response: { error: { code: 1 } } }, { type: "response.other" },
  { choices: [{ delta: { content: "c" } }] }, { choices: [{ delta: { content: "c" }, finish_reason: "stop" }] }, { choices: [{ delta: {}, finish_reason: "length" }] }, { choices: [] }, { choices: [{ delta: { content: null } }] }, "[DONE]", { usage: { prompt_tokens: 1 } },
];
for (const api of ["responses", "messages", "completions"]) each("answerPart:" + api, (event) => inference.answerPart(api, event), events.map((e) => [e]));

// Driver program.
each("parseCuaDriverVersion", bundle.parseCuaDriverVersion, ["0.63.2", "v1.2.3", "cua-driver-rs-v0.63.2", "1.2", "1.2.3-beta", "", null, undefined, 5, "x", " 2.0.0 ", "01.02.03", "1.2.3.4", { version: "1.0.0" }].map((v) => [v]));
const versions = ["0.63.2", "0.63.3", "0.64.0", "1.0.0", "0.9.0", "0.63.10"];
each("compareCuaDriverVersions", bundle.compareCuaDriverVersions, versions.flatMap((a) => versions.map((b) => [a, b])));
each("cuaDriverTag", bundle.cuaDriverTag, [["0.63.2"], ["v1.0.0"], ["x"]]);
const platforms = [["darwin", "arm64"], ["darwin", "x64"], ["win32", "x64"], ["win32", "arm64"], ["linux", "x64"], ["linux", "arm64"], ["freebsd", "x64"], ["darwin", "ia32"], ["", ""]];
each("normalizeTarget", bundle.normalizeTarget, platforms);
each("assetFor", bundle.assetFor, platforms.flatMap(([p, a]) => [[p, a, "0.63.2"], [p, a, undefined]]));

// Failures.
const codes = ["quota", "denied", "request", "provider", "ended", "interrupted", "canceled", "access", "setup", "empty", "pending", "tool", "duplicate", "gemini", "", "unknown", undefined];
each("liveFailure", (code) => ({ message: new failure.LiveFailure(code).message }), codes.map((c) => [c]));

// Prompts, word for word.
const prompts = {
  LIVE_SYSTEM: stream.LIVE_SYSTEM,
  STANDARD_SYSTEM: standard.STANDARD_SYSTEM,
  SEQUENCE_DESCRIPTION: sequence.sequenceDescription,
  STANDARD_LIMITS: standard.STANDARD_LIMITS,
};

const file = join(here, "golden/pure.json");
mkdirSync(dirname(file), { recursive: true });
// serde_json cannot read a lone surrogate escape: a case whose answer cuts a pair in two stays out (a known difference, see the report).
const lone = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;
const kept = cases.filter((one) => !lone.test(JSON.stringify(one)));
const text = JSON.stringify({ cases: kept, prompts });
writeFileSync(file, text);
console.log(`${kept.length} cases (${cases.length - kept.length} with a cut pair left out), ${text.length} bytes`);
